import assert from 'node:assert';
import { DOMParser } from 'linkedom';
globalThis.DOMParser = DOMParser; // в браузере есть штатно, в Node — шим
import { parseMaster, parseMedia } from '../src/lib/m3u8.js';
import { parseBoxes, findBox, buildCombinedInit, rewriteFragment } from '../src/lib/fmp4.js';
import { parseMPD } from '../src/lib/mpd.js';

let pass = 0;
const t = (name, fn) => { try { fn(); console.log(`  ok  ${name}`); pass++; } catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; } };

/* ------------------------------- m3u8 ---------------------------------- */

const MASTER = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Russian",LANGUAGE="ru",DEFAULT=YES,CHANNELS="2",URI="audio/ru/playlist.m3u8?token=abc"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,FRAME-RATE=25.000,CODECS="avc1.4D401F,mp4a.40.2",AUDIO="aac"
480p25/playlist.m3u8?token=abc
#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080,FRAME-RATE=25.000,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac"
1080p25/playlist.m3u8?token=abc
`;

t('master: варианты отсортированы по высоте', () => {
  const m = parseMaster(MASTER, 'https://kinescope.io/baff/master.m3u8');
  assert.equal(m.variants.length, 2);
  assert.equal(m.variants[0].height, 1080);
  assert.equal(m.variants[0].frameRate, 25);
  assert.equal(m.variants[0].url, 'https://kinescope.io/baff/1080p25/playlist.m3u8?token=abc');
  assert.equal(m.audio.length, 1);
  assert.equal(m.audio[0].language, 'ru');
  assert.equal(m.audio[0].url, 'https://kinescope.io/baff/audio/ru/playlist.m3u8?token=abc');
  assert.equal(m.drm, null);
});

t('master: Widevine session-key ловится как DRM', () => {
  const m = parseMaster(
    '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",URI="data:;base64,AA"\n' + MASTER,
    'https://x/master.m3u8'
  );
  assert.match(m.drm, /urn:uuid/);
});

const MEDIA = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.000,
seg-0.m4s
#EXTINF:6.000,
seg-1.m4s
#EXTINF:3.520,
seg-2.m4s
#EXT-X-ENDLIST
`;

t('media: init-сегмент, длительности и накопленное время', () => {
  const m = parseMedia(MEDIA, 'https://cdn.kinescopecdn.net/v/1080p25/playlist.m3u8');
  assert.equal(m.initSegment.url, 'https://cdn.kinescopecdn.net/v/1080p25/init.mp4');
  assert.equal(m.segments.length, 3);
  assert.equal(m.segments[2].start, 12);
  assert.ok(Math.abs(m.duration - 15.52) < 1e-9);
  assert.equal(m.encrypted, false);
  assert.equal(m.drm, null);
});

t('media: AES-128 — не DRM, ключ привязан к сегментам', () => {
  const m = parseMedia(
    MEDIA.replace('#EXT-X-MAP', '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0123456789abcdef0123456789abcdef\n#EXT-X-MAP'),
    'https://cdn/v/playlist.m3u8'
  );
  assert.equal(m.drm, null, 'AES-128 не должен считаться DRM');
  assert.equal(m.encrypted, true);
  assert.equal(m.segments[0].key.url, 'https://cdn/v/key.bin');
  assert.equal(m.segments[0].key.method, 'AES-128');
});

t('media: byte-range сегменты считают смещения подряд', () => {
  const m = parseMedia(
    '#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000@0\nall.ts\n#EXTINF:4,\n#EXT-X-BYTERANGE:2000\nall.ts\n',
    'https://cdn/x/p.m3u8'
  );
  assert.deepEqual(m.segments[0].range, { offset: 0, length: 1000 });
  assert.deepEqual(m.segments[1].range, { offset: 1000, length: 2000 });
});

/* -------------------------------- MPD ----------------------------------- */

const MPD = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT2H9M5.1S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v1080" bandwidth="5200000" width="1920" height="1080" codecs="avc1.640028">
        <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number%05d$.m4s" startNumber="1" duration="6000"/>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="ru">
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2">
        <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number$.m4s" startNumber="1" duration="6000"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

t('mpd: дорожки, шаблоны с паддингом, число сегментов', () => {
  const p = parseMPD(MPD, 'https://kinescope.io/baff/master.mpd');
  assert.equal(p.tracks.length, 2);
  const v = p.tracks.find((x) => x.kind === 'video');
  const a = p.tracks.find((x) => x.kind === 'audio');
  assert.equal(v.height, 1080);
  assert.equal(v.initSegment.url, 'https://kinescope.io/baff/v1080/init.mp4');
  assert.equal(v.segments[0].url, 'https://kinescope.io/baff/v1080/seg-00001.m4s');
  assert.equal(a.segments[0].url, 'https://kinescope.io/baff/a128/seg-1.m4s');
  assert.equal(Math.round(p.duration), 7745);
  assert.equal(v.segments.length, Math.ceil(7745.1 / 6));
  assert.equal(p.drm, null);
});

t('mpd: ContentProtection с urn:uuid => DRM', () => {
  const p = parseMPD(MPD.replace('<Representation id="v1080"',
    '<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/><Representation id="v1080"'),
    'https://x/master.mpd');
  assert.equal(p.drm, 'Widevine');
  assert.equal(p.clearkey, null);
});

/* -------------------------------- fMP4 ---------------------------------- */

const TE = new TextEncoder();
function box(type, ...payload) {
  const body = payload.flatMap((p) => (p instanceof Uint8Array ? [...p] : [...p]));
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(TE.encode(type), 4);
  out.set(body, 8);
  return out;
}
const zeros = (n) => new Uint8Array(n);
function u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v); return a; }

function makeInit(trackId, timescale) {
  const mvhd = box('mvhd', zeros(96), u32(trackId + 1)); // ...next_track_ID в хвосте
  const tkhd = box('tkhd', zeros(4), zeros(8), u32(trackId), zeros(68));
  const trak = box('trak', tkhd, box('mdia', box('mdhd', zeros(4), zeros(8), u32(timescale), zeros(8))));
  const trex = box('trex', zeros(4), u32(trackId), zeros(16));
  const moov = box('moov', mvhd, trak, box('mvex', trex));
  return new Uint8Array([...box('ftyp', TE.encode('iso6'), zeros(4), TE.encode('iso6dash')), ...moov]);
}

t('fmp4: buildCombinedInit кладёт две дорожки с id 1 и 2', () => {
  const out = buildCombinedInit(makeInit(1, 90000), makeInit(1, 48000));
  const top = parseBoxes(out);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov']);

  const moov = findBox(top, 'moov');
  const kids = parseBoxes(out, moov.contentStart, moov.contentEnd);
  assert.deepEqual(kids.map((b) => b.type), ['mvhd', 'trak', 'trak', 'mvex']);

  const ids = kids.filter((b) => b.type === 'trak').map((trak) => {
    const tkhd = parseBoxes(out, trak.contentStart, trak.contentEnd).find((b) => b.type === 'tkhd');
    return new DataView(out.buffer).getUint32(tkhd.contentStart + 12);
  });
  assert.deepEqual(ids, [1, 2], 'track_ID видео=1, аудио=2');

  const mvex = findBox(kids, 'mvex');
  const trexIds = parseBoxes(out, mvex.contentStart, mvex.contentEnd)
    .map((b) => new DataView(out.buffer).getUint32(b.contentStart + 4));
  assert.deepEqual(trexIds, [1, 2], 'trex.track_ID тоже переписан');

  const mvhd = findBox(kids, 'mvhd');
  assert.equal(new DataView(out.buffer).getUint32(mvhd.contentEnd - 4), 3, 'next_track_ID = 3');
});

t('fmp4: buildCombinedInit без аудио возвращает исходник', () => {
  const v = makeInit(1, 90000);
  assert.equal(buildCombinedInit(v, null), v);
});

function makeFragment({ withBaseOffset = false } = {}) {
  const flags = withBaseOffset ? 0x000001 : 0x020000;
  const tfhdBody = withBaseOffset
    ? [...u32(flags), ...u32(7), ...u32(0), ...u32(400)] // base_data_offset = 400
    : [...u32(flags), ...u32(7)];
  const moof = box('moof', box('mfhd', zeros(8)), box('traf', box('tfhd', new Uint8Array(tfhdBody)), box('trun', zeros(12))));
  const mdat = box('mdat', new Uint8Array(64).fill(0xaa));
  return new Uint8Array([
    ...box('styp', TE.encode('msdh'), zeros(4), TE.encode('msdhmsix')),
    ...box('sidx', zeros(40)),
    ...moof, ...mdat,
  ]);
}

t('fmp4: rewriteFragment выкидывает styp/sidx и ставит track_ID', () => {
  const frag = makeFragment();
  const out = rewriteFragment(frag, 2, 5000);
  const top = parseBoxes(out);
  assert.deepEqual(top.map((b) => b.type), ['moof', 'mdat'], 'styp и sidx удалены');

  const moof = top[0];
  const traf = parseBoxes(out, moof.contentStart, moof.contentEnd).find((b) => b.type === 'traf');
  const tfhd = parseBoxes(out, traf.contentStart, traf.contentEnd).find((b) => b.type === 'tfhd');
  assert.equal(new DataView(out.buffer).getUint32(tfhd.contentStart + 4), 2);

  const mdat = top[1];
  assert.equal(mdat.contentEnd - mdat.contentStart, 64, 'полезная нагрузка mdat цела');
  assert.ok(out.slice(mdat.contentStart, mdat.contentEnd).every((b) => b === 0xaa), 'байты mdat не тронуты');
});

t('fmp4: base_data_offset сдвигается на дельту переноса', () => {
  const frag = makeFragment({ withBaseOffset: true });
  const origMoofStart = parseBoxes(frag).find((b) => b.type === 'moof').start;
  const fileOffset = 100000;
  const out = rewriteFragment(frag, 1, fileOffset);

  const moof = parseBoxes(out)[0];
  const traf = parseBoxes(out, moof.contentStart, moof.contentEnd).find((b) => b.type === 'traf');
  const tfhd = parseBoxes(out, traf.contentStart, traf.contentEnd).find((b) => b.type === 'tfhd');
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const base = dv.getUint32(tfhd.contentStart + 8) * 2 ** 32 + dv.getUint32(tfhd.contentStart + 12);
  assert.equal(base, 400 + (fileOffset + 0 - origMoofStart),
    'новый base = старый + (позиция в файле − позиция в сегменте)');
  // Расстояние moof→mdat не изменилось, значит trun.data_offset остаётся верным
  assert.equal(parseBoxes(out).map((b) => b.type).join(), 'moof,mdat');
});

t('fmp4: одиночная дорожка проходит без изменения размера moof', () => {
  const frag = makeFragment();
  const before = parseBoxes(frag).find((b) => b.type === 'moof').size;
  const after = parseBoxes(rewriteFragment(frag, 1, 0)).find((b) => b.type === 'moof').size;
  assert.equal(before, after, 'moof не меняет размер — trun.data_offset остаётся валидным');
});

console.log(`\n${pass} проверок пройдено`);
