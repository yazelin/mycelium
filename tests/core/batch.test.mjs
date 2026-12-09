// Task 11：批次操作（設計 5.11）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { applyOp, UnsupportedOpError, HANDLERS } from '../../core/apply.mjs';
import { rebuildAll } from '../../core/store.mjs';
import { RESOLVERS, opVersion } from '../../core/registry.mjs';
import { producedIds, referencedIds, OPREFS } from '../../core/oprefs.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';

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
    batch: [{ data: { ops: [ent('e1', '甲'), { type: 'update_entity', data: { entityId: 'e3', field: 'name', value: 'x' } }] } }, ['entity:e1'], ['entity:e3']],
  };
  assert.deepEqual(Object.keys(OPREFS).sort(), Object.keys(HANDLERS).sort(), '登記表要涵蓋每一種操作類型');
  assert.deepEqual(Object.keys(C).sort(), Object.keys(HANDLERS).sort(), '測試要每一種類型一個案例');
  for (const [type, [sub, prod, refs]] of Object.entries(C)) {
    assert.deepEqual(producedIds({ type, ...sub }), prod, `${type} 產生`);
    assert.deepEqual(referencedIds({ type, ...sub }), refs, `${type} 引用`);
  }
  assert.throws(() => producedIds({ type: 'nope', data: {} }), /未知的操作類型/);
});
