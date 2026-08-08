/* ClearKey — система шифрования, где лицензионный сервер отдаёт ключ открытым
   текстом любому, кто сделал документированный запрос. Защиты по спецификации
   W3C она не даёт; это ровно тот же уровень, что HLS AES-128. Здесь только
   различение систем и получение ключа — расшифровка сегментов в cenc.js. */

// Идентификаторы DRM-систем (MPEG-CENC SystemID).
export const SYSTEM_IDS = {
  '1077efec-c0b2-4d02-ace3-3c1e52e2fb4b': 'ClearKey',
  'e2719d58-a985-b3c9-781a-b030af78d30e': 'ClearKey', // старый EME
  'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'Widevine',
  '9a04f079-9840-4286-ab92-e65be0885f95': 'PlayReady',
  '94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'FairPlay',
};

const CLEARKEY_KEYFORMATS = /org\.w3\.clearkey|1077efec-c0b2-4d02-ace3-3c1e52e2fb4b|e2719d58-a985-b3c9-781a-b030af78d30e/i;

/** Имя системы по SystemID / KEYFORMAT / URL лицензии. */
export function systemName(id) {
  if (!id) return '';
  const uuid = String(id).toLowerCase().match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
  if (uuid && SYSTEM_IDS[uuid]) return SYSTEM_IDS[uuid];
  if (CLEARKEY_KEYFORMATS.test(id)) return 'ClearKey';
  if (/widevine/i.test(id)) return 'Widevine';
  if (/playready/i.test(id)) return 'PlayReady';
  if (/streamingkeydelivery|fairplay/i.test(id)) return 'FairPlay';
  return String(id);
}

/** ClearKey ли это — единственная система, которую расширение открывает само. */
export function isClearKey(id) {
  return systemName(id) === 'ClearKey';
}

/* ------------------------------ hex ↔ base64url ------------------------- */

export function hexToBytes(hex) {
  const clean = String(hex).replace(/[^0-9a-f]/gi, '');
  if (clean.length % 2) throw new Error(`нечётная длина hex: ${hex}`);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function bytesToBase64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
}

/** Нормализует KID к 32 hex-символам без дефисов. */
export function normalizeKid(kid) {
  const hex = String(kid).replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error(`KID не 16 байт: ${kid}`);
  return hex;
}

/**
 * Запрашивает ключи у ClearKey-лицензии по протоколу W3C:
 * POST {kids:[base64url(KID)…], type:"temporary"} → {keys:[{kid,k}…]}.
 *
 * @param {string} licenseUrl
 * @param {string[]} kidsHex список KID в hex
 * @param {(url:string, opts:object)=>Promise<Uint8Array>} fetchBuffer инъекция для тестов
 * @returns {Promise<Map<string,string>>} kidHex → keyHex
 */
export async function requestClearKeys(licenseUrl, kidsHex, fetchJson) {
  const kids = kidsHex.map((k) => bytesToBase64Url(hexToBytes(normalizeKid(k))));
  const body = JSON.stringify({ kids, type: 'temporary' });

  const data = await fetchJson(licenseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });

  if (!data || !Array.isArray(data.keys)) throw new Error('ClearKey-сервер вернул ответ без keys');

  const out = new Map();
  for (const entry of data.keys) {
    if (!entry || !entry.k) continue;
    const keyHex = bytesToHex(base64UrlToBytes(entry.k));
    // kid в ответе может быть, а может и нет — при одном ключе привязываем к нему
    const kidHex = entry.kid ? bytesToHex(base64UrlToBytes(entry.kid)) : (kidsHex.length === 1 ? normalizeKid(kidsHex[0]) : '');
    if (!/^[0-9a-f]{32}$/.test(keyHex)) continue;
    if (kidHex) out.set(kidHex, keyHex);
  }
  if (!out.size) throw new Error('ClearKey-сервер не отдал ни одного ключа');
  return out;
}
