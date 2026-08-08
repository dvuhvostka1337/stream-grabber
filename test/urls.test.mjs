import assert from 'node:assert';
import {
  classifyUrl, isManifestUrl, sourceScore,
  deriveMpdFromHls, deriveHlsFromMpd,
  getCourseVideoHash, kinescopeVideoId, playerIdentity,
} from '../src/lib/urls.js';

let pass = 0;
const t = (name, fn) => { try { fn(); console.log(`  ok  ${name}`); pass++; } catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; } };

const SIGNED = 'https://kinescope.io/56597f60-d357-4ea5-8e05-d7ff71583d1b/master.m3u8?expires=1786286641&sign=ce363e6066525d4d';

/* ------------------------------ классификация ---------------------------- */

t('мастер и медиа различаются, HLS и DASH тоже', () => {
  assert.deepEqual(classifyUrl(SIGNED), { kind: 'hls', role: 'master' });
  assert.deepEqual(classifyUrl('https://kinescope.io/v/master.mpd?token=x'), { kind: 'dash', role: 'master' });
  assert.deepEqual(classifyUrl('https://cdn.example/v/media.m3u8'), { kind: 'hls', role: 'media' });
  assert.deepEqual(classifyUrl('https://cdn.example/v/1080p25/playlist.m3u8'), { kind: 'hls', role: 'media' });
});

t('не-манифесты отсеиваются', () => {
  assert.equal(classifyUrl('https://kinescope.io/embed/abc'), null);
  assert.equal(classifyUrl('https://kinescope.io/v/seg-1.m4s'), null);
  assert.equal(isManifestUrl('https://example.com/'), false);
  assert.equal(classifyUrl('не ссылка'), null);
});

t('мастер весит больше медиа, DASH больше HLS', () => {
  assert.ok(sourceScore('https://k.io/v/master.mpd') > sourceScore(SIGNED));
  assert.ok(sourceScore(SIGNED) > sourceScore('https://k.io/v/media.m3u8'));
  assert.equal(sourceScore('https://k.io/embed/x'), 0);
});

/* --------------------------- перевод HLS ↔ DASH -------------------------- */

t('master.mpd выводится из master.m3u8 с тем же токеном', () => {
  const mpd = deriveMpdFromHls(SIGNED);
  assert.equal(mpd, 'https://kinescope.io/56597f60-d357-4ea5-8e05-d7ff71583d1b/master.mpd?expires=1786286641&sign=ce363e6066525d4d');
  assert.equal(new URL(mpd).search, new URL(SIGNED).search, 'подпись должна уцелеть');
  assert.equal(deriveHlsFromMpd(mpd), SIGNED, 'обратное преобразование возвращает исходник');
});

t('вывод не срабатывает на медиа-плейлисте', () => {
  assert.equal(deriveMpdFromHls('https://k.io/v/media.m3u8?token=x'), '');
  assert.equal(deriveMpdFromHls('https://k.io/embed/x'), '');
});

/* -------------------------------- GetCourse ------------------------------ */

t('хеш видео берётся из пути /api/playlist/', () => {
  assert.equal(
    getCourseVideoHash('https://p.gceuproxy.com/api/playlist/master/a1b2c3d4e5f60718/'),
    'a1b2c3d4e5f60718'
  );
  assert.deepEqual(
    classifyUrl('https://p.gceuproxy.com/api/playlist/master/a1b2c3d4e5f60718/'),
    { kind: 'hls', role: 'master' }
  );
});

t('хеш видео достаётся из base64 в ?json= у /sign-player', () => {
  const json = Buffer.from(JSON.stringify({ video_hash: 'DEADBEEF0123456789', user: 42 }))
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const url = `https://p.gceuproxy.com/sign-player?json=${json}`;
  assert.equal(getCourseVideoHash(url), 'deadbeef0123456789');
  assert.equal(playerIdentity(url), 'getcourse:deadbeef0123456789');
});

t('битый base64 не роняет разбор', () => {
  assert.equal(getCourseVideoHash('https://p.gceuproxy.com/sign-player?json=%%%'), '');
  assert.equal(getCourseVideoHash('https://p.gceuproxy.com/sign-player'), '');
});

/* -------------------------------- личность ------------------------------- */

t('находки из разных источников схлопываются в одну личность', () => {
  const fromNetwork = playerIdentity(SIGNED);
  const fromEmbed = playerIdentity('https://kinescope.io/embed/56597f60-d357-4ea5-8e05-d7ff71583d1b');
  const fromMpd = playerIdentity(deriveMpdFromHls(SIGNED));
  assert.equal(fromNetwork, 'kinescope:56597f60-d357-4ea5-8e05-d7ff71583d1b');
  assert.equal(fromEmbed, fromNetwork);
  assert.equal(fromMpd, fromNetwork);
});

t('id видео вытаскивается из любого URL', () => {
  assert.equal(kinescopeVideoId(SIGNED), '56597f60-d357-4ea5-8e05-d7ff71583d1b');
  assert.equal(kinescopeVideoId('https://kinescope.io/embed/nope'), '');
});

console.log(`\n${pass} проверок пройдено`);
