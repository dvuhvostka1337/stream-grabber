/* Движок загрузки: параллельная выкачка сегментов с сохранением порядка,
   AES-128 расшифровка и потоковая запись на диск. */

import { rewriteFragment, buildCombinedInit } from './fmp4.js';
import { parseTenc, decryptCencFragment, clearInitEncryption } from './cenc.js';

export class Cancelled extends Error {
  constructor() {
    super('Загрузка отменена');
    this.name = 'Cancelled';
  }
}

export async function fetchBuffer(url, { range = null, signal, retries = 4, method = 'GET', headers: extraHeaders = null, body = null } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Cancelled();
    try {
      const headers = { ...(extraHeaders || {}) };
      if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
      // include — часть площадок отдаёт манифест только с куками сессии
      const res = await fetch(url, { method, headers, body, signal, credentials: 'include', cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      if (err.name === 'AbortError' || err instanceof Cancelled) throw new Cancelled();
      lastErr = err;
      if (attempt < retries) await sleep(400 * 2 ** attempt);
    }
  }
  throw new Error(`Не удалось скачать ${url}: ${lastErr?.message || lastErr}`);
}

export async function fetchText(url, opts) {
  const buf = await fetchBuffer(url, opts);
  return new TextDecoder().decode(buf);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------- AES-128 -------------------------------- */

const keyCache = new Map();

async function getKey(url, signal) {
  if (keyCache.has(url)) return keyCache.get(url);
  const raw = await fetchBuffer(url, { signal });
  if (raw.length !== 16) throw new Error(`Ключ ${url} имеет длину ${raw.length}, ожидалось 16 байт`);
  const key = await crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']);
  keyCache.set(url, key);
  return key;
}

function ivFor(keyInfo, seq) {
  if (keyInfo.iv) {
    const hex = keyInfo.iv.replace(/^0x/i, '');
    const iv = new Uint8Array(16);
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
    return iv;
  }
  // По умолчанию IV = media sequence number, big-endian, 128 бит
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, seq >>> 0);
  return iv;
}

async function decryptSegment(data, keyInfo, seq, signal) {
  const key = await getKey(keyInfo.url, signal);
  const iv = ivFor(keyInfo, seq);
  try {
    const out = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data);
    return new Uint8Array(out);
  } catch (_) {
    // Поток без PKCS#7-паддинга: дошифровываем добавленный блок и режем его.
    const padded = new Uint8Array(data.length + 16);
    padded.set(data);
    const out = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, padded);
    return new Uint8Array(out).subarray(0, data.length);
  }
}

/* --------------------------- Упорядоченный пул --------------------------- */

/**
 * Качает items параллельно, отдаёт результаты строго по порядку.
 * Окно опережения ограничено concurrency — память не растёт.
 */
export async function* orderedPool(items, concurrency, worker, signal) {
  const inflight = new Map(); // index -> Promise<{i, data|err}>
  const ready = new Map(); // index -> data, ждут своей очереди
  let next = 0;
  let emit = 0;

  const start = (i) => inflight.set(
    i,
    worker(items[i], i).then((data) => ({ i, data }), (err) => ({ i, err }))
  );

  try {
    while (emit < items.length) {
      // Окно опережения = concurrency, поэтому в памяти живёт не больше
      // concurrency сегментов (скачанных + качающихся).
      while (next < items.length && next - emit < concurrency) start(next++);

      if (ready.has(emit)) {
        const data = ready.get(emit);
        ready.delete(emit);
        yield { index: emit, data };
        emit++;
        continue;
      }

      if (signal?.aborted) throw new Cancelled();
      const r = await Promise.race(inflight.values());
      inflight.delete(r.i);
      if (r.err) throw r.err;
      ready.set(r.i, r.data);
    }
  } finally {
    ready.clear();
    for (const p of inflight.values()) p.catch(() => {});
  }
}

/* ------------------------------- Загрузка ------------------------------- */

/**
 * @typedef {{url:string, range:?object, duration:number, start:number, key:?object, seq:number}} Segment
 * @typedef {{kind:'video'|'audio', trackId:number, initSegment:?object, segments:Segment[]}} Track
 */

/**
 * Скачивает набор дорожек в один поток записи.
 * Если дорожек две — фрагменты чередуются по времени, track_ID правится на лету.
 *
 * @param {Object} p
 * @param {Track[]} p.tracks
 * @param {FileSystemWritableFileStream|{write:Function}} p.writer
 * @param {number} p.concurrency
 * @param {AbortSignal} p.signal
 * @param {(s:object)=>void} p.onProgress
 * @param {boolean} p.mux склеивать дорожки в один fMP4
 */
export async function downloadTracks({ tracks, writer, concurrency = 6, signal, onProgress, mux }) {
  const stats = {
    total: tracks.reduce((n, t) => n + t.segments.length, 0),
    done: 0,
    bytes: 0,
    startedAt: Date.now(),
    speed: 0,
  };
  let written = 0;

  const report = () => {
    const elapsed = (Date.now() - stats.startedAt) / 1000;
    stats.speed = elapsed > 0 ? stats.bytes / elapsed : 0;
    onProgress?.({ ...stats });
  };

  // 1. init-сегменты. Для CENC-дорожек читаем tenc и снимаем признаки
  //    шифрования, чтобы итоговый файл не заявлял о защите.
  const inits = [];
  for (const t of tracks) {
    if (!t.initSegment) {
      inits.push(null);
      continue;
    }
    let buf = await fetchBuffer(t.initSegment.url, { range: t.initSegment.range, signal });
    if (t.cenc) {
      t.cenc.tenc = parseTenc(buf) || t.cenc.tenc;
      buf = clearInitEncryption(buf);
    }
    inits.push(buf);
  }

  if (inits.some(Boolean)) {
    const head = mux && tracks.length === 2 && inits[0] && inits[1]
      ? buildCombinedInit(inits[0], inits[1])
      : inits.filter(Boolean)[0];
    await writer.write(head);
    written += head.length;
    stats.bytes += head.length;
    report();
  }

  // 2. Единая очередь сегментов, отсортированная по времени
  const queue = [];
  tracks.forEach((t, ti) => {
    t.segments.forEach((s, si) => queue.push({ ti, si, seg: s, start: s.start }));
  });
  if (tracks.length > 1) queue.sort((a, b) => a.start - b.start || a.ti - b.ti);

  const worker = async (item) => {
    let data = await fetchBuffer(item.seg.url, { range: item.seg.range, signal });
    if (item.seg.key) data = await decryptSegment(data, item.seg.key, item.seg.seq, signal);
    const cenc = tracks[item.ti].cenc;
    if (cenc && cenc.tenc) data = await decryptCencFragment(data, cenc.keyMap, cenc.tenc);
    return data;
  };

  for await (const { index, data } of orderedPool(queue, concurrency, worker, signal)) {
    const item = queue[index];
    let out = data;
    if (mux && tracks.length === 2) {
      out = rewriteFragment(data, tracks[item.ti].trackId, written);
    }
    await writer.write(out);
    written += out.length;
    stats.bytes += out.length;
    stats.done++;
    if (stats.done % 3 === 0 || stats.done === stats.total) report();
  }

  report();
  return stats;
}
