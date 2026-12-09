// Task 10 第三輪 C2：輸出裡指向別條事實的欄位（superseded_by、corrected_by、listEvents 的 byFact），
// 目標要整筆看得到（生效、可見範圍、客體引用鏈逐層看得到）才帶 id，否則清成 null。
// 斷言整份輸出字串都沒有隱藏事實（與指向它的更正事件）的 id。內容全是虛構的甲。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const POINTS = Array.from({ length: 6 }, (_, i) => `t${i}`);
function fixture() {
  const root = mkTmp('decide-priv-');
  const s = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false });
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const secret = s.remember('s1', { subjectId: 甲, predicate: '秘密', objectText: '藏寶處', validFrom: 't0', audience: 'person:secret', author: 't' }).factId;
  // 取代：舊事實公開，新事實公開但客體引用私密事實（整筆看不到）
  const old = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'public', author: 't', docSync: 'pending' }).factId;
  const succ = s.supersede('s1', old, { at: 't2', objectFact: secret, audience: 'public', author: 't' }).factId;
  // 更正：舊事實公開，更正的新事實公開但客體引用私密事實
  const cOld = s.remember('s1', { subjectId: 甲, predicate: '職業', objectText: '鐵匠', validFrom: 't0', audience: 'public', author: 't', docSync: 'pending' }).factId;
  const { factId: cNew, eventId: cEv } = s.correct('s1', cOld, { fact: { objectFact: secret }, reason: '改', audience: 'public' });
  return { s, old, succ, cOld, cNew, cEv, secret };
}
const leaks = (v, ids) => ids.filter((id) => JSON.stringify(v).includes(id));

test('listReview：隱藏的新事實不列、也不從舊事實的 superseded_by、corrected_by 漏出', () => {
  const { s, old, succ, cOld, cNew, cEv, secret } = fixture();
  const r = s.listReview('s1', { audiences: ['public'] });
  assert.ok(r.unrated.some((f) => f.id === old) && r.unrated.some((f) => f.id === cOld), '舊事實照常列出');
  assert.deepEqual(leaks(r, [succ, cNew, cEv, secret]), []);
  assert.equal(r.unrated.find((f) => f.id === old).superseded_by, null);
  assert.equal(r.unrated.find((f) => f.id === cOld).corrected_by, null);
  // 看得到私密範圍時照常帶 id
  const all = s.listReview('s1', { audiences: ['public', 'person:secret'] });
  assert.equal(all.unrated.find((f) => f.id === old).superseded_by, succ);
  assert.equal(all.unrated.find((f) => f.id === cOld).corrected_by, cEv);
  s.close();
});

test('Task 9 的 listRepairs、findBySource 與 listEvents 同樣不漏出隱藏的新事實', () => {
  const { s, old, succ, cOld, cNew, cEv, secret } = fixture();
  const A = { audiences: ['public'] };
  const rep = s.listRepairs('s1', A);
  assert.deepEqual(rep.map((f) => f.id).sort(), [old, cOld].sort());
  assert.deepEqual(leaks(rep, [succ, cNew, cEv, secret]), []);
  const ev = [s.listEvents('s1', old, A), s.listEvents('s1', cOld, A)];
  assert.deepEqual(leaks(ev, [succ, cNew, secret]), []);
  assert.ok(ev.flat().every((e) => e.byFact === null && e.hidden === true));
  // 事實本身整筆看不到（客體引用私密事實）：listEvents 不回它的事件（它自己有一筆失效事件）
  s.invalidate('s1', succ, 't4');
  assert.deepEqual(s.listEvents('s1', succ, A), []);
  assert.equal(s.listEvents('s1', succ, { audiences: ['public', 'person:secret'] }).length, 1);
  s.close();
});
