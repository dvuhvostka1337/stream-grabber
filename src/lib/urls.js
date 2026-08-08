/* Классификация URL плееров и манифестов. Чистые функции — покрыты тестами
   и используются и в service worker, и на странице загрузчика. */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Страницы плееров, в которые имеет смысл внедрять перехватчик. */
export const PLAYER_HOSTS = /(^|\.)(?:kinescope\.io|gceuproxy\.com)$/i;

function toUrl(raw) {
  try {
    return new URL(String(raw), 'https://kinescope.io/');
  } catch (_) {
    return null;
  }
}

/**
 * Определяет, манифест ли это и какого рода.
 * @returns {{kind:'hls'|'dash', role:'master'|'media'}|null}
 */
export function classifyUrl(raw) {
  const url = toUrl(raw);
  if (!url) return null;
  const path = url.pathname;

  // GetCourse проксирует Kinescope через свой /api/playlist/<role>/<hash>
  const gc = /\/api\/playlist\/(master|media)\/[0-9a-f]{16,64}(?:\/|$)/i.exec(path);
  if (gc) return { kind: 'hls', role: gc[1].toLowerCase() };

  const direct = /\/(master|media)\.(m3u8|mpd)(?:\/|$)/i.exec(path);
  if (direct) {
    return {
      kind: direct[2].toLowerCase() === 'mpd' ? 'dash' : 'hls',
      role: direct[1].toLowerCase(),
    };
  }

  if (/\.m3u8$/i.test(path)) return { kind: 'hls', role: 'media' };
  if (/\.mpd$/i.test(path)) return { kind: 'dash', role: 'media' };
  return null;
}

export function isManifestUrl(raw) {
  return classifyUrl(raw) !== null;
}

/**
 * Насколько источник хорош: мастер-плейлист даёт выбор качества,
 * медиа-плейлист — только одну дорожку.
 */
export function sourceScore(raw) {
  const c = classifyUrl(raw);
  if (!c) return 0;
  if (c.role === 'master') return c.kind === 'dash' ? 120 : 100;
  return c.kind === 'dash' ? 70 : 60;
}

/**
 * У Kinescope один и тот же токен подходит и к HLS, и к DASH:
 * master.m3u8?token=… → master.mpd?token=…
 * Полезно, когда HLS-ветка отвечает 403, а DASH отдаётся.
 */
export function deriveMpdFromHls(raw) {
  const url = toUrl(raw);
  if (!url || !/\/master\.m3u8$/i.test(url.pathname)) return '';
  url.pathname = url.pathname.replace(/master\.m3u8$/i, 'master.mpd');
  return url.toString();
}

/** Обратное преобразование — если поймали только DASH, а нужен HLS. */
export function deriveHlsFromMpd(raw) {
  const url = toUrl(raw);
  if (!url || !/\/master\.mpd$/i.test(url.pathname)) return '';
  url.pathname = url.pathname.replace(/master\.mpd$/i, 'master.m3u8');
  return url.toString();
}

function decodeBase64Json(value) {
  if (!value) return null;
  try {
    let text = String(value).replace(/-/g, '+').replace(/_/g, '/');
    while (text.length % 4) text += '=';
    const bytes = Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (_) {
    return null;
  }
}

/**
 * Идентификатор видео у плеера GetCourse: он прячет его либо в пути
 * /api/playlist/<role>/<hash>, либо в base64-параметре ?json= у /sign-player.
 */
export function getCourseVideoHash(raw) {
  const url = toUrl(raw);
  if (!url) return '';

  const inPath = /\/api\/playlist\/(?:master|media)\/([0-9a-f]{16,64})(?:\/|$)/i.exec(url.pathname);
  if (inPath) return inPath[1].toLowerCase();

  if (/\/sign-player\/?$/i.test(url.pathname)) {
    const data = decodeBase64Json(url.searchParams.get('json') || '');
    const value = String((data && (data.video_hash || data.videoHash)) || '').toLowerCase();
    if (/^[0-9a-f]{16,64}$/.test(value)) return value;
  }
  return '';
}

/** UUID видео Kinescope из любого его URL. */
export function kinescopeVideoId(raw) {
  const url = toUrl(raw);
  return url ? (UUID.exec(url.pathname)?.[0]?.toLowerCase() || '') : '';
}

/**
 * Устойчивая «личность» видео — чтобы находки из DOM, из playerOptions и из
 * сети схлопывались в одну карточку, а не плодили дубли.
 */
export function playerIdentity(raw) {
  const gc = getCourseVideoHash(raw);
  if (gc) return `getcourse:${gc}`;
  const id = kinescopeVideoId(raw);
  return id ? `kinescope:${id}` : '';
}
