/* Разбор лога плеера Kinescope и поиск манифеста по ID видео. */

import { fetchText } from './engine.js';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// Байты 0x80–0x9F, которые cp1252 отображает в другие кодовые точки.
const CP1252 = new Map(Object.entries({
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85,
  '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a,
  '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92,
  '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97,
  '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c,
  'ž': 0x9e, 'Ÿ': 0x9f,
}));

const LOOKS_MOJIBAKE = /[À-ß][-¿ ]|[À-ß]{2}/;

/**
 * Чинит заголовок, записанный как UTF-8, прочитанный как latin-1/cp1252
 * («Ð Ð°Ð·Ð±Ð¾ÑÑ» → «Разборы»).
 *
 * Один пробел лечится: 0xA0 по дороге часто схлопывается в 0x20, а байт 0x20
 * сразу после ведущего (0xC0–0xF7) стандартом запрещён, так что его можно
 * уверенно вернуть обратно.
 *
 * Но если из строки вырезаны байты 0x80–0x9F (так делает часть логгеров —
 * это неотображаемые управляющие символы C1), текст утрачен безвозвратно:
 * два ведущих байта подряд не восстанавливаются однозначно. В этом случае
 * возвращается пустая строка — лучше взять заголовок из другого источника,
 * чем подставить мусор в имя файла.
 *
 * @returns {string} исходная строка, восстановленный текст или '' если не спасти
 */
export function fixMojibake(str) {
  if (!str) return '';
  if (!LOOKS_MOJIBAKE.test(str)) return str;

  const bytes = [];
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (CP1252.has(ch)) bytes.push(CP1252.get(ch));
    else if (code <= 0xff) bytes.push(code);
    else return str; // не похоже на однобайтовую кодировку — не трогаем
  }

  for (let i = 0; i < bytes.length - 1; i++) {
    if (bytes[i] >= 0xc0 && bytes[i] <= 0xf7 && bytes[i + 1] === 0x20) bytes[i + 1] = 0xa0;
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
  } catch (_) {
    return ''; // из строки выпали байты — восстановлению не подлежит
  }
}

/**
 * Достаёт ID видео и заголовок из вставленного текста: JSON лога плеера,
 * ссылки на kinescope.io или голого UUID.
 * @returns {{id:string, title:string, source:string}|null}
 */
export function parseInput(input) {
  const text = (input || '').trim();
  if (!text) return null;

  // 1. JSON лога плеера
  try {
    const obj = JSON.parse(text);
    const id = obj?.video?.id
      || String(obj?.playerId || '').replace(/^player_/, '')
      || (UUID_RE.exec(JSON.stringify(obj))?.[0] ?? '');
    if (id) {
      return {
        id,
        title: fixMojibake(obj?.video?.title || ''),
        source: 'json',
        duration: Number(obj?.video?.duration || obj?.playback?.duration || 0),
        qualities: obj?.video?.qualities || [],
      };
    }
  } catch (_) { /* не JSON — идём дальше */ }

  // 2. Прямая ссылка на манифест
  if (/^https?:\/\/.+\.(m3u8|mpd)/i.test(text)) {
    return { id: '', title: '', source: 'manifest', manifestUrl: text.split(/\s/)[0] };
  }

  // 3. Ссылка на kinescope / встраиваемый плеер / голый ID
  const uuid = UUID_RE.exec(text)?.[0];
  if (uuid) return { id: uuid, title: '', source: 'url' };

  const numeric = /kinescope\.io\/(?:embed\/)?(\d{6,})/i.exec(text)?.[1]
    || (/^\d{6,}$/.test(text) ? text : null);
  if (numeric) return { id: numeric, title: '', source: 'url' };

  return null;
}

function unescapeUrl(u) {
  return u.replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');
}

/**
 * Ищет URL мастер-манифеста для видео. Сначала пытается вытащить
 * подписанную ссылку (expires/token) со страницы плеера, потом падает
 * на «голые» /master.m3u8 и /master.mpd.
 *
 * @returns {Promise<{url:string, kind:'hls'|'dash', title:string}>}
 */
export async function resolveManifest(id, { signal, log = () => {} } = {}) {
  const pages = [
    `https://kinescope.io/embed/${id}`,
    `https://kinescope.io/${id}`,
  ];

  for (const page of pages) {
    let html;
    try {
      log(`Читаю страницу плеера: ${page}`);
      html = await fetchText(page, { signal, retries: 1 });
    } catch (err) {
      log(`  не открылась: ${err.message}`);
      continue;
    }

    const found = [...html.matchAll(/https?:[^"'\s\\]*?master\.(m3u8|mpd)[^"'\s\\<]*/gi)]
      .map((m) => ({ url: unescapeUrl(m[0]), kind: m[1].toLowerCase() === 'mpd' ? 'dash' : 'hls' }));

    const title = fixMojibake(
      /"title"\s*:\s*"([^"]*)"/.exec(html)?.[1]
      || /<title>([^<]*)<\/title>/i.exec(html)?.[1]
      || ''
    );

    const hls = found.find((f) => f.kind === 'hls');
    const pick = hls || found[0];
    if (pick) {
      log(`Нашёл манифест на странице: ${pick.url}`);
      return { ...pick, title };
    }
  }

  // Запасной вариант — без токена. Сработает только для публичного видео:
  // у закрытых CDN требует подписанный URL, который выдаётся плееру на
  // разрешённом домене. Такой URL можно взять только сниффером со страницы.
  const fallback = `https://kinescope.io/${id}/master.m3u8`;
  log('Подписанной ссылки на странице плеера нет — видео закрыто настройками доступа.');
  log(`Пробую без токена: ${fallback}`);
  return { url: fallback, kind: 'hls', title: '' };
}
