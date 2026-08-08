import { parsePlaylist, parseMedia, drmName } from '../lib/m3u8.js';
import { parseMPD } from '../lib/mpd.js';
import { fetchText, fetchBuffer, downloadTracks, Cancelled } from '../lib/engine.js';
import { resolveManifest } from '../lib/kinescope.js';
import { requestClearKeys } from '../lib/clearkey.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const videoId = params.get('id') || '';
const pageUrl = params.get('ref') || '';

let manifestUrl = params.get('u') || '';
let kind = params.get('kind') || (/\.mpd/i.test(manifestUrl) ? 'dash' : 'hls');
let pageTitle = params.get('title') || '';

let controller = null;
let model = null; // { videoOptions, audioOptions, duration }
let clearKeyInfo = null; // { licenseUrl, defaultKID } если поток под ClearKey

$('src').textContent = manifestUrl || (videoId ? `Kinescope ID: ${videoId}` : '');
document.title = pageTitle ? `${pageTitle} — Stream Grabber` : 'Stream Grabber';

/* --------------------------- Referer через DNR --------------------------- */

const RULE_ID = 8321;

async function applyReferer(referer) {
  const tab = await chrome.tabs.getCurrent();
  if (!tab) return;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RULE_ID],
    addRules: referer
      ? [{
          id: RULE_ID,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              { header: 'referer', operation: 'set', value: referer },
              { header: 'origin', operation: 'remove' },
            ],
          },
          condition: {
            urlFilter: '*',
            resourceTypes: ['xmlhttprequest', 'other'],
            tabIds: [tab.id],
          },
        }]
      : [],
  });
  log(`Referer для запросов расширения: ${referer || '(не задан)'}`);
}

/* ------------------------------- Утилиты -------------------------------- */

function log(msg) {
  const pre = $('log');
  pre.textContent += `${new Date().toLocaleTimeString()}  ${msg}\n`;
  pre.scrollTop = pre.scrollHeight;
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function sanitize(name) {
  return (name || 'video')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'video';
}

function fail(msg, hint) {
  $('status').hidden = false;
  $('status').replaceChildren();

  const line = document.createElement('div');
  line.className = 'err';
  line.textContent = msg;
  $('status').append(line);

  const extra = hint ?? hintFor(msg);
  if (extra) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = extra;
    $('status').append(p);
  }

  $('setup').hidden = true;
  log(`ОШИБКА: ${msg}`);
}

function drmMessage(id) {
  return `Видео защищено DRM: ${drmName(id)}.`;
}

function hintFor(msg) {
  if (/защищено DRM/.test(msg)) {
    return 'Сегменты зашифрованы ключом, который выдаётся только модулю CDM браузера '
      + 'по лицензии. Расшифровать их вне плеера нельзя, и обхода лицензирования здесь нет. '
      + 'Расширение качает потоки без DRM, в том числе с обычным HLS-шифрованием AES-128.';
  }
  if (!/HTTP 40[13]/.test(msg)) return '';
  return 'CDN отказал. Ссылка на манифест подписана (expires/token) и привязана к домену '
    + 'из белого списка — по одному ID видео её не собрать. Откройте страницу курса, где '
    + 'плеер встроен, нажмите Play, затем возьмите поток из списка в попапе расширения: '
    + 'туда попадает уже подписанный URL вместе с настоящим Referer. Если поток взят из '
    + 'списка, а 403 всё равно — токен протух, обновите страницу и поймайте манифест заново.';
}

/* --------------------------- Разбор манифеста ---------------------------- */

async function loadHls() {
  const text = await fetchText(manifestUrl, {});
  const parsed = parsePlaylist(text, manifestUrl);

  if (parsed.drm) throw new Error(drmMessage(parsed.drm));

  if (parsed.type === 'media') {
    return {
      videoOptions: [{
        label: 'единственная дорожка',
        media: parsed,
        height: 0,
        bandwidth: 0,
      }],
      audioOptions: [],
      duration: parsed.duration,
    };
  }

  const videoOptions = parsed.variants.map((v) => ({
    label: `${v.height ? `${v.height}p` : ''}${v.frameRate ? `${Math.round(v.frameRate)}` : ''}`
      + `${v.bandwidth ? ` · ${(v.bandwidth / 1e6).toFixed(2)} Мбит/с` : ''}`
      + `${v.codecs ? ` · ${v.codecs}` : ''}`,
    url: v.url,
    height: v.height,
    bandwidth: v.bandwidth,
    audioGroup: v.audioGroup,
  }));

  const audioOptions = parsed.audio.map((a) => ({
    label: `${a.name || a.language || 'audio'}${a.channels ? ` · ${a.channels} кан.` : ''}`,
    url: a.url,
    groupId: a.groupId,
  }));

  return { videoOptions, audioOptions, duration: 0 };
}

async function loadDash() {
  const text = await fetchText(manifestUrl, {});
  const parsed = parseMPD(text, manifestUrl);
  if (parsed.drm) throw new Error(drmMessage(parsed.drm));

  // ClearKey не блокируем: ключ отдаётся открытым текстом штатным запросом.
  clearKeyInfo = parsed.clearkey || null;
  if (clearKeyInfo) {
    log(`Обнаружен ClearKey (KID ${clearKeyInfo.defaultKID || '?'}).`);
    revealClearKeyField(clearKeyInfo);
  }

  const videoOptions = parsed.tracks
    .filter((t) => t.kind === 'video')
    .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)
    .map((t) => ({
      label: `${t.height ? `${t.height}p` : t.id} · ${(t.bandwidth / 1e6).toFixed(2)} Мбит/с${t.codecs ? ` · ${t.codecs}` : ''}`,
      track: t,
      height: t.height,
    }));

  const audioOptions = parsed.tracks
    .filter((t) => t.kind === 'audio')
    .sort((a, b) => b.bandwidth - a.bandwidth)
    .map((t) => ({
      label: `${t.language || t.id} · ${Math.round(t.bandwidth / 1000)} кбит/с${t.codecs ? ` · ${t.codecs}` : ''}`,
      track: t,
    }));

  return { videoOptions, audioOptions, duration: parsed.duration };
}

/* ---------------------------- Сборка дорожек ----------------------------- */

async function buildTracks(videoOpt, audioOpt) {
  const tracks = [];

  if (kind === 'dash') {
    tracks.push({ kind: 'video', trackId: 1, ...pickDash(videoOpt.track) });
    if (audioOpt) tracks.push({ kind: 'audio', trackId: 2, ...pickDash(audioOpt.track) });

    if (clearKeyInfo) {
      const keyMap = await obtainClearKeys(clearKeyInfo);
      for (const t of tracks) t.cenc = { keyMap };
    }
    return tracks;
  }

  const vMedia = videoOpt.media || parseMedia(await fetchText(videoOpt.url, {}), videoOpt.url);
  if (vMedia.drm) throw new Error(drmMessage(vMedia.drm));
  tracks.push({
    kind: 'video',
    trackId: 1,
    initSegment: vMedia.initSegment,
    segments: vMedia.segments,
    duration: vMedia.duration,
  });

  if (audioOpt) {
    const aMedia = parseMedia(await fetchText(audioOpt.url, {}), audioOpt.url);
    if (aMedia.drm) throw new Error(drmMessage(aMedia.drm));
    tracks.push({
      kind: 'audio',
      trackId: 2,
      initSegment: aMedia.initSegment,
      segments: aMedia.segments,
      duration: aMedia.duration,
    });
  }

  return tracks;
}

function pickDash(track) {
  return { initSegment: track.initSegment, segments: track.segments, duration: 0 };
}

/* ------------------------------- ClearKey -------------------------------- */

function revealClearKeyField(info) {
  const wrap = $('clearkey-wrap');
  if (!wrap) return;
  wrap.hidden = false;
  const field = $('clearkey-url');
  // URL лицензии из манифеста, из пойманного /acquire/clearkey или ручной ввод
  if (info.licenseUrl && !field.value) field.value = info.licenseUrl;
}

async function obtainClearKeys(info) {
  const licenseUrl = ($('clearkey-url')?.value || info.licenseUrl || '').trim();
  if (!licenseUrl) {
    throw new Error('Для ClearKey нужен URL лицензии (/acquire/clearkey). '
      + 'Поймайте его сниффером на странице плеера или вставьте в поле «ClearKey-лицензия».');
  }
  if (!info.defaultKID) throw new Error('В манифесте нет default_KID — не у чего запросить ключ.');

  const fetchJson = async (url, opts) => {
    const buf = await fetchBuffer(url, {
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
      signal: controller?.signal,
    });
    return JSON.parse(new TextDecoder().decode(buf));
  };

  log(`Запрашиваю ключ ClearKey: ${licenseUrl}`);
  const keyMap = await requestClearKeys(licenseUrl, [info.defaultKID], fetchJson);
  log(`Получен ключ для KID ${[...keyMap.keys()].join(', ')}`);
  return keyMap;
}

/* --------------------------------- UI ----------------------------------- */

function fillSelect(sel, options, extraNone) {
  sel.replaceChildren();
  if (extraNone) {
    const o = document.createElement('option');
    o.value = '-1';
    o.textContent = 'без аудио / уже внутри видео';
    sel.append(o);
  }
  options.forEach((opt, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = opt.label;
    sel.append(o);
  });
  sel.disabled = options.length === 0 && !extraNone;
}

async function init() {
  if (!manifestUrl && !videoId) return fail('Не передан ни URL манифеста, ни ID видео.');

  // Пойманный Referer используем как есть — CDN сверяет его целиком,
  // и обрезка до origin ломает проверку белого списка доменов.
  let referer = '';
  try {
    referer = pageUrl ? new URL(pageUrl).href
      : manifestUrl ? new URL(manifestUrl).origin + '/'
      : 'https://kinescope.io/';
  } catch (_) { referer = 'https://kinescope.io/'; }
  $('referer').value = referer;
  await applyReferer(referer);

  if (!manifestUrl) {
    $('status').textContent = 'Ищу манифест по ID видео…';
    try {
      const found = await resolveManifest(videoId, { log });
      manifestUrl = found.url;
      kind = found.kind;
      if (!pageTitle && found.title) pageTitle = found.title;
      $('src').textContent = manifestUrl;
    } catch (err) {
      return fail(`Не удалось найти манифест по ID ${videoId}: ${err.message}`);
    }
  }
  log(`Манифест: ${manifestUrl}`);

  try {
    model = kind === 'dash' ? await loadDash() : await loadHls();
  } catch (err) {
    return fail(err.message);
  }

  if (!model.videoOptions.length) return fail('В манифесте не нашлось видеодорожек.');

  fillSelect($('video'), model.videoOptions, false);
  fillSelect($('audio'), model.audioOptions, true);
  $('audio').value = model.audioOptions.length ? '0' : '-1';
  $('filename').value = sanitize(pageTitle.replace(/\s*[-—|]\s*(Kinescope|YouTube).*$/i, ''));

  $('status').hidden = true;
  $('setup').hidden = false;

  updateHint();
  $('audio').addEventListener('change', updateHint);
  $('mux').addEventListener('change', updateHint);

  log(`Видео-дорожек: ${model.videoOptions.length}, аудио-дорожек: ${model.audioOptions.length}`);
}

function updateHint() {
  const withAudio = $('audio').value !== '-1';
  const mux = $('mux').checked;
  const hint = $('hint');

  if (withAudio && mux) {
    hint.className = 'hint';
    hint.textContent = 'Один .mp4: init-сегменты дорожек сшиваются в общий moov, фрагменты чередуются по времени. '
      + 'Работает только для fMP4 (сегменты .m4s/.mp4). Если поток на MPEG-TS — снимите галочку.';
  } else if (withAudio) {
    hint.className = 'hint';
    hint.textContent = 'Дорожки сохранятся двумя файлами (…video.mp4 и …audio.m4a). Команда для ffmpeg появится в конце.';
  } else {
    hint.className = 'hint';
    hint.textContent = 'Скачивается одна дорожка как есть.';
  }
}

/* ------------------------------- Загрузка -------------------------------- */

async function pickFile(suggested, ext, desc) {
  return window.showSaveFilePicker({
    suggestedName: `${suggested}.${ext}`,
    types: [{ description: desc, accept: { 'video/mp4': [`.${ext}`] } }],
  });
}

function progressUI(totalSegments) {
  return (s) => {
    const pct = totalSegments ? Math.min(100, (s.done / totalSegments) * 100) : 0;
    $('fill').style.width = `${pct}%`;
    $('pct').textContent = `${pct.toFixed(1)}%`;
    $('segs').textContent = `${s.done} / ${totalSegments} сегм.`;
    $('size').textContent = fmtBytes(s.bytes);
    $('speed').textContent = `${fmtBytes(s.speed)}/с`;
    const left = s.speed > 0 && s.done ? ((totalSegments - s.done) * (s.bytes / s.done)) / s.speed : NaN;
    $('eta').textContent = `осталось ${fmtTime(left)}`;
  };
}

async function start() {
  $('start').disabled = true;
  const name = sanitize($('filename').value);
  const concurrency = Math.max(1, Math.min(16, +$('concurrency').value || 6));
  const videoOpt = model.videoOptions[+$('video').value];
  const audioIdx = +$('audio').value;
  const audioOpt = audioIdx >= 0 ? model.audioOptions[audioIdx] : null;
  let mux = $('mux').checked && !!audioOpt;

  await applyReferer($('referer').value.trim());

  let tracks;
  try {
    tracks = await buildTracks(videoOpt, audioOpt);
  } catch (err) {
    $('start').disabled = false;
    return fail(err.message);
  }

  // MPEG-TS не сшивается нашим ремуксером — определяем по init-сегменту.
  if (mux && !tracks.every((t) => t.initSegment)) {
    mux = false;
    log('Нет EXT-X-MAP — это MPEG-TS, дорожки сохраняются раздельно.');
  }

  controller = new AbortController();
  $('progress').hidden = false;
  $('setup').hidden = true;

  try {
    if (mux) {
      const total = tracks.reduce((n, t) => n + t.segments.length, 0);
      const handle = await pickFile(name, 'mp4', 'MP4-видео');
      const writer = await handle.createWritable();
      log(`Пишу ${total} сегментов в один файл…`);
      await downloadTracks({
        tracks, writer, concurrency, mux: true,
        signal: controller.signal,
        onProgress: progressUI(total),
      });
      await writer.close();
      finish([handle.name], null);
    } else {
      const names = [];
      let ffmpeg = null;
      for (const t of tracks) {
        const isAudio = t.kind === 'audio';
        const ext = t.initSegment ? (isAudio ? 'm4a' : 'mp4') : 'ts';
        const suffix = tracks.length > 1 ? (isAudio ? `${name}.audio` : `${name}.video`) : name;
        const handle = await pickFile(suffix, ext, isAudio ? 'Аудио' : 'Видео');
        const writer = await handle.createWritable();
        log(`Пишу дорожку ${t.kind}: ${t.segments.length} сегментов → ${handle.name}`);
        await downloadTracks({
          tracks: [t], writer, concurrency, mux: false,
          signal: controller.signal,
          onProgress: progressUI(t.segments.length),
        });
        await writer.close();
        names.push(handle.name);
      }
      if (names.length === 2) {
        ffmpeg = `ffmpeg -i "${names[0]}" -i "${names[1]}" -c copy -map 0:v:0 -map 1:a:0 "${name}.mp4"`;
      }
      finish(names, ffmpeg);
    }
  } catch (err) {
    $('progress').hidden = true;
    if (err instanceof Cancelled || err.name === 'AbortError') {
      $('result').hidden = false;
      $('result').textContent = 'Загрузка отменена. Недописанный файл остался на диске.';
    } else {
      fail(err.message);
    }
    $('start').disabled = false;
    $('setup').hidden = false;
  }
}

function finish(names, ffmpegCmd) {
  $('progress').hidden = true;
  const box = $('result');
  box.hidden = false;
  box.replaceChildren();

  const h = document.createElement('p');
  h.className = 'done';
  h.textContent = `Готово: ${names.join(', ')}`;
  box.append(h);

  if (ffmpegCmd) {
    const p = document.createElement('p');
    p.textContent = 'Склеить дорожки без перекодирования:';
    const code = document.createElement('code');
    code.textContent = ffmpegCmd;
    box.append(p, code);
  }
  log('Загрузка завершена.');
}

$('start').addEventListener('click', () => start().catch((e) => fail(e.message)));
$('cancel').addEventListener('click', () => controller?.abort());
window.addEventListener('beforeunload', () => {
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RULE_ID] }).catch(() => {});
});

init();
