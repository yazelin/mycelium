// Task 8 第三輪：「最具體範圍勝出」（主控 12-09 裁定，待亞澤確認）。
// 查某部作品時，作品鏈上有較具體範圍的生效更正，較寬那筆更正的新事實（與舊事實）都濾掉；不帶 work 的查詢照舊規則。
// 範圍互相包含的兩筆更正可以同時生效（同一範圍仍是 double_correct）。
// 牽涉重播的一律證明三向相同或每一種到達順序相同。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { openStore } from '../../core/store.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';
import { cacheProblems } from './helpers/events-check.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { REF } from './helpers/ref.mjs';

const mkdirs = () => {
  const root = mkTmp('correct-r3-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
function story() {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙某' }).entityId;
  const W1 = s.createUnit('s1', { kind: 'work', title: '原作' });
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  return { s, 甲, 乙, W1, W2 };
}
const quiet = (t) => t.mock.method(console, 'warn', () => {});
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;
const row = (d, id) => d.facts.find((f) => f.id === id);
const ev = (d, id) => d.fact_events.find((e) => e.id === id);
const pick = (id, choice, k = 90, dev = 'A') => mkOp('resolve_conflict', { conflictId: id, choice }, k, { dev, v: 2 });
const TEXTS = ['城裡', '村裡', '鎮上', '山上', '河邊'];
// 查詢結果裡這個命題出現的說法（依文字）
const says = (text) => TEXTS.filter((x) => text.includes(x));

// 重播用：作品 w1、以 w1 為本的 w2、以 w2 為本的 w4；f0 甲住在城裡（原作 w1）
const W = (id, k, basedOn) => mkOp('create_unit', { unitId: id, parent: null, kind: 'work', title: id, ord: `a${k}`, ...(basedOn ? { basedOn: basedOn.id, basedOnGen: basedOn.gen } : {}) }, k, { v: 2 });
const w1 = W('w1', 6); w1.gen = w1.id;
const w2 = W('w2', 7, { id: 'w1', gen: w1.id }); w2.gen = w2.id;
const w4 = W('w4', 8, { id: 'w2', gen: w2.id });
const base = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, work: 'w1', workGen: w1.id,
  validFrom: 't2', validFromGen: seedNode('t2'), audience: 'public', canon: 'source', sourceRef: REF }, 10, { v: 4 });
// recall 的名稱至少兩個字：e1 改叫甲某
const named = () => baseOps().map((o) => (o.data?.entityId === 'e1' ? { ...o, data: { ...o.data, name: '甲某' } } : o));
const wBase = () => [...named(), w1, w2, w4, base];
const wk = { w1, w2, w4 };
// 更正 f0：scope 是 null（不分作品）或作品 id；新事實的作品等於範圍（不分作品時等於 f0 的 w1）
const cor = (k, dev, { factId, text, scope = null, canon = 'source' }) => mkOp('correct', {
  oldFactId: 'f0', oldFactGen: base.id, reason: '原文寫錯', audience: 'public',
  ...(factId ? { fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text }, audience: 'public', canon, sourceRef: REF,
    work: scope ?? 'w1', workGen: wk[scope ?? 'w1'].id } } : { canon }),
  ...(scope ? { work: scope, workGen: wk[scope].id } : {}) }, k, { dev, v: 4 });

// 把操作寫進一個新的 ops 目錄再開 Store，查各範圍
function storeOf(ops) {
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'all.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return openStore(cfg);
}
const ask = (s, work) => says(s.recall('s1', { names: ['甲某'], audiences: ['public'], ...(work ? { work } : {}) }).text);

// ---- Store：兩種寫入先後都可以寫，三種查詢各一種說法 ----

test('第三輪：續作 W2 先更正、再做不分作品的勘誤：可以寫入；查 W1 是勘誤、查 W2 是續作的、不帶 work 照舊規則（每部作品各一種）', () => {
  const { s, 甲, W1, W2 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  s.correct('s1', x, { fact: { objectText: '山上', canon: 'source', sourceRef: REF }, work: W2, reason: '續作改設定', audience: 'public' });
  const g = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '原作勘誤', audience: 'public' });
  assert.ok(g.factId);
  const q = (work) => says(s.recall('s1', { names: ['甲某'], audiences: ['public'], ...(work ? { work } : {}) }).text);
  assert.deepEqual([q(W1), q(W2), q(null)], [['村裡'], ['山上'], ['村裡', '山上']]);
  s.close();
});

test('第三輪：續作 W2 先更正、再做原作範圍（W1）的勘誤：可以寫入；查 W1、W2 各一種說法（不帶 work 照舊規則）', () => {
  const { s, 甲, W1, W2 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  s.correct('s1', x, { fact: { objectText: '山上', canon: 'source', sourceRef: REF }, work: W2, reason: '續作改設定', audience: 'public' });
  s.correct('s1', x, { fact: { objectText: '鎮上', canon: 'source', sourceRef: REF }, work: W1, reason: '原作勘誤', audience: 'public' });
  const q = (work) => says(s.recall('s1', { names: ['甲某'], audiences: ['public'], ...(work ? { work } : {}) }).text);
  // 不帶 work 照舊規則：作品範圍的更正不濾舊事實，原事實（w1）、原作勘誤（w1）、續作的（w2）都列
  assert.deepEqual([q(W1), q(W2), q(null)], [['鎮上'], ['山上'], ['城裡', '鎮上', '山上']]);
  s.close();
});

test('第三輪：先做不分作品的勘誤、再在續作 W2 直接更正原事實：可以寫入；查 W1、W2、不帶 work 跟反過來的順序相同', () => {
  const { s, 甲, W1, W2 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '原作勘誤', audience: 'public' });
  const r = s.correct('s1', x, { fact: { objectText: '山上', canon: 'source', sourceRef: REF }, work: W2, reason: '續作改設定', audience: 'public' });
  assert.ok(r.factId);
  const q = (work) => says(s.recall('s1', { names: ['甲某'], audiences: ['public'], ...(work ? { work } : {}) }).text);
  assert.deepEqual([q(W1), q(W2), q(null)], [['村裡'], ['山上'], ['村裡', '山上']]);
  // 同一範圍仍然拒絕（double_correct 的入口檢查）
  assert.throws(() => s.correct('s1', x, { fact: { objectText: '河邊', canon: 'source', sourceRef: REF }, work: W2, reason: '再改', audience: 'public' }), /這個範圍已經被更正/);
  s.close();
});

// ---- 重播：並行的兩種 hlc 先後 × 兩種到達順序 ----

test('第三輪：不分作品的勘誤與 W2 的更正並行，兩種 hlc 先後、每種到達順序都兩筆生效、沒有衝突；查 W1／W2／不帶 work 各一種說法', (t) => {
  quiet(t);
  for (const [kg, ks] of [[20, 21], [21, 20]]) {
    const g = cor(kg, 'A', { factId: 'ng', text: '村裡' });
    const sc = cor(ks, 'B', { factId: 'n2', text: '山上', scope: 'w2' });
    const { d, count } = assertEveryArrival(wBase(), [g, sc]);
    assert.equal(count, 2);
    assert.deepEqual([d.conflicts, ev(d, g.id).status, ev(d, sc.id).status, row(d, 'ng').status, row(d, 'n2').status, row(d, 'f0').corrected_by],
      [[], 'active', 'active', 'active', 'active', g.id]);
    assert.deepEqual(cacheProblems(d), []);
    assertThreeWay([...wBase(), g, sc], { late: [g.id] });
    const s = storeOf([...wBase(), g, sc]);
    assert.deepEqual([ask(s, 'w1'), ask(s, 'w2'), ask(s, 'w4'), ask(s, null)], [['村裡'], ['山上'], ['山上'], ['村裡', '山上']], `hlc ${kg}/${ks}`);
    s.close();
  }
});

test('第三輪：原作範圍（w1）的勘誤與 W2 的更正並行：兩筆生效；查 w1 是原作勘誤、查 w2 與 w4 是續作的', (t) => {
  quiet(t);
  const a = cor(20, 'A', { factId: 'n1', text: '鎮上', scope: 'w1' });
  const b = cor(21, 'B', { factId: 'n2', text: '山上', scope: 'w2' });
  const { d } = assertEveryArrival(wBase(), [b, a]);
  assert.deepEqual([d.conflicts, row(d, 'n1').status, row(d, 'n2').status], [[], 'active', 'active']);
  const s = storeOf([...wBase(), a, b]);
  assert.deepEqual([ask(s, 'w1'), ask(s, 'w2'), ask(s, 'w4')], [['鎮上'], ['山上'], ['山上']]);
  s.close();
});

test('第三輪：三層範圍（不分作品、w2、w4）同時生效，每部作品取鏈上最具體的；w2 只撤回時查 w2 沒有這條設定', (t) => {
  quiet(t);
  const g = cor(20, 'A', { factId: 'ng', text: '村裡' });
  const s2 = cor(21, 'B', { factId: 'n2', text: '山上', scope: 'w2' });
  const s4 = cor(22, 'A', { factId: 'n4', text: '河邊', scope: 'w4' });
  const { d } = assertEveryArrival(wBase(), [s4, g, s2]);
  assert.deepEqual(d.conflicts, []);
  let s = storeOf([...wBase(), g, s2, s4]);
  assert.deepEqual([ask(s, 'w1'), ask(s, 'w2'), ask(s, 'w4')], [['村裡'], ['山上'], ['河邊']]);
  s.close();
  const wd = cor(21, 'B', { scope: 'w2' }); // 只撤回
  assertThreeWay([...wBase(), g, wd]);
  s = storeOf([...wBase(), g, wd]);
  assert.deepEqual([ask(s, 'w1'), ask(s, 'w2'), ask(s, 'w4')], [['村裡'], [], []]);
  s.close();
});

test('第三輪：canon_downgrade、double_correct 的決議不再因為範圍互相包含而維持待決', (t) => {
  quiet(t);
  const low = cor(20, 'A', { factId: 'nl', text: '山上', canon: 'proposed', scope: 'w2' });
  const g = cor(21, 'B', { factId: 'ng', text: '村裡' });
  const d = assertThreeWay([...wBase(), low, g, pick(low.id, 'take_second')]);
  assert.deepEqual([d.conflicts.find((x) => x.id === low.id).status, row(d, 'nl').status, row(d, 'ng').status], ['resolved', 'active', 'active']);
  const a = cor(20, 'A', { factId: 'na', text: '山上', scope: 'w2' });
  const b = cor(22, 'B', { factId: 'nb', text: '河邊', scope: 'w2' });
  const d2 = assertThreeWay([...wBase(), a, b, g, pick(b.id, 'take_second')]);
  assert.deepEqual([d2.conflicts.find((x) => x.id === b.id).status, row(d2, 'nb').status, row(d2, 'na').status, row(d2, 'ng').status],
    ['resolved', 'active', 'held', 'active']);
});

// ---- 客體引用與 affected ----

test('第三輪：引用勘誤後新事實的事實，在續作範圍（勘誤被較具體的更正蓋過）查詢時標待審閱；續作更正的 affected 列出它', () => {
  const { s, 甲, 乙, W1, W2 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const g = s.correct('s1', x, { fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '原作勘誤', audience: 'public' });
  const z = s.remember('s1', { subjectId: 乙, predicate: '知道', object: { kind: 'fact', id: g.factId }, canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const r = s.correct('s1', x, { fact: { objectText: '山上', canon: 'source', sourceRef: REF }, work: W2, reason: '續作改設定', audience: 'public' });
  assert.ok(r.affected.includes(z));
  const txt = (work) => s.recall('s1', { names: ['乙某'], audiences: ['public'], work }).text;
  assert.match(txt(W2), /待審閱/);
  assert.doesNotMatch(txt(W1), /待審閱/);
  s.close();
});

test('第三輪：cacheProblems 不再把範圍互相包含的兩筆生效更正當錯；同一範圍兩筆仍然是錯', () => {
  const g = cor(20, 'A', { factId: 'ng', text: '村裡' });
  const sc = cor(21, 'B', { factId: 'n2', text: '山上', scope: 'w2' });
  const d = assertThreeWay([...wBase(), g, sc]);
  assert.deepEqual(cacheProblems(d), []);
  const bad = structuredClone(d);
  bad.fact_events.push({ ...ev(d, sc.id), id: 'op-Z-9', op_id: 'op-Z-9', by_fact: null });
  assert.match(cacheProblems(bad).join('\n'), /作品範圍 w2 有兩筆以上生效的更正/);
});
