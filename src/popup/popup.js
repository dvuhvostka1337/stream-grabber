import { parseInput } from '../lib/kinescope.js';

const listEl = document.getElementById('list');
const emptyEl = document.getElementById('empty');
const clearBtn = document.getElementById('clear');
const inputEl = document.getElementById('input');
const parsedEl = document.getElementById('parsed');
const goBtn = document.getElementById('go');

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

function openDownloader(query) {
  const url = chrome.runtime.getURL('src/downloader/downloader.html') + '?' + new URLSearchParams(query);
  chrome.tabs.create({ url });
  window.close();
}

/* ---------------------- Пойманные на вкладке потоки ---------------------- */

function label(entry) {
  try {
    const u = new URL(entry.url);
    return { file: u.pathname.split('/').filter(Boolean).pop() || u.pathname, host: u.host + u.pathname };
  } catch (_) {
    return { file: entry.url, host: '' };
  }
}

function render(list) {
  listEl.replaceChildren();
  emptyEl.hidden = list.length > 0;

  for (const entry of list) {
    const { file, host } = label(entry);
    const li = document.createElement('li');

    const row = document.createElement('div');
    row.className = 'row';

    const tag = document.createElement('span');
    tag.className = `tag ${entry.kind}`;
    tag.textContent = entry.kind.toUpperCase();

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = file;

    row.append(tag, name);

    const sub = document.createElement('div');
    sub.className = 'host';
    sub.textContent = host;

    li.append(row, sub);
    li.addEventListener('click', () => openDownloader({
      u: entry.url,
      kind: entry.kind,
      title: tab?.title || '',
      // Referer подставляем тот, с которым манифест запросил сам плеер
      ref: entry.referer || tab?.url || '',
    }));

    listEl.append(li);
  }
}

const { list } = await chrome.runtime.sendMessage({ type: 'getStreams', tabId: tab.id });
render(list || []);

clearBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clearStreams', tabId: tab.id });
  render([]);
});

/* ------------------------- Ручной ввод: JSON/URL ------------------------- */

let parsedInput = null;

function describe(p) {
  if (p.source === 'manifest') return `Прямая ссылка на манифест`;
  const bits = [`ID: ${p.id}`];
  if (p.title) bits.push(`«${p.title}»`);
  if (p.duration) bits.push(`${Math.floor(p.duration / 60)} мин`);
  if (p.qualities?.length) bits.push(p.qualities.join(', '));
  return bits.join(' · ');
}

inputEl.addEventListener('input', () => {
  const text = inputEl.value.trim();
  parsedInput = text ? parseInput(text) : null;

  if (!text) {
    parsedEl.textContent = '';
    parsedEl.className = 'parsed';
  } else if (parsedInput) {
    parsedEl.textContent = describe(parsedInput);
    parsedEl.className = 'parsed';
  } else {
    parsedEl.textContent = 'Не понял: нужен JSON лога плеера, ссылка на kinescope.io или .m3u8/.mpd';
    parsedEl.className = 'parsed bad';
  }

  goBtn.disabled = !parsedInput;
});

goBtn.addEventListener('click', () => {
  if (!parsedInput) return;
  if (parsedInput.source === 'manifest') {
    openDownloader({
      u: parsedInput.manifestUrl,
      kind: /\.mpd/i.test(parsedInput.manifestUrl) ? 'dash' : 'hls',
      title: '',
      ref: '',
    });
  } else {
    openDownloader({ id: parsedInput.id, title: parsedInput.title || '' });
  }
});

// Быстрый путь: если в буфере уже лежит подходящий JSON/ссылка — подставим.
try {
  const clip = await navigator.clipboard.readText();
  if (clip && parseInput(clip)) {
    inputEl.value = clip.trim();
    inputEl.dispatchEvent(new Event('input'));
  }
} catch (_) { /* доступа к буферу нет — не беда */ }
