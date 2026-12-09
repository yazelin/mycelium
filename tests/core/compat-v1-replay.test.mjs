// 版本 1 歷史操作的重播回歸：沒有衝突紀錄時，結果要跟 task6-done（da86c89）相同。
// 預期值是在 task6-done 上實跑得到的（見各案例註解），不是照新語意推的。內容全是虛構的甲乙丙丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkOp, baseOps, assertEveryArrival } from './helpers/threeway.mjs';

const v1 = (factId, k, extra = {}, dev = 'A') => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '住在', audience: 'public', author: '測', ...extra }, k, { dev });
const row = (d, id) => d.facts.find((f) => f.id === id);

test('同一筆內容用另一個操作 id 重送：取代照舊生效（task6-done：z 的 valid_to = t2、superseded_by = x、零衝突）', () => {
  const x1 = v1('x', 10, { objectText: '山上', validFrom: 't2', supersedes: ['z'] });
  const z = v1('z', 11, { objectText: '城裡', validFrom: 't1' });
  const x2 = { ...x1, id: 'op-A-resend', hlc: mkOp('remember', {}, 12).hlc };
  const r = assertEveryArrival(baseOps(), [x1, z, x2]);
  assert.deepEqual([row(r.d, 'z').valid_to, row(r.d, 'z').superseded_by, r.d.conflicts], ['t2', 'x', []]);
  assert.deepEqual([row(r.d, 'x').created_op], [x1.id]);
});

test('紀錄、別名用另一個操作 id 重送相同內容：零衝突、資料不變', () => {
  const ep = mkOp('log_episode', { episodeId: 'ep', at: 't1', source: '對話', audience: 'public', body: '甲說的' }, 10);
  const al = mkOp('add_alias', { aliasId: 'al', entityId: 'e1', alias: '阿甲' }, 11);
  const again = [{ ...ep, id: 'ep-resend', hlc: mkOp('x', {}, 12).hlc }, { ...al, id: 'al-resend', hlc: mkOp('x', {}, 13).hlc }];
  const r = assertEveryArrival(baseOps(), [ep, al, ...again]);
  assert.deepEqual([r.d.conflicts, r.d.episodes.length, r.d.aliases.length], [[], 1, 1]);
});

// 第三輪 5：對 v1 的相容例外。task6-done 的版本 1 取代、失效不分空間，可以改到別的空間的事實；7a 起加了空間條件，
// 這種操作不再生效。為了不讓它零衝突又不生效（作者看不到），改成整筆擱置成 cross_space_ref，留在待決定清單。
test('版本 1 跨空間的取代、失效（相容例外）：整筆擱置成 cross_space_ref，別的空間的事實不動', () => {
  const s2 = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2'] }, 6, { space: 's2' });
  const other = mkOp('remember', { factId: 'o', subjectId: 'e1', predicate: '住在', audience: 'public', author: '測', objectText: '別處', validFrom: 't0' }, 7, { space: 's2' });
  const z = v1('z', 8, { objectText: '城裡', validFrom: 't1' });
  const sup = v1('x', 10, { objectText: '山上', validFrom: 't2', supersedes: ['o'] }, 'B');
  const inv = mkOp('invalidate', { factId: 'o', at: 't2' }, 11, { dev: 'B' });
  const invBy = mkOp('invalidate', { factId: 'z', at: 't2', by: 'o' }, 12, { dev: 'B' });
  const r = assertEveryArrival([...baseOps(), s2], [other, z, sup, inv, invBy]);
  const held = r.d.conflicts.map((c) => [c.id, c.kind, c.status]).sort();
  assert.deepEqual(held, [[sup.id, 'cross_space_ref', 'pending'], [inv.id, 'cross_space_ref', 'pending'], [invBy.id, 'cross_space_ref', 'pending']].sort());
  assert.deepEqual([row(r.d, 'o').valid_to, row(r.d, 'o').superseded_by], [null, null]);
  assert.deepEqual([row(r.d, 'z').valid_to, row(r.d, 'z').superseded_by], [null, null]);
  assert.equal(row(r.d, 'x'), undefined, '擱置的 remember 整筆不寫入');
  // 同空間的照舊生效、零衝突
  const ok = assertEveryArrival(baseOps(), [z, v1('y', 10, { objectText: '山上', validFrom: 't2', supersedes: ['z'] }, 'B')]);
  assert.deepEqual([ok.d.conflicts, row(ok.d, 'z').valid_to, row(ok.d, 'z').superseded_by], [[], 't2', 'y']);
});

// 第四輪 I2：別的空間裡已被擱置的事實建立，不能當成從來不存在
test('版本 1 引用別的空間「已被擱置」的事實（取代、失效的 by）：也擱置成 cross_space_ref；決議後照樣擱置（24 種排列）', () => {
  const s2 = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2'] }, 6, { space: 's2' });
  const old = v1('old', 8, { objectText: '城裡', validFrom: 't1' });
  const x = mkOp('remember', { factId: 'x', subjectId: 'e1', predicate: '住在', audience: 'public', author: '測', objectText: '別處', validFrom: 't2', supersedes: ['old'] }, 9, { space: 's2', dev: 'B' });
  const y = v1('y', 10, { objectText: '山上', validFrom: 't2', supersedes: ['x'] }, 'C');
  const inv = mkOp('invalidate', { factId: 'old', at: 't2', by: 'x' }, 11, { dev: 'C' });
  const base = [...baseOps(), s2];
  const check = (r, xStatus) => {
    const held = r.d.conflicts.map((c) => [c.id, c.kind, c.status]).sort();
    assert.deepEqual(held, [[x.id, 'cross_space_ref', xStatus], [y.id, 'cross_space_ref', 'pending'], [inv.id, 'cross_space_ref', 'pending']].sort());
    assert.deepEqual([row(r.d, 'old').valid_to, row(r.d, 'old').superseded_by], [null, null]);
    assert.equal(row(r.d, 'y'), undefined);
  };
  check(assertEveryArrival(base, [old, x, y, inv]), 'pending');
  const pick = (choice, k) => ({ id: `pick-${choice}`, dev: 'B', hlc: `${String(1000 + k).padStart(13, '0')}-0000-B`, type: 'resolve_conflict', space: 's2', v: 2, data: { conflictId: x.id, choice } });
  check(assertEveryArrival(base, [old, x, y, inv, pick('keep_first', 12)]), 'resolved');
  check(assertEveryArrival(base, [old, x, y, inv, pick('take_second', 12)]), 'pending');
});

// 第五輪 I3：本空間已有同 id 事實，也要再查別的空間已被擱置的同 id 建立（沒帶身分，認不出指哪一筆：寧可誤報）
test('本空間有 x、別的空間同 id 的 x 被擱置：沒帶身分的取代、失效 by 指向 x 也擱置成 cross_space_ref（24 種排列）', () => {
  const s2 = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2'] }, 6, { space: 's2' });
  const old = v1('old', 7, { objectText: '城裡', validFrom: 't1' });
  const xA = v1('x', 8, { objectText: '甲處', validFrom: 't1' });
  const xB = mkOp('remember', { factId: 'x', subjectId: 'e1', predicate: '住在', audience: 'public', author: '測', objectText: '別處', validFrom: 't2', supersedes: ['old'] }, 9, { space: 's2', dev: 'B' });
  const y = v1('y', 10, { objectText: '山上', validFrom: 't2', supersedes: ['x'] }, 'B');
  const inv = mkOp('invalidate', { factId: 'old', at: 't2', by: 'x' }, 11, { dev: 'B' });
  const r = assertEveryArrival([...baseOps(), s2, old, xA], [xB, y, inv]);
  assert.deepEqual(r.d.conflicts.map((c) => [c.id, c.kind]).sort(), [[xB.id, 'fact_clash'], [y.id, 'cross_space_ref'], [inv.id, 'cross_space_ref']].sort());
  assert.deepEqual([row(r.d, 'old').valid_to, row(r.d, 'x').superseded_by, row(r.d, 'y')], [null, null, undefined]);
});
