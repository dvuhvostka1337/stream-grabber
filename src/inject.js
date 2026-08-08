/* Работает в контексте самой страницы плеера (MAIN world).
   Задача узкая: увидеть адреса, до которых webRequest не добирается вовремя,
   и отдать их наружу. Никакой классификации здесь нет — ею занимается
   background через src/lib/urls.js, чтобы логика жила в одном месте. */

(() => {
  const INTERESTING = /\.(m3u8|mpd)(\?|#|$)|\/api\/playlist\/(master|media)\//i;
  const seen = new Set();

  function report(url, source, extra) {
    if (!url) return;
    let abs;
    try {
      abs = new URL(String(url), location.href).toString();
    } catch (_) {
      return;
    }
    if (!INTERESTING.test(abs)) return;

    const key = `${abs}|${source}`;
    if (seen.has(key)) return;
    seen.add(key);

    window.postMessage({
      __streamGrabber: true,
      url: abs,
      source,
      frameUrl: location.href,
      // Referer, который CDN увидит от самого плеера
      referer: location.href,
      title: (extra && extra.title) || document.title || '',
    }, '*');
  }

  /* --- Перехват сети: видим адрес в момент запроса, а не постфактум --- */

  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      const input = args[0];
      report(typeof input === 'string' ? input : (input && input.url), 'fetch');
      return originalFetch.apply(this, args);
    };
  }

  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const open = XHR.prototype.open;
    XHR.prototype.open = function (method, url, ...rest) {
      report(url, 'xhr');
      return open.call(this, method, url, ...rest);
    };
  }

  /* --- playerOptions: источники видны ДО нажатия Play --- */
  // Ради этого всё и затевалось: при preload=false плеер не трогает сеть,
  // пока пользователь не нажмёт кнопку, и снифферу нечего ловить.

  function absorb(options) {
    const playlist = options && Array.isArray(options.playlist) ? options.playlist[0] : null;
    if (!playlist) return false;

    const title = playlist.title || '';
    const sources = playlist.sources || {};
    let found = false;

    for (const value of Object.values(sources)) {
      const src = value && typeof value === 'object' ? value.src : value;
      if (typeof src === 'string' && src) {
        report(src, 'playerOptions', { title });
        found = true;
      }
    }
    return found;
  }

  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    try {
      if (window.playerOptions && absorb(window.playerOptions)) {
        clearInterval(timer);
        return;
      }
    } catch (_) { /* объект ещё не готов */ }
    if (ticks >= 40) clearInterval(timer); // 40 × 250 мс = 10 секунд
  }, 250);
})();
