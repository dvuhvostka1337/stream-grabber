/* Мост между страницей плеера и расширением.
   Живёт в изолированном мире, поэтому подменить fetch странице отсюда нельзя —
   для этого в страницу вставляется inject.js. */

const script = document.createElement('script');
script.src = chrome.runtime.getURL('src/inject.js');
script.onload = function () { this.remove(); };
(document.head || document.documentElement).appendChild(script);

window.addEventListener('message', (event) => {
  const data = event.data;
  if (event.source !== window || !data || data.__streamGrabber !== true) return;

  chrome.runtime.sendMessage({
    type: 'pageHook',
    url: data.url,
    source: data.source,
    referer: data.referer,
    frameUrl: data.frameUrl,
    title: data.title,
  }, () => void chrome.runtime.lastError);
});
