// Task 8 第四輪（獨立複審 myc-1a2-task8-review2.md 的 K1、I-a、I-b、M-c）。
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
  const root = mkTmp('correct-r4-');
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
const TEXTS = ['城裡', '村裡', '鎮上', '山上', '河邊', '海邊', '堂兄', '表兄', '族兄', '兄長'];
const says = (text) => TEXTS.filter((x) => text.includes(x));
const ask = (s, work, at, names = ['甲某']) => says(s.recall('s1', { names, audiences: ['public'], ...(work ? { work } : {}), ...(at ? { at } : {}) }).text);

// ---- K1：更正的更正，最具體範圍要沿更正鏈往上比 ----

test('K1（審查 n1_nested）：勘誤的勘誤之後，查續作仍只有續作的說法（recall、search、sameKindActive）', () => {
  const { s, 甲, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '是乙的', objectText: '兄長', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const g = s.correct('s1', X, { fact: { objectText: '堂兄', canon: 'source', sourceRef: REF }, reason: '原作勘誤', audience: 'public' }).factId;
  s.correct('s1', X, { work: W2, fact: { objectText: '表兄', canon: 'source', sourceRef: REF }, reason: '續作改寫', audience: 'public' });
  s.correct('s1', g, { fact: { objectText: '族兄', canon: 'source', sourceRef: REF }, reason: '勘誤的勘誤', audience: 'public' });
  assert.deepEqual([ask(s, W1), ask(s, W2)], [['族兄'], ['表兄']]);
  const found = s.search('s1', '乙的', { audiences: ['public'], work: W2 }).filter((r) => r.kind === 'fact').map((r) => r.fact.object_text);
  assert.deepEqual(found, ['表兄']);
  const r = s.remember('s1', { subjectId: 甲, predicate: '是乙的', objectText: '弟弟', canon: 'proposed', work: W2, audience: 'public', author: 't' });
  assert.deepEqual(r.sameKindActive.map((x) => x.object), ['表兄']);
  s.close();
});

test('K1：三層更正鏈（不分作品 → 不分作品 → 不分作品）都被續作範圍蓋過；續作那條再被不分作品地更正時，續作取新的', () => {
  const { s, 甲, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const a = s.correct('s1', X, { fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '一', audience: 'public' }).factId;
  const b = s.correct('s1', a, { fact: { objectText: '鎮上', canon: 'source', sourceRef: REF }, reason: '二', audience: 'public' }).factId;
  const w = s.correct('s1', X, { work: W2, fact: { objectText: '山上', canon: 'source', sourceRef: REF }, reason: '續作', audience: 'public' }).factId;
  s.correct('s1', b, { fact: { objectText: '河邊', canon: 'source', sourceRef: REF }, reason: '三', audience: 'public' });
  assert.deepEqual([ask(s, W1), ask(s, W2)], [['河邊'], ['山上']]);
  s.correct('s1', w, { fact: { objectText: '海邊', canon: 'source', sourceRef: REF }, reason: '續作再改', audience: 'public' });
  assert.deepEqual([ask(s, W1), ask(s, W2)], [['河邊'], ['海邊']]);
  s.close();
});

test('K1：續作範圍的更正會讓引用「勘誤的勘誤」新事實的事實在續作查詢時標待審閱，affected 也列', () => {
  const { s, 甲, 乙, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const a = s.correct('s1', X, { fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '一', audience: 'public' }).factId;
  const b = s.correct('s1', a, { fact: { objectText: '鎮上', canon: 'source', sourceRef: REF }, reason: '二', audience: 'public' }).factId;
  const z = s.remember('s1', { subjectId: 乙, predicate: '知道', object: { kind: 'fact', id: b }, canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const r = s.correct('s1', X, { work: W2, fact: { objectText: '山上', canon: 'source', sourceRef: REF }, reason: '續作', audience: 'public' });
  assert.ok(r.affected.includes(z));
  assert.match(s.recall('s1', { names: ['乙某'], audiences: ['public'], work: W2 }).text, /待審閱/);
  assert.doesNotMatch(s.recall('s1', { names: ['乙某'], audiences: ['public'], work: W1 }).text, /待審閱/);
  s.close();
});

// ---- I-a：續作範圍的更正自己有時間線 ----

test('I-a 情況甲（審查 n6）：續作改寫後在續作裡 t5 搬家，原作仍能在 t6 取代原事實；W1、W2 每個時間點各一種說法', () => {
  const { s, 甲, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const w = s.correct('s1', X, { work: W2, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '續作改寫', audience: 'public' }).factId;
  s.supersede('s1', w, { at: 't5', objectText: '海邊', audience: 'public', author: 't' });
  s.supersede('s1', X, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
  const at = (work) => ['t3', 't5', 't6', 't7'].map((t) => ask(s, work, t));
  assert.deepEqual(at(W1), [['城裡'], ['城裡'], ['山上'], ['山上']]);
  assert.deepEqual(at(W2), [['村裡'], ['海邊'], ['海邊'], ['海邊']]);
  s.close();
});

test('I-a 情況乙（審查 n6）：原作先在 t6 取代，續作改寫後仍能在續作裡 t5（或 t7）搬家；W1、W2 每個時間點各一種說法', () => {
  for (const when of ['t5', 't7']) {
    const { s, 甲, W1, W2 } = story();
    const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
    s.supersede('s1', X, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
    const w = s.correct('s1', X, { work: W2, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '續作改寫', audience: 'public' }).factId;
    // 還沒有自己的取代：續作沿用原作的 t6
    assert.deepEqual(['t5', 't7'].map((t) => ask(s, W2, t)), [['村裡'], ['山上']]);
    s.supersede('s1', w, { at: when, objectText: '海邊', audience: 'public', author: 't' });
    const at = (work) => ['t3', 't5', 't6', 't7', 't8'].map((t) => ask(s, work, t));
    assert.deepEqual(at(W1), [['城裡'], ['城裡'], ['山上'], ['山上'], ['山上']], when);
    assert.deepEqual(at(W2), when === 't5' ? [['村裡'], ['海邊'], ['海邊'], ['海邊'], ['海邊']] : [['村裡'], ['村裡'], ['村裡'], ['海邊'], ['海邊']], when);
    s.close();
  }
});

// 重播用
const W = (id, k, basedOn) => mkOp('create_unit', { unitId: id, parent: null, kind: 'work', title: id, ord: `a${k}`, ...(basedOn ? { basedOn: basedOn.id, basedOnGen: basedOn.gen } : {}) }, k, { v: 2 });
const w1 = W('w1', 6); w1.gen = w1.id;
const w2 = W('w2', 7, { id: 'w1', gen: w1.id });
const named = () => baseOps().map((o) => (o.data?.entityId === 'e1' ? { ...o, data: { ...o.data, name: '甲某' } } : o));
const base = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, work: 'w1', workGen: w1.id,
  validFrom: 't2', validFromGen: seedNode('t2'), audience: 'public', canon: 'source', sourceRef: REF }, 10, { v: 4 });
const wBase = () => [...named(), w1, w2, base];
const wk = { w1, w2 };
const corW2 = (k, dev) => mkOp('correct', { oldFactId: 'f0', oldFactGen: base.id, reason: '續作', audience: 'public', work: 'w2', workGen: w2.id,
  fact: { factId: 'n2', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '村裡' }, audience: 'public', canon: 'source', sourceRef: REF, work: 'w2', workGen: w2.id } }, k, { dev, v: 4 });
const sup = (k, dev, { oldFactId, oldFactGen, at, factId, text, work }) => mkOp('supersede', { oldFactId, oldFactGen, at, atGen: seedNode(at), route: null,
  fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text }, audience: 'public', canon: 'source', sourceRef: REF, work, workGen: wk[work].id } }, k, { dev, v: 4 });
function storeOf(ops) {
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'all.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return openStore(cfg);
}

test('I-a：並行（續作更正、續作裡取代新事實、原作取代原事實）每種到達順序相同、沒有衝突；W1、W2 每個時間點各一種說法', (t) => {
  quiet(t);
  const c = corW2(20, 'A');
  const s2 = sup(21, 'A', { oldFactId: 'n2', oldFactGen: c.id, at: 't5', factId: 'm2', text: '海邊', work: 'w2' });
  const s1 = sup(22, 'B', { oldFactId: 'f0', oldFactGen: base.id, at: 't6', factId: 'm1', text: '山上', work: 'w1' });
  const { d, count } = assertEveryArrival(wBase(), [c, s2, s1]);
  assert.equal(count, 6);
  assert.deepEqual([d.conflicts, cacheProblems(d)], [[], []]);
  assertThreeWay([...wBase(), c, s2, s1], { late: [c.id] });
  const s = storeOf([...wBase(), c, s2, s1]);
  const at = (work) => ['t3', 't5', 't7'].map((x) => ask(s, work, x));
  assert.deepEqual([at('w1'), at('w2')], [[['城裡'], ['城裡'], ['山上']], [['村裡'], ['海邊'], ['海邊']]]);
  s.close();
});

test('I-a：不分作品的更正照舊沿用終止，新事實自己再被取代仍然擋（Store 拒絕）', () => {
  const { s, 甲 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, audience: 'public', author: 't' }).factId;
  s.supersede('s1', X, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
  const g = s.correct('s1', X, { fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '勘誤', audience: 'public' }).factId;
  assert.throws(() => s.supersede('s1', g, { at: 't5', objectText: '海邊', audience: 'public', author: 't' }), /沿用了被更正那條的取代/);
  assert.deepEqual(['t5', 't7'].map((x) => ask(s, null, x)), [['村裡'], ['山上']]);
  s.close();
});

// ---- I-b：變寬檢查只看真正沿用的欄位 ----

test('I-b（審查 n5_social）：社交空間 public 的 remember.supersedes 取代私下事實（主詞、謂詞明寫）照 7b 可以寫', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 'so', name: '社交', kind: 'social', timeAxis: 'date' });
  const 甲 = s.upsertEntity('so', { type: 'person', name: '甲某' }).entityId;
  const 乙 = s.upsertEntity('so', { type: 'person', name: '乙某' }).entityId;
  const old = s.remember('so', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: '2026-01-01', audience: `person:${乙}`, author: 't' }).factId;
  const r = s.remember('so', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: '2026-06-01', supersedes: [old], audience: 'public', author: 't' });
  assert.ok(r.factId);
  s.close();
});

test('I-b：明寫的主詞、謂詞、受詞即使跟舊事實相同也不算沿用；沒給而沿用的仍擋（correct、supersede）', () => {
  const { s, 甲, 乙 } = story();
  const priv = `person:${乙}`;
  const x = () => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, audience: priv, author: 't' }).factId;
  // supersede：主詞、謂詞都明寫 → 可以
  const a = x();
  assert.ok(s.supersede('s1', a, { at: 't6', subjectId: 甲, predicate: '住在', objectText: '山上', audience: 'public', author: 't' }).factId);
  // supersede：沒給主詞（沿用）→ 擋
  const b = x();
  assert.throws(() => s.supersede('s1', b, { at: 't6', predicate: '住在', objectText: '山上', audience: 'public', author: 't' }), /比要改的事實.*寬/);
  // correct：三項都明寫 → 可以
  const c = x();
  assert.ok(s.correct('s1', c, { fact: { subjectId: 甲, predicate: '住在', objectText: '村裡', canon: 'source', sourceRef: REF, audience: 'public' }, reason: '改', audience: priv }).factId);
  // correct：沒給受詞（沿用）→ 擋
  const e = x();
  assert.throws(() => s.correct('s1', e, { fact: { subjectId: 甲, predicate: '住在', canon: 'source', sourceRef: REF, audience: 'public' }, reason: '改', audience: priv }), /比要改的事實.*寬/);
  s.close();
});

// ---- M-c：recall 文字標作品 ----

test('M-c：不帶 work 的 recall 文字，帶作品的事實標上作品名；不分作品的不標', () => {
  const { s, 甲, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  s.correct('s1', X, { fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '勘誤', audience: 'public' });
  s.correct('s1', X, { work: W2, fact: { objectText: '山上', canon: 'source', sourceRef: REF }, reason: '續作', audience: 'public' });
  s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '喝茶', canon: 'source', sourceRef: REF, audience: 'public', author: 't' });
  const text = s.recall('s1', { names: ['甲某'], audiences: ['public'] }).text;
  assert.match(text, /村裡[^\n]*（原作）/);
  assert.match(text, /山上[^\n]*（續作）/);
  assert.match(text, /喝茶/);
  assert.doesNotMatch(text, /喝茶[^\n]*（/);
  s.close();
});

// ---- 第四輪補（性質測試抓到）：更正的範圍不能比舊事實的作品寬 ----

test('第四輪：續作的事實不能用原作範圍更正（新事實會出現在原作）；Store 拒絕，套用層略過（格式錯）', (t) => {
  quiet(t);
  const { s, 甲, W1, W2 } = story();
  const y = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: REF, work: W2, audience: 'public', author: 't' }).factId;
  assert.throws(() => s.correct('s1', y, { work: W1, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '改', audience: 'public' }), /不然新事實會出現在舊事實本來看不到的作品/);
  assert.ok(s.correct('s1', y, { work: W2, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '改', audience: 'public' }).factId);
  s.close();
  const y0 = mkOp('remember', { factId: 'y0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, work: 'w2', workGen: w2.id,
    audience: 'public', canon: 'source', sourceRef: REF }, 11, { v: 4 });
  const bad = mkOp('correct', { oldFactId: 'y0', oldFactGen: y0.id, reason: '改', audience: 'public', work: 'w1', workGen: w1.id,
    fact: { factId: 'n1', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '村裡' }, audience: 'public', canon: 'source', sourceRef: REF, work: 'w1', workGen: w1.id } }, 20, { v: 4 });
  const d = assertThreeWay([...wBase(), y0, bad]);
  assert.deepEqual([d.facts.find((f) => f.id === 'n1'), d.fact_events.filter((e) => e.kind === 'correct'), d.conflicts], [undefined, [], []]);
});

test('I-a：原作、續作都有範圍內的更正時，取作品鏈上最具體的那筆看它有沒有自己的時間線', () => {
  const { s, 甲, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  s.supersede('s1', X, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
  const h1 = s.correct('s1', X, { work: W1, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '原作勘誤', audience: 'public' }).factId;
  s.supersede('s1', h1, { at: 't4', objectText: '河邊', audience: 'public', author: 't' });
  s.correct('s1', X, { work: W2, fact: { objectText: '鎮上', canon: 'source', sourceRef: REF }, reason: '續作', audience: 'public' });
  // W1：原作勘誤有自己的時間線（t4 搬到河邊），原事實往下的山上不呈現；W2：續作那筆沒有自己的取代，沿用原事實 t6 的山上
  assert.deepEqual(['t3', 't5', 't7'].map((t) => ask(s, W1, t)), [['村裡'], ['河邊'], ['河邊']]);
  assert.deepEqual(['t3', 't5', 't7'].map((t) => ask(s, W2, t)), [['鎮上'], ['鎮上'], ['山上']]);
  s.close();
});

// ---- 主控 12-09 裁定：取代的新事實的作品不能比舊事實的寬 ----

test('取代的作品：續作的事實不能取代成原作或不分作品的新事實（supersede、remember.supersedes）；同作品可以；第五輪 C-1：更窄也不行', () => {
  const { s, 甲, W1, W2 } = story();
  const y = () => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W2, audience: 'public', author: 't' }).factId;
  const a = y();
  assert.throws(() => s.supersede('s1', a, { at: 't5', objectText: '山上', work: W1, audience: 'public', author: 't' }), /取代的新事實的作品.*較寬會讓新事實出現在舊事實看不到的作品/);
  assert.ok(s.supersede('s1', a, { at: 't5', objectText: '山上', audience: 'public', author: 't' }).factId); // 預設同舊事實
  const b = y();
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't5', supersedes: [b], canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }), /取代的新事實的作品.*要等於舊事實的作品/);
  // 第五輪 M-3：沒給 work 時沿用舊事實的作品（W2）
  assert.ok(s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't5', supersedes: [b], canon: 'source', sourceRef: REF, work: W2, audience: 'public', author: 't' }).factId);
  // 第五輪 C-1：原作的事實取代成續作的新事實（較窄）也拒絕（會截斷原作的時間線）
  const c = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('s1', c, { at: 't5', objectText: '山上', work: W2, audience: 'public', author: 't' }), /要等於舊事實的作品/);
  s.close();
});

test('取代的作品：套用層對明寫較寬作品的 supersede、remember.supersedes 當格式錯略過（三向相同）；沒寫作品的舊格式照舊', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const y0 = mkOp('remember', { factId: 'y0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, work: 'w2', workGen: w2.id,
    validFrom: 't2', validFromGen: seedNode('t2'), audience: 'public', canon: 'source', sourceRef: REF }, 11, { v: 4 });
  const supW1 = sup(20, 'A', { oldFactId: 'y0', oldFactGen: y0.id, at: 't5', factId: 'm1', text: '山上', work: 'w1' });
  const remW1 = mkOp('remember', { factId: 'm2', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '河邊' }, work: 'w1', workGen: w1.id,
    validFrom: 't6', validFromGen: seedNode('t6'), supersedes: ['y0'], supersedesGen: [y0.id], audience: 'public', canon: 'source', sourceRef: REF }, 21, { v: 4 });
  const d = assertThreeWay([...wBase(), y0, supW1, remW1]);
  assert.deepEqual([d.facts.find((f) => f.id === 'm1'), d.facts.find((f) => f.id === 'm2'), d.fact_events.filter((e) => e.fact_id === 'y0'), d.conflicts],
    [undefined, undefined, [], []]);
  assert.ok(warns.some((w) => /取代的新事實的作品/.test(w)));
  // 沒寫作品（舊格式的寫法）照舊套用
  const plain = mkOp('supersede', { oldFactId: 'y0', oldFactGen: y0.id, at: 't5', atGen: seedNode('t5'), route: null,
    fact: { factId: 'm3', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, audience: 'public', canon: 'source', sourceRef: REF } }, 22, { v: 4 });
  const d2 = assertThreeWay([...wBase(), y0, plain]);
  assert.equal(d2.facts.find((f) => f.id === 'm3').status, 'active');
});
