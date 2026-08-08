/* Разбор HLS-плейлистов (master и media). */

import { systemName } from './clearkey.js';

const DRM_KEYFORMATS = /urn:uuid|com\.apple\.streamingkeydelivery|com\.microsoft\.playready|com\.widevine/i;

/** Человеческое имя DRM-системы по KEYFORMAT / schemeIdUri. */
export function drmName(id) {
  return id ? systemName(id) : '';
}

export function parseAttrs(line) {
  const out = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(line))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return out;
}

function abs(uri, base) {
  try {
    return new URL(uri, base).href;
  } catch (_) {
    return uri;
  }
}

function parseByteRange(str, prevEnd) {
  if (!str) return null;
  const [lenStr, offStr] = String(str).split('@');
  const length = parseInt(lenStr, 10);
  const offset = offStr !== undefined ? parseInt(offStr, 10) : prevEnd;
  if (!Number.isFinite(length) || !Number.isFinite(offset)) return null;
  return { offset, length };
}

export function isMaster(text) {
  return /^#EXT-X-STREAM-INF/m.test(text);
}

/**
 * @returns {{type:'master', variants:Array, audio:Array, subtitles:Array, drm:string|null}}
 */
export function parseMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  const audio = [];
  const subtitles = [];
  let drm = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith('#EXT-X-SESSION-KEY')) {
      const a = parseAttrs(line);
      if (a.KEYFORMAT && DRM_KEYFORMATS.test(a.KEYFORMAT)) drm = a.KEYFORMAT;
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA')) {
      const a = parseAttrs(line);
      const item = {
        groupId: a['GROUP-ID'] || '',
        name: a.NAME || a.LANGUAGE || '',
        language: a.LANGUAGE || '',
        default: a.DEFAULT === 'YES',
        channels: a.CHANNELS || '',
        url: a.URI ? abs(a.URI, baseUrl) : null,
      };
      if (a.TYPE === 'AUDIO' && item.url) audio.push(item);
      else if (a.TYPE === 'SUBTITLES' && item.url) subtitles.push(item);
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const a = parseAttrs(line);
      let uri = '';
      for (let j = i + 1; j < lines.length; j++) {
        const nxt = lines[j].trim();
        if (!nxt || nxt.startsWith('#')) continue;
        uri = nxt;
        i = j;
        break;
      }
      if (!uri) continue;
      const [w, h] = (a.RESOLUTION || '').split('x').map(Number);
      variants.push({
        url: abs(uri, baseUrl),
        bandwidth: parseInt(a.BANDWIDTH || a['AVERAGE-BANDWIDTH'] || '0', 10),
        width: w || 0,
        height: h || 0,
        frameRate: parseFloat(a['FRAME-RATE'] || '0') || 0,
        codecs: a.CODECS || '',
        audioGroup: a.AUDIO || '',
      });
    }
  }

  variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  return { type: 'master', variants, audio, subtitles, drm };
}

/**
 * @returns {{type:'media', segments:Array, initSegment:Object|null, duration:number, drm:string|null, encrypted:boolean}}
 */
export function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let initSegment = null;
  let key = null; // текущий #EXT-X-KEY
  let drm = null;
  let pendingDuration = 0;
  let pendingRange = null;
  let prevEnd = 0;
  let mediaSequence = 0;
  let total = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
      mediaSequence = parseInt(line.split(':')[1], 10) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-MAP')) {
      const a = parseAttrs(line);
      initSegment = {
        url: abs(a.URI, baseUrl),
        range: parseByteRange(a.BYTERANGE, 0),
      };
      continue;
    }

    if (line.startsWith('#EXT-X-KEY')) {
      const a = parseAttrs(line);
      if (a.METHOD === 'NONE') {
        key = null;
      } else {
        const fmt = a.KEYFORMAT || 'identity';
        if (DRM_KEYFORMATS.test(fmt) || a.METHOD === 'SAMPLE-AES-CTR' || a.METHOD === 'SAMPLE-AES') {
          drm = fmt === 'identity' ? a.METHOD : fmt;
        }
        key = {
          method: a.METHOD,
          url: a.URI ? abs(a.URI, baseUrl) : null,
          iv: a.IV || null,
          format: fmt,
        };
      }
      continue;
    }

    if (line.startsWith('#EXTINF')) {
      pendingDuration = parseFloat(line.slice(8).split(',')[0]) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE')) {
      pendingRange = parseByteRange(line.split(':')[1], prevEnd);
      continue;
    }

    if (line.startsWith('#')) continue;

    const url = abs(line, baseUrl);
    const seq = mediaSequence + segments.length;
    segments.push({
      url,
      range: pendingRange,
      duration: pendingDuration,
      start: total,
      key,
      seq,
    });
    total += pendingDuration;
    if (pendingRange) prevEnd = pendingRange.offset + pendingRange.length;
    pendingDuration = 0;
    pendingRange = null;
  }

  return {
    type: 'media',
    segments,
    initSegment,
    duration: total,
    drm,
    encrypted: segments.some((s) => s.key),
  };
}

export function parsePlaylist(text, baseUrl) {
  return isMaster(text) ? parseMaster(text, baseUrl) : parseMedia(text, baseUrl);
}
