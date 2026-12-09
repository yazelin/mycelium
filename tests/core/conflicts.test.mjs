import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, DatabaseSync } from '../../core/sqlite.mjs';
import { applyOp, HANDLERS, OP_VERSION, UnsupportedOpError } from '../../core/apply.mjs';
import { holdOp, RESOLVERS, opVersion, V2_FIELDS } from '../../core/registry.mjs';
import { openStore } from '../../core/store.mjs';
import { mkOp, baseOps, dumpDb, threeWay, assertThreeWay } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { everyone } from './helpers/everyone.mjs';

const mkdirs = () => {
  const root = mkTmp('conflicts-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};

// 測試用的處理函式：永遠把操作擱置成 demo_kind 衝突；retry 時改成真的套用（更新實體名稱）。
function withDemoHandlers(t) {
  HANDLERS.demo_hold = (db, op, opts = {}) => {
    if (opts.retry) return HANDLERS.update_entity(db, op);
    return holdOp(db, op, 'demo_kind', op.data.against ?? null, '示範');
  };
  // 負控制用：處理函式不純（結果依「這個程序套用過幾次」而定），換序、重開、重建三條路一定不同
  let calls = 0;
  HANDLERS.demo_stamp = (db, op) => {
    db.prepare('INSERT INTO overwrites(id, entity_id, field, old_value, new_value, hlc) VALUES (?,?,?,?,?,?)')
      .run(op.id, 'e1', 'stamp', null, String(++calls), op.hlc);
  };
  t.after(() => { delete HANDLERS.demo_hold; delete HANDLERS.demo_stamp; delete RESOLVERS.demo_kind; });
}
const heldUpdate = (k, extra = {}) => mkOp('demo_hold', { entityId: 'e1', field: 'name', value: '甲二', ...extra }, k);
const conflictRow = (db, id) => db.prepare('SELECT * FROM conflicts WHERE id = ?').get(id);

test('holdOp 留下 pending；keep_first 之後 resolved；找不到的衝突不丟錯', (t) => {
  const db = openDb(':memory:');
  for (const o of baseOps()) applyOp(db, o);
  const held = mkOp('update_entity', { entityId: 'e1', field: 'name', value: '甲二' }, 10);
  assert.equal(holdOp(db, held, 'demo_kind', 'op-A-0002'), 'held');
  assert.equal(db.prepare('SELECT status FROM conflicts WHERE id = ?').get(held.id).status, 'pending');
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'keep_first' }, 11, { v: 2 }));
  assert.equal(db.prepare('SELECT status, resolution FROM conflicts WHERE id = ?').get(held.id).resolution, 'keep_first');
  const warn = t.mock.method(console, 'warn', () => {});
  applyOp(db, mkOp('resolve_conflict', { conflictId: 'none', choice: 'keep_first' }, 12, { v: 2 }));
  assert.equal(warn.mock.callCount(), 1);
});

test('holdOp：id 與 held_op 等於操作 id，記下 against、detail、space、hlc；同一筆重複擱置只有一列', () => {
  const db = openDb(':memory:');
  const held = heldUpdate(10);
  holdOp(db, held, 'demo_kind', 'op-A-0002', '說明');
  holdOp(db, held, 'demo_kind', 'op-A-0002', '說明');
  const rows = db.prepare('SELECT * FROM conflicts').all();
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0] }, { id: held.id, space: 's1', kind: 'demo_kind', held_op: held.id, held_json: JSON.stringify(held),
    against: 'op-A-0002', detail: '說明', status: 'pending', resolution: null, hlc: held.hlc, ref_kind: null, ref_id: null, facts_json: '[]' });
});

test('預設的 take_second：重新套用被擱置的操作，成功才 resolved', () => {
  const db = openDb(':memory:');
  for (const o of baseOps()) applyOp(db, o);
  const held = mkOp('update_entity', { entityId: 'e1', field: 'name', value: '甲二' }, 10);
  holdOp(db, held, 'demo_kind');
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'take_second' }, 11, { v: 2 }));
  assert.equal(db.prepare('SELECT name FROM entities WHERE id = ?').get('e1').name, '甲二');
  assert.equal(db.prepare('SELECT status FROM conflicts WHERE id = ?').get(held.id).status, 'resolved');
});

test('take_second 重新套用仍被擱置：維持 pending；keep_both 沒有專屬處理也維持 pending', (t) => {
  withDemoHandlers(t);
  const db = openDb(':memory:');
  for (const o of baseOps()) applyOp(db, o);
  const held = heldUpdate(10);
  // 重新套用時處理函式又回 'held'
  HANDLERS.demo_hold = (d, op) => holdOp(d, op, 'demo_kind');
  applyOp(db, held);
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'take_second' }, 11, { v: 2 }));
  assert.equal(conflictRow(db, held.id).status, 'pending');
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'keep_both' }, 12, { v: 2 }));
  assert.equal(conflictRow(db, held.id).status, 'pending');
  assert.equal(db.prepare('SELECT name FROM entities WHERE id = ?').get('e1').name, '甲');
});

test('RESOLVERS 登記的種類由它處理，回傳 true 才 resolved；已 resolved 的再選只警告', (t) => {
  withDemoHandlers(t);
  const calls = [];
  RESOLVERS.demo_kind = (db, row, choice, resolveOp) => { calls.push([row.id, choice, resolveOp.id]); return choice === 'keep_both'; };
  const db = openDb(':memory:');
  for (const o of baseOps()) applyOp(db, o);
  const held = heldUpdate(10);
  applyOp(db, held);
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'take_second' }, 11, { v: 2 }));
  assert.equal(conflictRow(db, held.id).status, 'pending');
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'keep_both' }, 12, { v: 2 }));
  assert.equal(conflictRow(db, held.id).status, 'resolved');
  assert.equal(conflictRow(db, held.id).resolution, 'keep_both');
  const warn = t.mock.method(console, 'warn', () => {});
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'keep_first' }, 13, { v: 2 }));
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [[held.id, 'take_second'], [held.id, 'keep_both']]);
});

test('resolve_conflict 的選擇不合法：丟錯（重播時當資料有誤略過）', () => {
  const db = openDb(':memory:');
  assert.throws(() => applyOp(db, mkOp('resolve_conflict', { conflictId: 'x', choice: 'whatever' }, 5, { v: 2 })), /未知的衝突選擇/);
});

// Review Focus 1：舊程式把它看不懂的操作記成已處理（applied 有它的 id、資料表沒有效果）。
// 資料庫格式版本一變，applied 跟著清空重播，被略過的操作才會補回。
function oldProgramSkipped(t, version) {
  withDemoHandlers(t);
  const cfg = mkdirs();
  const held = heldUpdate(10);
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'a.jsonl'), [...baseOps(), held].map((o) => JSON.stringify(o)).join('\n') + '\n');
  openStore(cfg).close();
  const db = openDb(cfg.dbPath);
  assert.ok(db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get(held.id));
  db.exec('DROP TABLE conflicts'); // 舊程式沒有這張表、也沒有效果，但記成已處理
  db.exec(`PRAGMA user_version = ${version}`);
  db.close();
  return { cfg, held };
}

test('Review Focus 1：格式 3 的資料庫把新操作記成已處理，升級後補回', (t) => {
  const { cfg, held } = oldProgramSkipped(t, 3);
  const s = openStore(cfg);
  assert.equal(s.db.prepare('PRAGMA user_version').get().user_version, 4);
  assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }).map((c) => [c.conflictId, c.status]), [[held.id, 'pending']]);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM applied').get().n, s.oplog.readAll().length);
  s.close();
});

test('Review Focus 1（時間點）：格式 3 的資料庫把 insert_time_point 記成已處理，升級後時間點在清單裡', () => {
  const cfg = mkdirs();
  const ins = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'a.jsonl'), [...baseOps(), ins].map((o) => JSON.stringify(o)).join('\n') + '\n');
  openStore(cfg).close();
  // 模擬 0.1.0 的程式：沒有時間點的表、清單裡沒有 x，但把那筆操作記成已處理
  const db = openDb(cfg.dbPath);
  assert.ok(db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get(ins.id));
  db.exec('DROP TABLE time_points');
  db.exec('DROP TABLE conflicts');
  db.prepare('UPDATE spaces SET chapters_json = ? WHERE id = ?').run(JSON.stringify(baseOps()[0].data.chapters), 's1');
  db.exec('PRAGMA user_version = 3');
  db.close();
  const s = openStore(cfg);
  assert.equal(s.db.prepare('PRAGMA user_version').get().user_version, 4);
  assert.deepEqual(s.listTimePoints('s1').map((p) => p.id).slice(0, 3), ['t0', 'x', 't1']);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM applied').get().n, s.oplog.readAll().length);
  s.close();
});

// 對照組要「表都在、版本與結構指紋都沒變」：少一張衍生表現在會整個清空重播（見 upgrade.test.mjs），
// 所以這裡不經 openDb，直接把表補回去。
test('Review Focus 1 對照：版本號沒變、表都在時 applied 說已處理，補不回來（證明是版本升級讓它補回）', (t) => {
  const { cfg } = oldProgramSkipped(t, 4);
  const db = new DatabaseSync(cfg.dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS conflicts(id TEXT PRIMARY KEY, space TEXT, kind TEXT, held_op TEXT, held_json TEXT,
    against TEXT, detail TEXT, status TEXT, resolution TEXT, hlc TEXT, ref_kind TEXT, ref_id TEXT)`);
  db.close();
  const s = openStore(cfg);
  assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }), []);
  s.close();
});

test('社交空間的寫入不帶 v', () => {
  const cfg = mkdirs(); const s = openStore(cfg);
  s.createSpace({ id: 'soc', name: '社群', kind: 'social', timeAxis: 'date' });
  const a = s.upsertEntity('soc', { type: 'person', name: '甲' }).entityId;
  s.remember('soc', { subjectId: a, predicate: '住在', objectText: '城裡', validFrom: '2026-01-01', audience: 'public', author: 't' });
  assert.ok(s.oplog.readAll().every((o) => !('v' in o)));
  s.close();
});

test('opVersion：新類型是 2；V2_FIELDS 登記的欄位出現才是 2；其餘是 1', () => {
  assert.equal(opVersion('resolve_conflict', { conflictId: 'x', choice: 'keep_first' }), 2);
  assert.equal(opVersion('create_entity', { entityId: 'e1', type: 'person', name: '甲' }), 1);
  V2_FIELDS.create_entity = ['route'];
  try {
    assert.equal(opVersion('create_entity', { entityId: 'e1', route: 'r1' }), 2);
    assert.equal(opVersion('create_entity', { entityId: 'e1', route: undefined }), 1);
    assert.equal(opVersion('create_entity', { entityId: 'e1' }), 1);
  } finally { delete V2_FIELDS.create_entity; }
});

test('Store.resolveConflict 寫出的操作帶 v: 2；舊程式（OP_VERSION 較低）靠這個欄位停下', (t) => {
  withDemoHandlers(t);
  const cfg = mkdirs(); const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] });
  const e1 = s.upsertEntity('s1', { type: 'person', name: '甲' }).entityId;
  const held = s._emit('demo_hold', 's1', { entityId: e1, field: 'name', value: '甲二' });
  assert.equal('v' in held, false);
  s.resolveConflict('s1', held.id, 'take_second');
  const ops = s.oplog.readAll();
  const res = ops.find((o) => o.type === 'resolve_conflict');
  assert.equal(res.v, 2);
  // 帶清單的 create_space 也一律寫版本 2（第三輪 2），其餘照舊沒有 v
  assert.ok(ops.filter((o) => o.type !== 'resolve_conflict' && o.type !== 'create_space').every((o) => !('v' in o)));
  assert.equal(ops.find((o) => o.type === 'create_space').v, 2);
  assert.ok(OP_VERSION >= res.v);
  s.close();
  // 比自己支援的版本更高就停下
  const db = openDb(':memory:');
  assert.throws(() => applyOp(db, { ...res, v: OP_VERSION + 1 }), UnsupportedOpError);
});

test('Store.listConflicts／resolveConflict：欄位、篩選、找不到與已解決都丟錯', (t) => {
  withDemoHandlers(t);
  const cfg = mkdirs(); const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] });
  const e1 = s.upsertEntity('s1', { type: 'person', name: '甲' }).entityId;
  const held = s._emit('demo_hold', 's1', { entityId: e1, field: 'name', value: '甲二', against: 'op-X' });
  const [c] = s.listConflicts('s1', { status: 'pending', audiences: everyone(s) });
  assert.deepEqual(c, { conflictId: held.id, kind: 'demo_kind', heldOp: held.id, against: 'op-X', detail: '示範',
    status: 'pending', resolution: null, hlc: held.hlc, facts: [], hiddenFacts: 0 });
  assert.deepEqual(s.listConflicts('s1', { status: 'resolved', audiences: everyone(s) }), []);
  assert.deepEqual(s.listConflicts('別的空間', { audiences: everyone(s) }), []);
  assert.throws(() => s.listConflicts('s1', { status: 'x', audiences: everyone(s) }), /未知的衝突狀態/);
  assert.throws(() => s.resolveConflict('s1', 'none', 'keep_first'), /找不到衝突/);
  assert.throws(() => s.resolveConflict('別的空間', held.id, 'keep_first'), /找不到衝突/);
  assert.throws(() => s.resolveConflict('s1', held.id, 'maybe'), /未知的衝突選擇/);
  s.resolveConflict('s1', held.id, 'keep_first');
  assert.equal(s.listConflicts('s1', { status: 'resolved', audiences: everyone(s) })[0].resolution, 'keep_first');
  assert.throws(() => s.resolveConflict('s1', held.id, 'keep_first'), /已經解決/);
  // 被拒的呼叫沒有留下操作
  assert.equal(s.oplog.readAll().filter((o) => o.type === 'resolve_conflict').length, 1);
  s.close();
});

test('三向輔助可用：基底操作四條路結果相同，且有內容', () => {
  const sorted = assertThreeWay(baseOps());
  assert.equal(sorted.entities.length, 4);
  assert.deepEqual(sorted.entities.map((e) => e.name), ['甲', '乙', '丙', '丁']);
  assert.equal(sorted.spaces[0].kind, 'story');
  assert.equal(JSON.parse(sorted.spaces[0].chapters_json).length, 11);
  assert.deepEqual(sorted.conflicts, []);
  assert.equal('applied' in sorted || 'fts' in sorted || 'fts_rows' in sorted, false);
  assert.deepEqual(dumpDb(openDb(':memory:')).entities, []);
});

test('三向：選擇比被擱置的操作先到（晚到者排序在前），換序、重開、重建三者相同', (t) => {
  withDemoHandlers(t);
  const held = heldUpdate(10);
  const pick = mkOp('resolve_conflict', { conflictId: held.id, choice: 'take_second' }, 11, { v: 2 });
  const ops = [...baseOps(), held, pick];
  const sorted = assertThreeWay(ops, { late: [held.id] });
  assert.equal(sorted.conflicts[0].status, 'resolved');
  assert.equal(sorted.entities.find((e) => e.id === 'e1').name, '甲二');
  // 沒有晚到時同樣
  assert.deepEqual(assertThreeWay(ops), sorted);
});

test('三向：選擇指向的衝突整份重建後換了對象，原選擇不生效且不丟錯', (t) => {
  withDemoHandlers(t);
  const first = heldUpdate(10);
  const pick = mkOp('resolve_conflict', { conflictId: 'op-A-0012', choice: 'keep_first' }, 13, { v: 2 });
  const ops = [...baseOps(), first, pick];
  const sorted = assertThreeWay(ops);
  assert.equal(sorted.conflicts.length, 1);
  assert.equal(sorted.conflicts[0].status, 'pending');
});

test('別的空間的 resolve_conflict 經重播（不經 Store API）解不掉原空間的衝突，也不改任何資料表', (t) => {
  withDemoHandlers(t);
  const held = heldUpdate(10);
  const other = (k, choice) => mkOp('resolve_conflict', { conflictId: held.id, choice }, k, { v: 2, space: 's2' });
  const ops = [mkOp('create_space', { name: '另一部', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] }, 6, { space: 's2' }),
    ...baseOps(), held, other(11, 'take_second'), other(12, 'keep_first')];
  const sorted = assertThreeWay(ops, { late: [held.id] });
  assert.equal(sorted.conflicts.length, 1);
  assert.equal(sorted.conflicts[0].status, 'pending');
  assert.equal(sorted.entities.find((e) => e.id === 'e1').name, '甲');
  // 同一空間的就能解
  const ok = assertThreeWay([...ops, mkOp('resolve_conflict', { conflictId: held.id, choice: 'take_second' }, 13, { v: 2 })]);
  assert.equal(ok.conflicts[0].status, 'resolved');
  assert.equal(ok.entities.find((e) => e.id === 'e1').name, '甲二');
});

test('解決操作比它要解的被擱置操作早到（經 Store 的 catchUp）：結果與正常順序相同', (t) => {
  withDemoHandlers(t);
  const held = heldUpdate(10);
  const pick = mkOp('resolve_conflict', { conflictId: held.id, choice: 'take_second' }, 11, { v: 2 });
  const normal = threeWay([...baseOps(), held, pick]).sorted;
  const r = threeWay([...baseOps(), held, pick], { late: [held.id] });
  assert.deepEqual(r.arrived, normal);
  assert.equal(r.arrived.conflicts[0].status, 'resolved');
  assert.equal(r.arrived.entities.find((e) => e.id === 'e1').name, '甲二');
});

test('負控制：三向輔助抓得出「結果依到達順序而定」的處理函式', (t) => {
  withDemoHandlers(t);
  const stamp = mkOp('demo_stamp', {}, 10);
  const ops = [...baseOps(), stamp];
  const r = threeWay(ops, { late: [baseOps()[1].id] });
  assert.notDeepEqual(r.arrived, r.sorted);
  assert.throws(() => assertThreeWay(ops, { late: [baseOps()[1].id] }), /換序套用|重開|整份重建/);
});
