// Task 7b：事件表（fact_events）、主線快取（facts.valid_to、superseded_by）、版本 2 的 supersede。
// 原則：寧可誤報不可漏報；版本 1 在沒有衝突紀錄時重播結果不變（7a 的判斷與 UPDATE 照舊，事件只加在 UPDATE 之後）。
// 牽涉重播的一律證明三向相同（assertThreeWay）或每一種到達順序相同（assertEveryArrival）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';
import { cacheProblems } from './helpers/events-check.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { openStore, rebuildAll } from '../../core/store.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { oldCore } from './helpers/old-core.mjs';
import { openDb } from '../../core/sqlite.mjs';

const f0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'public' }, 10);
const row = (d, id) => d.facts.find((f) => f.id === id);
const ev = (d) => d.fact_events.map((e) => [e.id, e.fact_id, e.kind, e.at, e.by_fact, e.status]);
const v1sup = (factId, text, at, k, dev = 'A', sup = ['f0']) => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '住在', objectText: text, validFrom: at, audience: 'public', supersedes: sup }, k, { dev });
const inv = (at, k, extra = {}, dev = 'A') => mkOp('invalidate', { factId: 'f0', at, ...extra }, k, { dev });

test('版本 1 的兩筆 supersedes 指向同一事實：先套用者取得效果，第二筆事件 ignored，沒有衝突', () => {
  const d = assertThreeWay([...baseOps(), f0, v1sup('fa', '山上', 't2', 20, 'A'), v1sup('fb', '船上', 't1', 21, 'B')]);
  assert.equal(row(d, 'f0').valid_to, 't2');
  assert.equal(row(d, 'fb').status, 'active');
  assert.deepEqual(d.fact_events.map((e) => e.status), ['active', 'ignored']);
  assert.deepEqual(ev(d), [['op-A-0020:s0', 'f0', 'supersede', 't2', 'fa', 'active'], ['op-B-0021:s0', 'f0', 'supersede', 't1', 'fb', 'ignored']]);
  assert.equal(d.conflicts.length, 0);
  assert.deepEqual(cacheProblems(d), []);
});

test('多筆 end：取時間最早的；先被取代、後被較早時間失效且不帶 by：superseded_by 維持舊程式的結果', () => {
  const v1 = v1sup('fa', '山上', 't5', 20);
  const d = assertThreeWay([...baseOps(), f0, v1, inv('t3', 21), inv('t4', 22)]);
  assert.equal(row(d, 'f0').valid_to, 't3');
  assert.equal(row(d, 'f0').superseded_by, 'fa');
  assert.deepEqual(ev(d), [['op-A-0020:s0', 'f0', 'supersede', 't5', 'fa', 'active'], ['op-A-0021', 'f0', 'end', 't3', null, 'active'],
    ['op-A-0022', 'f0', 'end', 't4', null, 'ignored']]);
  assert.deepEqual(cacheProblems(d), []);
});

test('版本 1 失效指向從來不存在的事實：照舊略過，事件記 ignored（不靜默丟掉這筆操作）；被擱置的操作不寫事件', () => {
  const clash = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '別處', validFrom: 't0', audience: 'public' }, 11, { dev: 'B' });
  const d = assertThreeWay([...baseOps(), f0, clash, mkOp('invalidate', { factId: 'nope', at: 't3' }, 20), inv('t4', 21)]);
  // 同 id 相撞（fact_clash）之後，只憑 id 的失效跟著擱置（7a），不寫事件
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind]), [['op-A-0021', 'fact_ref_held'], ['op-B-0011', 'fact_clash']]);
  assert.deepEqual(ev(d), [['op-A-0020', 'nope', 'end', 't3', null, 'ignored']]);
  assert.equal(row(d, 'f0').valid_to, null);
});

test('own_valid_to 記 remember 自帶的 validTo；版本 2 的 remember、invalidate 一樣寫事件（UPDATE 照 7a）', () => {
  const r2 = (factId, k, extra) => mkOp('remember', { factId, subjectId: 'e1', predicate: '住在', audience: 'public', object: { kind: 'text', text: factId },
    validFromGen: `op-A-0001:${extra.validFrom.slice(1)}`, ...extra }, k, { v: 2 });
  const g = r2('g0', 10, { validFrom: 't1', validTo: 't8', validToGen: 'op-A-0001:8' });
  const g1 = r2('g1', 20, { validFrom: 't4', supersedes: ['g0'], supersedesGen: ['op-A-0010'] });
  const end = mkOp('invalidate', { factId: 'g1', factGen: 'op-A-0020', at: 't6', atGen: 'op-A-0001:6' }, 30, { v: 2 });
  const d = assertThreeWay([...baseOps(), g, g1, end]);
  assert.equal(row(d, 'g0').own_valid_to, 't8');
  // g0 已經有結束（t8），版本 2 的 remember 取代照 7a 的 UPDATE 不改它：事件 ignored
  assert.equal(row(d, 'g0').valid_to, 't8');
  assert.deepEqual(ev(d), [['op-A-0020:s0', 'g0', 'supersede', 't4', 'g1', 'ignored'], ['op-A-0030', 'g1', 'end', 't6', null, 'active']]);
  assert.equal(row(d, 'g1').valid_to, 't6');
  assert.deepEqual(d.fact_events.map((e) => e.src), ['v2', 'v2']);
  assert.deepEqual(cacheProblems(d), []);
});

// ---- 版本 2 的 supersede（套用層）----
// 操作帶舊事實的建立身分（oldFactGen）與 at 寫入當下所在的節點（atGen）：計畫 Task 7「7b 設計補充」第 2 點。
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;
const sup = (factId, text, at, k, dev = 'A', extra = {}) => mkOp('supersede', { oldFactId: 'f0', oldFactGen: 'op-A-0010', at, atGen: seedNode(at), route: null,
  fact: { factId, subjectId: 'e1', predicate: '住在', objectText: text, audience: 'public' }, ...extra }, k, { dev, v: 2 });
const kinds = (d) => d.conflicts.map((c) => [c.id, c.kind, c.status]);
const quiet = (t) => t.mock.method(console, 'warn', () => {});

test('兩台各自用版本 2 取代同一事實：先到者生效，後到者擱置，三向相同', () => {
  const ops = [...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.equal(row(d, 'f0').valid_to, 't2');
  assert.equal(row(d, 'f0').superseded_by, 'fa');
  assert.equal(row(d, 'fb').status, 'held');
  assert.equal(row(d, 'fb').held_by, 'op-B-0021');
  assert.equal(row(d, 'fb').valid_from, 't1');
  assert.deepEqual(d.conflicts.map((c) => [c.kind, c.status, c.against, c.ref_kind, c.ref_id]), [['double_supersede', 'pending', 'op-A-0020', 'fact', 'fb']]);
  assert.deepEqual(ev(d), [['op-A-0020', 'f0', 'supersede', 't2', 'fa', 'active'], ['op-B-0021', 'f0', 'supersede', 't1', 'fb', 'held']]);
  assert.deepEqual(cacheProblems(d), []);
});

test('Review Focus 3：resolve 之後晚到更早的取代', () => {
  const ops = [...baseOps(), f0, sup('fa', '山上', 't2', 20), sup('fb', '船上', 't3', 30),
    mkOp('resolve_conflict', { conflictId: 'op-A-0030', choice: 'keep_first' }, 40, { v: 2 }), sup('fz', '橋下', 't1', 15, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-1).id] });
  assert.equal(row(d, 'f0').valid_to, 't1');
  assert.equal(row(d, 'f0').superseded_by, 'fz');
  const by = Object.fromEntries(d.conflicts.map((c) => [c.id, c.status]));
  assert.deepEqual(by, { 'op-A-0020': 'pending', 'op-A-0030': 'resolved' });
  assert.equal(row(d, 'fa').status, 'held');
  assert.equal(row(d, 'fb').status, 'held');
  assert.deepEqual(cacheProblems(d), []);
});

test('取代一條已經不成立的事實：被較早的失效或自帶的結束擋住，擱置成 double_supersede（against 指向擋住它的）', () => {
  const g0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't0', validTo: 't3', audience: 'public' }, 10);
  let d = assertThreeWay([...baseOps(), g0, sup('fa', '山上', 't5', 20)]);
  assert.deepEqual(d.conflicts.map((c) => [c.kind, c.against]), [['double_supersede', 'f0']]);
  assert.equal(row(d, 'f0').valid_to, 't3');
  d = assertThreeWay([...baseOps(), f0, inv('t2', 15, {}, 'B'), sup('fa', '山上', 't5', 20)]);
  assert.deepEqual(d.conflicts.map((c) => [c.kind, c.against]), [['double_supersede', 'op-B-0015']]);
  assert.equal(row(d, 'fa').status, 'held');
  // 失效在取代之後的時間點：不擋，取代生效，快取取較早的那個
  d = assertThreeWay([...baseOps(), f0, inv('t7', 15, {}, 'B'), sup('fa', '山上', 't5', 20)]);
  assert.equal(d.conflicts.length, 0);
  assert.deepEqual([row(d, 'f0').valid_to, row(d, 'f0').superseded_by], ['t5', 'fa']);
  assert.deepEqual(cacheProblems(d), []);
});

test('supersede 的身分核對：沒帶或對不上舊事實的建立身分、at 被移動或沒帶節點、at 被移除、at 排到舊事實開始之前：擱置，不寫事實也不寫事件', () => {
  const cases = [
    [sup('fa', '山上', 't2', 20, 'A', { oldFactGen: undefined }), 'fact_ref_held'],
    [sup('fa', '山上', 't2', 20, 'A', { oldFactGen: 'op-X-9999' }), 'fact_ref_held'],
    [sup('fa', '山上', 't2', 20, 'A', { atGen: undefined }), 'fact_time_moved'],
  ];
  for (const [op, kind] of cases) {
    const d = assertThreeWay([...baseOps(), f0, op]);
    assert.deepEqual(kinds(d), [['op-A-0020', kind, 'pending']], JSON.stringify(op.data));
    assert.equal(row(d, 'fa'), undefined);
    assert.deepEqual(d.fact_events, []);
    assert.equal(row(d, 'f0').valid_to, null);
  }
  // B 先把 t2 移走（移到 t0 之前）：A 寫的取代時間點被重新擺放過
  const mv = mkOp('move_time_point', { id: 't2', after: null, fromNode: seedNode('t2') }, 15, { dev: 'B', v: 2 });
  let d = assertThreeWay([...baseOps(), f0, mv, sup('fa', '山上', 't2', 20)], { late: [mv.id] });
  assert.deepEqual(kinds(d), [['op-A-0020', 'fact_time_moved', 'pending']]);
  // 改採後到者：只放行擺放比對；t2 現在排在 f0 的開始（t0）之前，還是擋下（fact_time_inverted），不讓 f0 倒置
  d = assertThreeWay([...baseOps(), f0, mv, sup('fa', '山上', 't2', 20), mkOp('resolve_conflict', { conflictId: 'op-A-0020', choice: 'take_second' }, 30, { v: 2 })]);
  assert.deepEqual(kinds(d), [['op-A-0020', 'fact_time_inverted', 'pending']]);
  assert.equal(row(d, 'f0').valid_to, null);
  // B 移除了 t4：A 的取代時間點不在清單
  const rm = mkOp('remove_time_point', { id: 't4', fromNode: seedNode('t4') }, 15, { dev: 'B', v: 2 });
  d = assertThreeWay([...baseOps(), f0, rm, sup('fa', '山上', 't4', 20)], { late: [rm.id] });
  assert.deepEqual(kinds(d), [['op-A-0020', 'fact_time_missing', 'pending']]);
});

test('supersede 的格式錯誤丟錯（重播時略過並警告）：舊事實從來不存在、at 跟舊事實開始相同、route 非空、新事實另帶 validFrom', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const bad = [
    sup('fa', '山上', 't2', 20, 'A', { oldFactId: 'nope' }),
    sup('fb', '山上', 't0', 21),
    sup('fc', '山上', 't2', 22, 'A', { route: 'r1' }),
    mkOp('supersede', { oldFactId: 'f0', oldFactGen: 'op-A-0010', at: 't2', atGen: seedNode('t2'),
      fact: { factId: 'fd', subjectId: 'e1', predicate: '住在', validFrom: 't2', audience: 'public' } }, 23, { v: 2 }),
  ];
  const d = assertThreeWay([...baseOps(), f0, ...bad]);
  assert.deepEqual([d.facts.length, d.fact_events.length, d.conflicts.length], [1, 0, 0]);
  for (const op of bad) assert.ok(warns.some((w) => w.includes(op.id)), op.id);
  assert.ok(warns.some((w) => w.includes('correct')));
});

test('新事實 id 已經存在：fact_clash；新事實的客體是不認得的引用種類：fact_kind_unknown（不略過）', (t) => {
  quiet(t);
  const fa = mkOp('remember', { factId: 'fa', subjectId: 'e1', predicate: '住在', objectText: '別處', validFrom: 't0', audience: 'public' }, 15, { dev: 'B' });
  let d = assertThreeWay([...baseOps(), f0, fa, sup('fa', '山上', 't2', 20)]);
  assert.deepEqual(kinds(d), [['op-A-0020', 'fact_clash', 'pending']]);
  const odd = mkOp('supersede', { oldFactId: 'f0', oldFactGen: 'op-A-0010', at: 't2', atGen: seedNode('t2'),
    fact: { factId: 'fq', subjectId: 'e1', predicate: '住在', object: { kind: 'asset', id: 'x' }, audience: 'public' } }, 20, { v: 2 });
  d = assertThreeWay([...baseOps(), f0, odd]);
  assert.deepEqual(kinds(d), [['op-A-0020', 'fact_kind_unknown', 'pending']]);
  assert.equal(d.conflicts[0].ref_id, 'fq');
});

test('被擱置的新事實（status = held）：帶身分的版本 2 引用、只憑 id 的版本 1 引用都連鎖擱置；supersede 在建立新事實之前就被擱置的也一樣', (t) => {
  quiet(t);
  const base = [...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B')];
  const v2ref = mkOp('remember', { factId: 'r2', subjectId: 'e2', predicate: '聽說', object: { kind: 'fact', id: 'fb' }, objectGen: 'op-B-0021', audience: 'public' }, 30, { dev: 'B', v: 2 });
  const v2sup = mkOp('supersede', { oldFactId: 'fb', oldFactGen: 'op-B-0021', at: 't5', atGen: seedNode('t5'),
    fact: { factId: 'fc', subjectId: 'e1', predicate: '住在', objectText: '島上', audience: 'public' } }, 31, { dev: 'B', v: 2 });
  const v2inv = mkOp('invalidate', { factId: 'fb', factGen: 'op-B-0021', at: 't6', atGen: seedNode('t6') }, 32, { dev: 'B', v: 2 });
  const v1ref = mkOp('remember', { factId: 'r1', subjectId: 'e2', predicate: '聽說', objectFact: 'fb', validFrom: 't3', audience: 'public' }, 33, { dev: 'B' });
  const v1inv = mkOp('invalidate', { factId: 'fb', at: 't6' }, 34, { dev: 'B' });
  const d = assertThreeWay([...base, v2ref, v2sup, v2inv, v1ref, v1inv], { late: [base.at(-2).id] });
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'pending'], ['op-B-0030', 'fact_ref_held', 'pending'],
    ['op-B-0031', 'fact_ref_held', 'pending'], ['op-B-0032', 'fact_ref_held', 'pending'], ['op-B-0033', 'fact_ref_held', 'pending'],
    ['op-B-0034', 'fact_ref_held', 'pending']]);
  // 帶身分的引用：against 是讓 fb 不生效的那筆衝突
  assert.ok(d.conflicts.filter((c) => c.kind === 'fact_ref_held').every((c) => c.against === 'op-B-0021'));
  assert.deepEqual(d.facts.map((f) => f.id).sort(), ['f0', 'fa', 'fb']);
  assert.deepEqual(d.fact_events.map((e) => e.id), ['op-A-0020', 'op-B-0021']);
  // supersede 在建立新事實之前被擱置（沒帶 at 的節點）：衝突表登記它要建立的事實 id，只憑 id 的版本 1 引用一樣擱置
  const early = sup('fe', '洞裡', 't2', 20, 'B', { atGen: undefined });
  const d2 = assertThreeWay([...baseOps(), f0, early, mkOp('remember', { factId: 'r1', subjectId: 'e2', predicate: '聽說', objectFact: 'fe', validFrom: 't3', audience: 'public' }, 30, { dev: 'B' })]);
  assert.deepEqual(kinds(d2), [['op-B-0020', 'fact_time_moved', 'pending'], ['op-B-0030', 'fact_ref_held', 'pending']]);
});

// ---- Store.supersede、listEvents ----

function story() {
  const root = mkTmp('events-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: Array.from({ length: 11 }, (_, i) => `t${i}`) });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙某' }).entityId;
  return { s, 甲, 乙, cfg };
}
const W = { audience: 'public', author: '測' };
const txt = (s, at) => s.recall('s1', { names: ['甲某'], at, audiences: ['public'] }).text;

test('Store.supersede：同一時間點丟「請用 correct」；已不成立丟錯；成功後舊事實在 at 之前仍查得到', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2' }).factId;
  const lines = () => s.oplog.readAll().length;
  const n = lines();
  assert.throws(() => s.supersede('s1', f, { ...W, at: 't2', objectText: '山上' }), { message: /^同一時間點的改寫是更正，請用 correct$/ }); // Store 自己的訊息（套用層另有一道，訊息不同）
  assert.throws(() => s.supersede('s1', f, { ...W, at: 't1', objectText: '山上' }), /要晚於事實的開始/);
  const { factId: g } = s.supersede('s1', f, { ...W, at: 't6', objectText: '山上' });
  assert.ok(txt(s, 't4').includes('城裡') && !txt(s, 't4').includes('山上'));
  assert.ok(txt(s, 't7').includes('山上') && !txt(s, 't7').includes('城裡'));
  assert.equal(txt(s, 't1'), '【甲某】');
  // 新事實沒給的主體、謂語沿用舊事實
  const row = s.db.prepare('SELECT * FROM facts WHERE id = ?').get(g);
  assert.deepEqual([row.subject_id, row.predicate, row.valid_from, row.status], [甲, '住在', 't6', 'active']);
  assert.throws(() => s.supersede('s1', f, { ...W, at: 't8', objectText: '船上' }), { message: new RegExp(`^這條事實已經被 ${g} 取代，請改取代那一條$`) });
  // 失效之後再取代：在 at 已經不成立
  const h = s.remember('s1', { ...W, subjectId: 甲, predicate: '持有', objectText: '鑰匙', validFrom: 't1' }).factId;
  s.invalidate('s1', h, 't3');
  assert.throws(() => s.supersede('s1', h, { ...W, at: 't5', objectText: '令牌' }), { message: /^這條事實在 t5 已經不成立$/ }); // 寫入前檢查的訊息；拿掉它會落到 emit 的擱置檢查（另一段訊息）
  s.supersede('s1', h, { ...W, at: 't2', objectText: '令牌' }); // 失效之前的時間點仍可以取代
  assert.equal(lines(), n + 4);
  // 寫出的操作：版本 4（Task 8 起小說空間的新事實帶 canon），帶舊事實的建立身分與 at 的節點
  const op = s.oplog.readAll().find((o) => o.type === 'supersede' && o.data.oldFactId === f);
  assert.equal(op.v, 4);
  assert.equal(op.data.oldFactGen, s.db.prepare('SELECT created_op FROM facts WHERE id = ?').get(f).created_op);
  assert.equal(op.data.atGen, s.db.prepare("SELECT node FROM time_points WHERE id = 't6' AND vacated = 0").get().node);
  s.close();
});

test('supersede 帶非空 route：Store 丟「路線在第 2 步才開放」；較私下的資訊不能取代較公開的事實', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2' }).factId;
  assert.throws(() => s.supersede('s1', f, { ...W, at: 't6', route: 'r1' }), /路線在第 2 步才開放/);
  assert.throws(() => s.supersede('s1', f, { ...W, audience: 'person:乙', at: 't6' }), /不能用較私下的資訊改動較公開的事實/);
  s.close();
});

test('listEvents：列出一條事實的失效與取代事件（依寫入先後）', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2' }).factId;
  s.invalidate('s1', f, 't9');
  const { factId: g } = s.supersede('s1', f, { ...W, at: 't6', objectText: '山上' });
  const evs = s.listEvents('s1', f, { audiences: ['public'] });
  assert.deepEqual(evs.map((e) => [e.kind, e.at, e.byFact, e.status]), [['end', 't9', null, 'active'], ['supersede', 't6', g, 'active']]);
  assert.ok(evs.every((e) => typeof e.eventId === 'string' && typeof e.opId === 'string'));
  assert.equal(s.db.prepare('SELECT valid_to FROM facts WHERE id = ?').get(f).valid_to, 't6');
  s.close();
});

test('Store 寫入前拒絕引用不生效的事實（被擱置的新事實）：remember 的客體與 supersedes、invalidate、supersede', (t) => {
  quiet(t);
  const { s, 甲, cfg } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0' }).factId;
  const gen = s.db.prepare('SELECT created_op FROM facts WHERE id = ?').get(f).created_op;
  s.supersede('s1', f, { ...W, at: 't2', objectText: '山上' });
  s.close();
  // 另一台並行寫的取代（排在後面）被擱置，它的新事實 fb 是 held
  const late = `${String(Date.now() + 600000).padStart(13, '0')}-0000-B`;
  const other = { id: 'op-B-late', dev: 'B', hlc: late, type: 'supersede', space: 's1', v: 2,
    data: { oldFactId: f, oldFactGen: gen, at: 't1', atGen: 'op-x', route: null, fact: { factId: 'fb', subjectId: 甲, predicate: '住在', objectText: '船上', audience: 'public' } } };
  // atGen 給錯會變成 fact_time_moved；改成真的節點
  const s0 = openStore(cfg);
  other.data.atGen = s0.db.prepare("SELECT node FROM time_points WHERE id = 't1' AND vacated = 0").get().node;
  s0.close();
  fs.writeFileSync(path.join(cfg.opsDir, 'b.jsonl'), JSON.stringify(other) + '\n');
  const s2 = openStore(cfg);
  assert.equal(s2.db.prepare("SELECT status FROM facts WHERE id = 'fb'").get().status, 'held');
  const n = s2.oplog.readAll().length;
  assert.throws(() => s2.remember('s1', { ...W, subjectId: 甲, predicate: '聽說', object: { kind: 'fact', id: 'fb' } }), { message: /^客體的事實 fb 目前沒有生效/ });
  assert.throws(() => s2.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '島上', validFrom: 't5', supersedes: ['fb'] }), { message: /^要取代的事實 fb 目前沒有生效/ });
  assert.throws(() => s2.invalidate('s1', 'fb', 't5'), { message: /^要失效的事實 fb 目前沒有生效（held，衝突 op-B-late），不能引用/ });
  assert.throws(() => s2.supersede('s1', 'fb', { ...W, at: 't5' }), { message: /^要取代的事實 fb 目前沒有生效/ });
  assert.equal(s2.oplog.readAll().length, n);
  s2.close();
});

// ---- Review Focus 4：held 的事實不從任何路徑漏出 ----
function storeWithOps(ops) {
  const root = mkTmp('events-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return openStore(cfg);
}

test('Review Focus 4：held 的事實不從任何查詢漏出；引用它的事實整條不呈現；sameKindActive 不含它', () => {
  const named = [mkOp('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: Array.from({ length: 11 }, (_, i) => `t${i}`) }, 1),
    ...['甲某', '乙某'].map((name, i) => mkOp('create_entity', { entityId: `e${i + 1}`, type: 'person', name }, i + 2)),
    mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 6, { v: 2 }),
    mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: 'op-A-0006', kind: '章', title: '一', ord: 'b' }, 7, { v: 2 })];
  // 乙某用舊格式寫了「聽說 fb」（當時 fb 還不存在，照舊寫入）
  const r1 = mkOp('remember', { factId: 'r1', subjectId: 'e2', predicate: '聽說', objectFact: 'fb', validFrom: 't0', audience: 'public' }, 12);
  const u0 = mkOp('remember', { factId: 'u0', subjectId: 'c', subjectKind: 'unit', subjectGen: 'op-A-0007', predicate: '揭露', object: { kind: 'text', text: '秘密' },
    audience: 'public' }, 13, { v: 2 });
  const usup = (factId, text, at, k, dev) => mkOp('supersede', { oldFactId: 'u0', oldFactGen: 'op-A-0013', at, atGen: seedNode(at), route: null,
    fact: { factId, subjectId: 'c', subjectKind: 'unit', subjectGen: 'op-A-0007', predicate: '揭露', object: { kind: 'text', text }, audience: 'public' } }, k, { dev, v: 2 });
  const ops = [...named, f0, r1, u0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B'), usup('ua', '地圖', 't2', 22, 'A'), usup('ub', '船上的寶藏', 't1', 23, 'B')];
  const d = assertThreeWay(ops);
  assert.deepEqual(d.facts.filter((f) => f.status === 'held').map((f) => f.id), ['fb', 'ub']);
  const s = storeWithOps(ops);
  const A = ['public'];
  const outs = {
    recall: s.recall('s1', { names: ['甲某', '乙某'], audiences: A, at: 't1' }),
    recallNow: s.recall('s1', { names: ['甲某', '乙某'], audiences: A }),
    getEntity: [s.getEntity('s1', 'e1', { audiences: A }), s.getEntity('s1', 'e1', { audiences: A, at: 't1' }), s.getEntity('s1', 'e2', { audiences: A })],
    timeline: [s.timeline('s1', { audiences: A }), s.timeline('s1', { audiences: A, entityId: 'e1' })],
    neighbors: [s.neighbors('s1', 'e1', { audiences: A, hops: 2 }), s.neighbors('s1', 'e2', { audiences: A, hops: 2, at: 't1' })],
    search: [s.search('s1', '船上', { audiences: A }), s.search('s1', '住在', { audiences: A }), s.search('s1', '聽說', { audiences: A })],
    getUnit: [s.getUnit('s1', 'c', { audiences: A }), s.getUnit('s1', 'c', { audiences: A, at: 't1' })],
  };
  for (const [k, v] of Object.entries(outs)) {
    const j = JSON.stringify(v);
    for (const bad of ['"fb"', '"ub"', '"r1"', '船上']) assert.ok(!j.includes(bad), `${k} 漏出 ${bad}`);
  }
  // 對照：生效的那幾條查得到（濾網沒有把全部擋掉）
  assert.ok(JSON.stringify(outs.getEntity[0]).includes('"fa"'));
  assert.ok(JSON.stringify(outs.getUnit[0]).includes('"ua"'));
  assert.ok(JSON.stringify(outs.search[1]).includes('"fa"'));
  const { sameKindActive } = s.remember('s1', { subjectId: 'e1', predicate: '住在', objectText: '島上', validFrom: 't5', audience: 'public', author: '測' });
  assert.deepEqual(sameKindActive.map((f) => f.factId), ['fa']);
  s.close();
});

// ---- double_supersede 的決議（7b 設計補充第 6 點）----
const pick = (conflictId, choice, k) => mkOp('resolve_conflict', { conflictId, choice }, k, { v: 2 });
const detail = (d, id) => d.conflicts.find((c) => c.id === id)?.detail ?? '';

test('take_second：撤下先到者（事件 ignored、它的新事實 held）、後到者生效、快取重算；每種到達順序都相同', () => {
  const base = [...baseOps(), f0];
  const tail = [sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B'), pick('op-B-0021', 'take_second', 30)];
  const { d, count } = assertEveryArrival(base, tail);
  assert.equal(count, 6);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'resolved']]);
  assert.deepEqual(ev(d), [['op-A-0020', 'f0', 'supersede', 't2', 'fa', 'ignored'], ['op-B-0021', 'f0', 'supersede', 't1', 'fb', 'active']]);
  assert.deepEqual([row(d, 'fa').status, row(d, 'fa').held_by, row(d, 'fb').status, row(d, 'fb').held_by], ['held', 'op-B-0021', 'active', null]);
  assert.deepEqual([row(d, 'f0').valid_to, row(d, 'f0').superseded_by], ['t1', 'fb']);
  assert.deepEqual(cacheProblems(d), []);
  assertThreeWay([...base, ...tail], { late: ['op-A-0020'] });
});

test('take_second 撤下先到者之前重查依賴：先到的新事實已被引用（事實的客體、事件的對象或 by），選擇不生效、維持待決，說明列出依賴', (t) => {
  quiet(t);
  const deps = {
    客體版本2: mkOp('remember', { factId: 'r2', subjectId: 'e2', predicate: '聽說', object: { kind: 'fact', id: 'fa' }, objectGen: 'op-A-0020', audience: 'public' }, 25, { v: 2 }),
    客體版本1: mkOp('remember', { factId: 'r1', subjectId: 'e2', predicate: '聽說', objectFact: 'fa', validFrom: 't3', audience: 'public' }, 25),
    失效: mkOp('invalidate', { factId: 'fa', at: 't6' }, 25),
    取代: mkOp('supersede', { oldFactId: 'fa', oldFactGen: 'op-A-0020', at: 't5', atGen: seedNode('t5'), route: null,
      fact: { factId: 'fc', subjectId: 'e1', predicate: '住在', objectText: '島上', audience: 'public' } }, 25, { v: 2 }),
    by: mkOp('invalidate', { factId: 'f9', at: 't6', by: 'fa' }, 26),
  };
  const f9 = mkOp('remember', { factId: 'f9', subjectId: 'e3', predicate: '住在', objectText: '橋邊', validFrom: 't0', audience: 'public' }, 11);
  for (const [name, dep] of Object.entries(deps)) {
    const ops = [...baseOps(), f0, f9, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B'), dep, pick('op-B-0021', 'take_second', 30)];
    const d = assertThreeWay(ops, { late: ['op-B-0021'] });
    assert.deepEqual(kinds(d).filter((c) => c[0] === 'op-B-0021'), [['op-B-0021', 'double_supersede', 'pending']], name);
    assert.match(detail(d, 'op-B-0021'), /已經被 .+ 引用/, name);
    assert.ok(detail(d, 'op-B-0021').includes(dep.type === 'remember' ? dep.data.factId : dep.id), name);
    assert.deepEqual([row(d, 'fa').status, row(d, 'fb').status, row(d, 'f0').valid_to], ['active', 'held', 't2'], name);
    assert.deepEqual(cacheProblems(d), [], name);
  }
  // 依賴在決議之後才寫（而且排在決議之後）：fa 已經是 held，引用它的操作連鎖擱置（不會指向不生效的事實）
  const after = mkOp('remember', { factId: 'r2', subjectId: 'e2', predicate: '聽說', object: { kind: 'fact', id: 'fa' }, objectGen: 'op-A-0020', audience: 'public' }, 40, { dev: 'C', v: 2 });
  const d = assertThreeWay([...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B'), pick('op-B-0021', 'take_second', 30), after], { late: [after.id] });
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'resolved'], ['op-C-0040', 'fact_ref_held', 'pending']]);
  assert.equal(d.conflicts.find((c) => c.id === 'op-C-0040').against, 'op-B-0021');
});

test('take_second 撤下先到者之後重查：後到者仍被別的終止擋住就整個退回、維持待決；擋住它的是失效或自帶的結束時不生效', () => {
  // f0 先被 fa 在 t5 取代，再被 t3 的失效結束；fb 在 t4 取代：撤下 fa 之後，t3 的失效仍擋住 fb
  const ops = [...baseOps(), f0, sup('fa', '山上', 't5', 20), inv('t3', 22), sup('fb', '船上', 't4', 25, 'B'), pick('op-B-0025', 'take_second', 30)];
  let d = assertThreeWay(ops);
  assert.deepEqual(kinds(d), [['op-B-0025', 'double_supersede', 'pending']]);
  assert.match(detail(d, 'op-B-0025'), /仍被/);
  assert.deepEqual([row(d, 'fa').status, row(d, 'fb').status, row(d, 'f0').valid_to, row(d, 'f0').superseded_by], ['active', 'held', 't3', 'fa']);
  assert.deepEqual(ev(d).map((e) => e[5]), ['active', 'active', 'held']);
  // 擋住它的是失效：改採後到者不生效（只能保留先到者）
  d = assertThreeWay([...baseOps(), f0, inv('t2', 15, {}, 'B'), sup('fa', '山上', 't5', 20), pick('op-A-0020', 'take_second', 30), pick('op-A-0020', 'keep_both', 31)]);
  assert.deepEqual(kinds(d), [['op-A-0020', 'double_supersede', 'pending']]);
  assert.equal(row(d, 'fa').status, 'held');
});

test('keep_both：後到者改成取代先到者的新事實（at 要嚴格晚於它的開始）；不符合就維持待決', () => {
  const base = [...baseOps(), f0];
  const tail = [sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't4', 21, 'B'), pick('op-B-0021', 'keep_both', 30)];
  const { d } = assertEveryArrival(base, tail);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'resolved']]);
  assert.deepEqual(ev(d), [['op-A-0020', 'f0', 'supersede', 't2', 'fa', 'active'], ['op-B-0021', 'fa', 'supersede', 't4', 'fb', 'active']]);
  assert.deepEqual([row(d, 'f0').valid_to, row(d, 'f0').superseded_by, row(d, 'fa').valid_to, row(d, 'fa').superseded_by, row(d, 'fb').status],
    ['t2', 'fa', 't4', 'fb', 'active']);
  assert.deepEqual(cacheProblems(d), []);
  // fb 的時間點（t1）不晚於 fa 的開始（t2）：不能接在 fa 後面
  const d2 = assertThreeWay([...base, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B'), pick('op-B-0021', 'keep_both', 30)]);
  assert.deepEqual(kinds(d2), [['op-B-0021', 'double_supersede', 'pending']]);
  assert.equal(row(d2, 'fb').status, 'held');
});

test('決議後重播：晚到一筆更早的取代，擋住的對象換了；同一筆衝突的選擇照新的對象套用，被擋住的另一筆維持待決', (t) => {
  quiet(t);
  for (const choice of ['take_second', 'keep_both']) {
    const ops = [...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't4', 21, 'B'), pick('op-B-0021', choice, 30), sup('fz', '橋下', 't1', 15, 'C')];
    const d = assertThreeWay(ops, { late: ['op-C-0015'] });
    // fz 最早套用，取得效果；fa、fb 都被擋住，fb 的衝突 against 換成 fz 的事件，選擇照樣套（作者選的是「fb 優先於擋住它的」）
    assert.deepEqual([row(d, 'f0').superseded_by], [choice === 'take_second' ? 'fb' : 'fz'], choice);
    assert.deepEqual(cacheProblems(d), [], choice);
    assert.equal(d.conflicts.find((c) => c.id === 'op-A-0020').status, 'pending', choice);
  }
});

// ---- 時間點的引用計數與先後檢查（7b 設計補充第 7 點）----
test('版本 2 事件引用的時間點不能移除；版本 1 事件不算（版本 1 的整份清單照舊能拿掉它）', (t) => {
  quiet(t);
  const g = mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', audience: 'public', object: { kind: 'text', text: '城裡' },
    validFrom: 't1', validFromGen: seedNode('t1') }, 10, { v: 2 });
  const end = (at, k) => mkOp('invalidate', { factId: 'g0', factGen: 'op-A-0010', at, atGen: seedNode(at) }, k, { v: 2 });
  const rm = mkOp('remove_time_point', { id: 't7', fromNode: seedNode('t7') }, 30, { v: 2 });
  // t7 只被第一筆失效事件引用（之後 t5 的失效讓快取變成 t5）
  let d = assertThreeWay([...baseOps(), g, end('t7', 20), end('t5', 21), rm]);
  assert.deepEqual(kinds(d), [['op-A-0030', 'time_point_violation', 'pending']]);
  assert.ok(JSON.parse(d.spaces[0].chapters_json).includes('t7'));
  // 版本 1：同樣的局面，版本 1 的整份清單拿掉 t7 照舊生效
  const v1inv = (at, k) => mkOp('invalidate', { factId: 'f0', at }, k);
  const list = mkOp('set_chapters', { chapters: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't8', 't9', 't10'] }, 30);
  d = assertThreeWay([...baseOps(), f0, v1inv('t7', 20), v1inv('t5', 21), list]);
  assert.equal(d.conflicts.length, 0);
  assert.ok(!JSON.parse(d.spaces[0].chapters_json).includes('t7'));
  // Store：被版本 2 事件引用的點拒絕移除
  const { s, 甲 } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't1' }).factId;
  s.invalidate('s1', f, 't7');
  s.invalidate('s1', f, 't5');
  assert.throws(() => s.removeTimePoint('s1', 't7'), /已被引用/);
  s.close();
});

test('移動時間點、版本 2 的整份清單：讓生效中的事件早於事實的開始、或讓某條事實最早的終止換成另一筆，一律擱置或拒絕', (t) => {
  quiet(t);
  const g = mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', audience: 'public', object: { kind: 'text', text: '城裡' },
    validFrom: 't2', validFromGen: seedNode('t2') }, 10, { v: 2 });
  const end = (at, k) => mkOp('invalidate', { factId: 'g0', factGen: 'op-A-0010', at, atGen: seedNode(at) }, k, { v: 2 });
  const base = [...baseOps(), g, end('t7', 20), end('t5', 21)];
  const mv = (after, k) => mkOp('move_time_point', { id: 't7', after, fromNode: seedNode('t7') }, k, { dev: 'B', v: 2 });
  // t7 移到 t0 之後：失效事件早於事實的開始（t2）
  let d = assertThreeWay([...base, mv('t0', 30)]);
  assert.deepEqual(kinds(d), [['op-B-0030', 'time_point_violation', 'pending']]);
  assert.match(d.conflicts[0].detail, /早於事實 g0 的開始/);
  // t7 移到 t3 之後：最早的終止會從 t5 換成 t7
  d = assertThreeWay([...base, mv('t3', 30)]);
  assert.deepEqual(kinds(d), [['op-B-0030', 'time_point_violation', 'pending']]);
  assert.match(d.conflicts[0].detail, /最早的終止/);
  // t7 移到 t9 之後：先後關係不變，照常移動
  d = assertThreeWay([...base, mv('t9', 30)]);
  assert.equal(d.conflicts.length, 0);
  assert.deepEqual(cacheProblems(d), []);
  // 版本 2 的整份清單把 t7 換到 t3 之後：擱置
  const list = mkOp('set_chapters', { chapters: ['t0', 't1', 't2', 't3', 't7', 't4', 't5', 't6', 't8', 't9', 't10'] }, 30, { dev: 'B', v: 2 });
  d = assertThreeWay([...base, list]);
  assert.deepEqual(kinds(d), [['op-B-0030', 'time_list_overwrite', 'pending']]);
  // Store 寫入前就拒絕
  const { s, 甲 } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2' }).factId;
  s.invalidate('s1', f, 't7');
  s.invalidate('s1', f, 't5');
  assert.throws(() => s.moveTimePoint('s1', 't7', { after: 't3' }), /最早的終止/);
  assert.throws(() => s.setChapters('s1', ['t0', 't1', 't2', 't3', 't7', 't4', 't5', 't6', 't8', 't9', 't10']), /最早的終止/);
  s.moveTimePoint('s1', 't7', { after: 't9' });
  s.close();
});

test('回歸（性質測試種子 20261221）：只有版本 1 事件的事實不受事件的先後檢查影響，移動照 7a 的結果', () => {
  const g = mkOp('remember', { factId: 'g1', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't5', validTo: 't5', audience: 'public' }, 10);
  const iv = mkOp('invalidate', { factId: 'g1', at: 't1' }, 11);
  const mv = mkOp('move_time_point', { id: 't1', after: 't5', fromNode: seedNode('t1') }, 30, { dev: 'B', v: 2 });
  const d = assertThreeWay([...baseOps(), g, iv, mv]);
  assert.equal(d.conflicts.length, 0);
});

// ---- 各種到達順序（排列）----
test('排列：兩筆取代＋一筆版本 2 失效＋引用新事實，四筆的每種到達順序結果相同、快取一致', () => {
  const g = mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', audience: 'public', object: { kind: 'text', text: '城裡' },
    validFrom: 't1', validFromGen: seedNode('t1') }, 10, { v: 2 });
  const gs = (factId, at, k, dev) => mkOp('supersede', { oldFactId: 'g0', oldFactGen: g.id, at, atGen: seedNode(at), route: null,
    fact: { factId, subjectId: 'e1', predicate: '住在', objectText: factId, audience: 'public' } }, k, { dev, v: 2 });
  const tail = [gs('ga', 't4', 20, 'A'), gs('gb', 't3', 21, 'B'),
    mkOp('invalidate', { factId: 'g0', factGen: g.id, at: 't6', atGen: seedNode('t6') }, 22, { dev: 'C', v: 2 }),
    mkOp('remember', { factId: 'rr', subjectId: 'e2', predicate: '聽說', object: { kind: 'fact', id: 'gb' }, objectGen: 'op-B-0021', audience: 'public' }, 23, { dev: 'C', v: 2 })];
  const { d, count } = assertEveryArrival([...baseOps(), g], tail);
  assert.equal(count, 24);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'pending'], ['op-C-0023', 'fact_ref_held', 'pending']]);
  assert.deepEqual([row(d, 'g0').valid_to, row(d, 'g0').superseded_by, row(d, 'gb').status, row(d, 'rr')], ['t4', 'ga', 'held', undefined]);
  assert.deepEqual(cacheProblems(d), []);
});

test('排列：只有版本 1 的取代與失效，每種到達順序相同，結果跟 7a 一樣（沒有衝突、valid_to 取最早）', () => {
  const tail = [v1sup('v1', '山上', 't5', 20), inv('t3', 21, {}, 'B'), v1sup('v2', '船上', 't7', 22, 'C')];
  const { d, count } = assertEveryArrival([...baseOps(), f0], tail);
  assert.equal(count, 6);
  assert.equal(d.conflicts.length, 0);
  assert.equal(row(d, 'f0').valid_to, 't3');
  assert.deepEqual(d.facts.map((f) => f.status), ['active', 'active', 'active']);
});

test('版本 1 沒有衝突紀錄時重播結果不變：同一組版本 1 操作，新程式與 7a 的程式（8065cb8）的 facts、conflicts 逐欄相同（新欄位除外）', async (t) => {
  const old = await oldCore('8065cb8');
  if (!old) return t.skip('拿不到 8065cb8');
  const f1 = mkOp('remember', { factId: 'f1', subjectId: 'e2', predicate: '持有', objectText: '鑰匙', validFrom: 't2', validTo: 't8', audience: 'public' }, 11);
  const ops = [...baseOps(), f0, f1, v1sup('v1', '山上', 't5', 20), inv('t3', 21, {}, 'B'), v1sup('v2', '船上', 't7', 22, 'C'),
    mkOp('invalidate', { factId: 'f1', at: 't6', by: 'v1' }, 23), mkOp('invalidate', { factId: 'nope', at: 't6' }, 24),
    mkOp('remember', { factId: 'v3', subjectId: 'e3', predicate: '住在', objectText: '橋邊', validFrom: 't4', audience: 'public', supersedes: ['f1', 'nope'] }, 25),
    mkOp('set_chapters', { chapters: ['t0', 't1', 't2', 't5', 't3', 't4', 't6', 't7', 't8', 't9', 't10'] }, 26)];
  const pick = (db) => ({
    facts: db.prepare('SELECT * FROM facts ORDER BY id').all().map(({ status, route, own_valid_to, held_by, created_v, canon, work, corrected_by, source_ref_json, doc_state, decision_json, decision_op, prior_canon, relayed, stance, content_only, contradicts, ...r }) => {
      // Task 8、Task 9、Task 10 的新欄位：版本 1 的事實一律空值（relayed 預設 0；不是只被排除掉；舊程式的表沒有這些欄位）
      assert.deepEqual([canon, work, corrected_by, source_ref_json, doc_state, decision_json, decision_op, prior_canon].map((v) => v ?? null), [null, null, null, null, null, null, null, null]);
      assert.equal(relayed ?? 0, 0);
      return { ...r };
    }),
    conflicts: db.prepare('SELECT * FROM conflicts ORDER BY id').all().map((r) => ({ ...r })),
  });
  const a = openDb(':memory:'); rebuildAll(a, ops);
  const b = old.openDb(':memory:'); old.rebuildAll(b, ops);
  const [x, y] = [pick(a), pick(b)];
  assert.ok(x.facts.length === 5 && x.conflicts.length === 0);
  assert.deepEqual(x, y);
  a.close(); b.close();
});

test('決議後重播：keep_first 是永久決議，整份重建、晚到更早的取代之後，後到者的新事實仍是 held、不外漏', () => {
  const ops = [...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't4', 21, 'B'), pick('op-B-0021', 'keep_first', 30)];
  let d = assertThreeWay(ops, { late: ['op-B-0021'] });
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.status, c.resolution]), [['op-B-0021', 'resolved', 'keep_first']]);
  assert.deepEqual([row(d, 'fa').status, row(d, 'fb').status, row(d, 'f0').superseded_by], ['active', 'held', 'fa']);
  assert.deepEqual(cacheProblems(d), []);
  d = assertThreeWay([...ops, sup('fz', '橋下', 't1', 15, 'C')], { late: ['op-C-0015'] });
  assert.equal(row(d, 'fb').status, 'held');
  assert.equal(row(d, 'f0').superseded_by, 'fz');
  assert.deepEqual(cacheProblems(d), []);
});

test('版本 1 只憑 id 的引用：指向決議後才變 held 的事實（take_second 撤下的先到者、keep_first 之後的後到者），連鎖擱置', () => {
  const v1inv = (factId, k) => mkOp('invalidate', { factId, at: 't8' }, k, { dev: 'C' });
  // take_second 撤下 fa：衝突表登記的是 fb（HELD_TARGET），fa 只能從資料列的 status 認出來
  let d = assertThreeWay([...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B'), pick('op-B-0021', 'take_second', 30), v1inv('fa', 40)]);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'resolved'], ['op-C-0040', 'fact_ref_held', 'pending']]);
  assert.equal(d.conflicts.find((c) => c.id === 'op-C-0040').against, 'op-B-0021');
  assert.equal(row(d, 'fa').valid_to, null);
  // keep_first 之後衝突已結案（不在待決），fb 仍是 held
  d = assertThreeWay([...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B'), pick('op-B-0021', 'keep_first', 30), v1inv('fb', 40)]);
  assert.deepEqual(kinds(d).filter((c) => c[0] === 'op-C-0040'), [['op-C-0040', 'fact_ref_held', 'pending']]);
});

test('查詢的第二道防線：superseded_by 指向不生效的事實時清成 null（正常路徑不會發生，直接改資料庫驗）', () => {
  const ops = [...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B')];
  const s = storeWithOps(ops);
  s.db.prepare("UPDATE facts SET superseded_by = 'fb' WHERE id = 'f0'").run();
  const j = JSON.stringify(s.getEntity('s1', 'e1', { audiences: ['public'] }));
  assert.ok(j.includes('"f0"') && !j.includes('"fb"'), j);
  s.close();
});

test('refreshCache 的規則（直接改資料庫造出正常路徑碰不到的組合）：自帶的結束較早就勝；同一個時間點事件優先', async () => {
  const { refreshCache } = await import('../../core/events.mjs');
  const s = storeWithOps([...baseOps(), f0, sup('fa', '山上', 't5', 20, 'A')]);
  const db = s.db;
  const vt = () => db.prepare("SELECT valid_to, superseded_by FROM facts WHERE id = 'f0'").get();
  db.prepare("UPDATE facts SET own_valid_to = 't3' WHERE id = 'f0'").run();
  refreshCache(db, 'f0');
  assert.deepEqual({ ...vt() }, { valid_to: 't3', superseded_by: null });
  db.prepare("UPDATE facts SET own_valid_to = 't5' WHERE id = 'f0'").run();
  refreshCache(db, 'f0');
  assert.deepEqual({ ...vt() }, { valid_to: 't5', superseded_by: 'fa' });
  s.close();
});

// ---- 第二輪 I1：沒有時間的取代（舊格式 remember 的 supersedes 不給 validFrom）也算「已有生效的取代」----
const unitOps = () => [mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 6, { v: 2 }),
  mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: 'op-A-0006', kind: '章', title: '一', ord: 'b' }, 7, { v: 2 })];
test('第二輪 I1：沒有時間的生效取代之後，再取代同一條事實會擱置成 double_supersede（版本 1、版本 2 的 remember 各一）', () => {
  const undatedV1 = mkOp('remember', { factId: 'fa', subjectId: 'e1', predicate: '住在', objectText: '山上', audience: 'public', supersedes: ['f0'] }, 15);
  const undatedV2 = mkOp('remember', { factId: 'fa', subjectId: 'c', subjectKind: 'unit', subjectGen: 'op-A-0007', predicate: '揭露',
    object: { kind: 'text', text: '山上' }, audience: 'public', supersedes: ['f0'], supersedesGen: ['op-A-0010'] }, 15, { v: 2 });
  for (const [name, undated] of [['版本 1', undatedV1], ['版本 2', undatedV2]]) {
    const { d } = assertEveryArrival([...baseOps(), ...unitOps(), f0], [undated, sup('fb', '船上', 't4', 21, 'B')]);
    assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'pending']], name);
    assert.equal(d.conflicts[0].against, 'op-A-0015:s0', name);
    assert.deepEqual([row(d, 'fb').status, row(d, 'f0').superseded_by, row(d, 'f0').valid_to], ['held', 'fa', null], name);
    assert.deepEqual(cacheProblems(d), [], name);
  }
});

test('第二輪 I1：cacheProblems 抓得到同一條事實有兩筆生效的取代（含沒有時間的那筆）', () => {
  const d = assertThreeWay([...baseOps(), f0, mkOp('remember', { factId: 'fa', subjectId: 'e1', predicate: '住在', objectText: '山上', audience: 'public', supersedes: ['f0'] }, 15)]);
  assert.deepEqual(cacheProblems(d), []);
  const bad = JSON.parse(JSON.stringify(d));
  bad.fact_events.push({ ...bad.fact_events.find((e) => e.kind === 'supersede'), id: 'x', at: 't4', by_fact: 'fb', src: 'v2' });
  assert.ok(cacheProblems(bad).some((p) => /兩筆以上生效的取代/.test(p)), JSON.stringify(cacheProblems(bad)));
});

test('第二輪 I1：Store.supersede 遇到沒有時間的生效取代，拒絕並指向取代它的那條', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2' }).factId;
  const w = s.createUnit('s1', { kind: 'work', title: '作品' });
  const { factId: g } = s.remember('s1', { ...W, subject: { kind: 'unit', id: w }, predicate: '揭露', objectText: '其實住山上', supersedes: [f] });
  const ev = s.db.prepare("SELECT at, status FROM fact_events WHERE fact_id = ? AND kind = 'supersede'").get(f);
  assert.deepEqual({ ...ev }, { at: null, status: 'active' });
  assert.throws(() => s.supersede('s1', f, { ...W, at: 't6', objectText: '船上' }), { message: new RegExp(`^這條事實已經被 ${g} 取代，請改取代那一條$`) });
  s.close();
});

// ---- 第二輪 I2：涉及版本 2 事件的事實，own_valid_to 也算時間點的引用 ----
test('第二輪 I2：快取被取代蓋過的 own_valid_to 指的點不能移除（移除、版本 2 整份清單、Store）；只有版本 1 事件的照 7a', (t) => {
  quiet(t);
  const g8 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't0', validTo: 't8', audience: 'public' }, 10);
  const base = [...baseOps(), g8, sup('fa', '山上', 't4', 20)];
  let d = assertThreeWay(base);
  assert.deepEqual([row(d, 'f0').valid_to, row(d, 'f0').own_valid_to], ['t4', 't8']);
  const rm = mkOp('remove_time_point', { id: 't8', fromNode: seedNode('t8') }, 30, { dev: 'B', v: 2 });
  d = assertThreeWay([...base, rm]);
  assert.deepEqual(kinds(d), [['op-B-0030', 'time_point_violation', 'pending']]);
  assert.ok(JSON.parse(d.spaces[0].chapters_json).includes('t8'));
  assert.deepEqual(cacheProblems(d), []);
  const list = mkOp('set_chapters', { chapters: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't9', 't10'] }, 30, { dev: 'B', v: 2 });
  d = assertThreeWay([...base, list]);
  assert.deepEqual(kinds(d), [['op-B-0030', 'time_list_overwrite', 'pending']]);
  // 只有版本 1 事件：版本 1 的失效蓋過 own_valid_to，版本 1 的整份清單照舊能拿掉 t8
  const v1list = mkOp('set_chapters', { chapters: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't9', 't10'] }, 30);
  d = assertThreeWay([...baseOps(), g8, inv('t4', 20), v1list]);
  assert.equal(d.conflicts.length, 0);
  // Store
  const { s, 甲 } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0', validTo: 't8' }).factId;
  s.supersede('s1', f, { ...W, at: 't4', objectText: '山上' });
  assert.throws(() => s.removeTimePoint('s1', 't8'), /已被引用/);
  assert.throws(() => s.setChapters('s1', ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't9', 't10']), /t8/);
  s.close();
});

test('第二輪 I2：cacheProblems 抓得到涉及版本 2 事件的事實，own_valid_to 指向不在清單的時間點', () => {
  const g8 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't0', validTo: 't8', audience: 'public' }, 10);
  const d = assertThreeWay([...baseOps(), g8, sup('fa', '山上', 't4', 20)]);
  assert.deepEqual(cacheProblems(d), []);
  const bad = JSON.parse(JSON.stringify(d));
  bad.spaces[0].chapters_json = JSON.stringify(JSON.parse(bad.spaces[0].chapters_json).filter((c) => c !== 't8'));
  assert.ok(cacheProblems(bad).some((p) => /own_valid_to.+t8.+不在清單/.test(p)), JSON.stringify(cacheProblems(bad)));
});

// ---- 第二輪 I3：list_events 照可見範圍 ----
test('第二輪 I3：listEvents 要帶 audiences；事件指向看不到的事實時 byFact 清成 null 並標 hidden；對象看不到就整串不列', () => {
  const secret = mkOp('remember', { factId: 'secret-id', subjectId: 'e1', predicate: '住在', objectText: '密室', validFrom: 't4', audience: 'person:e1' }, 11);
  const priv = mkOp('remember', { factId: 'p0', subjectId: 'e1', predicate: '喜歡', objectText: '甜點', validFrom: 't0', audience: 'person:e1' }, 12);
  const ops = [...baseOps(), f0, secret, priv, mkOp('invalidate', { factId: 'f0', at: 't4', by: 'secret-id' }, 20),
    mkOp('invalidate', { factId: 'p0', at: 't6' }, 21), sup('fa', '山上', 't2', 22, 'A', { oldFactId: 'f0' }), sup('fb', '船上', 't1', 23, 'B')];
  const s = storeWithOps(ops);
  assert.throws(() => s.listEvents('s1', 'f0'), /audiences|可見範圍/);
  const pub = s.listEvents('s1', 'f0', { audiences: ['public'] });
  assert.ok(!JSON.stringify(pub).includes('secret-id'), JSON.stringify(pub));
  assert.deepEqual(pub.map((e) => [e.kind, e.at, e.byFact, e.hidden ?? false, e.status]),
    [['end', 't4', null, true, 'active'], ['supersede', 't2', 'fa', false, 'active'], ['supersede', 't1', null, true, 'held']]);
  const me = s.listEvents('s1', 'f0', { audiences: ['public', 'person:e1'] });
  assert.deepEqual(me.map((e) => e.byFact), ['secret-id', 'fa', null]); // fb 是 held，誰都看不到
  assert.deepEqual(s.listEvents('s1', 'p0', { audiences: ['public'] }), []);
  assert.equal(s.listEvents('s1', 'p0', { audiences: ['person:e1'] }).length, 1);
  assert.deepEqual(s.listEvents('s1', 'fb', { audiences: ['public'] }), []);
  s.close();
});

// ---- 第二輪 I4：版本 2 remember 的 supersedes 遇到已有生效的取代，擱置成 double_supersede ----
const rv2 = (factId, at, k, dev = 'A', olds = ['f0'], gens = ['op-A-0010']) => mkOp('remember', { factId, subjectId: 'e1', predicate: '住在',
  object: { kind: 'text', text: factId }, audience: 'public', validFrom: at, validFromGen: seedNode(at), supersedes: olds, supersedesGen: gens }, k, { dev, v: 2 });

test('第二輪 I4：兩筆版本 2 remember 各自取代同一條事實，後到者擱置成 double_supersede、新事實 held；每種到達順序相同', () => {
  const { d } = assertEveryArrival([...baseOps(), f0], [rv2('fa', 't2', 20), rv2('fb', 't3', 21, 'B')]);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'pending']]);
  assert.equal(d.conflicts[0].against, 'op-A-0020:s0');
  assert.deepEqual(ev(d), [['op-A-0020:s0', 'f0', 'supersede', 't2', 'fa', 'active'], ['op-B-0021:s0', 'f0', 'supersede', 't3', 'fb', 'held']]);
  assert.deepEqual([row(d, 'fb').status, row(d, 'fb').held_by, row(d, 'f0').valid_to, row(d, 'f0').superseded_by], ['held', 'op-B-0021', 't2', 'fa']);
  assert.deepEqual(cacheProblems(d), []);
  // 版本 1 照 7a：後到者的事件 ignored、沒有衝突、新事實照常生效
  const d1 = assertThreeWay([...baseOps(), f0, v1sup('fa', '山上', 't2', 20), v1sup('fb', '船上', 't3', 21, 'B')]);
  assert.equal(d1.conflicts.length, 0);
  assert.deepEqual([ev(d1)[1][5], row(d1, 'fb').status], ['ignored', 'active']);
});

test('第二輪 I4：remember 的 double_supersede 決議：take_second、keep_both；supersedes 有好幾條時整筆一起生效', () => {
  let { d } = assertEveryArrival([...baseOps(), f0], [rv2('fa', 't2', 20), rv2('fb', 't3', 21, 'B'), pick('op-B-0021', 'take_second', 30)]);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'resolved']]);
  assert.deepEqual([row(d, 'fa').status, row(d, 'fb').status, row(d, 'f0').valid_to, row(d, 'f0').superseded_by], ['held', 'active', 't3', 'fb']);
  assert.deepEqual(cacheProblems(d), []);
  ({ d } = assertEveryArrival([...baseOps(), f0], [rv2('fa', 't2', 20), rv2('fb', 't3', 21, 'B'), pick('op-B-0021', 'keep_both', 30)]));
  assert.deepEqual([row(d, 'fa').valid_to, row(d, 'fa').superseded_by, row(d, 'fb').status, row(d, 'f0').superseded_by], ['t3', 'fb', 'active', 'fa']);
  assert.deepEqual(cacheProblems(d), []);
  // supersedes 兩條，只有 f0 被擋：整筆擱置，兩條事件都 held；take_second 之後兩條都生效
  const g0 = mkOp('remember', { factId: 'g0', subjectId: 'e2', predicate: '持有', objectText: '鑰匙', validFrom: 't0', audience: 'public' }, 11);
  const both = rv2('fb', 't3', 21, 'B', ['f0', 'g0'], ['op-A-0010', 'op-A-0011']);
  d = assertThreeWay([...baseOps(), f0, g0, rv2('fa', 't2', 20), both]);
  assert.deepEqual(ev(d).filter((e) => e[0].startsWith('op-B')).map((e) => e[5]), ['held', 'held']);
  assert.equal(row(d, 'g0').valid_to, null);
  d = assertThreeWay([...baseOps(), f0, g0, rv2('fa', 't2', 20), both, pick('op-B-0021', 'take_second', 30)]);
  assert.deepEqual([row(d, 'f0').superseded_by, row(d, 'g0').superseded_by, row(d, 'g0').valid_to], ['fb', 'fb', 't3']);
  assert.deepEqual(cacheProblems(d), []);
});

test('第二輪 I4：Store.remember（小說空間寫版本 2）取代已被取代的事實：拒絕，沒有寫入', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't1' }).factId;
  s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't3', supersedes: [f] });
  const n = s.oplog.readAll().length;
  assert.throws(() => s.remember('s1', { ...W, subjectId: 甲, predicate: '住在', objectText: '船上', validFrom: 't5', supersedes: [f] }), /double_supersede/);
  assert.equal(s.oplog.readAll().length, n);
  s.close();
});

test('第二輪 I1：沒有時間的取代擋住後到者時的決議：keep_both 之後舊事實的 superseded_by 仍指向沒有時間的那筆；take_second 改指後到者', () => {
  const undated = mkOp('remember', { factId: 'fa', subjectId: 'e1', predicate: '住在', objectText: '山上', audience: 'public', supersedes: ['f0'] }, 15);
  let d = assertThreeWay([...baseOps(), f0, undated, sup('fb', '船上', 't4', 21, 'B'), pick('op-B-0021', 'keep_both', 30)]);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'resolved']]);
  assert.deepEqual([row(d, 'f0').valid_to, row(d, 'f0').superseded_by, row(d, 'fa').valid_to, row(d, 'fa').superseded_by], [null, 'fa', 't4', 'fb']);
  assert.deepEqual(cacheProblems(d), []);
  d = assertThreeWay([...baseOps(), f0, undated, sup('fb', '船上', 't4', 21, 'B'), pick('op-B-0021', 'take_second', 30)]);
  assert.deepEqual([row(d, 'f0').valid_to, row(d, 'f0').superseded_by, row(d, 'fa').status], ['t4', 'fb', 'held']);
  assert.deepEqual(cacheProblems(d), []);
});

// ---- 第三輪 1：版本 1 的例外只限相關事件全是版本 1 ----
test('第三輪 1：版本 2 沒有時間的取代之後，版本 1 的 remember 再取代同一條事實：擱置成 double_supersede（混用版本不走版本 1 例外）', () => {
  const fa = mkOp('remember', { factId: 'fa', subjectId: 'c', subjectKind: 'unit', subjectGen: 'op-A-0007', predicate: '揭露',
    object: { kind: 'text', text: '山上' }, audience: 'public', supersedes: ['f0'], supersedesGen: ['op-A-0010'] }, 15, { v: 2 });
  const { d } = assertEveryArrival([...baseOps(), ...unitOps(), f0], [fa, v1sup('fb', '船上', 't4', 21, 'B')]);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'pending']]);
  assert.deepEqual([row(d, 'fb').status, row(d, 'f0').superseded_by, row(d, 'f0').valid_to], ['held', 'fa', null]);
  assert.deepEqual(ev(d).map((e) => e[5]), ['active', 'held']);
  assert.deepEqual(cacheProblems(d), []);
  // 決議：take_second 撤下 fa、fb 生效
  const d2 = assertThreeWay([...baseOps(), ...unitOps(), f0, fa, v1sup('fb', '船上', 't4', 21, 'B'), pick('op-B-0021', 'take_second', 30)]);
  assert.deepEqual([row(d2, 'fa').status, row(d2, 'fb').status, row(d2, 'f0').valid_to, row(d2, 'f0').superseded_by], ['held', 'active', 't4', 'fb']);
  assert.deepEqual(cacheProblems(d2), []);
  // 對照：全是版本 1 時照 7a（第二筆生效、沒有衝突）
  const v1undated = mkOp('remember', { factId: 'fa', subjectId: 'e1', predicate: '住在', objectText: '山上', audience: 'public', supersedes: ['f0'] }, 15);
  const d3 = assertThreeWay([...baseOps(), f0, v1undated, v1sup('fb', '船上', 't4', 21, 'B')]);
  assert.equal(d3.conflicts.length, 0);
  assert.equal(row(d3, 'f0').superseded_by, 'fb');
});

// ---- 第三輪 2、3、6：決議逐條重查、依賴不排除本次會撤下的事實、多條改接同一條 ----
const g0at = (from, k = 11) => mkOp('remember', { factId: 'g0', subjectId: 'e2', predicate: '持有', objectText: '鑰匙', validFrom: from, audience: 'public' }, k);
test('第三輪 2：整筆決議時，沒被擋住的那條也重查時間先後：時間點被移動過、會倒置就整筆不套、維持待決', () => {
  for (const choice of ['take_second', 'keep_both']) {
    const both = rv2('fb', 't3', 21, 'B', ['f0', 'g0'], ['op-A-0010', 'op-A-0011']);
    const mv = mkOp('move_time_point', { id: 't2', after: 't4', fromNode: seedNode('t2') }, 25, { dev: 'C', v: 2 });
    const { d } = assertEveryArrival([...baseOps(), f0, g0at('t2')], [sup('fa', '山上', 't1', 20), both, mv, pick('op-B-0021', choice, 30)]);
    assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'pending']], choice);
    assert.match(d.conflicts[0].detail, /g0/, choice);
    assert.deepEqual([row(d, 'g0').valid_to, row(d, 'fb').status], [null, 'held'], choice);
    assert.deepEqual(cacheProblems(d), [], choice);
  }
});

test('第三輪 3：take_second 要撤下的先到者，被這筆自己的另一條事件引用：不撤、維持待決；cacheProblems 抓得到生效事件指向不生效的事實', () => {
  const both = rv2('fb', 't3', 21, 'B', ['f0', 'fa'], ['op-A-0010', 'op-A-0020']);
  const { d } = assertEveryArrival([...baseOps(), f0], [sup('fa', '山上', 't2', 20), both, pick('op-B-0021', 'take_second', 30)]);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'pending']]);
  assert.match(d.conflicts[0].detail, /引用/);
  assert.deepEqual([row(d, 'fa').status, row(d, 'fb').status], ['active', 'held']);
  assert.deepEqual(cacheProblems(d), []);
  const bad = JSON.parse(JSON.stringify(d));
  bad.facts.find((f) => f.id === 'fa').status = 'held';
  assert.ok(cacheProblems(bad).some((p) => /生效的事件 .+ 指向不生效的事實 fa/.test(p)), JSON.stringify(cacheProblems(bad)));
});

test('第三輪 6：先到者一次取代兩條、後到者也取代那兩條，keep_both 把兩條都接到先到者的新事實上：不被自己剛接上的那條擋住，只留一筆生效', () => {
  const fa = rv2('fa', 't2', 20, 'A', ['f0', 'g0'], ['op-A-0010', 'op-A-0011']);
  const fb = rv2('fb', 't4', 21, 'B', ['f0', 'g0'], ['op-A-0010', 'op-A-0011']);
  const { d } = assertEveryArrival([...baseOps(), f0, g0at('t0')], [fa, fb, pick('op-B-0021', 'keep_both', 30)]);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'resolved']]);
  assert.deepEqual([row(d, 'fa').valid_to, row(d, 'fa').superseded_by, row(d, 'fb').status], ['t4', 'fb', 'active']);
  assert.deepEqual(ev(d).filter((e) => e[0].startsWith('op-B')).map((e) => [e[1], e[5]]), [['fa', 'active'], ['fa', 'ignored']]);
  assert.deepEqual(cacheProblems(d), []);
});

// ---- 第三輪 4：版本 2 以上建立的事實，own_valid_to 一律算時間點的引用 ----
test('第三輪 4：版本 2 建立的事實被版本 1 失效蓋過結束點：原本的結束點不能移除（移除、版本 2 整份清單）；之後的取代照常', (t) => {
  quiet(t);
  const g = mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', audience: 'public', object: { kind: 'text', text: '城裡' },
    validFrom: 't0', validFromGen: seedNode('t0'), validTo: 't8', validToGen: seedNode('t8') }, 10, { v: 2 });
  const base = [...baseOps(), g, mkOp('invalidate', { factId: 'g0', at: 't4' }, 20)];
  let d = assertThreeWay(base);
  assert.deepEqual([row(d, 'g0').valid_to, row(d, 'g0').own_valid_to, row(d, 'g0').created_v], ['t4', 't8', 2]);
  d = assertThreeWay([...base, mkOp('remove_time_point', { id: 't8', fromNode: seedNode('t8') }, 30, { dev: 'B', v: 2 })]);
  assert.deepEqual(kinds(d), [['op-B-0030', 'time_point_violation', 'pending']]);
  d = assertThreeWay([...base, mkOp('set_chapters', { chapters: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't9', 't10'] }, 30, { dev: 'B', v: 2 })]);
  assert.deepEqual(kinds(d), [['op-B-0030', 'time_list_overwrite', 'pending']]);
  d = assertThreeWay([...base, mkOp('supersede', { oldFactId: 'g0', oldFactGen: 'op-A-0010', at: 't3', atGen: seedNode('t3'), route: null,
    fact: { factId: 'ga', subjectId: 'e1', predicate: '住在', objectText: '山上', audience: 'public' } }, 30, { v: 2 })]);
  assert.equal(d.conflicts.length, 0);
  assert.equal(row(d, 'g0').valid_to, 't3');
  // 版本 1 建立的照舊：版本 1 的整份清單能拿掉蓋過的結束點
  const v1f = mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't0', validTo: 't8', audience: 'public' }, 10);
  d = assertThreeWay([...baseOps(), v1f, mkOp('invalidate', { factId: 'g0', at: 't4' }, 20),
    mkOp('set_chapters', { chapters: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't9', 't10'] }, 30)]);
  assert.equal(d.conflicts.length, 0);
  assert.equal(row(d, 'g0').created_v, 1);
});

test('第三輪 4：cacheProblems 抓得到版本 2 建立、沒有任何事件的事實，own_valid_to 指向不在清單的時間點', () => {
  const g = mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', audience: 'public', object: { kind: 'text', text: '城裡' },
    validFrom: 't0', validFromGen: seedNode('t0'), validTo: 't8', validToGen: seedNode('t8') }, 10, { v: 2 });
  const d = assertThreeWay([...baseOps(), g, mkOp('invalidate', { factId: 'g0', at: 't4' }, 20)]);
  const bad = JSON.parse(JSON.stringify(d));
  bad.spaces[0].chapters_json = JSON.stringify(JSON.parse(bad.spaces[0].chapters_json).filter((c) => c !== 't8'));
  assert.ok(cacheProblems(bad).some((p) => /own_valid_to 是 t8，不在清單裡/.test(p)), JSON.stringify(cacheProblems(bad)));
});

// ---- 第三輪 5：衝突清單照可見範圍 ----
test('第三輪 5：listConflicts 要帶 audiences；相關事實全看不到的不列、部分看不到的在說明換成「（看不到的事實）」；衝突帶結構化的相關事實', (t) => {
  quiet(t);
  const P = 'person:e1';
  const old = mkOp('remember', { factId: 'private-old', subjectId: 'e1', predicate: '住在', objectText: '密室', validFrom: 't0', audience: P }, 10);
  const pv = (factId, at, k, dev, aud = P) => mkOp('remember', { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: factId }, audience: aud,
    validFrom: at, validFromGen: seedNode(at), supersedes: ['private-old'], supersedesGen: ['op-A-0010'] }, k, { dev, v: 2 });
  // 公開的舊事實、公開的先到者、私下的後到者
  const pub = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '持有', objectText: '鑰匙', validFrom: 't0', audience: 'public' }, 11);
  const pubSup = (factId, at, k, dev, aud) => mkOp('remember', { factId, subjectId: 'e1', predicate: '持有', object: { kind: 'text', text: factId }, audience: aud,
    validFrom: at, validFromGen: seedNode(at), supersedes: ['f0'], supersedesGen: ['op-A-0011'] }, k, { dev, v: 2 });
  // 私下事實被版本 2 的整份清單倒置（說明裡會出現它的 id，衝突本身沒有相關事實）
  const pr = mkOp('remember', { factId: 'p-range', subjectId: 'e1', predicate: '在', objectText: '某處', validFrom: 't2', validTo: 't3', audience: P }, 12);
  const list = mkOp('set_chapters', { chapters: ['t0', 't1', 't3', 't2', 't4', 't5', 't6', 't7', 't8', 't9', 't10'] }, 40, { dev: 'C', v: 2 });
  const s = storeWithOps([...baseOps(), old, pub, pr, pv('private-first', 't2', 20, 'A'), pv('private-second', 't3', 21, 'B'),
    pubSup('pa', 't2', 22, 'A', 'public'), pubSup('pb', 't3', 23, 'B', P), list]);
  assert.throws(() => s.listConflicts('s1'), /audiences|可見範圍/);
  const allIds = s.listConflicts('s1', { audiences: ['public', P] });
  assert.deepEqual(allIds.map((c) => c.conflictId), ['op-B-0021', 'op-B-0023', 'op-C-0040']);
  assert.deepEqual(allIds[0].facts, ['private-old', 'private-first', 'private-second']);
  assert.match(allIds[0].detail, /private-old/);
  const pubView = s.listConflicts('s1', { audiences: ['public'] });
  // 第四輪 2：非全部範圍只拿固定樣板；沒有相關事實的衝突（整份清單）不列
  assert.equal(pubView.length, 1);
  const j = JSON.stringify(pubView);
  for (const secret of ['private-', 'pb', 'p-range', 'op-']) assert.ok(!j.includes(secret), `公開範圍看得到 ${secret}：${j}`);
  assert.deepEqual(pubView[0].facts, ['f0', 'pa']);
  assert.equal(pubView[0].hiddenFacts, 1);
  s.close();
});

// ---- 第四輪 1：衝突的相關對象預設拒絕（判定不了就算看不到）、遞迴追到被擱置操作要建立的事實、決議時加入的依賴寫回 ----
const PV = 'person:e1';
const vis = (s, aud) => s.listConflicts('s1', { audiences: aud });
test('第四輪 1：沒寫進 facts 的私下事實（建立被擱置），公開事實引用它跟著擱置：公開範圍兩條都看不到（Task 10 第四輪：客體引用看不到的整筆看不到）', () => {
  const rm = mkOp('remove_time_point', { id: 't2', fromNode: seedNode('t2') }, 15, { dev: 'B', v: 2 });
  const secret = mkOp('remember', { factId: 'secret-unwritten', subjectId: 'e1', predicate: '藏著', object: { kind: 'text', text: '信' }, audience: PV,
    validFrom: 't2', validFromGen: seedNode('t2') }, 16, { v: 2 });
  const pubRef = mkOp('remember', { factId: 'public-ref', subjectId: 'e2', predicate: '知道', objectFact: 'secret-unwritten', audience: 'public' }, 17);
  const s = storeWithOps([...baseOps(), rm, secret, pubRef]);
  const author = vis(s, ['public', PV]);
  assert.deepEqual(author.map((c) => c.conflictId), ['op-A-0016', 'op-A-0017']);
  const pub = vis(s, ['public']);
  // Task 10 第四輪：公開那條的客體引用私下事實，整筆看不到（預設拒絕），兩筆衝突公開範圍都不列
  assert.deepEqual(pub, []);
  assert.ok(!JSON.stringify(pub).includes('secret-unwritten'), JSON.stringify(pub));
  s.close();
});

test('第四輪 1：從來不存在的 id 算看不到：全私下的取代競爭夾一個不存在的 id，公開範圍不列', () => {
  const old = mkOp('remember', { factId: 'private-old', subjectId: 'e1', predicate: '住在', objectText: '密室', validFrom: 't0', audience: PV }, 10);
  const first = mkOp('remember', { factId: 'private-first', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '甲處' }, audience: PV,
    validFrom: 't2', validFromGen: seedNode('t2'), supersedes: ['private-old'], supersedesGen: ['op-A-0010'] }, 20, { v: 2 });
  const second = mkOp('remember', { factId: 'private-second', subjectId: 'e1', predicate: '住在', objectText: '乙處', validFrom: 't3', audience: PV,
    supersedes: ['private-old', 'never-existed'] }, 21, { dev: 'B' });
  const s = storeWithOps([...baseOps(), old, first, second]);
  assert.equal(vis(s, ['public', PV]).length, 1);
  assert.deepEqual(vis(s, ['public']), []);
  s.close();
});

test('第四輪 1：決議時才發現的依賴（別的空間的私下事實引用先到者）寫回相關事實，公開範圍算進 hiddenFacts', () => {
  const s2 = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] }, 30, { space: 's2' });
  const dep = mkOp('remember', { factId: 'private-dependency', subjectId: 'e1', predicate: '記得', objectFact: 'fa', audience: PV }, 31, { space: 's2' });
  const s = storeWithOps([...baseOps(), f0, sup('fa', '山上', 't2', 20), sup('fb', '船上', 't3', 21, 'B'), s2, dep, pick('op-B-0021', 'take_second', 40)]);
  const author = vis(s, ['public', PV]);
  assert.equal(author.length, 1);
  assert.ok(author[0].facts.includes('private-dependency'), JSON.stringify(author));
  const pub = vis(s, ['public']);
  assert.equal(pub.length, 1);
  assert.equal(pub[0].hiddenFacts, 1);
  assert.ok(!JSON.stringify(pub).includes('private-dependency'), JSON.stringify(pub));
  s.close();
});

// ---- 第四輪 2：不是全部範圍的呼叫者只拿結構化欄位產生的固定樣板 ----
test('第四輪 2：私下的先到者、公開的後到者競爭取代：公開範圍拿不到說明自由文字、against、操作 id、事件 id；作者本人照舊看全部', () => {
  const old = mkOp('remember', { factId: 'private-old', subjectId: 'e1', predicate: '住在', objectText: '密室', validFrom: 't0', audience: PV }, 10);
  const mk = (factId, at, k, dev, aud) => mkOp('supersede', { oldFactId: 'private-old', oldFactGen: 'op-A-0010', at, atGen: seedNode(at), route: null,
    fact: { factId, subjectId: 'e1', predicate: '住在', objectText: factId, audience: aud } }, k, { dev, v: 2 });
  const s = storeWithOps([...baseOps(), old, mk('private-first', 't2', 20, 'A', PV), mk('public-second', 't3', 21, 'B', 'public')]);
  const author = vis(s, ['public', PV]);
  assert.deepEqual([author[0].conflictId, author[0].against], ['op-B-0021', 'op-A-0020']);
  assert.match(author[0].detail, /private-old/);
  const pub = vis(s, ['public']);
  assert.equal(pub.length, 1);
  assert.deepEqual(Object.keys(pub[0]).sort(), ['detail', 'facts', 'hiddenFacts', 'kind', 'resolution', 'status']);
  assert.deepEqual([pub[0].facts, pub[0].hiddenFacts], [['public-second'], 2]);
  const j = JSON.stringify(pub);
  for (const secret of ['private-', 'op-', ':s0']) assert.ok(!j.includes(secret), `公開範圍看得到 ${secret}：${j}`);
  assert.match(pub[0].detail, /public-second/);
  s.close();
});

test('第四輪 2：決議時寫進說明的別的空間私下依賴，公開範圍的說明裡沒有它；沒有相關事實的衝突（時間點類）只對全部範圍列', () => {
  const s2 = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] }, 30, { space: 's2' });
  const dep = mkOp('remember', { factId: 'private-dependency', subjectId: 'e1', predicate: '記得', objectFact: 'fa', audience: PV }, 31, { space: 's2' });
  const clash = [mkOp('insert_time_point', { id: 'tx', after: 't1', afterGen: seedNode('t1') }, 50, { v: 2 }),
    mkOp('insert_time_point', { id: 'tx', after: 't2', afterGen: seedNode('t2') }, 51, { dev: 'B', v: 2 })];
  const s = storeWithOps([...baseOps(), f0, sup('fa', '山上', 't2', 20), sup('fb', '船上', 't3', 21, 'B'), s2, dep, pick('op-B-0021', 'take_second', 40), ...clash]);
  const author = vis(s, ['public', PV]);
  assert.ok(author.some((c) => c.kind === 'time_point_clash'), JSON.stringify(author));
  const pub = vis(s, ['public']);
  assert.deepEqual(pub.map((c) => c.kind), ['double_supersede']);
  assert.ok(!JSON.stringify(pub).includes('private-dependency'), JSON.stringify(pub));
  s.close();
});

// ---- 第五輪 1：作者本人的判定要涵蓋每一張帶 audience 的資料表與被擱置操作寫的 audience ----
test('第五輪 1：私下範圍只出現在紀錄、別名時，只給 public 不算作者本人（episode_clash、別名同 id、時間點相撞都不列）', () => {
  const cases = {
    episode: [mkOp('log_episode', { episodeId: 'secret-episode', at: 't1', source: '對話', audience: PV, body: '甲說的祕密' }, 10),
      mkOp('log_episode', { episodeId: 'secret-episode', at: 't1', source: '對話', audience: 'public', body: '別的' }, 11, { dev: 'B' })],
    alias: [mkOp('add_alias', { aliasId: 'secret-alias', entityId: 'e1', alias: '小甲', audience: PV }, 10),
      mkOp('add_alias', { aliasId: 'secret-alias', entityId: 'e2', alias: '小乙', audience: 'public' }, 11, { dev: 'B' })],
    timepoint: [mkOp('log_episode', { episodeId: 'p-ep', at: 't1', source: '對話', audience: PV, body: '祕密' }, 9),
      f0, mkOp('insert_time_point', { id: 'tx', after: 't1', afterGen: seedNode('t1') }, 50, { v: 2 }),
      mkOp('insert_time_point', { id: 'tx', after: 't2', afterGen: seedNode('t2') }, 51, { dev: 'B', v: 2 })],
  };
  for (const [name, ops] of Object.entries(cases)) {
    const s = storeWithOps([...baseOps(), ...ops]);
    assert.equal(vis(s, ['public', PV]).length, 1, name);
    assert.deepEqual(vis(s, ['public']), [], name);
    s.close();
  }
});

test('第五輪 1：靜態檢查：schema 裡每一張帶 audience 欄位的資料表，放進一個新範圍都會讓只給 public 的呼叫者不算作者本人', async () => {
  const { fullScope } = await import('../../core/query.mjs');
  const db = openDb(':memory:');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    .filter((t) => db.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'audience'));
  assert.ok(tables.length >= 3, JSON.stringify(tables));
  for (const t of tables) {
    db.exec('SAVEPOINT x');
    if (t === 'no_proactive') {
      db.prepare("INSERT INTO no_proactive(kind, ref_id, space, active, audience) VALUES ('fact', 'probe', 's1', 1, 'person:probe')").run();
    } else {
      db.prepare(`INSERT INTO ${t}(id, audience) VALUES ('probe', 'person:probe')`).run();
    }
    assert.equal(fullScope({ db }, ['public']), false, t);
    assert.equal(fullScope({ db }, ['public', 'person:probe']), true, t);
    db.exec('ROLLBACK TO x'); db.exec('RELEASE x');
  }
  // 被擱置操作寫在任何層的 audience 也算
  db.prepare("INSERT INTO conflicts(id, held_json, status) VALUES ('c', ?, 'pending')").run(JSON.stringify({ data: { deep: [{ audience: 'person:deep' }] } }));
  assert.equal(fullScope({ db }, ['public']), false);
  db.close();
});

// ---- 第五輪 2：依賴帶種類（事實／事件），轉換照種類，不憑同 id 猜 ----
test('第五輪 2：私下事實的 id 剛好跟一筆無關的事件同名、引用先到者：take_second 寫回的相關事實是那條私下事實，不是事件的兩端（每一種到達順序）', () => {
  const g0 = mkOp('remember', { factId: 'g0', subjectId: 'e2', predicate: '持有', objectText: '鑰匙', validFrom: 't0', audience: 'public' }, 11);
  const invG = mkOp('invalidate', { factId: 'g0', at: 't5' }, 24, { dev: 'C' });
  const clash = mkOp('remember', { factId: 'op-C-0024', subjectId: 'e1', predicate: '記得', objectFact: 'fa', audience: PV }, 31, { dev: 'D' });
  const { d } = assertEveryArrival([...baseOps(), f0, g0], [sup('fa', '山上', 't2', 20), sup('fb', '船上', 't3', 21, 'B'), invG, clash,
    pick('op-B-0021', 'take_second', 40)]);
  assert.deepEqual(kinds(d), [['op-B-0021', 'double_supersede', 'pending']]);
  assert.deepEqual(JSON.parse(d.conflicts[0].facts_json), ['f0', 'fa', 'fb', 'op-C-0024']);
});
