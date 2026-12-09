// Task 11 第五輪（codex 第四次審查 rev11d）：清單（create_space、set_chapters）被擱置或永久不採用後，
// 清單裡本台新增或改了相對位置的時間點要登記成「有寫入沒生效」，跨批、單筆的後續引用跟著擱置（I1）；
// 版本 1 的時間引用碰到有擱置或不採用寫入的時間點，保守擱置（I2）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll } from '../../core/store.mjs';
import { heldWrite } from '../../core/registry.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';

const T = Array.from({ length: 11 }, (_, i) => `t${i}`);
const batch = (subs, k, dev = 'B') => mkOp('batch', { label: '測試', ops: subs }, k, { dev, v: 4 });
const remoteY = () => mkOp('insert_time_point', { id: 'y', label: 'A 的 y', after: 't0' }, 10, { v: 2 });
// 上游：B 用清單把 y 放在 t10 之後
const listSub = (type) => ({ type, v: 2, data: { chapters: [...T, { id: 'y', label: 'B 的 y' }], ...(type === 'create_space' ? { name: '示範故事', kind: 'story', timeAxis: 'chapter' } : {}) } });
const chapters = (d) => JSON.parse(d.spaces.find((x) => x.id === 's1').chapters_json);
const kinds = (d) => d.conflicts.map((c) => [c.id, c.kind]);

for (const type of ['create_space', 'set_chapters']) {
  test(`I1（${type}）：清單被擱置，下一批在清單新增的 y 之後插入，跟著擱置，不接到另一台的 y`, () => {
    const b1 = batch([listSub(type)], 20);
    const b2 = batch([{ type: 'insert_time_point', v: 2, data: { id: 'z', label: 'z', after: 'y' } }], 21);
    const d = assertThreeWay([...baseOps(), remoteY(), b1, b2], { late: [remoteY().id] });
    assert.deepEqual(chapters(d), ['t0', 'y', ...T.slice(1)]);
    assert.deepEqual(kinds(d), [['op-B-0020:0', 'time_list_overwrite'], ['op-B-0021:0', 'time_point_ref_held']]);
    assertEveryArrival(baseOps(), [remoteY(), b1, b2]);
    const db = openDb(':memory:'); rebuildAll(db, [...baseOps(), remoteY(), b1]);
    assert.equal(heldWrite(db, 's1', 'time_point', 'y'), 'op-B-0020:0');
    // 第六輪取捨：t3 跟 y 的先後相反，也登記（寧可誤報）
    assert.equal(heldWrite(db, 's1', 'time_point', 't3'), 'op-B-0020:0');
    db.close();
  });

  test(`I1（${type}）：上游是單筆操作也一樣；保留先到者之後，後續引用仍擱置`, () => {
    const up = mkOp(type, listSub(type).data, 20, { dev: 'B', v: 2, space: 's1' });
    const ins = mkOp('insert_time_point', { id: 'z', label: 'z', after: 'y' }, 21, { dev: 'B', v: 2 });
    const d = assertThreeWay([...baseOps(), remoteY(), up, ins]);
    assert.deepEqual(kinds(d), [[up.id, 'time_list_overwrite'], [ins.id, 'time_point_ref_held']]);
    const kf = mkOp('resolve_conflict', { conflictId: up.id, choice: 'keep_first' }, 30, { v: 2 });
    const e = assertThreeWay([...baseOps(), remoteY(), up, ins, kf]);
    assert.deepEqual(e.conflicts.map((c) => [c.kind, c.status]), [['time_list_overwrite', 'resolved'], ['time_point_ref_held', 'pending']]);
    assert.equal(e.time_points.some((p) => p.id === 'z' && !p.vacated), false);
  });
}

test('I1：清單被保留先到者之後，較早的移除晚到、清單本身不再衝突（declined），清單新增的點照樣登記', () => {
  const tpx = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });
  const rmx = mkOp('remove_time_point', { id: 'x', fromNode: 'op-A-0010:0' }, 15, { v: 2 });
  const up = mkOp('set_chapters', { chapters: [...T, 'y'] }, 20, { dev: 'B', v: 2 });
  const kf = mkOp('resolve_conflict', { conflictId: up.id, choice: 'keep_first' }, 30, { v: 2 });
  const ep = mkOp('log_episode', { episodeId: 'p', at: 'y', source: 's', audience: 'public', body: '丙到了' }, 31, { dev: 'B' });
  const d = assertThreeWay([...baseOps(), tpx, rmx, up, kf, ep], { late: [rmx.id] });
  assert.deepEqual(chapters(d), T);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind]), [[up.id, 'declined'], [ep.id, 'time_point_ref_held']]);
  assert.deepEqual(d.episodes, []);
});

test('I1：別的空間的同名時間點不受影響', () => {
  const s2 = mkOp('create_space', { name: '另一部', kind: 'story', timeAxis: 'chapter', chapters: ['y', 'w'] }, 6, { space: 's2' });
  const b1 = batch([listSub('set_chapters')], 20);
  const b2 = batch([{ type: 'insert_time_point', v: 2, space: 's2', data: { id: 'z', label: 'z', after: 'y' } }], 21);
  const d = assertThreeWay([...baseOps(), s2, remoteY(), b1, b2]);
  assert.deepEqual(kinds(d), [['op-B-0020:0', 'time_list_overwrite']]);
  assert.deepEqual(JSON.parse(d.spaces.find((x) => x.id === 's2').chapters_json), ['y', 'z', 'w']);
});

test('I2：版本 1 的紀錄、事實、失效引用有擱置寫入的時間點，保守擱置；同一組在沒有衝突時照舊寫入', () => {
  const f0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', audience: 'public' }, 7);
  const insY = mkOp('insert_time_point', { id: 'y', label: 'B 的 y', after: 't10' }, 20, { dev: 'B', v: 2 });
  const v1 = [
    mkOp('log_episode', { episodeId: 'p', at: 'y', source: 's', audience: 'public', body: '丙到了' }, 21, { dev: 'B' }),
    mkOp('remember', { factId: 'f1', subjectId: 'e2', predicate: '住在', objectText: '城外', validFrom: 'y', audience: 'public' }, 22, { dev: 'B' }),
    mkOp('invalidate', { factId: 'f0', at: 'y' }, 23, { dev: 'B' }),
  ];
  const d = assertThreeWay([...baseOps(), f0, remoteY(), insY, ...v1], { late: [remoteY().id] });
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind]), [[insY.id, 'time_point_clash'], ...v1.map((o) => [o.id, 'time_point_ref_held'])]);
  assert.deepEqual(d.episodes, []);
  assert.equal(d.facts.find((f) => f.id === 'f1'), undefined);
  assert.equal(d.facts.find((f) => f.id === 'f0').valid_to, null);
  // 沒有衝突（沒有另一台的 y）：照舊全部生效
  const c = assertThreeWay([...baseOps(), f0, insY, ...v1]);
  assert.deepEqual(c.conflicts, []);
  assert.deepEqual(c.episodes.map((e) => [e.id, e.at]), [['p', 'y']]);
  assert.equal(c.facts.find((f) => f.id === 'f0').valid_to, 'y');
});

test('I2：清單被擱置、新增的 y 不存在時，下一批版本 1 的紀錄也擱置（不留下指向不存在點的紀錄）', () => {
  const tpx = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });
  const b1 = batch([{ type: 'set_chapters', v: 2, data: { chapters: [...T, 'y'] } }], 20);
  const b2 = batch([{ type: 'log_episode', data: { episodeId: 'p', at: 'y', source: 's', audience: 'public', body: '丙到了' } }], 21);
  const d = assertThreeWay([...baseOps(), tpx, b1, b2], { late: [tpx.id] });
  assert.deepEqual(kinds(d), [['op-B-0020:0', 'time_list_overwrite'], ['op-B-0021:0', 'time_point_ref_held']]);
  assert.deepEqual(d.episodes, []);
});

test('I1：清單的衝突改採後到者（已解決、不是保留先到者）之後，登記的點不再擋後續引用', () => {
  const up = mkOp('set_chapters', { chapters: [...T, 'y'] }, 20, { dev: 'B', v: 2 });
  // A 之後移除自己的 y，B 的清單改採後到者就能生效（清單衝突在重試仍違規時會維持待決）
  const rmY = mkOp('remove_time_point', { id: 'y', fromNode: `${remoteY().id}:0` }, 25, { v: 2 });
  const tl = mkOp('resolve_conflict', { conflictId: up.id, choice: 'take_second' }, 30, { v: 2 });
  const ins = mkOp('insert_time_point', { id: 'z', label: 'z', after: 'y' }, 31, { dev: 'B', v: 2 });
  const d = assertThreeWay([...baseOps(), remoteY(), up, rmY, tl, ins]);
  assert.deepEqual(chapters(d), [...T, 'y', 'z']);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.status, c.resolution]), [[up.id, 'resolved', 'take_second']]);
  assert.ok(d.time_points.some((p) => p.id === 'z' && !p.vacated));
});

test('I2：版本 1 的紀錄被擱置後，作者改採後到者：照寫', () => {
  const insY = mkOp('insert_time_point', { id: 'y', label: 'B 的 y', after: 't10' }, 20, { dev: 'B', v: 2 });
  const ep = mkOp('log_episode', { episodeId: 'p', at: 'y', source: 's', audience: 'public', body: '丙到了' }, 21, { dev: 'B' });
  const tl = mkOp('resolve_conflict', { conflictId: ep.id, choice: 'take_second' }, 30, { v: 2 });
  const d = assertThreeWay([...baseOps(), remoteY(), insY, ep, tl]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.status]), [[insY.id, 'pending'], [ep.id, 'resolved']]);
  assert.deepEqual(d.episodes.map((e) => [e.id, e.at]), [['p', 'y']]);
});

test('I1：另一台的 y 跟清單只差一格（在 t9、t10 之間）：登記 y 與相鄰點或先後變了的 t9、t10，沒動的點不登記', () => {
  const nearY = mkOp('insert_time_point', { id: 'y', label: 'A 的 y', after: 't9' }, 10, { v: 2 });
  const db = openDb(':memory:'); rebuildAll(db, [...baseOps(), nearY, batch([listSub('set_chapters')], 20)]);
  const held = (id) => heldWrite(db, 's1', 'time_point', id);
  assert.equal(held('y'), 'op-B-0020:0');
  assert.equal(held('t9'), 'op-B-0020:0');
  assert.equal(held('t10'), 'op-B-0020:0');
  assert.equal(held('t3'), null);
  assert.equal(held('t8'), null);
  db.close();
});

// 批內依賴的決議閘門：清單上游裡沒被登記的點（t3），依賴者重套時自己的檢查不會擋，要靠「上游都生效」這道閘門。
// 清單擱置的原因是少了另一台插的 x（tpX），沒有換序，t3 不登記（第六輪起換序會讓先後相反的點都登記）。
const tpX = () => mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });
const t3Batch = (extra = []) => batch([
  ...extra,
  { type: 'set_chapters', v: 2, data: { chapters: [...T, 'y'] } },
  { type: 'remember', data: { factId: 'g', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: extra.length ? 'x' : 't3', validTo: 't3', audience: 'public' } },
], 20);
const takeB = (i, k) => mkOp('resolve_conflict', { conflictId: `op-B-0020:${i}`, choice: 'take_second' }, k, { v: 2 });

test('批內依賴：清單上游還在待決或被保留先到者時，依賴者（引用沒登記的 t3）改採後到者維持待決；上游生效後才照套', () => {
  const pend = assertThreeWay([...baseOps(), tpX(), t3Batch(), takeB(1, 30)]);
  assert.deepEqual(pend.conflicts.map((c) => [c.id, c.kind, c.status]), [['op-B-0020:0', 'time_list_overwrite', 'pending'], ['op-B-0020:1', 'batch_dependent', 'pending']]);
  assert.equal(pend.facts.find((f) => f.id === 'g'), undefined);
  const kf = mkOp('resolve_conflict', { conflictId: 'op-B-0020:0', choice: 'keep_first' }, 29, { v: 2 });
  const kept = assertThreeWay([...baseOps(), tpX(), t3Batch(), kf, takeB(1, 30)]);
  assert.equal(kept.conflicts.find((c) => c.id === 'op-B-0020:1').status, 'pending');
  assert.equal(kept.facts.find((f) => f.id === 'g'), undefined);
  // 對照：A 先移除自己的 x，清單改採後到者生效，再對依賴者改採後到者就照套
  const rmX = mkOp('remove_time_point', { id: 'x', fromNode: `${tpX().id}:0` }, 25, { v: 2 });
  const ok = assertThreeWay([...baseOps(), tpX(), t3Batch(), rmX, takeB(0, 29), takeB(1, 30)]);
  assert.equal(ok.conflicts.find((c) => c.id === 'op-B-0020:1').status, 'resolved');
  assert.ok(ok.facts.find((f) => f.id === 'g'));
});

test('批內依賴：兩個上游（插入 x、清單），只有 against 那個生效時，依賴者改採後到者仍維持待決', () => {
  const tpA = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });
  const b = t3Batch([{ type: 'insert_time_point', v: 2, data: { id: 'x', label: 'xx', after: 't5' } }]); // 錨點用沒登記的 t5
  const d = assertThreeWay([...baseOps(), tpA, b, takeB(0, 30), takeB(2, 31)]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.status]), [['op-B-0020:0', 'resolved'], ['op-B-0020:1', 'pending'], ['op-B-0020:2', 'pending']]);
  assert.equal(d.conflicts.find((c) => c.id === 'op-B-0020:2').against, 'op-B-0020:0');
  assert.equal(d.facts.find((f) => f.id === 'g'), undefined);
});
