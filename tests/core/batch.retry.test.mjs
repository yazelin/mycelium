// Task 11 第七輪 I1（codex 第六次審查 rev11f）：清單擱置後保守登記的點（誤報，例如沒動過的 t3）被當錨點、時間引用時，
// 作者對那筆下游擱置選改採後到者（take_second）＝確認用目前的點，要能生效；上游選了保留先到者也一樣，重建後結果相同。
// 內容全是虛構的甲、乙、丙。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll } from '../../core/store.mjs';
import { mkOp, baseOps, assertThreeWay } from './helpers/threeway.mjs';
import { replay, order as modelOrder, declined as modelDeclined } from './helpers/timepoint-model.mjs';

const T = Array.from({ length: 11 }, (_, i) => `t${i}`);
const remoteY = () => mkOp('insert_time_point', { id: 'y', label: 'A 的 y', after: 't0' }, 10, { v: 2 });
const listUp = (type) => mkOp(type, { chapters: [...T, { id: 'y', label: 'B 的 y' }], ...(type === 'create_space' ? { name: '示範故事', kind: 'story', timeAxis: 'chapter' } : {}) }, 20, { dev: 'B', v: 2 });
const take = (op, k) => mkOp('resolve_conflict', { conflictId: op.id, choice: 'take_second' }, k, { v: 2 });
const nodeOf = (ops, id) => { const db = openDb(':memory:'); rebuildAll(db, ops); const n = db.prepare('SELECT node FROM time_points WHERE id = ? AND vacated = 0').get(id).node; db.close(); return n; };

for (const type of ['set_chapters', 'create_space']) {
  test(`第七輪 I1（${type}）：誤報登記的點當錨點或時間，下游改採後到者就生效；上游保留先到者也一樣，晚到與重建一致`, () => {
    const up = listUp(type);
    const base = [...baseOps(), remoteY(), up];
    const t5 = nodeOf(base, 't5');
    const down = [
      mkOp('insert_time_point', { id: 'z', label: 'z', after: 't3' }, 30, { dev: 'B', v: 2 }),
      mkOp('insert_time_point', { id: 'w', label: 'w', after: 't3', before: 't4' }, 31, { dev: 'B', v: 2 }),
      mkOp('move_time_point', { id: 't5', after: 't7', fromNode: t5 }, 32, { dev: 'B', v: 2 }),
      mkOp('update_time_point', { id: 't8', label: '第八章' }, 33, { dev: 'B', v: 2 }),
    ];
    // 沒有決議：全部擱置成 time_point_ref_held
    const held = assertThreeWay([...base, ...down]);
    for (const o of down) assert.equal(held.conflicts.find((c) => c.id === o.id)?.kind, 'time_point_ref_held', o.type);
    const kf = mkOp('resolve_conflict', { conflictId: up.id, choice: 'keep_first' }, 40, { v: 2 });
    const takes = down.map((o, i) => take(o, 41 + i));
    const d = assertThreeWay([...base, ...down, kf, ...takes], { late: [remoteY().id] });
    for (const o of down) assert.deepEqual([o.type, d.conflicts.find((c) => c.id === o.id).status], [o.type, 'resolved']);
    const order = JSON.parse(d.spaces.find((x) => x.id === 's1').chapters_json);
    assert.deepEqual(order, ['t0', 'y', 't1', 't2', 't3', 'w', 'z', 't4', 't6', 't7', 't5', 't8', 't9', 't10']);
    assert.equal(d.time_points.find((p) => p.id === 't8' && !p.vacated).label, '第八章');
  });
}

test('第七輪 I1：敘事單位的時間點是誤報登記的點，改採後到者就生效', () => {
  const up = listUp('set_chapters');
  const work = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '示範作品', ord: 'i' }, 6, { v: 2 });
  const ch = mkOp('create_unit', { unitId: 'c1', parent: 'w', parentGen: work.id, kind: '章', title: '第一章', ord: 'g', timeFrom: 't2', timeTo: 't3' }, 30, { dev: 'B', v: 2 });
  const held = assertThreeWay([...baseOps(), work, remoteY(), up, ch]);
  assert.equal(held.conflicts.find((c) => c.id === ch.id).kind, 'time_point_ref_held');
  const d = assertThreeWay([...baseOps(), work, remoteY(), up, ch, take(ch, 40)]);
  assert.equal(d.conflicts.find((c) => c.id === ch.id).status, 'resolved');
  assert.ok(d.units.find((u) => u.id === 'c1'));
});

// ---- 第七輪 M1：對照模型與實作逐項相同（不採用的 create_space 只撤清單；改採後到者放行誤報錨點）----
function sameAsModel(ops) {
  const db = openDb(':memory:'); rebuildAll(db, ops);
  const impl = {
    name: db.prepare("SELECT name FROM spaces WHERE id = 's1'").get().name,
    points: JSON.parse(db.prepare("SELECT chapters_json FROM spaces WHERE id = 's1'").get().chapters_json),
    episodes: db.prepare('SELECT id FROM episodes ORDER BY id').all().map((r) => r.id),
    conflicts: db.prepare('SELECT id, kind, status FROM conflicts ORDER BY id').all().map((r) => [r.id, r.kind, r.status]),
  };
  db.close();
  const st = replay(ops);
  const model = {
    name: st.spaces.get('s1').name,
    points: modelOrder(st.spaces.get('s1')),
    episodes: [...st.episodes.keys()].sort(),
    conflicts: [...st.conflicts].map(([id, c]) => [id, c.kind, c.status]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
  };
  assert.deepEqual(model, impl);
  return impl;
}

test('第七輪 M1：create_space 的清單被保留先到者、較早的移除晚到：模型與實作相同（清單不採用、名稱照寫、下游擱置）', () => {
  const tp = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });
  const rm = mkOp('remove_time_point', { id: 'x', fromNode: `${tp.id}:0` }, 15, { v: 2 });
  const up = mkOp('create_space', { name: '乙的故事', kind: 'story', timeAxis: 'chapter', chapters: [...T, 'y'] }, 20, { v: 2 });
  const kf = mkOp('resolve_conflict', { conflictId: up.id, choice: 'keep_first' }, 30, { v: 2 });
  const down = mkOp('log_episode', { episodeId: 'p', at: 'y', source: 's', audience: 'public', body: '丙到了' }, 31);
  const ops = [...baseOps(), tp, rm, up, kf, down];
  assert.deepEqual([...modelDeclined(ops)], [up.id]);
  const r = sameAsModel(ops);
  assert.deepEqual(r.points, T);
  assert.equal(r.name, '乙的故事', '不採用的只有清單，名稱照寫');
  assert.deepEqual(r.episodes, []);
  assert.deepEqual(r.conflicts, [[up.id, 'declined', 'resolved'], [down.id, 'time_point_ref_held', 'pending']]);
});

test('第七輪 M1：誤報登記的錨點、下游改採後到者：模型與實作相同', () => {
  const up = listUp('set_chapters');
  const z = mkOp('insert_time_point', { id: 'z', label: 'z', after: 't3' }, 30, { dev: 'B', v: 2 });
  const kf = mkOp('resolve_conflict', { conflictId: up.id, choice: 'keep_first' }, 40, { v: 2 });
  sameAsModel([...baseOps(), remoteY(), up, z]);
  const r = sameAsModel([...baseOps(), remoteY(), up, z, kf, take(z, 41)]);
  assert.ok(r.points.includes('z'));
});
