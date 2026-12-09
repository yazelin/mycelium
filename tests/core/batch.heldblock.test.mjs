// Task 11 第六輪（codex 第五次審查 rev11e）：清單把一整段相鄰的點放到別處（兩點以上），每個點都要登記；
// 引用區塊裡任何一點（含中間的點）的下游一律擱置（規格斷言：下游必須擱置）。內容全是虛構的甲、乙、丙。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll } from '../../core/store.mjs';
import { heldWrite } from '../../core/registry.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';

const T = Array.from({ length: 11 }, (_, i) => `t${i}`);
const blockIds = (n) => Array.from({ length: n }, (_, i) => `b${i}`);
// 另一台（A）先把整段插在 t0 之後
const remoteBlock = (ids) => ids.map((id, i) => mkOp('insert_time_point', { id, label: `A 的 ${id}`, after: i ? ids[i - 1] : 't0' }, 10 + i, { v: 2 }));
const listData = (type, ids) => ({ chapters: [...T, ...ids.map((id) => ({ id, label: `B 的 ${id}` }))], ...(type === 'create_space' ? { name: '示範故事', kind: 'story', timeAxis: 'chapter' } : {}) });
const upBatch = (type, ids) => mkOp('batch', { label: '清單', ops: [{ type, v: 2, data: listData(type, ids) }] }, 30, { dev: 'B', v: 4 });
const upSingle = (type, ids) => mkOp(type, listData(type, ids), 30, { dev: 'B', v: 2 });
// 下游：區塊的每一點各插一個點、各記一筆版本 1 的紀錄
const downBatch = (ids) => mkOp('batch', { label: '下游', ops: ids.flatMap((id) => [
  { type: 'insert_time_point', v: 2, data: { id: `z${id}`, label: `z${id}`, after: id } },
  { type: 'log_episode', data: { episodeId: `p${id}`, at: id, source: 's', audience: 'public', body: '丙到了' } },
]) }, 31, { dev: 'B', v: 4 });

// 規格斷言：引用區塊裡任何一點的下游都擱置，沒有一筆生效
function assertDownstreamHeld(d, ids) {
  for (const id of ids) {
    assert.equal(d.time_points.some((p) => p.id === `z${id}` && !p.vacated), false, `z${id} 不能生效`);
    assert.equal(d.episodes.some((e) => e.id === `p${id}`), false, `p${id} 不能生效`);
  }
  const held = d.conflicts.filter((c) => c.kind === 'time_point_ref_held' && c.status === 'pending');
  assert.equal(held.length, ids.length * 2, '每筆下游都有待決的 time_point_ref_held');
}

for (const n of [2, 3, 8]) {
  for (const type of ['create_space', 'set_chapters']) {
    test(`第六輪：${n} 點區塊（${type}），跨批：區塊每一點都登記，下游全部擱置；晚到、重開、重建一致`, () => {
      const ids = blockIds(n);
      const remote = remoteBlock(ids);
      const ops = [...baseOps(), ...remote, upBatch(type, ids), downBatch(ids)];
      const d = assertThreeWay(ops, { late: remote.map((o) => o.id) });
      assertDownstreamHeld(d, ids);
      const db = openDb(':memory:'); rebuildAll(db, ops.slice(0, -1));
      for (const id of ids) assert.equal(heldWrite(db, 's1', 'time_point', id), 'op-B-0030:0', `${id} 要登記`);
      db.close();
    });
  }
}

test('第六輪：3 點區塊，單筆上游、保留先到者，下游仍全部擱置；每一種到達順序相同', () => {
  const ids = blockIds(3);
  const remote = remoteBlock(ids);
  for (const type of ['create_space', 'set_chapters']) {
    const up = upSingle(type, ids);
    assertDownstreamHeld(assertThreeWay([...baseOps(), ...remote, up, downBatch(ids)]), ids);
    const kf = mkOp('resolve_conflict', { conflictId: up.id, choice: 'keep_first' }, 40, { v: 2 });
    const d = assertThreeWay([...baseOps(), ...remote, up, downBatch(ids), kf], { late: [kf.id] });
    assertDownstreamHeld(d, ids);
    assert.deepEqual(d.conflicts.find((c) => c.id === up.id).resolution, 'keep_first');
  }
  assertEveryArrival(baseOps(), [...remote, upBatch('set_chapters', ids), downBatch(ids)]);
});

test('第六輪：對照——同一個下游沒有另一台的區塊時照舊全部生效', () => {
  const ids = blockIds(3);
  const d = assertThreeWay([...baseOps(), upBatch('set_chapters', ids), downBatch(ids)]);
  assert.deepEqual(d.conflicts, []);
  assert.equal(d.episodes.length, 3);
});

test('第六輪取捨：另一台在 t0 後插 y、清單把 y 放最後，t0 到 t10 與 y 都登記（誤報 t1 到 t10，寧可誤報不漏報）', () => {
  const remoteY = mkOp('insert_time_point', { id: 'y', label: 'A 的 y', after: 't0' }, 10, { v: 2 });
  const db = openDb(':memory:'); rebuildAll(db, [...baseOps(), remoteY, upBatch('set_chapters', ['y'])]);
  const got = db.prepare('SELECT id FROM held_points ORDER BY id').all().map((r) => r.id);
  db.close();
  assert.deepEqual(got, [...T, 'y'].sort());
});
