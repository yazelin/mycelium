// Task 7b：事件表（fact_events）、主線快取（facts.valid_to、superseded_by）、版本 2 的 supersede。
// 原則：寧可誤報不可漏報；版本 1 在沒有衝突紀錄時重播結果不變（7a 的判斷與 UPDATE 照舊，事件只加在 UPDATE 之後）。
// 牽涉重播的一律證明三向相同（assertThreeWay）或每一種到達順序相同（assertEveryArrival）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkOp, baseOps, assertThreeWay } from './helpers/threeway.mjs';
import { cacheProblems } from './helpers/events-check.mjs';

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
