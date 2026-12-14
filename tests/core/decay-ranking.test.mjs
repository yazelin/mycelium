import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { recencyDecay, scoreFact, scoreEpisode } from '../../core/query.mjs';
import { openStore } from '../../core/store.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const now = '2026-12-14T00:00:00Z';
const nowMs = Date.parse(now);
const recent = '2026-12-14';
const old = '2001-01-01';
const ranking = { decayHalfLifeDays: 30, now };
const ids = (rows) => rows.map((row) => row.id);

function fixture(t, chapters) {
  const root = mkTmp('decay-ranking-');
  const store = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false });
  t.after(() => store.close());
  const space = 's';
  store.createSpace(chapters ? { id: space, name: '故事', kind: 'story', timeAxis: 'chapter', chapters }
    : { id: space, name: '社群', kind: 'social', timeAxis: 'date' });
  const person = store.upsertEntity(space, { type: 'person', name: '甲甲' }).entityId;
  const fact = (predicate, objectText, validFrom, opts) => store.remember(space, {
    subjectId: person, predicate, objectText, validFrom, audience: 'public', ...opts,
  }).factId;
  const episode = (body, at, opts) => store.logEpisode(space, {
    body, at, source: '測試', entityIds: [person], audience: 'public', ...opts,
  });
  const recall = (opts) => store.recall(space, { names: ['甲甲'], audiences: ['public'], ...opts });
  return { store, space, fact, episode, recall };
}

test('時間衰減的半衰期、下限與參數驗證', () => {
  for (const age of [-1, 0, NaN, Infinity, '30']) assert.equal(recencyDecay(age), 1);
  const floor = 0.25;
  assert.equal(recencyDecay(10, { halfLifeDays: 10, floor }), floor + 0.5 * (1 - floor));
  assert.ok(recencyDecay(36500) >= 0.2 && recencyDecay(36500) > 0);
  assert.equal(recencyDecay(30, { floor: 0 }), 0.5);
  assert.equal(recencyDecay(30, { floor: 1 }), 1);
  for (const halfLifeDays of [0, -1, Infinity, NaN, '30', null]) {
    assert.throws(() => recencyDecay(0, { halfLifeDays }), { message: 'halfLifeDays 要是正數' });
  }
  for (const floor of [-0.1, 1.1, Infinity, NaN, '0.2', null]) {
    assert.throws(() => recencyDecay(0, { floor }), { message: 'floor 要在 0 到 1 之間' });
  }
});

test('事實與紀錄分數納入日期、HLC、重要性與文字提及', () => {
  const hlc = `${Date.parse('2026-11-14')}-0000-test`;
  const opts = { nowMs };
  for (const [score, field] of [[scoreFact, 'valid_from'], [scoreEpisode, 'at']]) {
    const fresh = { [field]: nowMs, hlc };
    const ancient = { [field]: old };
    assert.equal(score(fresh, opts), 1);
    assert.ok(score(fresh, opts) > score(ancient, opts));
    assert.ok(score(ancient, { ...opts, mentioned: true }) > score(fresh, opts));
    assert.equal(score({ [field]: 't1' }, opts), 1);
    assert.equal(score({ [field]: 't1', hlc }, opts), recencyDecay(30));
    assert.equal(score({ [field]: '2026-11-14 00:00:00Z' }, opts), recencyDecay(30));
    assert.equal(score({ [field]: '2026-12-15' }, opts), 1);
    assert.equal(score(ancient, { ...opts, nowMs: NaN }), 1);
    assert.equal(score(fresh, { ...opts, baseImportance: 0, mentioned: true }), 2);
  }
  const fact = { valid_from: recent, predicate: '身分' };
  for (const canon of ['decided', 'source']) assert.equal(scoreFact({ ...fact, canon }, opts), 1.4);
  for (const importantPredicates of [['身分'], new Set(['身分'])]) {
    assert.equal(scoreFact(fact, { ...opts, importantPredicates }), 1.5);
    assert.equal(scoreFact({ ...fact, canon: 'decided' }, { ...opts, importantPredicates, baseImportance: 3 }), 3);
  }
  assert.equal(scoreEpisode({ at: recent }, { ...opts, important: true }), 1.5);
  assert.equal(scoreEpisode({ at: recent }, { ...opts, important: true, baseImportance: 3 }), 3);
});

test('recall 保留原始順序，啟用排序時優先呈現高分事實並保留舊資料', (t) => {
  const { store, fact, episode, recall } = fixture(t);
  const ancient = fact('收藏', '舊地圖', old);
  const fresh = fact('練習', '長笛', recent);
  const freshTie = fact('練習', '短笛', recent);
  const important = fact('身分', '守門員', recent);
  const mentioned = fact('轉交', '羊皮筆記', old);
  const oldEpisode = episode('整理書架', old);
  const newEpisode = episode('清點紙張', recent);
  const opts = { text: '羊皮筆記', importantPredicates: ['身分'] };
  const snapshot = () => store.db.prepare('SELECT * FROM facts ORDER BY id').all();
  const before = snapshot();
  const originalOps = store.oplog.readAll();
  const original = recall({ text: opts.text });
  const legacyFacts = [ancient, fresh, freshTie, important, mentioned];
  const legacyLines = [
    '【甲甲】', '- 收藏：舊地圖（自 2001-01-01）', '- 練習：長笛（自 2026-12-14）',
    '- 練習：短笛（自 2026-12-14）', '- 身分：守門員（自 2026-12-14）', '- 轉交：羊皮筆記（自 2001-01-01）',
    '【相關紀錄】', '- 2026-12-14：清點紙張', '- 2001-01-01：整理書架',
  ];
  assert.deepEqual(ids(original.facts), legacyFacts);
  assert.deepEqual(ids(original.episodes), [newEpisode, oldEpisode]);
  assert.equal(original.text, legacyLines.join('\n'));
  assert.deepEqual(recall({ ...opts, decayHalfLifeDays: null, decayFloor: -1, now: 't1' }), original);

  const ranked = recall({ ...opts, ...ranking, maxChars: 5000 });
  const rankedLines = [0, 5, 4, 2, 3, 1, 6, 7, 8].map((i) => legacyLines[i]);
  assert.deepEqual(ids(ranked.facts), [mentioned, important, fresh, freshTie, ancient]);
  assert.equal(ranked.text, rankedLines.join('\n'));
  const prefix = rankedLines.slice(0, 3).join('\n');
  const short = recall({ ...opts, ...ranking, maxChars: prefix.length });
  assert.equal(short.text, prefix);
  assert.match(recall({ ...opts, maxChars: prefix.length }).text, /舊地圖/);
  assert.deepEqual(short.facts, ranked.facts);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(store.oplog.readAll(), originalOps);
});

test('recall 擴大全文候選池，前五筆與摘要按分數排序', (t) => {
  const { episode, recall } = fixture(t);
  const opts = { text: '船鐘響', at: recent };
  const recentHit = episode('船鐘響後清點工具並整理倉庫', recent);
  const oldHits = Array.from({ length: 6 }, (_, i) => episode('船鐘響', `2001-01-0${i + 1}`));
  const futureHit = episode('船鐘響', '2026-12-15');
  assert.ok(!ids(recall(opts).episodes).includes(recentHit));
  const ranked = recall({ ...opts, ...ranking });
  assert.deepEqual(ids(ranked.episodes), [recentHit, ...oldHits.slice(2).reverse()]);
  assert.ok(!ids(ranked.episodes).includes(futureHit));

  const recentUnmentioned = episode('核對清單', recent);
  const olderMentioned = episode('燈 塔 亮 起', old);
  const relatedOpts = { ...ranking, at: recent, text: '燈塔亮起' };
  const related = recall(relatedOpts);
  assert.deepEqual(ids(related.episodes).slice(0, 2), [olderMentioned, recentUnmentioned]);
  const prefix = '【甲甲】\n【相關紀錄】\n- 2001-01-01：燈 塔 亮 起';
  assert.equal(recall({ ...relatedOpts, maxChars: prefix.length }).text, prefix);
});

test('recall 排序前照常篩選 no_proactive 與可見範圍', (t) => {
  const { store, space, fact, episode, recall } = fixture(t);
  const markedFact = fact('提到', '銅製門牌', recent);
  const markedEpisode = episode('銅製門牌', recent);
  const standaloneMarked = episode('銅 製 門 牌', recent, { entityIds: null });
  const privateFact = fact('提到', '私藏地契', recent, { audience: 'person:乙' });
  const privateEpisode = episode('私藏地契', recent, { audience: 'person:乙' });
  const publicFact = fact('提到', '舊書', old);
  const publicEpisode = episode('整理舊書', old);
  store.setNoProactive(space, { kind: 'fact', refId: markedFact, audience: 'public' });
  store.setNoProactive(space, { kind: 'episode', refId: markedEpisode, audience: 'public' });
  store.setNoProactive(space, { kind: 'episode', refId: standaloneMarked, audience: 'public' });
  const opts = { ...ranking, text: '銅製門牌和私藏地契' };
  const excluded = recall(opts);
  assert.deepEqual(ids(excluded.facts), [publicFact]);
  assert.deepEqual(ids(excluded.episodes), [publicEpisode]);
  assert.doesNotMatch(excluded.text, /銅製門牌|私藏地契/);
  for (const noProactive of ['mentioned', 'include']) {
    const result = recall({ ...opts, noProactive });
    assert.deepEqual(ids(result.facts), [markedFact, publicFact]);
    assert.deepEqual(ids(result.episodes), noProactive === 'mentioned'
      ? [markedEpisode, standaloneMarked, publicEpisode] : [markedEpisode, publicEpisode]);
    assert.equal(result.facts[0].noProactive, true);
    assert.equal(result.episodes[0].noProactive, true);
    assert.doesNotMatch(result.text, /私藏地契/);
  }
  const permitted = recall({ ...opts, audiences: ['public', 'person:乙'] });
  assert.deepEqual(ids(permitted.facts), [privateFact, publicFact]);
  assert.deepEqual(ids(permitted.episodes), [privateEpisode, publicEpisode]);
});

test('recall 的章節排序只計重要性與提及，保留作品範圍與更正濾網', (t) => {
  const { store, space, fact, episode, recall } = fixture(t, ['t1', recent, old]);
  const main = store.createUnit(space, { kind: 'work', title: '原作' });
  const sequel = store.createUnit(space, { kind: 'work', title: '續作', basedOn: main });
  const other = store.createUnit(space, { kind: 'work', title: '外傳' });
  const oldClock = t.mock.method(store.hlc, 'now', () => `${Date.parse(old)}-0000-${store.device}`);
  const important = fact('身分', '守門員', 't1', { work: main });
  oldClock.mock.restore();
  const ordinary = fact('練習', '長笛', recent, { work: main });
  const corrected = fact('借出', '羊皮筆記', 't1', { work: main });
  const replacement = store.correct(space, corrected, {
    fact: { objectText: '木盒' }, work: sequel, reason: '續作更正', audience: 'public',
  }).factId;
  fact('取得', '羊皮筆記', 't1', { work: other });
  const earlierChapter = episode('清點紙張', recent);
  const laterChapter = episode('整理書架', old);
  const opts = { ...ranking, text: '羊皮筆記', importantPredicates: ['身分'] };
  assert.deepEqual(ids(recall({ ...opts, work: main }).facts), [corrected, important, ordinary]);
  const result = recall({ ...opts, work: sequel });
  assert.equal(result.facts[0].id, important);
  assert.deepEqual(new Set(ids(result.facts)), new Set([important, ordinary, replacement]));
  assert.deepEqual(ids(result.episodes), [laterChapter, earlierChapter]);
  assert.doesNotMatch(result.text, /羊皮筆記|外傳/);
});

test('recall 只在啟用排序時驗證衰減與參照時間', (t) => {
  const { recall } = fixture(t);
  for (const decayHalfLifeDays of [0, -1, '30', Infinity, NaN]) {
    assert.throws(() => recall({ decayHalfLifeDays }), { message: 'halfLifeDays 要是正數' });
  }
  for (const decayFloor of [-1, 2, '0.2', NaN]) {
    assert.throws(() => recall({ ...ranking, decayFloor }), { message: 'floor 要在 0 到 1 之間' });
  }
  for (const now of ['t1', '', '2026-99-99', Infinity, NaN, {}, new Date('invalid')]) {
    assert.throws(() => recall({ ...ranking, now }), { message: 'now 要是合法時間' });
  }
  assert.deepEqual(recall({ now: 't1', decayFloor: 2 }), recall());
  for (const now of [nowMs, new Date(nowMs), `${nowMs}-0000-test`, recent]) {
    assert.deepEqual(recall({ ...ranking, now }), recall(ranking));
  }
});
