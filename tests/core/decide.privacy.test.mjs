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
  assert.ok(!all.unrated.some((f) => f.id === cOld), '看得到更正時，被更正掉的舊說法沒有要審的，不列');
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

// ---- 第四輪：listConflicts 給非作者的相關事實也照整筆可見性過濾（客體引用鏈；預設拒絕）----
import fs from 'node:fs';
import { mkOp, baseOps } from './helpers/threeway.mjs';
function storeWithOps(ops) {
  const root = mkTmp('decide-priv-ops-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return openStore(cfg);
}
const seed = (n) => `op-A-0001:${n}`;
test('listConflicts：相關事實的客體引用看不到的事實時不列它的 id；被擱置的寫入也一樣', (t) => {
  t.mock.method(console, 'warn', () => {});
  const sec = mkOp('remember', { factId: 'secF', subjectId: 'e2', predicate: '秘密', object: { kind: 'text', text: '藏寶處' }, audience: 'person:secret' }, 9, { v: 2 });
  const g0 = mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't0', validFromGen: seed(0), audience: 'public' }, 10, { v: 2 });
  const sup = (factId, at, k, dev, extra) => mkOp('supersede', { oldFactId: 'g0', oldFactGen: g0.id, at, atGen: seed(Number(at.slice(1))), route: null,
    fact: { factId, subjectId: 'e1', predicate: '住在', audience: 'public', ...extra } }, k, { dev, v: 2 });
  const sa = sup('gHidden', 't2', 20, 'A', { object: { kind: 'fact', id: 'secF' }, objectGen: sec.id });
  const sb = sup('gShown', 't4', 21, 'B', { object: { kind: 'text', text: '鄉下' } });
  // 被擱置、沒有資料列的寫入：引用的時間點不在清單，客體是私密事實
  const lost = mkOp('remember', { factId: 'rLost', subjectId: 'e1', predicate: '聽說', object: { kind: 'fact', id: 'secF' }, objectGen: sec.id,
    validFrom: 't99', validFromGen: seed(99), audience: 'public' }, 22, { dev: 'C', v: 2 });
  const s = storeWithOps([...baseOps(), sec, g0, sa, sb, lost]);
  const full = s.listConflicts('s1', { audiences: ['public', 'person:secret'] });
  assert.ok(full.some((c) => c.facts.includes('gHidden')) && full.some((c) => c.facts.includes('rLost')), '情境要先做出兩筆衝突');
  const pub = s.listConflicts('s1', { audiences: ['public'] });
  assert.deepEqual(['gHidden', 'rLost', 'secF'].filter((id) => JSON.stringify(pub).includes(id)), []);
  assert.ok(pub.some((c) => c.facts.includes('gShown')), '被擱置、客體看得到的新事實照常列出');
  s.close();
});
