/* Service worker: ловит манифесты HLS/DASH во всех фреймах вкладки. */

import { classifyUrl, deriveMpdFromHls, playerIdentity, sourceScore } from './lib/urls.js';

const URL_RE = /\.(m3u8|mpd)(\?|#|$)|\/api\/playlist\/(master|media)\//i;
const CT_RE = /(application\/(x-mpegurl|vnd\.apple\.mpegurl|dash\+xml)|audio\/mpegurl)/i;
const MAX_PER_TAB = 40;

/** tabId -> { [dedupKey]: entry } */
let store = Object.create(null);
let persistTimer = null;

restore();

async function restore() {
  try {
    const { streams } = await chrome.storage.session.get('streams');
    if (streams) store = streams;
  } catch (_) {
    /* storage.session может быть недоступен на старых сборках */
  }
}

function persist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    chrome.storage.session.set({ streams: store }).catch(() => {});
  }, 300);
}

function keyOf(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch (_) {
    return url;
  }
}

function kindOf(url, contentType) {
  const c = classifyUrl(url);
  if (c) return c.kind;
  if (contentType && /dash\+xml/i.test(contentType)) return 'dash';
  return 'hls';
}

function add(tabId, url, contentType, initiator, referer, extra = {}) {
  if (tabId == null || tabId < 0) return;
  const key = keyOf(url);
  const bucket = (store[tabId] ||= Object.create(null));
  const prev = bucket[key];
  bucket[key] = {
    url, // всегда сохраняем самый свежий URL — токен в query протухает
    kind: kindOf(url, contentType),
    key,
    role: classifyUrl(url)?.role || 'media',
    score: sourceScore(url),
    identity: playerIdentity(url) || prev?.identity || '',
    title: extra.title || prev?.title || '',
    source: extra.source || prev?.source || 'webRequest',
    initiator: initiator || prev?.initiator || '',
    // Referer настоящего запроса плеера: CDN проверяет именно его
    referer: referer || prev?.referer || '',
    seen: prev ? prev.seen + 1 : 1,
    ts: Date.now(),
  };

  // Один токен подходит и к HLS, и к DASH. Держим обе ветки: если одна
  // ответит 403, вторая часто отдаётся.
  const mpd = deriveMpdFromHls(url);
  if (mpd && !bucket[keyOf(mpd)]) {
    bucket[keyOf(mpd)] = {
      ...bucket[key],
      url: mpd,
      kind: 'dash',
      key: keyOf(mpd),
      score: sourceScore(mpd),
      source: 'derived',
      seen: 1,
    };
  }

  const keys = Object.keys(bucket);
  if (keys.length > MAX_PER_TAB) {
    keys.sort((a, b) => bucket[a].ts - bucket[b].ts).slice(0, keys.length - MAX_PER_TAB)
      .forEach((k) => delete bucket[k]);
  }

  persist();
  updateBadge(tabId);
}

function updateBadge(tabId) {
  const n = Object.keys(store[tabId] || {}).length;
  chrome.action.setBadgeBackgroundColor({ color: '#d7263d' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
}

function clearTab(tabId) {
  delete store[tabId];
  persist();
  updateBadge(tabId);
}

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.type === 'main_frame') {
      clearTab(d.tabId);
      return;
    }
    if (URL_RE.test(d.url)) add(d.tabId, d.url, null, d.initiator);
  },
  { urls: ['http://*/*', 'https://*/*'] }
);

// Запоминаем Referer, с которым манифест запросил сам плеер: у Kinescope
// CDN сверяет его с белым списком доменов, и подделать «на глаз» не выйдет.
chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (d.type === 'main_frame' || !URL_RE.test(d.url)) return;
    const ref = (d.requestHeaders || []).find((h) => h.name.toLowerCase() === 'referer');
    if (ref?.value) add(d.tabId, d.url, null, d.initiator, ref.value);
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['requestHeaders', 'extraHeaders']
);

// Часть манифестов отдаётся без расширения в пути — ловим по Content-Type.
chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.type === 'main_frame' || URL_RE.test(d.url)) return;
    const ct = (d.responseHeaders || []).find((h) => h.name.toLowerCase() === 'content-type');
    if (ct && CT_RE.test(ct.value || '')) add(d.tabId, d.url, ct.value, d.initiator);
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener(clearTab);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'getStreams') {
    // Мастер-плейлисты наверх: они дают выбор качества, медиа — одну дорожку
    const list = Object.values(store[msg.tabId] || {})
      .sort((a, b) => (b.score || 0) - (a.score || 0) || b.ts - a.ts);
    sendResponse({ list });
    return true;
  }
  // Находки перехватчика на странице плеера: playerOptions виден до Play,
  // когда сеть ещё молчит и webRequest ловить нечего.
  if (msg?.type === 'pageHook') {
    add(_sender.tab?.id, msg.url, null, msg.frameUrl, msg.referer, {
      source: msg.source,
      title: msg.title,
    });
    sendResponse({ ok: true });
    return true;
  }
  if (msg?.type === 'clearStreams') {
    clearTab(msg.tabId);
    sendResponse({ ok: true });
    return true;
  }
  return false;
});
