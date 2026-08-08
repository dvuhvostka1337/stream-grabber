import assert from 'node:assert';
import { webcrypto } from 'node:crypto';
import { parseTenc, parseSenc, decryptCencFragment } from '../src/lib/cenc.js';
import { parseBoxes, findBox } from '../src/lib/fmp4.js';
import {
  systemName, isClearKey, requestClearKeys,
  hexToBytes, bytesToHex, bytesToBase64Url, base64UrlToBytes, normalizeKid,
} from '../src/lib/clearkey.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

let pass = 0;
const t = async (name, fn) => { try { await fn(); console.log(`  ok  ${name}`); pass++; } catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; } };

const TE = new TextEncoder();
function box(type, ...parts) {
  const body = [];
  for (const p of parts) body.push(...(p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(TE.encode(type), 4);
  out.set(body, 8);
  return out;
}
const u32 = (v) => { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0); return a; };
const u16 = (v) => { const a = new Uint8Array(2); new DataView(a.buffer).setUint16(0, v & 0xffff); return a; };
function cat(...arrs) {
  let n = 0; for (const a of arrs) n += a.length;
  const out = new Uint8Array(n); let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

/* ------------------------- система защиты по ID -------------------------- */

await t('система защиты определяется по SystemID', () => {
  assert.equal(systemName('urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed'), 'Widevine');
  assert.equal(systemName('urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b'), 'ClearKey');
  assert.equal(systemName('org.w3.clearkey'), 'ClearKey');
  assert.equal(systemName('urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95'), 'PlayReady');
  assert.equal(isClearKey('urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b'), true);
  assert.equal(isClearKey('urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed'), false);
});

await t('это видео из задачи — Widevine, а не ClearKey', () => {
  // ровно тот UUID, что показал загрузчик
  assert.equal(systemName('urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed'), 'Widevine');
  assert.equal(isClearKey('urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed'), false);
});

/* ---------------------------- hex/base64url ------------------------------ */

await t('конверсии hex ↔ base64url обратимы', () => {
  const hex = '0123456789abcdeffedcba9876543210';
  assert.equal(bytesToHex(base64UrlToBytes(bytesToBase64Url(hexToBytes(hex)))), hex);
  assert.equal(normalizeKid('01234567-89AB-CDEF-FEDC-BA9876543210'), hex);
});

/* --------------------- запрос ключа у ClearKey-сервера ------------------- */

await t('requestClearKeys шлёт правильный запрос и разбирает ответ', async () => {
  const kidHex = '0123456789abcdeffedcba9876543210';
  const keyHex = 'ffeeddccbbaa99887766554433221100';
  let captured = null;

  const keys = await requestClearKeys('https://cdn/acquire/clearkey?token=x', [kidHex], async (url, opts) => {
    captured = { url, body: JSON.parse(opts.body) };
    return {
      keys: [{
        kty: 'oct',
        kid: bytesToBase64Url(hexToBytes(kidHex)),
        k: bytesToBase64Url(hexToBytes(keyHex)),
      }],
    };
  });

  assert.equal(captured.body.type, 'temporary');
  assert.equal(captured.body.kids[0], bytesToBase64Url(hexToBytes(kidHex)));
  assert.equal(keys.get(kidHex), keyHex);
});

await t('пустой ответ сервера — ошибка, а не тихий успех', async () => {
  await assert.rejects(
    () => requestClearKeys('https://cdn/acquire/clearkey', ['0123456789abcdeffedcba9876543210'], async () => ({ keys: [] })),
    /ни одного ключа/
  );
});

/* ------------------------ разбор tenc из init ---------------------------- */

const KID = '0123456789abcdeffedcba9876543210';
const KEY = '00112233445566778899aabbccddeeff';

function buildInit() {
  // tenc спрятан внутри sample entry (encv → sinf → schi), как в реальном fMP4
  const schm = box('schm', u32(0), TE.encode('cenc'), u32(0x00010000));
  const tenc = box('tenc', [0, 0, 0, 0, 0, 1, 1, 8], hexToBytes(KID)); // isProtected=1, ivSize=8
  const schi = box('schi', tenc);
  const frma = box('frma', TE.encode('avc1'));
  const sinf = box('sinf', frma, schm, schi);
  // имитируем encv как «сырой» контейнер с sinf внутри (детали sample entry не важны для scanBox)
  const encv = box('encv', new Uint8Array(78), sinf);
  const stsd = box('stsd', u32(0), u32(1), encv);
  const stbl = box('stbl', stsd);
  const minf = box('minf', stbl);
  const mdia = box('mdia', minf);
  const trak = box('trak', mdia);
  const moov = box('moov', trak);
  return cat(box('ftyp', TE.encode('iso6'), u32(0)), moov);
}

await t('parseTenc достаёт KID, размер IV и схему', () => {
  const tenc = parseTenc(buildInit());
  assert.equal(tenc.defaultKID, KID);
  assert.equal(tenc.ivSize, 8);
  assert.equal(tenc.scheme, 'cenc');
  assert.equal(tenc.protected, true);
});

/* --------------- полный roundtrip расшифровки фрагмента ------------------ */

// Строит counter (IV в старших 8 байтах), как в CENC для 8-байтного IV
function counterFor(iv8) {
  const c = new Uint8Array(16);
  c.set(iv8);
  return c;
}

async function aesCtrEncrypt(keyHex, iv8, plain) {
  const key = await webcrypto.subtle.importKey('raw', hexToBytes(keyHex), 'AES-CTR', false, ['encrypt']);
  const out = await webcrypto.subtle.encrypt(
    { name: 'AES-CTR', counter: counterFor(iv8), length: 64 }, key, plain
  );
  return new Uint8Array(out);
}

function buildTraf({ ivs, subsamplesPerSample, sizes }) {
  const tfhd = box('tfhd', u32(0x000000), u32(1)); // без флагов размеров
  // trun с флагом sample_size (0x000200)
  const trunSamples = [];
  for (const s of sizes) trunSamples.push(...u32(s));
  const trun = box('trun', u32(0x000200), u32(sizes.length), Uint8Array.from(trunSamples));

  // senc: flags 0x02 если есть subsamples
  const useSub = subsamplesPerSample.some((s) => s.length);
  const parts = [u32(useSub ? 0x000002 : 0), u32(ivs.length)];
  for (let i = 0; i < ivs.length; i++) {
    parts.push(ivs[i]); // 8-байтный IV
    if (useSub) {
      const subs = subsamplesPerSample[i];
      parts.push(u16(subs.length));
      for (const s of subs) parts.push(cat(u16(s.clear), u32(s.enc)));
    }
  }
  const senc = box('senc', ...parts);
  return box('traf', tfhd, trun, senc);
}

await t('roundtrip: полностью зашифрованные сэмплы (без subsample)', async () => {
  const iv1 = Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0]);
  const iv2 = Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0]);
  const plain1 = Uint8Array.from({ length: 48 }, (_, i) => i);
  const plain2 = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);

  const enc1 = await aesCtrEncrypt(KEY, iv1, plain1);
  const enc2 = await aesCtrEncrypt(KEY, iv2, plain2);

  const traf = buildTraf({ ivs: [iv1, iv2], subsamplesPerSample: [[], []], sizes: [48, 32] });
  const moof = box('moof', box('mfhd', u32(1)), traf);
  const mdat = box('mdat', cat(enc1, enc2));
  const fragment = cat(moof, mdat);

  const out = await decryptCencFragment(fragment, new Map([[KID, KEY]]), { defaultKID: KID, ivSize: 8 }, webcrypto.subtle);

  const mdatOut = findBox(parseBoxes(out), 'mdat');
  const body = out.subarray(mdatOut.contentStart, mdatOut.contentEnd);
  assert.deepEqual([...body.subarray(0, 48)], [...plain1]);
  assert.deepEqual([...body.subarray(48, 80)], [...plain2]);
});

await t('roundtrip: subsample — прозрачный заголовок + шифрованный хвост', async () => {
  // сэмпл: 5 байт clear (как NAL-заголовок) + 40 байт encrypted, сквозной AES-CTR
  const iv = Uint8Array.from([7, 0, 0, 0, 0, 0, 0, 0]);
  const clearHead = Uint8Array.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
  const secret = Uint8Array.from({ length: 40 }, (_, i) => i * 3 & 0xff);
  const encTail = await aesCtrEncrypt(KEY, iv, secret);

  const sampleSize = clearHead.length + secret.length;
  const traf = buildTraf({
    ivs: [iv],
    subsamplesPerSample: [[{ clear: 5, enc: 40 }]],
    sizes: [sampleSize],
  });
  const moof = box('moof', box('mfhd', u32(1)), traf);
  const mdat = box('mdat', cat(clearHead, encTail));
  const fragment = cat(moof, mdat);

  const info = parseSenc(fragment, findBox(parseBoxes(fragment, 8, moof.length), 'traf'), 8);
  assert.equal(info.length, 1);
  assert.deepEqual(info[0].subsamples, [{ clear: 5, enc: 40 }]);

  const out = await decryptCencFragment(fragment, new Map([[KID, KEY]]), { defaultKID: KID, ivSize: 8 }, webcrypto.subtle);
  const mdatOut = findBox(parseBoxes(out), 'mdat');
  const body = out.subarray(mdatOut.contentStart, mdatOut.contentEnd);

  assert.deepEqual([...body.subarray(0, 5)], [...clearHead], 'прозрачный заголовок не тронут');
  assert.deepEqual([...body.subarray(5, 45)], [...secret], 'хвост расшифрован верно');
});

await t('нет ключа для KID (при нескольких ключах) — явная ошибка', async () => {
  const iv = Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0]);
  const traf = buildTraf({ ivs: [iv], subsamplesPerSample: [[]], sizes: [16] });
  const fragment = cat(box('moof', box('mfhd', u32(1)), traf), box('mdat', new Uint8Array(16)));
  // два чужих ключа — фолбэк «единственный ключ» не применяется
  const wrongKeys = new Map([
    ['ffffffffffffffffffffffffffffffff', KEY],
    ['eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee00', KEY],
  ]);
  await assert.rejects(
    () => decryptCencFragment(fragment, wrongKeys, { defaultKID: KID, ivSize: 8 }, webcrypto.subtle),
    /нет ключа/
  );
});

await t('единственный ключ применяется даже без совпадения KID', async () => {
  const iv = Uint8Array.from([9, 0, 0, 0, 0, 0, 0, 0]);
  const plain = Uint8Array.from({ length: 16 }, (_, i) => i);
  const enc = await aesCtrEncrypt(KEY, iv, plain);
  const traf = buildTraf({ ivs: [iv], subsamplesPerSample: [[]], sizes: [16] });
  const fragment = cat(box('moof', box('mfhd', u32(1)), traf), box('mdat', enc));
  // KID в tenc не совпадает с ключом, но ключ один — ClearKey часто так и отвечает
  const out = await decryptCencFragment(fragment, new Map([['abcabcabcabcabcabcabcabcabcabcab', KEY]]), { defaultKID: KID, ivSize: 8 }, webcrypto.subtle);
  const body = out.subarray(findBox(parseBoxes(out), 'mdat').contentStart);
  assert.deepEqual([...body.subarray(0, 16)], [...plain]);
});

console.log(`\n${pass} проверок пройдено`);
