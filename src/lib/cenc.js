/* Расшифровка CENC (scheme 'cenc', AES-CTR) для fragmented MP4.
   Ключ уже получен открытым текстом от ClearKey-лицензии (clearkey.js);
   здесь только применение ключа к сегментам — обхода защиты нет. */

import { parseBoxes, findBox } from './fmp4.js';
import { hexToBytes } from './clearkey.js';

function dv(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

/**
 * Ищет бокс по 4-символьному тегу сканированием буфера. Устойчиво к тому,
 * что tenc лежит внутри sample entry (stsd), где обычный обход дерева
 * боксов спотыкается о не-боксовую структуру.
 * @returns {{contentStart:number, size:number}|null}
 */
function scanBox(u8, tag) {
  const t0 = tag.charCodeAt(0), t1 = tag.charCodeAt(1), t2 = tag.charCodeAt(2), t3 = tag.charCodeAt(3);
  const d = dv(u8);
  for (let p = 4; p + 4 <= u8.length; p++) {
    if (u8[p] === t0 && u8[p + 1] === t1 && u8[p + 2] === t2 && u8[p + 3] === t3) {
      const size = d.getUint32(p - 4);
      if (size >= 8 && p - 4 + size <= u8.length) {
        return { contentStart: p + 4, size };
      }
    }
  }
  return null;
}

/**
 * Разбирает параметры шифрования из init-сегмента (tenc внутри sinf/schi).
 * @returns {{defaultKID:string, ivSize:number, scheme:string, protected:boolean}|null}
 */
export function parseTenc(initBytes) {
  const schm = scanBox(initBytes, 'schm');
  const scheme = schm
    ? String.fromCharCode(initBytes[schm.contentStart + 4], initBytes[schm.contentStart + 5],
        initBytes[schm.contentStart + 6], initBytes[schm.contentStart + 7])
    : 'cenc';

  const tenc = scanBox(initBytes, 'tenc');
  if (!tenc) return null;

  const c = tenc.contentStart;
  // version(1) flags(3) reserved(1) [default_crypt_byte_block/skip(1)] default_isProtected(1)
  const isProtected = initBytes[c + 6];
  const ivSize = initBytes[c + 7];
  const kid = Array.from(initBytes.subarray(c + 8, c + 24))
    .map((b) => b.toString(16).padStart(2, '0')).join('');

  return { defaultKID: kid, ivSize: ivSize || 8, scheme, protected: !!isProtected };
}

/** default_sample_size из tfhd (если trun не задаёт размеры сэмплов). */
function defaultSampleSize(moofBytes, traf) {
  const tfhd = findBox(parseBoxes(moofBytes, traf.contentStart, traf.contentEnd), 'tfhd');
  if (!tfhd) return 0;
  const c = tfhd.contentStart;
  const flags = dv(moofBytes).getUint32(c) & 0x00ffffff;
  let p = c + 8; // version/flags(4) + track_ID(4)
  if (flags & 0x000001) p += 8; // base_data_offset
  if (flags & 0x000002) p += 4; // sample_description_index
  if (flags & 0x000008) p += 4; // default_sample_duration
  if (flags & 0x000010) return dv(moofBytes).getUint32(p); // default_sample_size
  return 0;
}

/** Размеры сэмплов по порядку из trun. */
function sampleSizes(moofBytes, traf, fallback) {
  const trun = findBox(parseBoxes(moofBytes, traf.contentStart, traf.contentEnd), 'trun');
  if (!trun) return [];
  const c = trun.contentStart;
  const flags = dv(moofBytes).getUint32(c) & 0x00ffffff;
  const count = dv(moofBytes).getUint32(c + 4);
  let p = c + 8;
  if (flags & 0x000001) p += 4; // data_offset
  if (flags & 0x000004) p += 4; // first_sample_flags

  const perSample = (flags & 0x000100 ? 4 : 0) + (flags & 0x000200 ? 4 : 0)
    + (flags & 0x000400 ? 4 : 0) + (flags & 0x000800 ? 4 : 0);
  const sizeOffset = (flags & 0x000100 ? 4 : 0); // размер идёт после duration

  const out = [];
  for (let i = 0; i < count; i++) {
    if (flags & 0x000200) out.push(dv(moofBytes).getUint32(p + i * perSample + sizeOffset));
    else out.push(fallback);
  }
  return out;
}

/**
 * Разбирает senc: на каждый сэмпл — IV и, возможно, разбиение на
 * прозрачные/шифрованные подотрезки (subsample encryption).
 * @returns {Array<{iv:Uint8Array, subsamples:Array<{clear:number, enc:number}>}>}
 */
export function parseSenc(moofBytes, traf, ivSize) {
  const kids = parseBoxes(moofBytes, traf.contentStart, traf.contentEnd);
  let senc = findBox(kids, 'senc');
  // старые упаковщики кладут senc как uuid-бокс A2394F52…
  if (!senc) {
    senc = kids.find((b) => b.type === 'uuid'
      && bytesHex(moofBytes, b.contentStart, 16) === 'a2394f525a9b4f14a2446c427c648df4');
  }
  if (!senc) return [];

  const d = dv(moofBytes);
  let p = senc.type === 'uuid' ? senc.contentStart + 16 : senc.contentStart;
  const flags = d.getUint32(p) & 0x00ffffff;
  const useSubsamples = !!(flags & 0x000002);
  p += 4;
  const count = d.getUint32(p);
  p += 4;

  const out = [];
  for (let i = 0; i < count; i++) {
    const iv = new Uint8Array(16); // счётчик 128 бит: IV в старших байтах
    iv.set(moofBytes.subarray(p, p + ivSize));
    p += ivSize;

    const subsamples = [];
    if (useSubsamples) {
      const n = d.getUint16(p);
      p += 2;
      for (let j = 0; j < n; j++) {
        subsamples.push({ clear: d.getUint16(p), enc: d.getUint32(p + 2) });
        p += 6;
      }
    }
    out.push({ iv, subsamples });
  }
  return out;
}

function bytesHex(u8, start, len) {
  return Array.from(u8.subarray(start, start + len), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Снимает признаки шифрования с init-сегмента, не сдвигая смещения:
 *  - encv/enca/encs → оригинальный формат из frma (avc1, mp4a…);
 *  - sinf и pssh → free (плеер их пропускает).
 * Так расшифрованный файл перестаёт заявлять о защите. Все переименования
 * той же длины (4 байта), поэтому размеры родительских боксов не меняются.
 * @returns {Uint8Array} новый буфер
 */
export function clearInitEncryption(initBytes) {
  const out = initBytes.slice();

  const frma = scanBox(out, 'frma');
  const original = frma
    ? String.fromCharCode(out[frma.contentStart], out[frma.contentStart + 1],
        out[frma.contentStart + 2], out[frma.contentStart + 3])
    : 'avc1';

  const rename = (from, to) => {
    const f = TE_bytes(from);
    const t = TE_bytes(to);
    for (let p = 4; p + 4 <= out.length; p++) {
      if (out[p] === f[0] && out[p + 1] === f[1] && out[p + 2] === f[2] && out[p + 3] === f[3]) {
        // это тег бокса, если перед ним валидный размер
        const size = dv(out).getUint32(p - 4);
        if (size >= 8 && p - 4 + size <= out.length) {
          out[p] = t[0]; out[p + 1] = t[1]; out[p + 2] = t[2]; out[p + 3] = t[3];
        }
      }
    }
  };

  for (const enc of ['encv', 'enca', 'encs']) rename(enc, original);
  rename('sinf', 'free');
  rename('pssh', 'free');
  return out;
}

function TE_bytes(s) {
  return [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)];
}

/**
 * Расшифровывает один медиа-фрагмент (moof+mdat) на месте.
 * @param {Uint8Array} fragment сырые байты сегмента
 * @param {Map<string,string>} keyMap kidHex → keyHex
 * @param {{defaultKID:string, ivSize:number}} tenc
 * @param {(kid:Uint8Array)=>Promise<CryptoKey>} importKey
 * @returns {Promise<Uint8Array>} тот же буфер с расшифрованным mdat
 */
export async function decryptCencFragment(fragment, keyMap, tenc, subtle = crypto.subtle) {
  const boxes = parseBoxes(fragment);
  const moof = findBox(boxes, 'moof');
  const mdat = findBox(boxes, 'mdat');
  if (!moof || !mdat) return fragment; // нечего расшифровывать

  const keyHex = keyMap.get(tenc.defaultKID) || (keyMap.size === 1 ? [...keyMap.values()][0] : null);
  if (!keyHex) throw new Error(`нет ключа для KID ${tenc.defaultKID}`);
  const key = await subtle.importKey('raw', hexToBytes(keyHex), 'AES-CTR', false, ['decrypt']);

  const traf = findBox(parseBoxes(fragment, moof.contentStart, moof.contentEnd), 'traf');
  if (!traf) return fragment;

  const encInfo = parseSenc(fragment, traf, tenc.ivSize);
  if (!encInfo.length) return fragment; // трек не зашифрован (часто аудио)

  const sizes = sampleSizes(fragment, traf, defaultSampleSize(fragment, traf));
  let pos = mdat.contentStart;

  for (let i = 0; i < encInfo.length; i++) {
    const { iv, subsamples } = encInfo[i];
    const sampleSize = sizes[i] || 0;
    const sampleEnd = pos + sampleSize;

    // Собираем шифрованные байты сэмпла в один непрерывный поток:
    // AES-CTR в CENC идёт сквозной строкой по всем подотрезкам сэмпла.
    const ranges = [];
    if (subsamples.length) {
      let q = pos;
      for (const s of subsamples) {
        q += s.clear;
        if (s.enc) ranges.push([q, s.enc]);
        q += s.enc;
      }
    } else if (sampleSize) {
      ranges.push([pos, sampleSize]);
    }

    if (ranges.length) {
      let total = 0;
      for (const [, len] of ranges) total += len;
      const gathered = new Uint8Array(total);
      let o = 0;
      for (const [off, len] of ranges) {
        gathered.set(fragment.subarray(off, off + len), o);
        o += len;
      }
      const plain = new Uint8Array(await subtle.decrypt(
        { name: 'AES-CTR', counter: iv, length: 64 }, key, gathered
      ));
      o = 0;
      for (const [off, len] of ranges) {
        fragment.set(plain.subarray(o, o + len), off);
        o += len;
      }
    }

    pos = sampleSize ? sampleEnd : pos;
  }

  return fragment;
}
