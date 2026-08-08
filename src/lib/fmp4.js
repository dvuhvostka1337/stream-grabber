/* Работа с fragmented MP4: сборка общего moov из двух init-сегментов
   и правка track_ID / base_data_offset во фрагментах при склейке в один файл. */

const TE = new TextEncoder();

export function parseBoxes(u8, start = 0, end = u8.length) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const boxes = [];
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
    let headerSize = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      const hi = dv.getUint32(p + 8);
      const lo = dv.getUint32(p + 12);
      size = hi * 4294967296 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < headerSize || p + size > end) break;
    boxes.push({ type, start: p, size, headerSize, contentStart: p + headerSize, contentEnd: p + size });
    p += size;
  }
  return boxes;
}

export function findBox(boxes, type) {
  return boxes.find((b) => b.type === type) || null;
}

export function childrenOf(u8, box) {
  return parseBoxes(u8, box.contentStart, box.contentEnd);
}

function slice(u8, box) {
  return u8.slice(box.start, box.start + box.size);
}

function concat(chunks) {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function makeBox(type, payloadChunks) {
  let len = 0;
  for (const c of payloadChunks) len += c.length;
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, len + 8);
  head.set(TE.encode(type), 4);
  return concat([head, ...payloadChunks]);
}

function setU32(u8, offset, value) {
  new DataView(u8.buffer, u8.byteOffset, u8.byteLength).setUint32(offset, value >>> 0);
}

function getU32(u8, offset) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(offset);
}

/** Меняет track_ID в скопированном боксе trak (правит tkhd). */
function setTrakId(trak, newId) {
  const kids = parseBoxes(trak, 8, trak.length);
  const tkhd = findBox(kids, 'tkhd');
  if (!tkhd) throw new Error('в trak нет tkhd');
  const version = trak[tkhd.contentStart];
  const off = tkhd.contentStart + (version === 1 ? 4 + 8 + 8 : 4 + 4 + 4);
  setU32(trak, off, newId);
}

function setTrexId(trex, newId) {
  setU32(trex, 8 + 4, newId);
}

/**
 * Склеивает init-сегменты видео и аудио в один moov с двумя дорожками.
 * Видео получает track_ID = 1, аудио = 2.
 * @param {Uint8Array} videoInit
 * @param {Uint8Array|null} audioInit
 * @returns {Uint8Array}
 */
export function buildCombinedInit(videoInit, audioInit) {
  if (!audioInit) return videoInit;

  const vBoxes = parseBoxes(videoInit);
  const aBoxes = parseBoxes(audioInit);
  const ftyp = findBox(vBoxes, 'ftyp');
  const vMoov = findBox(vBoxes, 'moov');
  const aMoov = findBox(aBoxes, 'moov');
  if (!vMoov || !aMoov) throw new Error('init-сегмент без moov');

  const vKids = childrenOf(videoInit, vMoov);
  const aKids = childrenOf(audioInit, aMoov);

  const mvhd = slice(videoInit, findBox(vKids, 'mvhd'));
  // next_track_ID — последние 4 байта mvhd
  setU32(mvhd, mvhd.length - 4, 3);

  const vTrak = slice(videoInit, findBox(vKids, 'trak'));
  const aTrak = slice(audioInit, findBox(aKids, 'trak'));
  setTrakId(vTrak, 1);
  setTrakId(aTrak, 2);

  const trexes = [];
  for (const [src, kids, id] of [[videoInit, vKids, 1], [audioInit, aKids, 2]]) {
    const mvex = findBox(kids, 'mvex');
    if (!mvex) continue;
    for (const child of childrenOf(src, mvex)) {
      if (child.type !== 'trex') continue;
      const trex = slice(src, child);
      setTrexId(trex, id);
      trexes.push(trex);
    }
  }

  const moovParts = [mvhd, vTrak, aTrak];
  if (trexes.length) moovParts.push(makeBox('mvex', trexes));

  return concat([
    ftyp ? slice(videoInit, ftyp) : new Uint8Array(0),
    makeBox('moov', moovParts),
  ]);
}

const DROP_TOP_LEVEL = new Set(['sidx', 'ssix', 'styp', 'free', 'skip', 'prft']);

/**
 * Готовит медиа-фрагмент к записи в общий файл:
 *  - выбрасывает sidx/styp (их смещения после склейки не действительны);
 *  - проставляет нужный track_ID в tfhd;
 *  - переносит base_data_offset, если он задан явно.
 * @param {Uint8Array} seg сырые байты сегмента
 * @param {number} trackId 1 = видео, 2 = аудио
 * @param {number} fileOffset абсолютное смещение, куда результат ляжет в файле
 */
export function rewriteFragment(seg, trackId, fileOffset) {
  const boxes = parseBoxes(seg);
  if (!boxes.length) return seg;

  const parts = [];
  let outLen = 0;

  for (const box of boxes) {
    if (DROP_TOP_LEVEL.has(box.type)) continue;

    const buf = slice(seg, box);
    if (box.type === 'moof') {
      const delta = fileOffset + outLen - box.start;
      patchMoof(buf, trackId, delta);
    }
    parts.push(buf);
    outLen += buf.length;
  }

  return parts.length === 1 ? parts[0] : concat(parts);
}

function patchMoof(moof, trackId, delta) {
  for (const traf of parseBoxes(moof, 8, moof.length)) {
    if (traf.type !== 'traf') continue;
    for (const tfhd of parseBoxes(moof, traf.contentStart, traf.contentEnd)) {
      if (tfhd.type !== 'tfhd') continue;
      const c = tfhd.contentStart;
      const flags = getU32(moof, c) & 0x00ffffff;
      setU32(moof, c + 4, trackId);
      if (flags & 0x000001) {
        // base_data_offset (64 бита) — сдвигаем на дельту переноса
        const dv = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
        const base = dv.getUint32(c + 8) * 4294967296 + dv.getUint32(c + 12);
        const next = base + delta;
        dv.setUint32(c + 8, Math.floor(next / 4294967296));
        dv.setUint32(c + 12, next >>> 0);
      }
    }
  }
}

/** Есть ли в буфере признаки fMP4 (ftyp/moov/moof/styp). */
export function looksLikeMp4(u8) {
  const boxes = parseBoxes(u8, 0, Math.min(u8.length, 4096));
  return boxes.some((b) => ['ftyp', 'moov', 'moof', 'styp'].includes(b.type));
}
