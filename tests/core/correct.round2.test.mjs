// Task 8 第二輪（獨立審查 myc-1a2-task8-review1.md 的 C1、I1、I2、I3、M1）。
// 原則同 correct.test.mjs：寧可誤報不可漏報、不可靜默丟資料或丟效果；牽涉重播的一律證明三向相同或每一種到達順序相同。
// 內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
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
  // Store 自己先擋（訊息是 Store 的，不是套用層擱置後丟回來的）
  assert.throws(() => s.supersede('s1', n, { at: 't4', objectText: '海邊', audience: 'public', author: 't' }), /這條事實是更正後的新事實，它沿用了被更正那條的取代/);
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
  // skipV1Only（只看有版本 2 事件的事實）也照查更正的新事實（它自己沒有事件）
  assert.ok(cacheProblems(bad, { skipV1Only: true }).some((p) => p.startsWith('n1')));
});

// ---- C1-2：已被更正的事實不能再取代、失效（Store 入口拒絕；同步進來的後到者擱置成 corrected_target）----

test('C1（審查 e2）：Store 對不分作品已被更正的事實拒絕 supersede、invalidate、remember.supersedes，指引改對新事實操作；不寫操作', () => {
  const { s, 甲 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', audience: 'public', author: 't' }).factId;
  const r = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source' }, reason: '原作寫錯', audience: 'public' });
  const n = s.oplog.readAll().length;
  const guide = new RegExp(`已經被更正.*${r.factId}`);
  assert.throws(() => s.supersede('s1', x, { at: 't6', objectText: '山上', audience: 'public', author: 't' }), guide);
  assert.throws(() => s.invalidate('s1', x, 't5', null, 'public'), guide);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't6', supersedes: [x], audience: 'public', author: 't' }), guide);
  assert.equal(s.oplog.readAll().length, n);
  // 改對新事實操作：照常生效，t7 只有一種說法
  s.supersede('s1', r.factId, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
  assert.match(recallText(s, 't7'), /山上/);
  assert.doesNotMatch(recallText(s, 't7'), /村裡|城裡/);
  // 只撤回的更正：也拒絕，說明已被撤回
  const g = s.remember('s1', { subjectId: 甲, predicate: '有', objectText: '一把刀', validFrom: 't2', canon: 'source', audience: 'public', author: 't' }).factId;
  s.correct('s1', g, { reason: '寫錯了', canon: 'source', audience: 'public' });
  assert.throws(() => s.invalidate('s1', g, 't5', null, 'public'), /已經被更正.*撤回/);
  s.close();
});

test('C1（審查 e1）：更正與取代並行，後到的取代擱置成 corrected_target（不寫事實與事件）；先取代後更正則新事實沿用；每種到達順序相同', (t) => {
  quiet(t);
  const c = cor(20, 'A', { factId: 'n1' });
  const s1 = sup(21, 'B', { factId: 'y1', at: 't6', text: '山上' });
  const { d } = assertEveryArrival([...baseOps(), base()], [c, s1]);
  assert.deepEqual(d.conflicts.map((x) => [x.id, x.kind, x.against, x.status]), [[s1.id, 'corrected_target', c.id, 'pending']]);
  assert.deepEqual([row(d, 'y1'), ev(d, s1.id), row(d, 'n1').valid_to], [undefined, undefined, null]);
  assert.deepEqual(cacheProblems(d), []);
  // 反過來（取代較早）：更正照常生效，新事實沿用 t6
  const s0 = sup(19, 'B', { factId: 'y1', at: 't6', text: '山上' });
  const r = assertEveryArrival([...baseOps(), base()], [c, s0]);
  assert.deepEqual([r.d.conflicts, row(r.d, 'n1').valid_to, row(r.d, 'n1').superseded_by], [[], 't6', 'y1']);
});

test('C1：corrected_target 的決議。take_second 整筆重查後套到被更正的事實上（新事實沿用終止）；keep_both 不適用；keep_first 永久；每種到達順序相同', (t) => {
  quiet(t);
  const c = cor(20, 'A', { factId: 'n1' });
  const s1 = sup(21, 'B', { factId: 'y1', at: 't6', text: '山上' });
  const { d } = assertEveryArrival([...baseOps(), base()], [c, s1, pick(s1.id, 'take_second')]);
  assert.deepEqual([d.conflicts[0].kind, d.conflicts[0].status, row(d, 'y1').status, ev(d, s1.id).status, row(d, 'n1').valid_to, row(d, 'n1').superseded_by], ['corrected_target', 'resolved', 'active', 'active', 't6', 'y1']);
  assert.deepEqual(cacheProblems(d), []);
  const k = assertThreeWay([...baseOps(), base(), c, s1, pick(s1.id, 'keep_both')]);
  assert.deepEqual([k.conflicts[0].status, row(k, 'y1')], ['pending', undefined]);
  const p = assertThreeWay([...baseOps(), base(), c, s1, pick(s1.id, 'keep_first'), pick(s1.id, 'take_second', 91, 'B')]);
  assert.deepEqual([p.conflicts[0].resolution, row(p, 'y1')], ['keep_first', undefined]);
  // 整筆重查：新事實已經自己被取代（t8），再把舊事實取代在 t6 會讓 t9 有兩種說法：維持待決
  const n1sup = sup(22, 'C', { factId: 'z1', at: 't8', oldFactId: 'n1', oldFactGen: c.id });
  const q = assertThreeWay([...baseOps(), base(), c, s1, n1sup, pick(s1.id, 'take_second')]);
  assert.deepEqual([q.conflicts.find((x) => x.id === s1.id).status, row(q, 'y1')], ['pending', undefined]);
  assert.match(q.conflicts.find((x) => x.id === s1.id).detail, /新事實.*已經被取代/);
});

test('C1：失效（版本 1、2）、remember 的 supersedes（版本 1、4）指向不分作品已被更正的事實，都擱置成 corrected_target；沒有更正時照舊', (t) => {
  quiet(t);
  const c = cor(20, 'A', { factId: 'n1' });
  const v2inv = inv(21, 'B', { at: 't5' });
  const v1inv = mkOp('invalidate', { factId: 'f0', at: 't5' }, 21, { dev: 'B' });
  const v4rem = mkOp('remember', { factId: 'r1', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, validFrom: 't6', validFromGen: seedNode('t6'),
    supersedes: ['f0'], supersedesGen: ['op-A-0010'], audience: 'public', canon: 'source' }, 21, { dev: 'B', v: 4 });
  const v1rem = mkOp('remember', { factId: 'r1', subjectId: 'e1', predicate: '住在', objectText: '山上', validFrom: 't6', supersedes: ['f0'], audience: 'public' }, 21, { dev: 'B' });
  for (const [name, op] of [['版本 2 失效', v2inv], ['版本 1 失效', v1inv], ['版本 4 remember', v4rem], ['版本 1 remember', v1rem]]) {
    const d = assertThreeWay([...baseOps(), base(), c, op]);
    assert.deepEqual(d.conflicts.map((x) => [x.id, x.kind, x.against]), [[op.id, 'corrected_target', c.id]], name);
    assert.deepEqual([row(d, 'f0').valid_to, row(d, 'n1').valid_to, row(d, 'r1')], [null, null, undefined], name);
    // 改採後到者：整筆重查後套用，新事實沿用終止
    const r = assertThreeWay([...baseOps(), base(), c, op, pick(op.id, 'take_second')]);
    assert.deepEqual([r.conflicts[0].status, row(r, 'n1').valid_to], ['resolved', op.type === 'invalidate' ? 't5' : 't6'], name);
    assert.deepEqual(cacheProblems(r), [], name);
  }
  // 沒有更正時照舊（對照）
  const d0 = assertThreeWay([...baseOps(), base(), v1inv]);
  assert.deepEqual([d0.conflicts, row(d0, 'f0').valid_to], [[], 't5']);
});

test('C1：只在作品範圍內被更正的事實仍可取代（原作的時間線要能往下走），範圍內的新事實沿用終止；新事實自己已被取代時，取代舊事實擱置', (t) => {
  quiet(t);
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '續作', ord: 'a' }, 8, { v: 2 });
  const c = cor(20, 'A', { factId: 'n1', work: 'w', workGen: w.id });
  const s1 = sup(21, 'B', { factId: 'y1', at: 't6', text: '山上' });
  const { d } = assertEveryArrival([...baseOps(), w, base()], [c, s1]);
  assert.deepEqual([d.conflicts, row(d, 'y1').status, row(d, 'n1').valid_to], [[], 'active', 't6']);
  const n1sup = sup(21, 'C', { factId: 'z1', at: 't8', oldFactId: 'n1', oldFactGen: c.id });
  const s2 = sup(22, 'B', { factId: 'y1', at: 't6', text: '山上' });
  const q = assertThreeWay([...baseOps(), w, base(), c, n1sup, s2]);
  assert.deepEqual(q.conflicts.map((x) => [x.id, x.kind, x.against]), [[s2.id, 'corrected_target', n1sup.id]]);
  const { s, 甲 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作' });
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', audience: 'public', author: 't' }).factId;
  const r = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source' }, work: W2, reason: '續作改設定', audience: 'public' });
  s.supersede('s1', r.factId, { at: 't8', objectText: '海邊', audience: 'public', author: 't' });
  assert.throws(() => s.supersede('s1', x, { at: 't6', objectText: '山上', audience: 'public', author: 't' }), /要取代的事實 \S+ 的更正後的新事實 \S+ 已經被取代/);
  s.close();
});

// ---- I1、M4：可見範圍不能變寬；correct 的 audience 必填 ----

test('I1（審查 e3）：correct 的 audience 必填（Store、MCP 的必填清單）；新事實沿用舊事實的主詞、謂詞或受詞時，可見範圍不能比舊事實寬', async () => {
  const { s, 甲, 乙 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '藏寶在', objectText: '井底', canon: 'source', audience: 'person:乙', author: 't' }).factId;
  const n = s.oplog.readAll().length;
  assert.throws(() => s.correct('s1', x, { fact: { canon: 'source' }, reason: '改寫' }), /audience|可見範圍/);
  // 審查 e3：public 的新事實沿用私下事實的主詞、謂詞、受詞
  assert.throws(() => s.correct('s1', x, { fact: { audience: 'public', canon: 'source' }, reason: '改寫', audience: 'public' }), /可見範圍.*寬/);
  assert.throws(() => s.correct('s1', x, { fact: { audience: 'public', objectText: '樹下', canon: 'source' }, reason: '改寫', audience: 'public' }), /可見範圍.*寬/);
  assert.throws(() => s.correct('s1', x, { fact: { audience: 'person:丙', objectText: '樹下', canon: 'source' }, reason: '改寫', audience: 'person:乙' }), /可見範圍.*寬/);
  assert.equal(s.oplog.readAll().length, n);
  assert.doesNotMatch(s.recall('s1', { names: ['甲某'], audiences: ['public'] }).text, /井底|樹下/);
  // 沒給就沿用舊事實的可見範圍；同樣或較窄可以
  const r = s.correct('s1', x, { fact: { objectText: '樹下', canon: 'source' }, reason: '改寫', audience: 'person:乙' });
  assert.equal(fact(s, r.factId).audience, 'person:乙');
  const pub = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', audience: 'public', author: 't' }).factId;
  const r2 = s.correct('s1', pub, { fact: { objectText: '村裡', canon: 'source', audience: 'person:乙' }, reason: '只有乙知道', audience: 'public' });
  assert.equal(fact(s, r2.factId).audience, 'person:乙');
  // 主詞、謂詞、受詞都換掉：不算沿用
  const y = s.remember('s1', { subjectId: 甲, predicate: '欠', objectText: '一筆錢', canon: 'source', audience: 'person:乙', author: 't' }).factId;
  s.correct('s1', y, { fact: { subjectId: 乙, predicate: '住在', objectText: '城外', canon: 'source', audience: 'public' }, reason: '記錯人', audience: 'public' });
  s.close();
  const { TOOLS } = await import('../../core/mcp.mjs');
  assert.ok(TOOLS.find((t) => t.name === 'correct').inputSchema.required.includes('audience'));
});

test('M4：supersede、remember.supersedes 用較寬的可見範圍改私下的事實（新事實沿用主詞與謂詞）一律拒絕', () => {
  const { s, 甲 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '藏寶在', objectText: '井底', validFrom: 't2', canon: 'source', audience: 'person:乙', author: 't' }).factId;
  assert.throws(() => s.supersede('s1', x, { at: 't5', objectText: '樹下', audience: 'public', author: 't' }), /可見範圍.*寬/);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '藏寶在', objectText: '樹下', validFrom: 't5', supersedes: [x], audience: 'public', author: 't' }), /可見範圍.*寬/);
  s.supersede('s1', x, { at: 't5', objectText: '樹下', audience: 'person:乙', author: 't' });
  assert.doesNotMatch(s.recall('s1', { names: ['甲某'], at: 't6', audiences: ['public'] }).text, /藏寶/);
  s.close();
});

// ---- I2：看不到舊事實的呼叫者，不比等級、不帶 id；比等級交給套用層 ----

const ULID_RE = /[0-9A-HJKMNP-TV-Z]{26}/;
test('I2（審查 e4）：呼叫者看不到舊事實時 Store 不比等級，照寫操作、回同樣形狀加固定提醒；等級較低的由套用層擱置成 canon_downgrade', () => {
  const { s, 甲 } = story();
  const mk = (o) => s.remember('s1', { subjectId: 甲, predicate: '藏寶在', objectText: o, canon: 'source', audience: 'person:乙', author: 't' }).factId;
  const [x1, x2, x3] = [mk('井底'), mk('樹下'), mk('屋頂')];
  const results = [['proposed', x1], ['derived', x2], ['source', x3]].map(([canon, x]) => s.correct('s1', x, { fact: { objectText: '河邊', canon }, reason: '改寫', audience: 'public' }));
  // 三種等級的回傳形狀與提醒一樣，看不出哪一筆被擱置
  const shape = (r) => JSON.stringify([Object.keys(r).sort(), r.notice, r.affected, r.hiddenAffected]);
  assert.equal(new Set(results.map(shape)).size, 1);
  assert.match(results[0].notice, /作者/);
  const kinds = s.db.prepare("SELECT held_op, kind FROM conflicts ORDER BY held_op").all().map((c) => [c.held_op, c.kind]);
  assert.deepEqual(kinds, [[results[0].eventId, 'canon_downgrade'], [results[1].eventId, 'canon_downgrade']]);
  assert.deepEqual([fact(s, x1).corrected_by, fact(s, x3).corrected_by], [null, results[2].eventId]);
  s.close();
});

test('I2（審查 e4）：看不到的舊事實已被更正、等級的拒絕，錯誤都不帶 id 與等級；看得到的照舊帶', () => {
  const { s, 甲 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '藏寶在', objectText: '井底', canon: 'source', audience: 'person:乙', author: 't' }).factId;
  s.correct('s1', x, { fact: { objectText: '樹下', canon: 'source' }, reason: '改寫', audience: 'person:乙' });
  let msg = '';
  assert.throws(() => s.correct('s1', x, { fact: { objectText: '河邊', canon: 'source' }, reason: '再改', audience: 'public' }), (e) => { msg = e.message; return /已經被更正/.test(e.message); });
  assert.doesNotMatch(msg, ULID_RE);
  assert.doesNotMatch(msg, /source|proposed|derived|等級/);
  // 看得到：照舊帶事件 id、等級與 existing
  const y = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', audience: 'public', author: 't' }).factId;
  assert.throws(() => s.correct('s1', y, { fact: { objectText: '村裡', canon: 'proposed' }, reason: 'x', audience: 'public' }), (e) => /source/.test(e.message) && e.existing?.id === y);
  s.close();
});

test('I2：衝突清單給非作者本人的樣板，double_correct、canon_downgrade 一律寫成同一種（correct_review），不透露等級高低', (t) => {
  quiet(t);
  const pr = (k, dev, factId, canon) => mkOp('correct', { oldFactId: 'f0', oldFactGen: 'op-A-0010', reason: '寫錯', audience: 'person:乙',
    fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: factId }, audience: 'person:乙', canon } }, k, { dev, v: 4 });
  const pub = mkOp('remember', { factId: 'p1', subjectId: 'e2', predicate: '住在', object: { kind: 'text', text: '城外' }, audience: 'public', canon: 'source' }, 11, { v: 4 });
  const ops = [...baseOps(), base({ audience: 'person:乙' }), pub, pr(20, 'A', 'na', 'source'), pr(21, 'B', 'nb', 'source'), pr(22, 'C', 'nc', 'proposed')];
  // 用 Store 讀：先把操作寫進資料夾再開
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'x.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  const s = openStore(cfg);
  s.db.prepare("UPDATE conflicts SET kind = 'canon_downgrade' WHERE held_op = ?").run(ops.at(-1).id); // 雙重擱置時先判 double_correct；這裡固定成兩種各一
  const mine = s.listConflicts('s1', { audiences: ['person:乙', 'public'] });
  assert.deepEqual(mine.map((c) => c.kind).sort(), ['canon_downgrade', 'double_correct']);
  const part = s.listConflicts('s1', { audiences: ['person:乙'] }); // 不含 public：不是作者本人
  assert.equal(part.length, 2);
  for (const c of part) {
    assert.equal(c.kind, 'correct_review');
    assert.doesNotMatch(c.detail, /等級|canon_downgrade|double_correct/);
  }
  s.close();
});

// ---- I3：更正的範圍與新事實的作品；範圍互相包含的兩筆更正 ----
// 重播用：作品 w1、以 w1 為本的 w2、w3（兩部續作互不包含）
const W = (id, k, basedOn) => mkOp('create_unit', { unitId: id, parent: null, kind: 'work', title: id, ord: `a${k}`, ...(basedOn ? { basedOn: basedOn.id, basedOnGen: basedOn.gen } : {}) }, k, { v: 2 });
const w1 = W('w1', 6); w1.gen = w1.id;
const w2 = W('w2', 7, { id: 'w1', gen: w1.id });
const w3 = W('w3', 8, { id: 'w1', gen: w1.id });
const wBase = () => [...baseOps(), w1, w2, w3, base({ work: 'w1', workGen: w1.id })];

test('I3（審查 e5 情況 A、B）：新事實的作品要等於更正的範圍（不分作品時等於舊事實的作品）；Store 拒絕，套用層略過（格式錯）', (t) => {
  quiet(t);
  const { s, 甲, W1 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  const x = s.remember('s1', { subjectId: 甲, predicate: '是乙的', objectText: '兄長', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const n = s.oplog.readAll().length;
  // Store 自己先擋（訊息是 Store 的）
  assert.throws(() => s.correct('s1', x, { fact: { objectText: '表兄', canon: 'source', work: W1 }, work: W2, reason: '續作改設定', audience: 'public' }), /新事實的作品.*不然某部作品/);
  assert.throws(() => s.correct('s1', x, { fact: { objectText: '表兄', canon: 'source', work: W2 }, reason: '續作改設定', audience: 'public' }), /新事實的作品.*不然某部作品/);
  assert.equal(s.oplog.readAll().length, n);
  s.close();
  const a = cor(20, 'A', { factId: 'n1', work: 'w2', workGen: w2.id, fact: { work: 'w1', workGen: w1.id } });
  const b = cor(20, 'A', { factId: 'n1', fact: { work: 'w2', workGen: w2.id } });
  for (const op of [a, b]) {
    const d = assertThreeWay([...wBase(), op]);
    assert.deepEqual([row(d, 'n1'), ev(d, op.id), d.conflicts, row(d, 'f0').corrected_by], [undefined, undefined, [], null]);
  }
});

test('I3（審查 e5 情況 D）：已有不分作品的更正，作品範圍的更正入口拒絕並指引改更正新事實；照做之後原作、續作各一種說法', () => {
  const { s, 甲, W1 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  const x = s.remember('s1', { subjectId: 甲, predicate: '是乙的', objectText: '兄長', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const g = s.correct('s1', x, { fact: { objectText: '堂兄', canon: 'source' }, reason: '原作勘誤', audience: 'public' });
  assert.throws(() => s.correct('s1', x, { fact: { objectText: '表兄', canon: 'source' }, work: W2, reason: '續作改設定', audience: 'public' }), new RegExp(`這條事實在不分作品的範圍已經被更正成 ${g.factId}.*要在這部作品另外改`));
  s.correct('s1', g.factId, { fact: { objectText: '表兄', canon: 'source' }, work: W2, reason: '續作改設定', audience: 'public' });
  const q = (work) => s.recall('s1', { names: ['甲某'], audiences: ['public'], work }).text;
  assert.match(q(W1), /堂兄/);
  assert.doesNotMatch(q(W1), /表兄|兄長/);
  assert.match(q(W2), /表兄/);
  assert.doesNotMatch(q(W2), /堂兄|兄長/);
  // 反過來：已有作品範圍的更正，不分作品的、範圍包含它的（原作）都拒絕
  const y = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  s.correct('s1', y, { fact: { objectText: '村裡', canon: 'source' }, work: W2, reason: '續作改設定', audience: 'public' });
  assert.throws(() => s.correct('s1', y, { fact: { objectText: '鎮上', canon: 'source' }, reason: '原作勘誤', audience: 'public' }), /這條事實在作品.*跟這次的範圍互相包含/);
  assert.throws(() => s.correct('s1', y, { fact: { objectText: '鎮上', canon: 'source' }, work: W1, reason: '原作勘誤', audience: 'public' }), /這條事實在作品.*跟這次的範圍互相包含/);
  s.close();
});

test('I3：範圍互相包含的兩筆更正並行，後到者擱置成 corrected_target；互不包含的續作各自生效；每種到達順序相同', (t) => {
  quiet(t);
  const g = cor(20, 'A', { factId: 'ng' });
  const sc = cor(21, 'B', { factId: 'n2', work: 'w2', workGen: w2.id });
  const r1 = assertEveryArrival(wBase(), [g, sc]);
  assert.deepEqual(r1.d.conflicts.map((c) => [c.id, c.kind, c.against]), [[sc.id, 'corrected_target', g.id]]);
  assert.deepEqual([row(r1.d, 'n2'), row(r1.d, 'ng').status], [undefined, 'active']);
  const sc0 = cor(19, 'B', { factId: 'n2', work: 'w2', workGen: w2.id });
  const r2 = assertEveryArrival(wBase(), [g, sc0]);
  assert.deepEqual(r2.d.conflicts.map((c) => [c.id, c.kind, c.against]), [[g.id, 'corrected_target', sc0.id]]);
  // 原作範圍與續作範圍（續作的鏈包含原作）
  const s1 = cor(20, 'A', { factId: 'n1', work: 'w1', workGen: w1.id });
  const r3 = assertEveryArrival(wBase(), [s1, sc]);
  assert.deepEqual(r3.d.conflicts.map((c) => [c.id, c.kind]), [[sc.id, 'corrected_target']]);
  // 兩部互不包含的續作
  const s3 = cor(20, 'A', { factId: 'n3', work: 'w3', workGen: w3.id });
  const r4 = assertEveryArrival(wBase(), [s3, sc]);
  assert.deepEqual([r4.d.conflicts, row(r4.d, 'n2').status, row(r4.d, 'n3').status], [[], 'active', 'active']);
  // corrected_target 的決議：擋住它的還在就維持待決
  const k = assertThreeWay([...wBase(), g, sc, pick(sc.id, 'take_second')]);
  assert.deepEqual([k.conflicts[0].status, row(k, 'n2')], ['pending', undefined]);
});

test('I3：canon_downgrade、double_correct 的決議也重查範圍：已有範圍互相包含的生效更正就維持待決', (t) => {
  quiet(t);
  const low = cor(20, 'A', { factId: 'nl', canon: 'proposed', work: 'w2', workGen: w2.id });
  const g = cor(21, 'B', { factId: 'ng' });
  const d = assertThreeWay([...wBase(), low, g, pick(low.id, 'take_second')]);
  const c = d.conflicts.find((x) => x.id === low.id);
  assert.deepEqual([c.kind, c.status, row(d, 'nl').status], ['canon_downgrade', 'pending', 'held']);
  assert.match(c.detail, /範圍/);
});

test('M1：correct 回傳的 affected 只列在這次範圍查詢時會標待審閱的事實（範圍外的續作不列）', () => {
  const { s, 甲, 乙, W1 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  const W3 = s.createUnit('s1', { kind: 'work', title: '外傳', basedOn: W1 });
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const ref = (work) => s.remember('s1', { subjectId: 乙, predicate: '知道', object: { kind: 'fact', id: x }, canon: 'source', ...(work ? { work } : {}), audience: 'public', author: 't' }).factId;
  const [r0, r1, r2, r3] = [ref(null), ref(W1), ref(W2), ref(W3)];
  const r = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source' }, work: W2, reason: '續作改設定', audience: 'public' });
  assert.deepEqual(r.affected, [r0, r1, r2].sort());
  assert.equal(r.hiddenAffected, 0);
  void r3;
  s.close();
});

test('I3：cacheProblems 抓得到同一條事實有兩筆範圍互相包含的生效更正', () => {
  const g = cor(20, 'A', { factId: 'ng' });
  const s3 = cor(21, 'B', { factId: 'n3', work: 'w3', workGen: w3.id, data: { oldFactId: 'f0' } });
  const d = assertThreeWay([...wBase(), g, s3]);
  assert.deepEqual(d.conflicts.map((c) => c.kind), ['corrected_target']);
  assert.deepEqual(cacheProblems(d), []);
  const bad = structuredClone(d);
  const e = bad.fact_events.find((x) => x.id === g.id);
  bad.fact_events.push({ ...e, id: 'op-Z-9', op_id: 'op-Z-9', work: 'w2', by_fact: null });
  assert.match(cacheProblems(bad).join('\n'), /範圍互相包含/);
  const ok = structuredClone(d);
  ok.fact_events.push({ ...e, id: 'op-Z-9', op_id: 'op-Z-9', work: 'w2', by_fact: null }, { ...e, id: 'op-Z-8', op_id: 'op-Z-8', work: 'w3', by_fact: null });
  ok.fact_events = ok.fact_events.filter((x) => x.id !== g.id);
  ok.facts.find((f) => f.id === 'f0').corrected_by = null;
  assert.doesNotMatch(cacheProblems(ok).join('\n'), /範圍互相包含/);
});

test('C1（性質測試種子 42 第 99 組）：新事實沿用了取代、之後自己被失效在更早的時間點，superseded_by 不留沿用來的那條', (t) => {
  quiet(t);
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const c = cor(30, 'C', { factId: 'c5', work: 'w', workGen: w.id });
  const d = assertThreeWay([...baseOps(), w, base(), sup(20, 'A', { factId: 'n1', at: 't5' }), c, inv(40, 'B', { at: 't2', factId: 'c5', factGen: c.id })]);
  assert.deepEqual([row(d, 'c5').valid_to, row(d, 'c5').superseded_by], ['t2', null]);
  assert.deepEqual(cacheProblems(d), []);
});

test('M2、M3：double_correct 決議的說明不再暗示現在就能「由作者接受較低等級」（要等 Task 10 的 decide）；客體事實有索引', (t) => {
  quiet(t);
  const a = cor(20, 'A', { factId: 'na' });
  const b = cor(21, 'B', { factId: 'nb', canon: 'proposed' });
  const d = assertThreeWay([...baseOps(), base(), a, b, pick(b.id, 'take_second')]);
  const c = d.conflicts.find((x) => x.id === b.id);
  assert.equal(c.status, 'pending');
  assert.match(c.detail, /Task 10 的 decide/);
  const { s } = story();
  assert.ok(s.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'facts_object_fact'").get());
  s.close();
});

test('C1：時間點換序會讓更正的新事實最早的終止換人（自帶的結束與沿用的終止交換先後）就拒絕', () => {
  const { s, 甲 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', audience: 'public', author: 't' }).factId;
  s.supersede('s1', x, { at: 't5', objectText: '山上', audience: 'public', author: 't' });
  const n = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source', validTo: 't4' }, reason: '原作寫錯', audience: 'public' }).factId;
  assert.deepEqual([fact(s, n).valid_to, fact(s, n).superseded_by], ['t4', null]);
  // 把 t4 移到 t6 之後：新事實自帶的結束會晚於沿用的 t5，快取會換成沿用的那條
  assert.throws(() => s.moveTimePoint('s1', 't4', { after: 't6' }), /最早的終止|先後/);
  assert.deepEqual([fact(s, n).valid_to, fact(s, n).superseded_by], ['t4', null]);
  s.close();
});

test('C1、I2：看不到的舊事實已被更正，取代、失效的錯誤不帶 id', () => {
  const { s, 甲 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '藏寶在', objectText: '井底', validFrom: 't2', canon: 'source', audience: 'person:乙', author: 't' }).factId;
  s.correct('s1', x, { fact: { objectText: '樹下', canon: 'source' }, reason: '改寫', audience: 'person:乙' });
  // public 看不到：不帶 id
  let msg = '';
  assert.throws(() => s.invalidate('s1', x, 't5', null, 'public'), (e) => { msg = e.message; return /已經被更正/.test(e.message); });
  assert.doesNotMatch(msg, ULID_RE);
  // person:乙 看得到：帶新事實的 id，指引改對它操作
  assert.throws(() => s.supersede('s1', x, { at: 't5', objectText: '河邊', audience: 'person:乙', author: 't' }), (e) => ULID_RE.test(e.message.replace(x, '')));
  s.close();
});

test('C1：double_correct 撤下先到者之後，它的新事實不再沿用舊事實的終止（快取退回自己的）', (t) => {
  quiet(t);
  const a = cor(30, 'A', { factId: 'na' });
  const b = cor(31, 'B', { factId: 'nb' });
  const { d } = assertEveryArrival([...baseOps(), base(), sup(20, 'C', { factId: 'g1', at: 't6' })], [a, b, pick(b.id, 'take_second')]);
  assert.deepEqual([row(d, 'na').status, row(d, 'na').valid_to, row(d, 'na').superseded_by], ['held', null, null]);
  assert.deepEqual([row(d, 'nb').valid_to, row(d, 'nb').superseded_by], ['t6', 'g1']);
  assert.deepEqual(cacheProblems(d), []);
});

test('C1：新事實沿用了失效（舊事實在 t5 結束），之後的時間點取代新事實：Store 拒絕、套用層擱置成 double_supersede', (t) => {
  quiet(t);
  const { s, 甲 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', audience: 'public', author: 't' }).factId;
  s.invalidate('s1', x, 't5', null, 'public');
  const n = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source' }, reason: '原作寫錯', audience: 'public' }).factId;
  assert.throws(() => s.supersede('s1', n, { at: 't6', objectText: '海邊', audience: 'public', author: 't' }), /這條事實在 t6 已經不成立/);
  s.close();
  const c = cor(30, 'C', { factId: 'n1' });
  const late = sup(40, 'D', { factId: 'h1', at: 't6', oldFactId: 'n1', oldFactGen: c.id });
  const d = assertThreeWay([...baseOps(), base(), inv(20, 'A', { at: 't5' }), c, late]);
  assert.deepEqual(d.conflicts.map((x) => [x.id, x.kind, x.against]), [[late.id, 'double_supersede', c.id]]);
});

test('I1：只沿用舊事實的謂詞、或只沿用受詞，也算沿用（可見範圍不能變寬）', () => {
  const { s, 甲, 乙 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '藏寶在', objectText: '井底', canon: 'source', audience: 'person:乙', author: 't' }).factId;
  assert.throws(() => s.correct('s1', x, { fact: { subjectId: 乙, objectText: '樹下', canon: 'source', audience: 'public' }, reason: '記錯人', audience: 'public' }), /可見範圍.*寬/);
  assert.throws(() => s.correct('s1', x, { fact: { subjectId: 乙, predicate: '知道', objectText: '井底', canon: 'source', audience: 'public' }, reason: '記錯人', audience: 'public' }), /可見範圍.*寬/);
  s.close();
});
