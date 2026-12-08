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
