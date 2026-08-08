import assert from 'node:assert';
import { parseInput, fixMojibake } from '../src/lib/kinescope.js';
import { orderedPool } from '../src/lib/engine.js';

let pass = 0;
const t = async (name, fn) => { try { await fn(); console.log(`  ok  ${name}`); pass++; } catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; } };

// Реальный лог плеера из задачи (усечён до значимых полей)
const LOG = JSON.stringify({
  clientId: '0a1f80ee-d97e-4216-b2a4-44d8ab00aca9',
  playerId: 'player_baff7142-495d-483f-8b99-6a594987befe',
  playback: { duration: 7745.152, videoQuality: 1080 },
  video: {
    duration: '7745.160',
    id: 'baff7142-495d-483f-8b99-6a594987befe',
    qualities: ['480p25', '1080p25'],
    title: 'Ð Ð°Ð·Ð±Ð¾ÑÑ ÑÐµÐ´ÑÐ¼Ð¾Ð¹ Ð½ÐµÐ´ÐµÐ»Ð¸ Ð¾Ñ ÐÐ»ÑÐ¸ | Ð ÐµÐ ÐµÐ¿ 7.0',
    type: 'vod',
  },
  page: { domain: 'kinescope.io' },
});

await t('лог плеера: берётся video.id, а не clientId', () => {
  const p = parseInput(LOG);
  assert.equal(p.source, 'json');
  assert.equal(p.id, 'baff7142-495d-483f-8b99-6a594987befe');
  assert.ok(Math.abs(p.duration - 7745.16) < 0.01, `длительность ${p.duration}`);
  assert.deepEqual(p.qualities, ['480p25', '1080p25']);
});

await t('целые кракозябры восстанавливаются полностью', () => {
  const original = 'Разборы седьмой недели | РеРеп 7.0';
  // как если бы UTF-8 прочитали как latin-1, ничего не потеряв
  const broken = [...new TextEncoder().encode(original)].map((b) => String.fromCharCode(b)).join('');
  assert.notEqual(broken, original, 'подопытная строка должна быть испорчена');
  assert.equal(fixMojibake(broken), original);
});

await t('заголовок из этого лога признан невосстановимым', () => {
  const p = parseInput(LOG);
  assert.equal(p.title, '', 'битый заголовок отбрасывается, а не подставляется в имя файла');
});

await t('fixMojibake не портит нормальный текст', () => {
  assert.equal(fixMojibake('Разборы недели'), 'Разборы недели');
  assert.equal(fixMojibake('Week 7 recap'), 'Week 7 recap');
  assert.equal(fixMojibake('Über café — naïve'), 'Über café — naïve');
});

await t('прямая ссылка на манифест распознаётся', () => {
  const p = parseInput('https://kinescope.io/baff7142/master.m3u8?expires=1&token=xyz');
  assert.equal(p.source, 'manifest');
  assert.match(p.manifestUrl, /master\.m3u8/);
});

await t('embed-ссылка и голый UUID', () => {
  assert.equal(parseInput('https://kinescope.io/embed/baff7142-495d-483f-8b99-6a594987befe').id,
    'baff7142-495d-483f-8b99-6a594987befe');
  assert.equal(parseInput('  baff7142-495d-483f-8b99-6a594987befe ').id,
    'baff7142-495d-483f-8b99-6a594987befe');
  assert.equal(parseInput('https://kinescope.io/embed/201234567').id, '201234567');
});

await t('мусор отвергается', () => {
  assert.equal(parseInput('привет'), null);
  assert.equal(parseInput(''), null);
});

/* ------------------------- порядок и параллелизм ------------------------- */

await t('orderedPool отдаёт результаты строго по порядку при разном времени ответа', async () => {
  const items = Array.from({ length: 50 }, (_, i) => i);
  const delays = items.map((i) => (i % 7) * 12); // ранние сегменты бывают медленнее поздних
  let peak = 0;
  let live = 0;

  const worker = async (item) => {
    live++;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, delays[item]));
    live--;
    return item;
  };

  const got = [];
  for await (const { index, data } of orderedPool(items, 6, worker)) {
    assert.equal(index, data);
    got.push(data);
  }

  assert.deepEqual(got, items, 'порядок записи совпадает с порядком сегментов');
  assert.ok(peak > 1 && peak <= 6, `параллелизм в пределах окна, пик = ${peak}`);
  console.log(`      пик одновременных загрузок: ${peak}`);
});

await t('orderedPool пробрасывает ошибку сегмента наружу', async () => {
  const worker = async (i) => { if (i === 3) throw new Error('HTTP 403'); return i; };
  await assert.rejects(async () => {
    for await (const _ of orderedPool([0, 1, 2, 3, 4], 3, worker)) { /* пусто */ }
  }, /403/);
});

console.log(`\n${pass} проверок пройдено`);
