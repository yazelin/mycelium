// Task 8：出處等級（canon）、更正（correct）、作品範圍（work）。計畫 Task 8 與它開頭的「7b 之後的更新」。
// 原則：寧可誤報不可漏報、不可靜默丟資料；版本 1 在沒有衝突紀錄時重播結果不變。牽涉重播的一律證明三向相同或每一種到達順序相同。
// 內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { OP_VERSION } from '../../core/apply.mjs';
import { opVersion } from '../../core/registry.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const mkdirs = () => {
  const root = mkTmp('correct-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
// 固定的合法出處（Task 9 才驗證它的形狀；這裡只要被接受並存下來）
export const REF = { path: '設定/人物.md', locator: 'L3', quote_len: 16, quote_hash: `sha256:${'a'.repeat(64)}`, context_hash: `sha256:${'b'.repeat(64)}` };
// openStore；小說空間 s1（章節軸 t0–t10）、甲某、乙某、作品 W1。
export function story() {
  const cfg = mkdirs();
  const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙某' }).entityId;
  const W1 = s.createUnit('s1', { kind: 'work', title: '原作' });
  return { s, 甲, 乙, W1, cfg };
}
const lastOp = (s, type) => s.oplog.readAll().filter((o) => type == null || o.type === type).sort((a, b) => (a.hlc < b.hlc ? -1 : 1)).at(-1);
const row = (d, id) => d.facts.find((f) => f.id === id);
const quiet = (t) => t.mock.method(console, 'warn', () => {});
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;

// ---- 8-1：操作格式版本 4、remember 的等級與作品範圍 ----

test('版本 4：canon、work、workGen、sourceRef 是版本 4 的欄位；程式至少支援到版本 4', () => {
  assert.ok(OP_VERSION >= 4);
  for (const f of ['canon', 'work', 'workGen', 'sourceRef']) assert.equal(opVersion('remember', { factId: 'x', [f]: 'v' }), 4, f);
  assert.equal(opVersion('remember', { factId: 'x', objectText: '城裡' }), 1);
  assert.equal(opVersion('supersede', { oldFactId: 'x', fact: { factId: 'y' } }), 2);
  assert.equal(opVersion('supersede', { oldFactId: 'x', fact: { factId: 'y', canon: 'proposed' } }), 4);
  assert.equal(opVersion('correct', { oldFactId: 'x' }), 4);
});

test('小說空間的 remember：canon 缺省補 proposed、一律寫版本 4；work、sourceRef 存下來；事實帶 canon、work', () => {
  const { s, 甲, W1 } = story();
  const a = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't1', audience: 'public', author: 't' }).factId;
  const op = lastOp(s, 'remember');
  assert.equal(op.v, 4);
  assert.equal(op.data.canon, 'proposed');
  const b = s.remember('s1', { subjectId: 甲, predicate: '是', objectText: '工匠', canon: 'source', work: W1, sourceRef: REF, audience: 'public', author: 't' }).factId;
  const op2 = lastOp(s, 'remember');
  assert.deepEqual([op2.v, op2.data.canon, op2.data.work, op2.data.workGen, op2.data.sourceRef], [4, 'source', W1, s.db.prepare('SELECT created_op FROM units WHERE id = ?').get(W1).created_op, REF]);
  const f = (id) => s.db.prepare('SELECT canon, work, source_ref_json FROM facts WHERE id = ?').get(id);
  assert.deepEqual({ ...f(a) }, { canon: 'proposed', work: null, source_ref_json: null });
  assert.deepEqual({ ...f(b) }, { canon: 'source', work: W1, source_ref_json: JSON.stringify(REF) });
  const ent = s.getEntity('s1', 甲, { audiences: ['public'] });
  const got = ent.activeFacts.find((x) => x.id === b);
  assert.deepEqual([got.canon, got.work], ['source', W1]);
  s.close();
});

test('remember 帶 canon: decided：Store 丟「定案要用 decide」；不認得的等級丟錯；重播同樣的操作被略過', (t) => {
  const { s, 甲 } = story();
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'decided', audience: 'public', author: 't' }), /定案要用 decide/);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: '大概', audience: 'public', author: 't' }), /未知的等級/);
  s.close();
  quiet(t);
  const bad = mkOp('remember', { factId: 'fd', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, canon: 'decided', audience: 'public' }, 20, { v: 4 });
  const ok = mkOp('remember', { factId: 'fp', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, canon: 'proposed', audience: 'public' }, 21, { v: 4 });
  const d = assertThreeWay([...baseOps(), bad, ok]);
  assert.equal(row(d, 'fd'), undefined);
  assert.equal(row(d, 'fp').canon, 'proposed');
  assert.deepEqual(d.conflicts, []);
});

test('社交空間：remember 給 canon、work、sourceRef 丟錯；寫出的 remember 不帶 v，事實的 canon 留空', () => {
  const { s } = story();
  s.createSpace({ id: 'so', name: '社交', kind: 'social', timeAxis: 'date' });
  const 丙 = s.upsertEntity('so', { type: 'person', name: '丙某' }).entityId;
  for (const extra of [{ canon: 'proposed' }, { canon: 'source' }, { sourceRef: REF }]) {
    assert.throws(() => s.remember('so', { subjectId: 丙, predicate: '喜歡', objectText: '茶', validFrom: '2026-01-01', audience: 'public', author: 't', ...extra }), /社交空間/);
  }
  const id = s.remember('so', { subjectId: 丙, predicate: '喜歡', objectText: '茶', validFrom: '2026-01-01', audience: 'public', author: 't' }).factId;
  assert.equal(lastOp(s, 'remember').v, undefined);
  assert.equal(s.db.prepare('SELECT canon FROM facts WHERE id = ?').get(id).canon, null);
  s.close();
});

test('work 要指向這個空間的作品：Store 拒絕章、不存在的單位；套用層：身分對不上擱置、指向章略過', (t) => {
  const { s, 甲, W1 } = story();
  const c1 = s.createUnit('s1', { parent: W1, kind: '章', title: '第一章' });
  // Store 自己先擋（訊息是 Store 的，不是套用層丟回來的）
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', work: c1, audience: 'public', author: 't' }), /要指向這個空間的作品/);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', work: '沒有', audience: 'public', author: 't' }), /要指向這個空間的作品/);
  s.close();
  quiet(t);
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const c = mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: w.id, kind: '章', title: '一', ord: 'b' }, 9, { v: 2 });
  const r = (factId, k, extra) => mkOp('remember', { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: factId }, canon: 'proposed', audience: 'public', ...extra }, k, { v: 4 });
  const d = assertThreeWay([...baseOps(), w, c, r('ok', 20, { work: 'w', workGen: w.id }), r('wrong', 21, { work: 'w', workGen: 'op-Z' }), r('nogen', 22, { work: 'w' }),
    r('chap', 23, { work: 'c', workGen: c.id })]);
  assert.equal(row(d, 'ok').work, 'w');
  assert.deepEqual(d.conflicts.map((x) => [x.id, x.kind]), [['op-A-0021', 'fact_ref_held'], ['op-A-0022', 'fact_ref_held']]);
  assert.equal(row(d, 'chap'), undefined);
});

test('小說空間的 supersede：新事實 canon 缺省 proposed、沿用舊事實的作品，寫版本 4；社交空間給 canon 丟錯', () => {
  const { s, 甲, W1 } = story();
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const n = s.supersede('s1', f, { at: 't6', objectText: '山上', audience: 'public', author: 't' }).factId;
  const op = lastOp(s, 'supersede');
  assert.deepEqual([op.v, op.data.fact.canon, op.data.fact.work], [4, 'proposed', W1]);
  assert.deepEqual({ ...s.db.prepare('SELECT canon, work FROM facts WHERE id = ?').get(n) }, { canon: 'proposed', work: W1 });
  s.createSpace({ id: 'so', name: '社交', kind: 'social', timeAxis: 'date' });
  const 丙 = s.upsertEntity('so', { type: 'person', name: '丙某' }).entityId;
  const g = s.remember('so', { subjectId: 丙, predicate: '喜歡', objectText: '茶', validFrom: '2026-01-01', audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('so', g, { at: '2026-02-01', objectText: '咖啡', canon: 'source', sourceRef: REF, audience: 'public', author: 't' }), /社交空間/);
  s.supersede('so', g, { at: '2026-02-01', objectText: '咖啡', audience: 'public', author: 't' });
  assert.equal(lastOp(s, 'supersede').v, 2);
  s.close();
});

// ---- 8-2：correct 操作（套用層與 Store）、double_correct、canon_downgrade ----
// 重播用的操作：e1 住在城裡（t2 起，source）；更正與它的新事實
const base = (canon = 'source', extra = {}) => mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' },
  validFrom: 't2', validFromGen: seedNode('t2'), audience: 'public', canon, sourceRef: REF, ...extra }, 10, { v: 4 });
const cor = (k, dev, { factId, text = '橋邊', canon = 'source', work, workGen, oldFactGen = 'op-A-0010', fact: f = {}, data = {} } = {}) => mkOp('correct', {
  oldFactId: 'f0', oldFactGen, reason: '原文寫錯', audience: 'public',
  ...(factId ? { fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text }, audience: 'public', canon, sourceRef: REF, ...f } } : { canon }),
  ...(work ? { work, workGen } : {}), ...data }, k, { dev, v: 4 });
const ev = (d, id) => d.fact_events.find((e) => e.id === id);

test('Store.correct：寫版本 4 的 correct；新事實沿用舊事實的主體、謂詞、開始與作品；舊事實記 corrected_by；回傳 factId、eventId', () => {
  const { s, 甲, W1 } = story();
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const r = s.correct('s1', f, { fact: { objectText: '橋邊', canon: 'source', sourceRef: REF }, reason: '原文寫錯', audience: 'public' });
  const op = lastOp(s);
  assert.deepEqual([op.type, op.v, op.id], ['correct', 4, r.eventId]);
  assert.deepEqual(Object.keys(op.data).sort(), ['audience', 'fact', 'oldFactGen', 'oldFactId', 'reason']);
  assert.deepEqual([op.data.fact.subjectId, op.data.fact.predicate, op.data.fact.object, op.data.fact.canon, op.data.fact.work, 'validFrom' in op.data.fact],
    [甲, '住在', { kind: 'text', text: '橋邊' }, 'source', W1, false]);
  const nf = s.db.prepare('SELECT * FROM facts WHERE id = ?').get(r.factId);
  assert.deepEqual([nf.valid_from, nf.canon, nf.work, nf.status, nf.object_text], ['t2', 'source', W1, 'active', '橋邊']);
  assert.equal(s.db.prepare('SELECT corrected_by FROM facts WHERE id = ?').get(f).corrected_by, r.eventId);
  const e = s.db.prepare('SELECT * FROM fact_events WHERE id = ?').get(r.eventId);
  assert.deepEqual([e.kind, e.fact_id, e.by_fact, e.at, e.work, e.status], ['correct', f, r.factId, null, null, 'active']);
  // 只撤回（不給新事實）：沒有新事實，舊事實照樣記 corrected_by
  const g = s.remember('s1', { subjectId: 甲, predicate: '有', objectText: '一把刀', audience: 'public', author: 't' }).factId;
  const r2 = s.correct('s1', g, { reason: '寫錯了', audience: 'public' });
  assert.equal(r2.factId, null);
  assert.equal(lastOp(s).data.canon, 'proposed');
  assert.equal(s.db.prepare('SELECT corrected_by FROM facts WHERE id = ?').get(g).corrected_by, r2.eventId);
  s.close();
});

test('Store.correct 的拒絕：沒有 reason、decided、route、新事實帶 supersedes、較私下的資訊、等級較低（錯誤帶 existing）、同範圍已更正；都不寫操作（看不到舊事實的例外見第二輪 I2）', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, audience: 'public', author: 't' }).factId;
  const n = s.oplog.readAll().length;
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '橋邊', canon: 'source', sourceRef: REF }, audience: 'public' }), /reason/);
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '橋邊', canon: 'decided' }, reason: 'x', audience: 'public' }), /定案要用 decide/);
  assert.throws(() => s.correct('s1', f, { canon: 'decided', reason: 'x', audience: 'public' }), /定案要用 decide/);
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '橋邊', canon: 'source', sourceRef: REF, route: 'r1' }, reason: 'x', audience: 'public' }), /路線/);
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '橋邊', canon: 'source', sourceRef: REF, supersedes: [f] }, reason: 'x', audience: 'public' }), /supersedes/);
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '橋邊', canon: 'source', sourceRef: REF }, reason: 'x', audience: 'person:乙' }), /私下/);
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '橋邊' }, reason: 'x', audience: 'public' }), (e) => /等級/.test(e.message) && e.existing?.id === f && e.existing.canon === 'source');
  assert.throws(() => s.correct('s1', f, { reason: 'x', audience: 'public' }), (e) => e.existing?.id === f);
  assert.equal(s.oplog.readAll().length, n);
  // 舊事實看不到（較私下）：第二輪 I2 起 Store 不比等級，照寫、附固定提醒，套用層擱置成 canon_downgrade（只有作者看得到）
  const p = s.remember('s1', { subjectId: 甲, predicate: '藏著', objectText: '信', canon: 'source', sourceRef: REF, audience: 'person:乙', author: 't' }).factId;
  const hid = s.correct('s1', p, { fact: { objectText: '刀' }, reason: 'x', audience: 'public' });
  assert.match(hid.notice, /作者/);
  assert.equal(s.db.prepare('SELECT kind FROM conflicts WHERE id = ?').get(hid.eventId).kind, 'canon_downgrade');
  s.correct('s1', f, { fact: { objectText: '橋邊', canon: 'source', sourceRef: REF }, reason: 'x', audience: 'public' });
  const m = s.oplog.readAll().length;
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '河邊', canon: 'source', sourceRef: REF }, reason: 'y', audience: 'public' }), /已經被更正.*要再改請更正那筆更正的新事實/);
  assert.equal(s.oplog.readAll().length, m);
  s.close();
});

test('Store.correct：舊事實已經結束（被取代）而新事實沒給結束，新事實的結束由快取沿用舊事實的（第二輪 C1：操作不帶 validTo）；社交空間不做等級檢查、給等級丟錯', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', audience: 'public', author: 't' }).factId;
  s.supersede('s1', f, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
  const r = s.correct('s1', f, { fact: { objectText: '橋邊' }, reason: '原文寫錯', audience: 'public' });
  const op = lastOp(s);
  assert.deepEqual(['validTo' in op.data.fact, 'validToGen' in op.data.fact], [false, false]);
  assert.deepEqual({ ...s.db.prepare('SELECT valid_from, valid_to, own_valid_to FROM facts WHERE id = ?').get(r.factId) }, { valid_from: 't2', valid_to: 't6', own_valid_to: null });
  s.createSpace({ id: 'so', name: '聊天', kind: 'social', timeAxis: 'date' });
  const 丙 = s.upsertEntity('so', { type: 'person', name: '丙某' }).entityId;
  const g = s.remember('so', { subjectId: 丙, predicate: '喜歡', objectText: '茶', validFrom: '2026-01-01', audience: 'public', author: 't' }).factId;
  assert.throws(() => s.correct('so', g, { fact: { objectText: '咖啡', canon: 'source', sourceRef: REF }, reason: 'x', audience: 'public' }), /社交空間/);
  const r2 = s.correct('so', g, { fact: { objectText: '咖啡' }, reason: '聽錯了', audience: 'public' });
  assert.equal(lastOp(s).v, 4);
  assert.equal(s.db.prepare('SELECT canon FROM facts WHERE id = ?').get(r2.factId).canon, null);
  assert.equal(s.db.prepare('SELECT corrected_by FROM facts WHERE id = ?').get(g).corrected_by, r2.eventId);
  s.close();
});

test('重播：兩台各自更正同一事實（同一範圍）後到者擱置成 double_correct（against 是先到的事件）；範圍不同各自生效；每種到達順序相同', (t) => {
  quiet(t);
  const a = cor(20, 'A', { factId: 'na', text: '橋邊' });
  const b = cor(21, 'B', { factId: 'nb', text: '河邊' });
  const { d, count } = assertEveryArrival([...baseOps(), base()], [a, b]);
  assert.equal(count, 2);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.against, c.status]), [[b.id, 'double_correct', a.id, 'pending']]);
  assert.deepEqual([row(d, 'na').status, row(d, 'nb').status, row(d, 'nb').held_by, row(d, 'f0').corrected_by], ['active', 'held', b.id, a.id]);
  assert.deepEqual([ev(d, a.id).status, ev(d, b.id).status], ['active', 'held']);
  // 範圍不同而且互不包含：兩部各自的作品
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const w9 = mkOp('create_unit', { unitId: 'w9', parent: null, kind: 'work', title: '另一部', ord: 'b' }, 9, { v: 2 });
  const a2 = cor(20, 'A', { factId: 'na', text: '橋邊', work: 'w9', workGen: w9.id });
  const b2 = cor(21, 'B', { factId: 'nb', text: '河邊', work: 'w', workGen: w.id });
  const r = assertEveryArrival([...baseOps(), w, w9, base()], [a2, b2]);
  assert.deepEqual(r.d.conflicts, []);
  assert.deepEqual([ev(r.d, a2.id).status, ev(r.d, b2.id).status, ev(r.d, b2.id).work, row(r.d, 'nb').work, row(r.d, 'f0').corrected_by], ['active', 'active', 'w', 'w', null]);
  // 一筆不分作品、一筆帶作品（範圍互相包含）：第三輪起兩筆都生效，查詢時最具體的範圍勝出
  const r2 = assertEveryArrival([...baseOps(), w, base()], [a, b2]);
  assert.deepEqual([r2.d.conflicts, ev(r2.d, a.id).status, ev(r2.d, b2.id).status], [[], 'active', 'active']);
});

test('重播：等級低於舊事實的更正擱置成 canon_downgrade（against 是舊事實），新事實與事件 held，corrected_by 不寫；等級相同或較高照常；只撤回也比等級', (t) => {
  quiet(t);
  const low = cor(20, 'B', { factId: 'n1', canon: 'proposed' });
  const d = assertThreeWay([...baseOps(), base(), low]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.against]), [[low.id, 'canon_downgrade', 'f0']]);
  assert.deepEqual([row(d, 'n1').status, ev(d, low.id).status, row(d, 'f0').corrected_by], ['held', 'held', null]);
  const ret = cor(20, 'B', { canon: 'derived', sourceRef: REF });
  const d2 = assertThreeWay([...baseOps(), base(), ret]);
  assert.deepEqual(d2.conflicts.map((c) => [c.kind, c.against]), [['canon_downgrade', 'f0']]);
  const up = cor(20, 'B', { factId: 'n1', canon: 'source', sourceRef: REF });
  const d3 = assertThreeWay([...baseOps(), base('derived'), up]);
  assert.deepEqual([d3.conflicts, row(d3, 'f0').corrected_by], [[], up.id]);
  // 舊事實未分級（空值，例如社交空間或 Task 8 以前的資料）：任何等級都不算較低
  const old1 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', audience: 'public' }, 10);
  const d4 = assertThreeWay([...baseOps(), old1, cor(20, 'B', { factId: 'n1', canon: 'proposed', oldFactGen: old1.id })]);
  assert.deepEqual(d4.conflicts, []);
});

test('重播：correct 的引用核對。舊事實身分對不上、作品身分對不上、新事實 id 相撞都擱置且不寫事件；格式錯的略過', (t) => {
  quiet(t);
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const cases = [
    ['舊事實身分', cor(20, 'B', { factId: 'n1', oldFactGen: 'op-Z-9' }), 'fact_ref_held'],
    ['作品身分', cor(20, 'B', { factId: 'n1', work: 'w', workGen: 'op-Z-9' }), 'fact_ref_held'],
    ['作品身分（只撤回）', cor(20, 'B', { work: 'w', workGen: 'op-Z-9' }), 'fact_ref_held'],
    ['新事實 id 相撞', cor(20, 'B', { factId: 'f0' }), 'fact_clash'],
  ];
  for (const [name, op, kind] of cases) {
    const d = assertThreeWay([...baseOps(), w, base(), op]);
    assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind]), [[op.id, kind]], name);
    assert.equal(ev(d, op.id), undefined, name);
    assert.equal(row(d, 'f0').corrected_by, null, name);
  }
  const bad = [
    cor(20, 'B', { factId: 'n1', canon: 'decided' }),
    cor(20, 'B', { factId: 'n1', fact: { route: 'r1' } }),
    cor(20, 'B', { factId: 'n1', fact: { supersedes: ['f0'], supersedesGen: ['op-A-0010'] } }),
    cor(20, 'B', { factId: 'n1', data: { reason: '' } }),
    { ...cor(20, 'B', { factId: 'n1' }), v: 2 },
  ];
  for (const op of bad) {
    const d = assertThreeWay([...baseOps(), base(), op]);
    assert.deepEqual([d.conflicts, row(d, 'n1'), ev(d, op.id)], [[], undefined, undefined], JSON.stringify(op.data));
  }
});

test('重播：被擱置的更正，它的新事實被別的操作引用時連鎖擱置（HELD_TARGET.correct）；衝突的相關事實含舊事實與新事實', (t) => {
  quiet(t);
  const low = cor(20, 'B', { factId: 'n1', canon: 'proposed' });
  const ref = mkOp('remember', { factId: 'r1', subjectId: 'e2', predicate: '知道', object: { kind: 'fact', id: 'n1' }, objectGen: low.id, audience: 'public', canon: 'proposed' }, 21, { dev: 'B', v: 4 });
  const d = assertThreeWay([...baseOps(), base(), low, ref]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind]), [[low.id, 'canon_downgrade'], [ref.id, 'fact_ref_held']]);
  const c = d.conflicts[0];
  assert.deepEqual([c.ref_kind, c.ref_id, JSON.parse(c.facts_json)], ['fact', 'n1', ['f0', 'n1']]);
});

// ---- 8-3：查詢的作品範圍、更正濾網、待審閱標記、affectedFacts ----
test('續作範圍內的更正不影響原作的查詢（設計 5.5 的例子）', () => {
  const { s, 甲, W1 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  const f = s.remember('s1', { subjectId: 甲, predicate: '是', objectText: '乙的兄長', canon: 'source', work: W1, audience: 'public', author: 't', sourceRef: REF }).factId;
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '乙的表兄', canon: 'proposed' }, work: W2, reason: '續作改寫', audience: 'public' }), (e) => e.existing?.id === f);
  s.correct('s1', f, { fact: { objectText: '乙的表兄', canon: 'source', sourceRef: REF }, work: W2, reason: '續作改寫', audience: 'public' });
  const text = (work) => s.recall('s1', { names: ['甲某'], audiences: ['public'], work }).text;
  assert.ok(text(W1).includes('兄長') && !text(W1).includes('表兄'), text(W1));
  assert.ok(text(W2).includes('表兄') && !text(W2).includes('兄長'), text(W2));
  // 其他查詢也一樣
  const objs = (work) => s.getEntity('s1', 甲, { audiences: ['public'], work }).activeFacts.map((x) => x.object_text).sort();
  assert.deepEqual([objs(W1), objs(W2)], [['乙的兄長'], ['乙的表兄']]);
  const tl = (work) => s.timeline('s1', { audiences: ['public'], work }).map((x) => x.object_text);
  assert.deepEqual([tl(W1), tl(W2)], [['乙的兄長'], ['乙的表兄']]);
  const se = (work) => s.search('s1', '兄', { audiences: ['public'], work }).filter((h) => h.kind === 'fact').map((h) => h.fact.object_text).sort();
  assert.deepEqual([se(W1), se(W2)], [['乙的兄長'], ['乙的表兄']]);
  // 給的 work 不是作品就丟錯
  const c1 = s.createUnit('s1', { parent: W1, kind: '章', title: '第一章' });
  for (const q of [() => text(c1), () => objs('沒有'), () => tl(c1), () => se(c1), () => s.neighbors('s1', 甲, { audiences: ['public'], work: c1 })]) {
    assert.throws(q, /作品/);
  }
  s.close();
});

test('proposed 可以在之後的時間點取代 source；同一時間點的改寫要用 correct', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', audience: 'public', author: 't', sourceRef: REF }).factId;
  s.supersede('s1', f, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
  assert.ok(s.recall('s1', { names: ['甲某'], at: 't4', audiences: ['public'] }).text.includes('城裡'));
  assert.ok(s.recall('s1', { names: ['甲某'], at: 't7', audiences: ['public'] }).text.includes('山上'));
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '海邊' }, reason: 'x', audience: 'public' }), (e) => e.existing?.id === f);
  s.close();
});

test('沒給作品時：被更正（不分作品）的事實不回傳，新事實回傳；作品範圍內的更正只在查那部作品（含續作鏈）時生效', () => {
  const { s, 甲, W1 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  const W3 = s.createUnit('s1', { kind: 'work', title: '續作的續作', basedOn: W2 });
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', audience: 'public', author: 't' }).factId;
  const g = s.remember('s1', { subjectId: 甲, predicate: '有', objectText: '刀', audience: 'public', author: 't' }).factId;
  s.correct('s1', f, { fact: { objectText: '橋邊' }, reason: '寫錯', audience: 'public' });
  s.correct('s1', g, { fact: { objectText: '劍' }, work: W2, reason: '續作改寫', audience: 'public' });
  const objs = (work) => s.getEntity('s1', 甲, { audiences: ['public'], work }).activeFacts.map((x) => x.object_text).sort();
  assert.deepEqual(objs(undefined), ['刀', '劍', '橋邊']);
  assert.deepEqual(objs(W1), ['刀', '橋邊']);
  assert.deepEqual(objs(W2), ['劍', '橋邊']);
  assert.deepEqual(objs(W3), ['劍', '橋邊']);
  // 輸出的事實帶 work、canon
  const one = s.getEntity('s1', 甲, { audiences: ['public'], work: W2 }).activeFacts.find((x) => x.object_text === '劍');
  assert.deepEqual([one.work, one.canon], [W2, 'proposed']);
  s.close();
});

test('correct 回傳受影響的事實（三層客體鏈）；它們在輸出帶待審閱標記，recall 文字也標；affectedFacts 列出待審閱的事實', () => {
  const { s, 甲, 乙 } = story();
  const 丙 = s.upsertEntity('s1', { type: 'person', name: '丙某' }).entityId;
  const 丁 = s.upsertEntity('s1', { type: 'person', name: '丁某' }).entityId;
  const X = s.remember('s1', { subjectId: 甲, predicate: '持有', objectText: '鑰匙', audience: 'public', author: 't' }).factId;
  const Y = s.remember('s1', { subjectId: 乙, predicate: '知道', object: { kind: 'fact', id: X }, audience: 'public', author: 't' }).factId;
  const Z = s.remember('s1', { subjectId: 丙, predicate: '聽說', object: { kind: 'fact', id: Y }, audience: 'public', author: 't' }).factId;
  const Q = s.remember('s1', { subjectId: 丁, predicate: '懷疑', object: { kind: 'fact', id: Z }, audience: 'public', author: 't' }).factId;
  const R = s.remember('s1', { subjectId: 丁, predicate: '記得', object: { kind: 'fact', id: Q }, audience: 'public', author: 't' }).factId;
  const P = s.remember('s1', { subjectId: 丁, predicate: '暗中知道', object: { kind: 'fact', id: X }, audience: 'person:丁', author: 't' }).factId;
  const r = s.correct('s1', X, { fact: { objectText: '令牌' }, reason: '原文寫錯', audience: 'public' });
  assert.deepEqual(r.affected, [Q, Y, Z].sort());
  assert.equal(r.hiddenAffected, 1);
  const y = s.getEntity('s1', 乙, { audiences: ['public'] }).activeFacts.find((x) => x.id === Y);
  assert.equal(y.needs_review, true);
  const z = s.getEntity('s1', 丙, { audiences: ['public'] }).activeFacts.find((x) => x.id === Z);
  assert.equal(z.needs_review, true);
  // 第四層之後不再標
  const rr = s.getEntity('s1', 丁, { audiences: ['public'] }).activeFacts.find((x) => x.id === R);
  assert.equal('needs_review' in rr, false);
  // 沒被影響的不帶這個欄位
  const x2 = s.getEntity('s1', 甲, { audiences: ['public'] }).activeFacts;
  assert.ok(x2.every((x) => !('needs_review' in x)));
  const text = s.recall('s1', { names: ['乙某'], audiences: ['public'], hops: 0 }).text;
  assert.ok(text.includes('引用的設定已被更正，待審閱'), text);
  assert.ok(text.includes('鑰匙'), `客體內容用被更正前的舊句子：${text}`);
  assert.deepEqual(s.affectedFacts('s1', { audiences: ['public'] }), [Q, Y, Z].sort());
  assert.deepEqual(s.affectedFacts('s1', { audiences: ['public', 'person:丁'] }), [P, Q, Y, Z].sort());
  assert.throws(() => s.affectedFacts('s1', {}), /可見範圍/);
  assert.throws(() => s.affectedFacts('s1'), /可見範圍/);
  s.close();
});

test('客體在作品範圍外：跟看不到一樣整條不呈現；superseded_by 指向被更正或範圍外的事實時清成 null', () => {
  const { s, 甲, 乙, W1 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '另一部', basedOn: null });
  const X = s.remember('s1', { subjectId: 甲, predicate: '持有', objectText: '鑰匙', work: W2, audience: 'public', author: 't' }).factId;
  const Y = s.remember('s1', { subjectId: 乙, predicate: '知道', object: { kind: 'fact', id: X }, audience: 'public', author: 't' }).factId;
  const ids = (work) => s.getEntity('s1', 乙, { audiences: ['public'], work }).activeFacts.map((x) => x.id);
  assert.deepEqual([ids(W1), ids(W2), ids(undefined)], [[], [Y], [Y]]);
  assert.equal(s.recall('s1', { names: ['乙某'], audiences: ['public'], work: W1 }).text.includes('鑰匙'), false);
  // superseded_by：f 被 n 取代，n 被更正（不分作品）
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', audience: 'public', author: 't' }).factId;
  const n = s.supersede('s1', f, { at: 't6', objectText: '山上', audience: 'public', author: 't' }).factId;
  const past = () => s.getEntity('s1', 甲, { audiences: ['public'] }).pastFacts.find((x) => x.id === f);
  assert.equal(past().superseded_by, n);
  s.correct('s1', n, { fact: { objectText: '海邊' }, reason: '寫錯', audience: 'public' });
  assert.equal(past().superseded_by, null);
  s.close();
});

test('Store.remember 的 sameKindActive 不含已被更正的事實；帶作品時不含範圍外的事實', () => {
  const { s, 甲, W1 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '另一部' });
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', audience: 'public', author: 't' }).factId;
  const g = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', work: W2, audience: 'public', author: 't' }).factId;
  const n = s.correct('s1', f, { fact: { objectText: '橋邊' }, reason: '寫錯', audience: 'public' }).factId;
  const same = (work) => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '海邊', audience: 'public', author: 't', work });
  const h = same(undefined);
  assert.deepEqual(h.sameKindActive.map((x) => x.factId).sort(), [g, n].sort());
  assert.deepEqual(same(W1).sameKindActive.map((x) => x.factId).sort(), [h.factId, n].sort());
  s.close();
});

// ---- 8-4：決議（RESOLVERS.double_correct、canon_downgrade）----
const pick = (id, choice, k = 90, dev = 'A') => mkOp('resolve_conflict', { conflictId: id, choice }, k, { dev, v: 2 });

test('double_correct 的決議：take_second 撤下先到者（事件 ignored、新事實 held、held_by 是這筆衝突）、後到者生效；keep_both 維持待決；決議後每種到達順序相同', (t) => {
  quiet(t);
  const a = cor(20, 'A', { factId: 'na', text: '橋邊' });
  const b = cor(21, 'B', { factId: 'nb', text: '河邊' });
  const { d } = assertEveryArrival([...baseOps(), base()], [a, b, pick(b.id, 'take_second')]);
  assert.deepEqual([row(d, 'na').status, row(d, 'na').held_by, row(d, 'nb').status, row(d, 'nb').held_by, row(d, 'f0').corrected_by],
    ['held', b.id, 'active', null, b.id]);
  assert.deepEqual([ev(d, a.id).status, ev(d, b.id).status], ['ignored', 'active']);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.status, c.resolution]), [[b.id, 'resolved', 'take_second']]);
  const k = assertThreeWay([...baseOps(), base(), a, b, pick(b.id, 'keep_both')]);
  assert.deepEqual([k.conflicts[0].status, row(k, 'nb').status, row(k, 'f0').corrected_by], ['pending', 'held', a.id]);
  // 帶作品範圍的兩筆：撤下先到者不動 corrected_by（範圍更正不寫這一欄）
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const aw = cor(20, 'A', { factId: 'na', work: 'w', workGen: w.id });
  const bw = cor(21, 'B', { factId: 'nb', work: 'w', workGen: w.id });
  const r = assertEveryArrival([...baseOps(), w, base()], [aw, bw, pick(bw.id, 'take_second')]);
  assert.deepEqual([ev(r.d, aw.id).status, ev(r.d, bw.id).status, row(r.d, 'f0').corrected_by, row(r.d, 'nb').status], ['ignored', 'active', null, 'active']);
});

test('double_correct 的決議：先到者的新事實已被引用（事實的客體、事件的對象）就維持待決、依賴寫回相關事實；只撤回的先到者沒有新事實可查', (t) => {
  quiet(t);
  const a = cor(20, 'A', { factId: 'na' });
  const b = cor(21, 'B', { factId: 'nb' });
  const byFact = mkOp('remember', { factId: 'r1', subjectId: 'e2', predicate: '知道', object: { kind: 'fact', id: 'na' }, objectGen: a.id, audience: 'public', canon: 'source', sourceRef: REF }, 22, { v: 4 });
  const byEvent = mkOp('correct', { oldFactId: 'na', oldFactGen: a.id, reason: '再改', audience: 'public', canon: 'source' }, 22, { v: 4 });
  for (const [name, dep, related] of [['事實的客體', byFact, 'r1'], ['事件的對象', byEvent, 'na']]) {
    const d = assertThreeWay([...baseOps(), base(), a, dep, b, pick(b.id, 'take_second')]);
    const c = d.conflicts.find((x) => x.id === b.id);
    assert.equal(c.status, 'pending', name);
    assert.match(c.detail, /已經被.*引用/, name);
    assert.ok(JSON.parse(c.facts_json).includes(related), name);
    assert.deepEqual([row(d, 'na').status, row(d, 'nb').status, row(d, 'f0').corrected_by], ['active', 'held', a.id], name);
  }
  // 先到者只撤回（沒有新事實）：沒有依賴可查，照常撤下
  const ra = cor(20, 'A', {});
  const d = assertThreeWay([...baseOps(), base(), ra, b, pick(b.id, 'take_second')]);
  assert.deepEqual([ev(d, ra.id).status, ev(d, b.id).status, row(d, 'f0').corrected_by], ['ignored', 'active', b.id]);
});

test('canon_downgrade 的決議：take_second 是作者接受較低等級的更正，重查舊事實與同範圍更正後生效；keep_both 維持待決；決議後重播、keep_first 永久', (t) => {
  quiet(t);
  const low = cor(20, 'B', { factId: 'n1', canon: 'proposed' });
  const { d } = assertEveryArrival([...baseOps(), base()], [low, pick(low.id, 'take_second')]);
  assert.deepEqual([row(d, 'n1').status, row(d, 'n1').held_by, ev(d, low.id).status, row(d, 'f0').corrected_by], ['active', null, 'active', low.id]);
  const k = assertThreeWay([...baseOps(), base(), low, pick(low.id, 'keep_both')]);
  assert.deepEqual([k.conflicts[0].status, row(k, 'n1').status], ['pending', 'held']);
  // 跟 double_supersede 交錯：舊事實 ga 是先到的取代的新事實，被一筆低等級更正擱置著（held 的事件也算引用）
  const g0 = mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't1', validFromGen: seedNode('t1'), audience: 'public', canon: 'proposed' }, 10, { v: 4 });
  const sup = (factId, at, k, dev) => mkOp('supersede', { oldFactId: 'g0', oldFactGen: g0.id, at, atGen: seedNode(at), route: null,
    fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: factId }, audience: 'public', canon: 'source', sourceRef: REF } }, k, { dev, v: 4 });
  const sa = sup('ga', 't2', 20, 'A'); const sb = sup('gb', 't4', 21, 'B');
  const lowGa = mkOp('correct', { oldFactId: 'ga', oldFactGen: sa.id, reason: '寫錯', audience: 'public',
    fact: { factId: 'gx', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '海邊' }, audience: 'public', canon: 'proposed' } }, 22, { dev: 'C', v: 4 });
  // 先對 double_supersede 選改採後到者：要撤下 ga，但 ga 已被 lowGa 的事件引用，維持待決；之後接受 lowGa，ga 仍生效所以照套
  const dd = assertThreeWay([...baseOps(), g0, sa, sb, lowGa, pick(sb.id, 'take_second', 91), pick(lowGa.id, 'take_second', 92)]);
  assert.deepEqual(dd.conflicts.map((c) => [c.id, c.status]).sort(), [[sb.id, 'pending'], [lowGa.id, 'resolved']].sort());
  // keep_first 是永久決議：之後再選 take_second 也不生效
  const p = assertThreeWay([...baseOps(), base(), low, pick(low.id, 'keep_first', 90), pick(low.id, 'take_second', 91, 'B')]);
  assert.deepEqual([p.conflicts[0].resolution, row(p, 'n1').status, row(p, 'f0').corrected_by], ['keep_first', 'held', null]);
});

test('決議後重播：晚到一筆更早、同範圍的更正，先到者換了；原本的選擇照新的對象套用（每種到達順序相同）', (t) => {
  quiet(t);
  const a = cor(20, 'A', { factId: 'na' });
  const b = cor(21, 'B', { factId: 'nb' });
  const early = cor(15, 'C', { factId: 'ne' });
  // 沒有 early 時：b 擱置、take_second 撤下 a。early 晚到之後：a、b 都被 early 擋住；對 b 的選擇撤下 early、b 生效，a 維持待決
  const { d } = assertEveryArrival([...baseOps(), base()], [a, b, pick(b.id, 'take_second'), early]);
  assert.deepEqual([ev(d, early.id).status, ev(d, a.id).status, ev(d, b.id).status, row(d, 'f0').corrected_by], ['ignored', 'held', 'active', b.id]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status]).sort(), [[a.id, 'double_correct', 'pending'], [b.id, 'double_correct', 'resolved']].sort());
});

// ---- 8-7：cacheProblems 的兩條新檢查 ----
test('cacheProblems 抓得到更正的快取錯：corrected_by 漏寫、指錯、範圍更正寫進 corrected_by；同範圍兩筆生效的更正', async (t) => {
  quiet(t);
  const { cacheProblems } = await import('./helpers/events-check.mjs');
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const a = cor(20, 'A', { factId: 'na' });
  // 第二輪 I3：同一條事實不能同時有不分作品與作品範圍的生效更正，範圍更正改放在另一條事實 g0
  const g0 = mkOp('remember', { factId: 'g0', subjectId: 'e2', predicate: '住在', object: { kind: 'text', text: '城外' }, audience: 'public', canon: 'source', sourceRef: REF }, 11, { v: 4 });
  const bw = cor(21, 'B', { factId: 'nb', work: 'w', workGen: w.id, data: { oldFactId: 'g0', oldFactGen: g0.id } });
  const d = assertThreeWay([...baseOps(), w, base(), g0, a, bw]);
  assert.deepEqual(cacheProblems(d), []);
  const clone = () => JSON.parse(JSON.stringify(d));
  let x = clone();
  row(x, 'f0').corrected_by = null;
  assert.match(cacheProblems(x).join('\n'), /f0：corrected_by 是 null/);
  x = clone();
  row(x, 'f0').corrected_by = bw.id;
  assert.match(cacheProblems(x).join('\n'), /corrected_by 是 op-B-0021/);
  x = clone();
  row(x, 'na').corrected_by = 'op-Z';
  assert.match(cacheProblems(x).join('\n'), /na：corrected_by/);
  x = clone();
  x.fact_events.push({ ...ev(x, a.id), id: 'op-Z-1', op_id: 'op-Z-1' });
  assert.match(cacheProblems(x).join('\n'), /兩筆以上生效的更正/);
  x = clone();
  x.fact_events.push({ ...ev(x, bw.id), id: 'op-Z-2', op_id: 'op-Z-2' });
  assert.match(cacheProblems(x).join('\n'), /作品範圍 w 有兩筆以上生效的更正/);
});

test('重播：correct 的新事實用了不認得的引用種類，整筆擱置成 fact_kind_unknown（不略過）', (t) => {
  quiet(t);
  const op = cor(20, 'B', { factId: 'n1', fact: { object: { kind: 'demo_未知', id: 'x' } } });
  const d = assertThreeWay([...baseOps(), base(), op]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind]), [[op.id, 'fact_kind_unknown']]);
  assert.deepEqual([row(d, 'n1'), ev(d, op.id), row(d, 'f0').corrected_by], [undefined, undefined, null]);
});

test('衝突清單：被擱置的更正要建立的新事實（還沒寫進資料表）看不看得到，照新事實自己的 audience，不照這次根據的 audience', async (t) => {
  quiet(t);
  const fs = await import('node:fs');
  const op = cor(20, 'B', { factId: 'n1', oldFactGen: 'op-Z-9', fact: { audience: 'person:乙' } });
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), [...baseOps(), base(), op].map((o) => JSON.stringify(o)).join('\n') + '\n');
  const s = openStore(cfg);
  const [c] = s.listConflicts('s1', { audiences: ['public'] });
  assert.deepEqual([c.kind, c.facts, c.hiddenFacts], ['fact_ref_held', ['f0'], 1]);
  const [c2] = s.listConflicts('s1', { audiences: ['public', 'person:乙'] });
  assert.deepEqual(c2.facts.sort(), ['f0', 'n1']);
  s.close();
});
