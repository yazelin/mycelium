// Task 8 第二輪（獨立審查 myc-1a2-task8-review1.md 的 C1、I1、I2、I3、M1）。
// 原則同 correct.test.mjs：寧可誤報不可漏報、不可靜默丟資料或丟效果；牽涉重播的一律證明三向相同或每一種到達順序相同。
// 內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';
import { cacheProblems } from './helpers/events-check.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const mkdirs = () => {
  const root = mkTmp('correct-r2-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
function story() {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙某' }).entityId;
  const W1 = s.createUnit('s1', { kind: 'work', title: '原作' });
  return { s, 甲, 乙, W1 };
}
const lastOp = (s, type) => s.oplog.readAll().filter((o) => type == null || o.type === type).sort((a, b) => (a.hlc < b.hlc ? -1 : 1)).at(-1);
const row = (d, id) => d.facts.find((f) => f.id === id);
const ev = (d, id) => d.fact_events.find((e) => e.id === id);
const quiet = (t) => t.mock.method(console, 'warn', () => {});
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;
const fact = (s, id) => ({ ...s.db.prepare('SELECT * FROM facts WHERE id = ?').get(id) });
const recallText = (s, at, audiences = ['public'], extra = {}) => s.recall('s1', { names: ['甲某'], at, audiences, ...extra }).text;
const pick = (id, choice, k = 90, dev = 'A') => mkOp('resolve_conflict', { conflictId: id, choice }, k, { dev, v: 2 });

// 重播用：e1 住在城裡（t2 起，source）
const base = (extra = {}) => mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' },
  validFrom: 't2', validFromGen: seedNode('t2'), audience: 'public', canon: 'source', ...extra }, 10, { v: 4 });
const cor = (k, dev, { factId, text = '村裡', canon = 'source', work, workGen, oldFactId = 'f0', oldFactGen = 'op-A-0010', fact: f = {}, data = {} } = {}) => mkOp('correct', {
  oldFactId, oldFactGen, reason: '原文寫錯', audience: 'public',
  ...(factId ? { fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text }, audience: 'public', canon, ...(work ? { work, workGen } : {}), ...f } } : { canon }),
  ...(work ? { work, workGen } : {}), ...data }, k, { dev, v: 4 });
const sup = (k, dev, { factId, at, text, oldFactId = 'f0', oldFactGen = 'op-A-0010' }) => mkOp('supersede', { oldFactId, oldFactGen, at, atGen: seedNode(at), route: null,
  fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: text ?? factId }, audience: 'public', canon: 'source' } }, k, { dev, v: 4 });
const inv = (k, dev, { at, factId = 'f0', factGen = 'op-A-0010' }) => mkOp('invalidate', { factId, factGen, at, atGen: seedNode(at) }, k, { dev, v: 2 });

// ---- C1-1：更正的新事實沿用舊事實的終止（快取推導，不是寫入當下的快照）----

test('C1：先取代再更正，新事實的結束由快取沿用舊事實的終止（操作不帶 validTo）；t7 只有一種說法', () => {
  const { s, 甲 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', audience: 'public', author: 't' }).factId;
  const y = s.supersede('s1', x, { at: 't6', objectText: '山上', audience: 'public', author: 't' }).factId;
  const r = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source' }, reason: '原作寫錯', audience: 'public' });
  assert.equal('validTo' in lastOp(s, 'correct').data.fact, false);
  const n = fact(s, r.factId);
  assert.deepEqual([n.own_valid_to, n.valid_to, n.superseded_by], [null, 't6', y]);
  assert.match(recallText(s, 't7'), /山上/);
  assert.doesNotMatch(recallText(s, 't7'), /村裡/);
  assert.match(recallText(s, 't3'), /村裡/);
  s.close();
});

test('C1：舊事實的取代在更正之後被決議撤換（double_supersede 改採後到者），新事實的結束跟著變；每種到達順序相同、快取一致', (t) => {
  quiet(t);
  const sa = sup(20, 'A', { factId: 'ga', at: 't4' });
  const sb = sup(21, 'B', { factId: 'gb', at: 't6' });
  const c = cor(30, 'C', { factId: 'n1' });
  const { d } = assertEveryArrival([...baseOps(), base()], [sa, sb, c, pick(sb.id, 'take_second')]);
  assert.deepEqual([row(d, 'f0').valid_to, row(d, 'f0').superseded_by], ['t6', 'gb']);
  assert.deepEqual([row(d, 'n1').valid_to, row(d, 'n1').superseded_by, row(d, 'n1').own_valid_to], ['t6', 'gb', null]);
  assert.deepEqual(cacheProblems(d), []);
  // 還沒決議：沿用先到的取代
  const k = assertThreeWay([...baseOps(), base(), sa, sb, c]);
  assert.deepEqual([row(k, 'n1').valid_to, row(k, 'n1').superseded_by], ['t4', 'ga']);
  assert.deepEqual(cacheProblems(k), []);
});

test('C1：新事實自帶較早的結束時取較早者；舊事實被失效（版本 1、版本 2）也沿用', (t) => {
  quiet(t);
  const own = cor(30, 'C', { factId: 'n1', fact: { validTo: 't3', validToGen: seedNode('t3') } });
  const d = assertThreeWay([...baseOps(), base(), sup(20, 'A', { factId: 'ga', at: 't6' }), own]);
  assert.deepEqual([row(d, 'n1').valid_to, row(d, 'n1').superseded_by], ['t3', null]);
  const d2 = assertThreeWay([...baseOps(), base(), inv(20, 'A', { at: 't5' }), cor(30, 'C', { factId: 'n1' })]);
  assert.deepEqual([row(d2, 'n1').valid_to, row(d2, 'n1').superseded_by], ['t5', null]);
  assert.deepEqual(cacheProblems(d2), []);
  const v1 = mkOp('invalidate', { factId: 'f0', at: 't5' }, 20);
  const d3 = assertThreeWay([...baseOps(), base(), v1, cor(30, 'C', { factId: 'n1' })]);
  assert.deepEqual(row(d3, 'n1').valid_to, 't5');
  assert.deepEqual(cacheProblems(d3), []);
});

test('C1：新事實沿用的取代也擋住對新事實的取代（Store 拒絕、套用層擱置成 double_supersede）', (t) => {
  quiet(t);
  const { s, 甲 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', audience: 'public', author: 't' }).factId;
  s.supersede('s1', x, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
  const n = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source' }, reason: '原作寫錯', audience: 'public' }).factId;
  assert.throws(() => s.supersede('s1', n, { at: 't4', objectText: '海邊', audience: 'public', author: 't' }), /取代/);
  s.close();
  const c = cor(30, 'C', { factId: 'n1' });
  const late = sup(40, 'D', { factId: 'h1', at: 't4', oldFactId: 'n1', oldFactGen: c.id });
  const d = assertThreeWay([...baseOps(), base(), sup(20, 'A', { factId: 'ga', at: 't6' }), c, late]);
  assert.deepEqual(d.conflicts.map((x) => [x.id, x.kind]), [[late.id, 'double_supersede']]);
  assert.equal(row(d, 'h1').status, 'held');
  assert.deepEqual(cacheProblems(d), []);
});

test('C1：cacheProblems 抓得到新事實沒沿用舊事實的終止', () => {
  const d = assertThreeWay([...baseOps(), base(), sup(20, 'A', { factId: 'ga', at: 't6' }), cor(30, 'C', { factId: 'n1' })]);
  assert.deepEqual(cacheProblems(d), []);
  const bad = structuredClone(d);
  Object.assign(bad.facts.find((f) => f.id === 'n1'), { valid_to: null, superseded_by: null });
  assert.ok(cacheProblems(bad).some((p) => p.startsWith('n1')), JSON.stringify(cacheProblems(bad)));
});
