// Task 11：批次操作（設計 5.11）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../../core/sqlite.mjs';
import { applyOp, UnsupportedOpError, HANDLERS } from '../../core/apply.mjs';
import { openStore, rebuildAll, MAX_BATCH_BYTES } from '../../core/store.mjs';
import { RESOLVERS, opVersion } from '../../core/registry.mjs';
import { producedIds, referencedIds, OPREFS } from '../../core/oprefs.mjs';
import { ulid } from '../../core/ids.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';
import { listConflicts } from '../../core/query.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const batch = (subs, k, dev = 'A') => mkOp('batch', { label: '測試', ops: subs }, k, { dev, v: 4 });
const ent = (entityId, name) => ({ type: 'create_entity', data: { entityId, type: 'person', name } });
const quiet = (t) => t.mock.method(console, 'warn', () => {});

// ---- 套用層 ----
test('Review Focus 5：批次內同一欄位寫兩次，後面的勝；換序、重開、重建相同', () => {
  const d = assertThreeWay([...baseOps(), batch([ent('n1', '甲'), { type: 'update_entity', data: { entityId: 'n1', field: 'name', value: '甲二' } }], 10)]);
  assert.equal(d.entities.find((e) => e.id === 'n1').name, '甲二');
  assert.ok(d.overwrites.some((o) => o.old_value === '甲' && o.new_value === '甲二'));
  // 反過來寫（甲二 → 甲）也是後面的勝：不靠字串大小
  const r = assertThreeWay([...baseOps(), batch([ent('n1', '甲二'), { type: 'update_entity', data: { entityId: 'n1', field: 'name', value: '甲' } }], 10)]);
  assert.equal(r.entities.find((e) => e.id === 'n1').name, '甲');
});

test('批次的子操作排在批次之後、下一筆操作之前：更晚的單筆操作蓋過批次內的寫入', () => {
  const later = mkOp('update_entity', { entityId: 'n1', field: 'name', value: '丙' }, 11, { dev: 'B' });
  const d = assertThreeWay([...baseOps(), batch([ent('n1', '甲'), { type: 'update_entity', data: { entityId: 'n1', field: 'name', value: '乙' } }], 10), later],
    { late: ['op-A-0010'] });
  assert.equal(d.entities.find((e) => e.id === 'n1').name, '丙');
});

test('某筆子操作資料有誤：整批沒有任何效果（略過並警告），其餘操作正常', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const other = mkOp('create_entity', { entityId: 'n9', type: 'person', name: '丁' }, 11, { dev: 'B' });
  const d = assertThreeWay([...baseOps(), batch([ent('n1', '甲'), { type: 'update_entity', data: { entityId: 'n1', field: 'bogus', value: 'x' } }], 10), other]);
  assert.equal(d.entities.find((e) => e.id === 'n1'), undefined);
  assert.ok(d.entities.find((e) => e.id === 'n9'));
  assert.ok(warns.some((m) => m.includes('第 2 筆')), warns.join('\n'));
});

test('某筆子操作看不懂（類型未知、版本過高）：整批停下，沒記成已處理', () => {
  for (const bad of [{ type: 'nope', data: {} }, { type: 'create_entity', v: 99, data: { entityId: 'n2', type: 'person', name: '乙' } }]) {
    const db = openDb(':memory:'); for (const o of baseOps()) applyOp(db, o);
    const b = batch([ent('n1', '甲'), bad], 10);
    assert.throws(() => applyOp(db, b), UnsupportedOpError);
    assert.equal(db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get(b.id), undefined);
    assert.equal(db.prepare('SELECT 1 FROM entities WHERE id = ?').get('n1'), undefined);
    db.close();
  }
});

test('批次裡不能有批次、resolve_conflict；ops 要是非空陣列：資料有誤，整批略過', (t) => {
  quiet(t);
  for (const subs of [[ent('n1', '甲'), { type: 'batch', data: { label: 'x', ops: [ent('n2', '乙')] } }],
    [ent('n1', '甲'), { type: 'resolve_conflict', data: { conflictId: 'c', choice: 'keep_first' }, v: 2 }], [], [ent('n1', '甲'), null]]) {
    const d = assertThreeWay([...baseOps(), batch(subs, 10)]);
    assert.equal(d.entities.find((e) => e.id === 'n1'), undefined, JSON.stringify(subs));
  }
  // 直接套用：丟一般錯誤（不是 UnsupportedOpError），訊息講清楚
  const db = openDb(':memory:'); for (const o of baseOps()) applyOp(db, o);
  assert.throws(() => applyOp(db, batch([], 10)), (e) => !(e instanceof UnsupportedOpError) && e.message === '批次的 ops 要是非空陣列');
  assert.throws(() => applyOp(db, batch([ent('n1', '甲'), { type: 'batch', data: { ops: [] } }], 10)), (e) => e.message === '第 2 筆：批次裡不能有 batch');
  assert.throws(() => applyOp(db, batch([ent('n1', '甲'), { type: 'resolve_conflict', data: {} }], 10)), (e) => e.message === '第 2 筆：批次裡不能有 resolve_conflict');
  db.close();
});

// 先有 A 的 insert_time_point x；B 的批次裡：x 的另一個版本（clash，擱置）、引用 x 的事實（batch_dependent）、建立 n1（照常）
const tpA = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });
const clashBatch = (k = 20) => batch([
  { type: 'insert_time_point', data: { id: 'x', label: 'x', after: 't5' }, v: 2 },
  { type: 'remember', data: { factId: 'f1', subjectId: 'e1', predicate: '出生', object: { kind: 'text', text: '城裡' }, validFrom: 'x', validFromGen: `op-B-${String(k).padStart(4, '0')}:0:0`, audience: 'public', canon: 'proposed' }, v: 4 },
  ent('n1', '甲'),
], k, 'B');

test('子操作因並行被擱置：只擱置它與引用它的子操作，其餘照常；每種到達順序相同', () => {
  const { d } = assertEveryArrival(baseOps(), [tpA, clashBatch()]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.against]), [['op-B-0020:0', 'time_point_clash', 'op-A-0010'], ['op-B-0020:1', 'batch_dependent', 'op-B-0020:0']]);
  assert.ok(d.entities.find((e) => e.id === 'n1'));
  assert.equal(d.facts.find((f) => f.id === 'f1'), undefined);
});

test('批次內的擱置可以決議：keep_first 跨重建有效；依賴者在上游未決時 take_second 維持待決，上游改採後到者之後才能照套', () => {
  const pick = (id, choice, k) => mkOp('resolve_conflict', { conflictId: id, choice }, k, { v: 2 });
  // 上游還沒決定：依賴者選改採後到者維持待決
  const a = assertThreeWay([...baseOps(), tpA, clashBatch(), pick('op-B-0020:1', 'take_second', 30)]);
  assert.deepEqual(a.conflicts.map((c) => [c.kind, c.status]), [['time_point_clash', 'pending'], ['batch_dependent', 'pending']]);
  // 上游改採後到者、再對依賴者改採後到者：f1 生效
  const b = assertThreeWay([...baseOps(), tpA, clashBatch(), pick('op-B-0020:0', 'take_second', 30), pick('op-B-0020:1', 'take_second', 31)]);
  assert.deepEqual(b.conflicts.map((c) => [c.kind, c.status, c.resolution]), [['time_point_clash', 'resolved', 'take_second'], ['batch_dependent', 'resolved', 'take_second']]);
  assert.ok(b.facts.find((f) => f.id === 'f1'));
  // 上游保留先到者：依賴者改採後到者維持待決；keep_first 跨重建有效（declinedOps 認得子操作 id）
  const c = assertThreeWay([...baseOps(), tpA, clashBatch(), pick('op-B-0020:0', 'keep_first', 30), pick('op-B-0020:1', 'take_second', 31)]);
  assert.deepEqual(c.conflicts.map((x) => [x.kind, x.status, x.resolution]), [['time_point_clash', 'resolved', 'keep_first'], ['batch_dependent', 'pending', null]]);
  assert.equal(c.facts.find((f) => f.id === 'f1'), undefined);
});

// 依賴者是不帶身分欄位的舊格式紀錄（at 指向 x）：上游還在待決時，就算 x 在別處存在，改採後到者也不能照套
const depBatch = () => batch([
  { type: 'insert_time_point', data: { id: 'x', label: 'x', after: 't5' }, v: 2 },
  { type: 'log_episode', data: { episodeId: 'p1', at: 'x', source: 's', audience: 'public', body: '甲到了' } },
], 20, 'B');

test('batch_dependent：上游還在待決時，依賴者選改採後到者維持待決（不因為同 id 的對象在別處存在就照套）', () => {
  const d = assertThreeWay([...baseOps(), tpA, depBatch(), mkOp('resolve_conflict', { conflictId: 'op-B-0020:1', choice: 'take_second' }, 30, { v: 2 })]);
  assert.deepEqual(d.conflicts.map((c) => [c.kind, c.status]), [['time_point_clash', 'pending'], ['batch_dependent', 'pending']]);
  assert.deepEqual(d.episodes, []);
});

test('batch_dependent：上游被保留先到者（不採用）之後，依賴者選改採後到者仍維持待決', () => {
  const kf = mkOp('resolve_conflict', { conflictId: 'op-B-0020:0', choice: 'keep_first' }, 30, { v: 2 });
  const ts = mkOp('resolve_conflict', { conflictId: 'op-B-0020:1', choice: 'take_second' }, 31, { v: 2 });
  const d = assertThreeWay([...baseOps(), tpA, depBatch(), kf, ts]);
  assert.deepEqual(d.conflicts.map((c) => [c.kind, c.status, c.resolution]), [['time_point_clash', 'resolved', 'keep_first'], ['batch_dependent', 'pending', null]]);
  assert.deepEqual(d.episodes, []);
});

test('子操作被決定不採用（keep_first）跨重建有效：之後更早的移除晚到、當初的衝突消失，它仍不生效', () => {
  const rm = mkOp('remove_time_point', { id: 'x', fromNode: 'op-A-0010:0' }, 15, { v: 2 });
  const kf = mkOp('resolve_conflict', { conflictId: 'op-B-0020:0', choice: 'keep_first' }, 30, { v: 2 });
  const d = assertThreeWay([...baseOps(), tpA, depBatch(), kf, rm], { late: [rm.id] });
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status]), [['op-B-0020:0', 'declined', 'resolved'], ['op-B-0020:1', 'batch_dependent', 'pending']]);
  assert.equal(d.time_points.some((p) => p.id === 'x' && !p.vacated), false);
  assert.deepEqual(d.episodes, []);
  // 對照：沒有 keep_first 時同一組操作，x 照 B 的位置生效
  const c = assertThreeWay([...baseOps(), tpA, rm, depBatch()]);
  assert.ok(c.time_points.some((p) => p.id === 'x' && !p.vacated && p.after_id === 't5'));
});

function storeWithOps(ops) {
  const root = mkTmp('batch-ops-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return openStore(cfg);
}

test('listConflicts：非作者範圍看到的 batch_dependent 說明是「同批依賴」，不帶操作 id', () => {
  const f0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', canon: 'proposed' }, 7, { v: 4 });
  const b = batch([{ type: 'insert_time_point', data: { id: 'x', label: 'x', after: 't5' }, v: 2 },
    { type: 'invalidate', data: { factId: 'f0', at: 'x' }, v: 2 }], 20, 'B');
  // 另有一條私下的事實：public 不是全部範圍（全部範圍等於作者本人，看得到完整說明）
  const f9 = mkOp('remember', { factId: 'f9', subjectId: 'e2', predicate: '住在', object: { kind: 'text', text: '城外' }, audience: 'person:e2', canon: 'proposed' }, 8, { v: 4 });
  const s = storeWithOps([...baseOps(), f0, f9, tpA, b]);
  const dep = listConflicts(s, 's1', { audiences: ['public'] }).find((c) => c.kind === 'batch_dependent');
  assert.deepEqual(dep, { kind: 'batch_dependent', status: 'pending', resolution: null, facts: ['f0'], hiddenFacts: 0,
    detail: '這筆同批依賴衝突（batch_dependent）還在待決定；看得到的相關事實：f0。完整說明只有作者本人看得到' });
  s.close();
});

test('batch_dependent 登記了專屬的 RESOLVERS', () => {
  assert.equal(typeof RESOLVERS.batch_dependent, 'function');
});

test('applied 只記批次本身的 id', () => {
  const db = openDb(':memory:');
  rebuildAll(db, [...baseOps(), batch([ent('n1', '甲'), ent('n2', '乙')], 10)]);
  const ids = db.prepare("SELECT op_id FROM applied WHERE op_id LIKE 'op-A-0010%'").all().map((r) => r.op_id);
  assert.deepEqual(ids, ['op-A-0010']);
  db.close();
});

test('批次操作一律版本 4（跟 Task 8 到 10 的新操作同版發布）', () => {
  assert.equal(opVersion('batch', { label: 'x', ops: [] }), 4);
});

// ---- producedIds／referencedIds ----
test('producedIds／referencedIds：每一種操作類型一個案例，登記表涵蓋全部類型', () => {
  const C = {
    create_space: [{ space: 's9', data: { name: 'n', kind: 'story', timeAxis: 'chapter', chapters: ['a', { id: 'b', label: 'B' }] } }, ['space:s9', 'time_point:a', 'time_point:b'], []],
    set_chapters: [{ data: { chapters: ['a', { id: 'b' }] } }, ['time_point:a', 'time_point:b'], []],
    insert_time_point: [{ data: { id: 'x', label: 'x', after: 'a', before: 'b' } }, ['time_point:x'], ['time_point:a', 'time_point:b']],
    update_time_point: [{ data: { id: 'x', label: 'y' } }, [], ['time_point:x']],
    move_time_point: [{ data: { id: 'x', after: 'a', before: 'b' } }, [], ['time_point:x', 'time_point:a', 'time_point:b']],
    remove_time_point: [{ data: { id: 'x' } }, [], ['time_point:x']],
    create_unit: [{ data: { unitId: 'u', parent: 'w', basedOn: 'w0', present: ['e1', 'e2'], timeFrom: 'a', timeTo: 'b', afterUnit: 'u0' } }, ['unit:u'],
      ['unit:w', 'unit:w0', 'entity:e1', 'entity:e2', 'time_point:a', 'time_point:b', 'unit:u0']],
    update_unit: [{ data: { unitId: 'u', field: 'present', value: ['e1'] } }, [], ['unit:u', 'entity:e1']],
    move_unit: [{ data: { unitId: 'u', parent: 'w', fromParent: 'w0', afterUnit: 'u0' } }, [], ['unit:u', 'unit:w', 'unit:w0', 'unit:u0']],
    create_entity: [{ data: { entityId: 'e1', type: 'person', name: '甲' } }, ['entity:e1'], []],
    update_entity: [{ data: { entityId: 'e1', field: 'name', value: '乙' } }, [], ['entity:e1']],
    add_alias: [{ data: { aliasId: 'a1', entityId: 'e1', alias: '阿甲' } }, ['alias:a1'], ['entity:e1']],
    log_episode: [{ data: { episodeId: 'p1', at: 'a', entityIds: ['e1'] } }, ['episode:p1'], ['time_point:a', 'entity:e1']],
    remember: [{ data: { factId: 'f1', subjectId: 'u', subjectKind: 'unit', object: { kind: 'fact', id: 'f0' }, supersedes: ['f9'], sourceEpisode: 'p1', validFrom: 'a', validTo: 'b', work: 'w' } },
      ['fact:f1'], ['unit:u', 'fact:f0', 'fact:f9', 'episode:p1', 'time_point:a', 'time_point:b', 'unit:w']],
    invalidate: [{ data: { factId: 'f1', at: 'a', by: 'f2' } }, [], ['fact:f1', 'time_point:a', 'fact:f2']],
    supersede: [{ data: { oldFactId: 'f0', at: 'a', fact: { factId: 'f1', subjectId: 'e1', objectEntity: 'e2', validTo: 'b' } } }, ['fact:f1'],
      ['fact:f0', 'time_point:a', 'entity:e1', 'entity:e2', 'time_point:b']],
    correct: [{ data: { oldFactId: 'f0', work: 'w', fact: { factId: 'f1', subject: { kind: 'unit', id: 'u' }, objectFact: 'f8' } } }, ['fact:f1'], ['fact:f0', 'unit:w', 'unit:u', 'fact:f8']],
    mark_doc_synced: [{ data: { factId: 'f1' } }, [], ['fact:f1']],
    decide: [{ data: { factId: 'f1' } }, [], ['fact:f1']],
    reject: [{ data: { factId: 'f1' } }, [], ['fact:f1']],
    reopen: [{ data: { factId: 'f1' } }, [], ['fact:f1']],
    merge: [{ data: { mergeId: 'm1', fromId: 'e1', toId: 'e2' } }, ['merge:m1'], ['entity:e1', 'entity:e2']],
    unmerge: [{ data: { mergeId: 'm1' } }, [], ['merge:m1']],
    resolve_merge: [{ data: { keepMergeId: 'm1' } }, [], ['merge:m1']],
    resolve_conflict: [{ data: { conflictId: 'c1', choice: 'keep_first' } }, [], ['conflict:c1']],
    // 批內後面引用前面建立的（e1）不算批次的對外引用；e3 是批外的
    batch: [{ data: { ops: [ent('e1', '甲'), { type: 'update_entity', data: { entityId: 'e3', field: 'name', value: 'x' } },
      { type: 'add_alias', data: { aliasId: 'a1', entityId: 'e1', alias: '阿甲' } }] } }, ['entity:e1', 'alias:a1'], ['entity:e3']],
  };
  assert.deepEqual(Object.keys(OPREFS).sort(), Object.keys(HANDLERS).sort(), '登記表要涵蓋每一種操作類型');
  assert.deepEqual(Object.keys(C).sort(), Object.keys(HANDLERS).sort(), '測試要每一種類型一個案例');
  for (const [type, [sub, prod, refs]] of Object.entries(C)) {
    assert.deepEqual(producedIds({ type, ...sub }), prod, `${type} 產生`);
    assert.deepEqual(referencedIds({ type, ...sub }), refs, `${type} 引用`);
  }
  assert.throws(() => producedIds({ type: 'nope', data: {} }), /未知的操作類型/);
});

// ---- Store.emitBatch ----
function store() {
  const root = mkTmp('batch-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const s = openStore(cfg);
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  return { s, cfg };
}
const lines = (cfg) => fs.readdirSync(cfg.opsDir).filter((f) => f.endsWith('.jsonl'))
  .flatMap((f) => fs.readFileSync(path.join(cfg.opsDir, f), 'utf8').split('\n').filter(Boolean));

test('emitBatch：全部合法就寫一行批次操作，套用後每筆都在', () => {
  const { s, cfg } = store();
  const before = lines(cfg).length;
  const op = s.emitBatch('soc', [ent('n1', '甲某'), { type: 'add_alias', data: { aliasId: 'a1', entityId: 'n1', alias: '阿甲' } }], { label: '匯入' });
  assert.equal(op.type, 'batch');
  assert.equal(op.v, 4);
  assert.equal(lines(cfg).length, before + 1);
  assert.ok(s.db.prepare("SELECT 1 FROM entities WHERE id = 'n1'").get());
  assert.ok(s.db.prepare("SELECT 1 FROM aliases WHERE id = 'a1'").get());
  s.close();
});

test('emitBatch：第二筆不合法，丟「第 2 筆」（錯誤帶 index），操作檔沒有新行，資料庫沒有第一筆的效果', () => {
  const { s, cfg } = store();
  const before = lines(cfg).length;
  for (const bad of [{ type: 'update_entity', data: { entityId: 'n1', field: 'bogus', value: 'x' } },
    { type: 'add_alias', data: { aliasId: 'a1', entityId: 'n1', alias: '甲' } }, // 別名至少兩個字（PRECHECKS）
    { type: 'log_episode', data: { episodeId: 'p1', at: '2026-01-01', source: 's', audience: '亂寫', body: 'b' } }, // 可見範圍（PRECHECKS）
    { type: 'nope', data: {} }, { type: 'create_entity', v: 99, data: { entityId: 'n2', type: 'person', name: '乙某' } },
    { type: 'batch', data: { label: 'x', ops: [ent('n2', '乙某')] } }]) {
    assert.throws(() => s.emitBatch('soc', [ent('n1', '甲某'), bad]), (e) => /^第 2 筆：/.test(e.message) && e.index === 1, JSON.stringify(bad));
  }
  assert.equal(lines(cfg).length, before);
  assert.equal(s.db.prepare("SELECT 1 FROM entities WHERE id = 'n1'").get(), undefined);
  // 訊息逐字：Store 寫入前的檢查（PRECHECKS）與版本檢查，不靠套用層或測試鉤子才擋下
  const msg = (bad) => { try { s.emitBatch('soc', [ent('n1', '甲某'), bad]); } catch (e) { return e.message; } return null; };
  assert.equal(msg({ type: 'log_episode', data: { episodeId: 'p1', at: '2026-01-01', source: 's', audience: '亂寫', body: 'b' } }), '第 2 筆：未知的可見範圍：亂寫');
  assert.equal(msg({ type: 'add_alias', data: { aliasId: 'a1', entityId: 'n1', alias: '甲' } }), '第 2 筆：別名至少兩個字');
  assert.equal(msg({ type: 'create_entity', v: 99, data: { entityId: 'n2', type: 'person', name: '乙某' } }), '第 2 筆：操作格式版本 99 不在支援的範圍（1 到 4 的整數）');
  // remember 的變寬檢查（PRECHECKS.remember）：用私下的資訊取代公開的事實
  s.emitBatch('soc', [ent('n7', '庚某'), { type: 'remember', data: { factId: 'f7', subjectId: 'n7', predicate: '住在', objectText: '城裡', audience: 'public' } }]);
  assert.equal(msg({ type: 'remember', data: { factId: 'f8', subjectId: 'n7', predicate: '住在', objectText: '城外', audience: 'person:n7', supersedes: ['f7'] } }),
    '第 2 筆：不能用較私下的資訊改動較公開的事實：f7（public）');
  s.close();
});

test('emitBatch：前面引用後面被拒，後面引用前面可以', () => {
  const { s } = store();
  const alias = { type: 'add_alias', data: { aliasId: 'a1', entityId: 'n1', alias: '阿甲' } };
  assert.throws(() => s.emitBatch('soc', [alias, ent('n1', '甲某')]), (e) => /^第 1 筆：/.test(e.message) && /後面/.test(e.message) && e.index === 0);
  assert.equal(s.db.prepare("SELECT 1 FROM entities WHERE id = 'n1'").get(), undefined);
  s.emitBatch('soc', [ent('n1', '甲某'), alias]);
  assert.ok(s.db.prepare("SELECT 1 FROM aliases WHERE id = 'a1'").get());
  s.close();
});

test('emitBatch：試跑被擱置也算不合法；超過大小上限丟「請分卷匯入」；可以指定批次 id（子操作的建立身分用得到）', () => {
  const { s, cfg } = store();
  s.createSpace({ id: 'st', name: '故事', kind: 'story', timeAxis: 'chapter', chapters: ['c1', 'c2', 'c3'] });
  s.emitBatch('st', [{ type: 'insert_time_point', data: { id: 'x', label: 'x', after: 'c1' }, v: 2 }]);
  // 同一個時間點 id、位置不同：套用層會擱置成 time_point_clash，試跑就擋下；訊息是固定文字，不帶衝突對象的操作 id
  assert.throws(() => s.emitBatch('st', [ent('n2', '乙某'), { type: 'insert_time_point', data: { id: 'x', label: 'x', after: 'c2' }, v: 2 }]),
    (e) => e.message === '第 2 筆：這筆跟現有資料衝突，寫入後會被擱置成待決衝突（例如同一個 id 已經有內容不同的寫入）' && e.index === 1);
  assert.equal(s.db.prepare("SELECT 1 FROM entities WHERE id = 'n2'").get(), undefined);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM conflicts').get().n, 0);
  assert.equal(MAX_BATCH_BYTES, 50 * 1024 * 1024);
  const big = 'x'.repeat(1024 * 1024);
  const subs = Array.from({ length: 51 }, (_, i) => ({ type: 'create_entity', data: { entityId: `b${i}`, type: 'person', name: `丙${i}`, summary: big } }));
  const before = lines(cfg).length;
  assert.throws(() => s.emitBatch('soc', subs), /批次超過 50 MB，請分卷匯入/);
  assert.equal(lines(cfg).length, before);
  const id = ulid();
  const op = s.emitBatch('soc', [ent('n3', '丙某')], { id });
  assert.equal(op.id, id);
  assert.ok(s.db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get(id));
  assert.ok(s.db.prepare("SELECT 1 FROM entities WHERE id = 'n3'").get());
  assert.throws(() => s.emitBatch('soc', [ent('n4', '丁某')], { id }), /這個批次 id 已經用過/);
  assert.throws(() => s.emitBatch('soc', [ent('n4', '丁某')], { id: 'a:b' }), /不含/);
  s.close();
});

// ---- 當機恢復 ----
test('當機點一：寫入操作檔之前失敗（oplog.append 丟錯）→ 重開後什麼都沒有', () => {
  const { s, cfg } = store();
  const orig = s.oplog.append.bind(s.oplog);
  s.oplog.append = () => { throw new Error('模擬當機'); };
  assert.throws(() => s.emitBatch('soc', [ent('n1', '甲某'), ent('n2', '乙某')]), /模擬當機/);
  s.oplog.append = orig;
  assert.equal(s.db.prepare("SELECT 1 FROM entities WHERE id = 'n1'").get(), undefined);
  s.close();
  const s2 = openStore(cfg);
  assert.equal(s2.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE id IN ('n1', 'n2')").get().n, 0);
  s2.close();
});

function appendRaw(cfg, text) {
  const f = fs.readdirSync(cfg.opsDir).filter((x) => x.endsWith('.jsonl'))[0];
  fs.appendFileSync(path.join(cfg.opsDir, f), text);
}
function batchLine(s) {
  const last = s.oplog.readAll().at(-1);
  const [ms, n, dev] = last.hlc.split('-');
  return { id: ulid(), dev: last.dev, hlc: `${ms}-${String(Number(n) + 1).padStart(n.length, '0')}-${dev}`, type: 'batch', space: 'soc', v: 4,
    data: { label: '當機', ops: [ent('n1', '甲某'), ent('n2', '乙某')] } };
}

test('當機點二：操作檔已有完整的批次行、資料庫還沒有 → 重開後整批都在', () => {
  const { s, cfg } = store();
  const op = batchLine(s);
  s.close();
  appendRaw(cfg, JSON.stringify(op) + '\n');
  const s2 = openStore(cfg);
  assert.equal(s2.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE id IN ('n1', 'n2')").get().n, 2);
  assert.ok(s2.db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get(op.id));
  s2.close();
});

test('當機點三：操作檔結尾是半行批次 → 重開後什麼都沒有，下一次寫入把半行截掉', (t) => {
  quiet(t);
  const { s, cfg } = store();
  const op = batchLine(s);
  s.close();
  const text = JSON.stringify(op);
  appendRaw(cfg, text.slice(0, Math.floor(text.length / 2)));
  const s2 = openStore(cfg);
  assert.equal(s2.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE id IN ('n1', 'n2')").get().n, 0);
  s2.emitBatch('soc', [ent('n5', '戊某')]);
  assert.ok(lines(cfg).every((l) => { try { JSON.parse(l); return true; } catch { return false; } }), '半行被截掉');
  s2.close();
  const s3 = openStore(cfg);
  assert.ok(s3.db.prepare("SELECT 1 FROM entities WHERE id = 'n5'").get());
  assert.equal(s3.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE id IN ('n1', 'n2')").get().n, 0);
  s3.close();
});
