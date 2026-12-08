// Task 8：出處等級（canon）、更正（correct）、作品範圍（work）。計畫 Task 8 與它開頭的「7b 之後的更新」。
// 原則：寧可誤報不可漏報、不可靜默丟資料；版本 1 在沒有衝突紀錄時重播結果不變。牽涉重播的一律證明三向相同或每一種到達順序相同。
// 內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { OP_VERSION } from '../../core/apply.mjs';
import { opVersion } from '../../core/registry.mjs';
import { mkOp, baseOps, assertThreeWay } from './helpers/threeway.mjs';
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

test('版本 4：canon、work、workGen、sourceRef 是版本 4 的欄位；程式支援到版本 4', () => {
  assert.equal(OP_VERSION, 4);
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
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', work: c1, audience: 'public', author: 't' }), /作品/);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', work: '沒有', audience: 'public', author: 't' }), /作品/);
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
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const n = s.supersede('s1', f, { at: 't6', objectText: '山上', audience: 'public', author: 't' }).factId;
  const op = lastOp(s, 'supersede');
  assert.deepEqual([op.v, op.data.fact.canon, op.data.fact.work], [4, 'proposed', W1]);
  assert.deepEqual({ ...s.db.prepare('SELECT canon, work FROM facts WHERE id = ?').get(n) }, { canon: 'proposed', work: W1 });
  s.createSpace({ id: 'so', name: '社交', kind: 'social', timeAxis: 'date' });
  const 丙 = s.upsertEntity('so', { type: 'person', name: '丙某' }).entityId;
  const g = s.remember('so', { subjectId: 丙, predicate: '喜歡', objectText: '茶', validFrom: '2026-01-01', audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('so', g, { at: '2026-02-01', objectText: '咖啡', canon: 'source', audience: 'public', author: 't' }), /社交空間/);
  s.supersede('so', g, { at: '2026-02-01', objectText: '咖啡', audience: 'public', author: 't' });
  assert.equal(lastOp(s, 'supersede').v, 2);
  s.close();
});
