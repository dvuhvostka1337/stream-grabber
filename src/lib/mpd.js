/* Минимальный разбор DASH MPD: SegmentTemplate (number/timeline), SegmentList, SegmentBase. */

import { systemName, isClearKey } from './clearkey.js';

function abs(uri, base) {
  try {
    return new URL(uri, base).href;
  } catch (_) {
    return uri;
  }
}

function attr(el, name, fallback = null) {
  const v = el?.getAttribute(name);
  return v === null || v === undefined ? fallback : v;
}

/** ISO-8601 duration -> секунды */
export function parseDuration(str) {
  if (!str) return 0;
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(str);
  if (!m) return 0;
  const [, y, mo, d, h, mi, s] = m;
  return (+y || 0) * 31536000 + (+mo || 0) * 2592000 + (+d || 0) * 86400
    + (+h || 0) * 3600 + (+mi || 0) * 60 + (+s || 0);
}

function fillTemplate(tpl, vars) {
  return tpl.replace(/\$(\w+)(%0(\d+)d)?\$|\$\$/g, (full, name, _pad, width) => {
    if (full === '$$') return '$';
    let v = vars[name];
    if (v === undefined) return full;
    v = String(v);
    if (width) v = v.padStart(+width, '0');
    return v;
  });
}

function resolveBaseUrl(nodes, mpdUrl) {
  let base = mpdUrl;
  for (const n of nodes) {
    const b = n?.querySelector(':scope > BaseURL');
    if (b?.textContent?.trim()) base = abs(b.textContent.trim(), base);
  }
  return base;
}

function inherited(nodes, tag) {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const el = nodes[i]?.querySelector(`:scope > ${tag}`);
    if (el) return el;
  }
  return null;
}

function segmentsFromTemplate(tpl, base, vars, periodDuration) {
  const timescale = +attr(tpl, 'timescale', 1) || 1;
  const startNumber = +attr(tpl, 'startNumber', 1);
  const mediaTpl = attr(tpl, 'media');
  const timeline = tpl.querySelector(':scope > SegmentTimeline');
  const segments = [];

  if (timeline) {
    let time = 0;
    let number = startNumber;
    let first = true;
    for (const s of timeline.querySelectorAll(':scope > S')) {
      const t = attr(s, 't');
      if (t !== null) time = +t;
      else if (first) time = 0;
      const d = +attr(s, 'd', 0);
      const r = +attr(s, 'r', 0);
      for (let i = 0; i <= (r < 0 ? 0 : r); i++) {
        segments.push({
          url: abs(fillTemplate(mediaTpl, { ...vars, Number: number, Time: time }), base),
          duration: d / timescale,
          start: time / timescale,
          range: null,
        });
        time += d;
        number++;
      }
      first = false;
    }
    return segments;
  }

  const segDur = +attr(tpl, 'duration', 0) / timescale;
  if (!segDur || !periodDuration) return segments;
  const count = Math.ceil(periodDuration / segDur);
  for (let i = 0; i < count; i++) {
    segments.push({
      url: abs(fillTemplate(mediaTpl, { ...vars, Number: startNumber + i, Time: Math.round(i * segDur * timescale) }), base),
      duration: segDur,
      start: i * segDur,
      range: null,
    });
  }
  return segments;
}

function segmentsFromList(list, base) {
  const timescale = +attr(list, 'timescale', 1) || 1;
  const d = +attr(list, 'duration', 0) / timescale;
  const out = [];
  let i = 0;
  for (const su of list.querySelectorAll(':scope > SegmentURL')) {
    const media = attr(su, 'media');
    const range = attr(su, 'mediaRange');
    let byteRange = null;
    if (range) {
      const [a, b] = range.split('-').map(Number);
      byteRange = { offset: a, length: b - a + 1 };
    }
    out.push({
      url: media ? abs(media, base) : base,
      range: byteRange,
      duration: d,
      start: i * d,
    });
    i++;
  }
  return out;
}

/**
 * Разбирает MPD в набор дорожек.
 * @returns {{tracks:Array, duration:number, drm:string|null}}
 */
export function parseMPD(xmlText, mpdUrl) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('MPD не разобрался как XML');
  const mpd = doc.documentElement;

  // Различаем системы защиты. ClearKey не блокируем — ключ добывается штатно;
  // всё прочее (Widevine/PlayReady/FairPlay) остаётся непреодолимым.
  let drm = null;
  let clearkey = null;
  let defaultKID = '';
  for (const cp of doc.querySelectorAll('ContentProtection')) {
    const scheme = attr(cp, 'schemeIdUri', '');
    const kid = attr(cp, 'cenc:default_KID', '') || attr(cp, 'default_KID', '');
    if (kid) defaultKID = kid.replace(/-/g, '').toLowerCase();

    if (/mp4protection/i.test(scheme)) continue; // общий маркер cenc, не система
    if (isClearKey(scheme)) {
      // Laurl / license URL из ContentProtection, если задан
      const laurl = cp.querySelector('laurl, Laurl, ck\\:Laurl');
      clearkey = {
        system: 'ClearKey',
        licenseUrl: cleanText(laurl && (laurl.textContent || laurl.getAttribute('licenseUrl'))),
        defaultKID,
      };
    } else if (/urn:uuid/i.test(scheme)) {
      drm = systemName(scheme);
    }
  }
  if (clearkey && !clearkey.defaultKID) clearkey.defaultKID = defaultKID;

  const mpdDuration = parseDuration(attr(mpd, 'mediaPresentationDuration'));
  const tracks = [];
  let totalDuration = 0;

  for (const period of mpd.querySelectorAll(':scope > Period')) {
    const periodDuration = parseDuration(attr(period, 'duration')) || mpdDuration;
    totalDuration = Math.max(totalDuration, periodDuration);

    for (const aset of period.querySelectorAll(':scope > AdaptationSet')) {
      const setMime = attr(aset, 'mimeType', '') || attr(aset, 'contentType', '');

      for (const rep of aset.querySelectorAll(':scope > Representation')) {
        const chain = [mpd, period, aset, rep];
        const base = resolveBaseUrl(chain, mpdUrl);
        const mime = attr(rep, 'mimeType', setMime);
        const kind = /audio/.test(mime) ? 'audio' : /video/.test(mime) ? 'video' : 'other';
        const vars = { RepresentationID: attr(rep, 'id', ''), Bandwidth: attr(rep, 'bandwidth', '') };

        const tpl = inherited(chain, 'SegmentTemplate');
        const list = inherited(chain, 'SegmentList');
        const segBase = inherited(chain, 'SegmentBase');

        let initSegment = null;
        let segments = [];

        if (tpl) {
          const initTpl = attr(tpl, 'initialization') || attr(tpl, 'initialisation');
          if (initTpl) initSegment = { url: abs(fillTemplate(initTpl, vars), base), range: null };
          segments = segmentsFromTemplate(tpl, base, vars, periodDuration);
        } else if (list) {
          const init = list.querySelector(':scope > Initialization');
          if (init) initSegment = { url: abs(attr(init, 'sourceURL') || '', base) || base, range: null };
          segments = segmentsFromList(list, base);
        } else if (segBase) {
          // Одна дорожка = один файл; качаем целиком, без Range.
          segments = [{ url: base, range: null, duration: periodDuration, start: 0 }];
        } else {
          segments = [{ url: base, range: null, duration: periodDuration, start: 0 }];
        }

        tracks.push({
          kind,
          id: attr(rep, 'id', ''),
          bandwidth: +attr(rep, 'bandwidth', 0),
          width: +attr(rep, 'width', 0) || +attr(aset, 'width', 0),
          height: +attr(rep, 'height', 0) || +attr(aset, 'height', 0),
          codecs: attr(rep, 'codecs', attr(aset, 'codecs', '')),
          language: attr(aset, 'lang', ''),
          mime,
          initSegment,
          segments,
        });
      }
    }
  }

  return { tracks, duration: totalDuration, drm, clearkey };
}

function cleanText(v) {
  return String(v || '').trim();
}
