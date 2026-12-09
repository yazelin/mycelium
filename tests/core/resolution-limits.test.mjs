// 各類衝突的決議限制（7a 第六、七輪）：每一種實際做出一筆擱置，選改採後到者（take_second）後整份重播，看衝突的狀態與效果。
// Task 7 計畫開頭「7a 之後的更新」第 2 點的決議表以這裡為準；改了套用層的 retry 行為，這裡跟表要一起改。
// 改採後到者一律是帶 retry 重跑被擱置的操作（沒有種類登記專屬的 RESOLVERS），所以結果取決於重跑時跳過哪些檢查。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll } from '../../core/store.mjs';
import { RESOLVERS } from '../../core/registry.mjs';
import { mkOp, baseOps } from './helpers/threeway.mjs';
import { REF } from './helpers/ref.mjs';

const seedNode = (i) => `op-A-0001:${i}`;
const pick = (id, choice, space = 's1') => ({ id: `pick-${id}-${choice}`, dev: 'A', hlc: '0000000009000-0000-A', type: 'resolve_conflict', space, v: 2, data: { conflictId: id, choice } });
const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
const c0 = mkOp('create_unit', { unitId: 'c0', parent: 'w', parentGen: w.id, kind: '章', title: '序章', ord: 'b' }, 9, { v: 2 });
const unitBase = () => [...baseOps(), w, c0];
const cu = (extra, k = 20, dev = 'B') => mkOp('create_unit', { unitId: 'u', parent: 'w', parentGen: w.id, kind: '章', title: '一', ord: 'c', ...extra }, k, { dev, v: 2 });
const rf = (factId, k, extra = {}, dev = 'B') => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '相關', audience: 'public', author: '測', object: { kind: 'text', text: factId }, ...extra }, k, { dev, v: 2 });
const v1 = (factId, k, extra = {}, dev = 'A', space = 's1') => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '住在', audience: 'public', author: '測', objectText: factId, ...extra }, k, { dev, space });
const ep = (episodeId, at, atGen, k, dev = 'B') => mkOp('log_episode', { episodeId, at, atGen, source: '對話', audience: 'public', body: episodeId }, k, { dev, v: 2 });
const mvA = mkOp('move_time_point', { id: 't3', after: 't8', fromNode: seedNode(3) }, 15, { dev: 'A', v: 2 }); // A 先把 t3 移走

function decide(ops, heldId, choice = 'take_second', space = 's1') {
  const quiet = console.warn; console.warn = () => {};
  const db = openDb(':memory:');
  try {
    rebuildAll(db, ops);
    const before = db.prepare('SELECT kind, status FROM conflicts WHERE id = ?').get(heldId);
    rebuildAll(db, [...ops, pick(heldId, choice, space)]);
    const after = db.prepare('SELECT kind, status, resolution FROM conflicts WHERE id = ?').get(heldId);
    return { db, before: { ...before }, after: { ...after } };
  } finally { console.warn = quiet; }
}
const unit = (db, id) => db.prepare('SELECT * FROM units WHERE id = ?').get(id);
const fact = (db, id) => db.prepare('SELECT * FROM facts WHERE id = ?').get(id);
const chapters = (db) => JSON.parse(db.prepare("SELECT chapters_json AS c FROM spaces WHERE id = 's1'").get().c);
const episode = (db, id) => db.prepare('SELECT * FROM episodes WHERE id = ?').get(id);

// 每一列：[種類, 做出擱置的操作, 被擱置的那筆, 改採後到者的預期（'applied' 或 'pending'）, 套用後的效果檢查]
const CASES = [];
// ---- 只能保留先到者：重跑時照樣擱置 ----
{
  const a = v1('x', 10, { objectText: '甲' }); const b = v1('x', 11, { objectText: '乙' }, 'B');
  CASES.push(['fact_clash', [...baseOps(), a, b], b.id, 'pending']);
  const e1 = mkOp('log_episode', { episodeId: 'p', at: 't1', source: '對話', audience: 'public', body: '甲' }, 10);
  const e2 = mkOp('log_episode', { episodeId: 'p', at: 't1', source: '對話', audience: 'public', body: '乙' }, 11, { dev: 'B' });
  CASES.push(['episode_clash', [...baseOps(), e1, e2], e2.id, 'pending']);
  const uA = cu({ title: '甲' }, 20, 'A'); const uB = cu({ title: '乙' }, 21, 'B');
  CASES.push(['unit_clash', [...unitBase(), uA, uB], uB.id, 'pending']);
  const s2 = mkOp('create_space', { name: '另一個', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] }, 6, { space: 's2' });
  const f2 = mkOp('remember', { factId: 'y', subjectId: 'e1', predicate: '住在', audience: 'public', author: '測', objectText: '別處', validFrom: 't1' }, 10, { space: 's2' });
  const iv = mkOp('invalidate', { factId: 'y', at: 't1' }, 11, { dev: 'B' });
  CASES.push(['cross_space_ref', [...baseOps(), s2, f2, iv], iv.id, 'pending']);
  const mA = mkOp('merge', { mergeId: 'm', fromId: 'e1', toId: 'e2', reason: '同一人' }, 20);
  const mB = mkOp('merge', { mergeId: 'm', fromId: 'e3', toId: 'e4', reason: '同一人' }, 21, { dev: 'B' });
  CASES.push(['merge_clash', [...baseOps(), mA, mB], mB.id, 'pending']);
  const aA = mkOp('add_alias', { aliasId: 'a', entityId: 'e1', alias: '阿甲' }, 20);
  const aB = mkOp('add_alias', { aliasId: 'a', entityId: 'e2', alias: '阿乙' }, 21, { dev: 'B' });
  CASES.push(['alias_clash', [...baseOps(), aA, aB], aB.id, 'pending']);
}
// ---- 改採後到者照套：重跑時跳過造成擱置的那項比對 ----
{
  const a = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });
  const b = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't5' }, 11, { dev: 'B', v: 2 });
  // 改採後到者：x 移到 B 寫的位置（t5 之後），不留在 A 的位置（第八輪：要驗效果，空的重試也會讓衝突結案）
  CASES.push(['time_point_clash', [...baseOps(), a, b], b.id, 'applied',
    (db) => assert.deepEqual(chapters(db), ['t0', 't1', 't2', 't3', 't4', 't5', 'x', 't6', 't7', 't8', 't9', 't10'])]);
  const gone = mkOp('remove_time_point', { id: 't1', fromNode: seedNode(1) }, 10, { v: 2 });
  const back = mkOp('insert_time_point', { id: 't1', label: 't1', after: 't8' }, 11, { v: 2 });
  const ren = mkOp('update_time_point', { id: 't1', label: '新名' }, 12, { dev: 'B', v: 2 });
  CASES.push(['time_point_reinserted', [...baseOps(), gone, back, ren], ren.id, 'applied',
    (db) => assert.equal(db.prepare("SELECT label FROM time_points WHERE id = 't1' AND vacated = 0").get().label, '新名')]);
  const mvB = mkOp('move_time_point', { id: 't3', after: 't0', fromNode: seedNode(3) }, 16, { dev: 'B', v: 2 });
  CASES.push(['time_point_moved（移動）', [...baseOps(), mvA, mvB], mvB.id, 'applied',
    (db) => assert.deepEqual(chapters(db), ['t0', 't3', 't1', 't2', 't4', 't5', 't6', 't7', 't8', 't9', 't10'])]);
  const rmB = mkOp('remove_time_point', { id: 't3', fromNode: seedNode(3) }, 16, { dev: 'B', v: 2 });
  CASES.push(['time_point_moved（移除）', [...baseOps(), mvA, rmB], rmB.id, 'applied',
    (db) => assert.equal(db.prepare("SELECT COUNT(*) AS n FROM time_points WHERE id = 't3' AND vacated = 0").get().n, 0)]);
  const fm = rf('fm', 16, { validFrom: 't3', validFromGen: seedNode(3) });
  CASES.push(['fact_time_moved', [...baseOps(), mvA, fm], fm.id, 'applied', (db) => assert.equal(fact(db, 'fm').valid_from, 't3')]);
  const em = ep('pm', 't3', seedNode(3), 16);
  CASES.push(['episode_time_moved', [...baseOps(), mvA, em], em.id, 'applied', (db) => assert.equal(episode(db, 'pm')?.at, 't3')]);
  const c1 = mkOp('create_unit', { unitId: 'c1', parent: 'w', parentGen: w.id, kind: '章', title: '一', ord: 'c' }, 10, { v: 2 });
  const mA = mkOp('move_unit', { unitId: 'c0', unitGen: c0.id, parent: 'w', parentGen: w.id, fromParent: 'w', fromPlaced: c0.id, ord: 'd' }, 20, { v: 2 });
  const mB = mkOp('move_unit', { unitId: 'c0', unitGen: c0.id, parent: 'w', parentGen: w.id, fromParent: 'w', fromPlaced: c0.id, ord: 'a5' }, 21, { dev: 'B', v: 2 });
  CASES.push(['unit_moved', [...unitBase(), c1, mA, mB], mB.id, 'applied', (db) => assert.equal(unit(db, 'c0').ord, 'a5')]);
  // unit_time_missing（建立）：例外，照樣建立，不在清單的那一端留空（units.mjs 的 createUnit）
  const um = cu({ timeFrom: 'gone', timeTo: 't5' });
  CASES.push(['unit_time_missing（建立）', [...unitBase(), um], um.id, 'applied',
    (db) => assert.deepEqual([unit(db, 'u').time_from, unit(db, 'u').time_to], [null, 't5'])]);
}
// ---- 其他：重跑時條件照查，條件還在就維持待決 ----
{
  const uu = mkOp('update_unit', { unitId: 'c0', unitGen: c0.id, field: 'time_from', value: 'gone' }, 20, { dev: 'B', v: 2 });
  CASES.push(['unit_time_missing（改時間）', [...unitBase(), uu], uu.id, 'pending']);
  const ui = cu({ timeFrom: 't5', timeTo: 't1' });
  CASES.push(['unit_time_inverted', [...unitBase(), ui], ui.id, 'pending']);
  const fmiss = rf('fx', 10, { validFrom: 'gone', validFromGen: 'op-Z:0' });
  CASES.push(['fact_time_missing', [...baseOps(), fmiss], fmiss.id, 'pending']);
  const finv = rf('fi', 10, { validFrom: 't5', validFromGen: seedNode(5), validTo: 't1', validToGen: seedNode(1) });
  CASES.push(['fact_time_inverted', [...baseOps(), finv], finv.id, 'pending']);
  const emiss = ep('px', 'gone', 'op-Z:0', 10);
  CASES.push(['episode_time_missing', [...baseOps(), emiss], emiss.id, 'pending']);
  const iv = mkOp('insert_time_point', { id: 'q', label: 'q', after: 'gone' }, 10, { dev: 'B', v: 2 });
  CASES.push(['time_point_violation', [...baseOps(), iv], iv.id, 'pending']);
  const f0 = v1('f0', 10, { validFrom: 't1' });
  const list = mkOp('set_chapters', { chapters: ['t0', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10'] }, 11, { dev: 'B', v: 2 });
  CASES.push(['time_list_overwrite', [...baseOps(), f0, list], list.id, 'pending']);
}

// ---- 7b：double_supersede 有專屬的 RESOLVERS（不走 retry 重跑）----
{
  const g0 = v1('g0', 10, { validFrom: 't0' });
  const sp = (factId, at, k, dev, extra = {}) => mkOp('supersede', { oldFactId: 'g0', oldFactGen: g0.id, at, atGen: seedNode(Number(at.slice(1))), route: null,
    fact: { factId, subjectId: 'e1', predicate: '住在', objectText: factId, audience: 'public' }, ...extra }, k, { dev, v: 2 });
  const sa = sp('ga', 't2', 20, 'A'); const sb = sp('gb', 't4', 21, 'B');
  // 擋住它的是另一筆取代、先到者沒被引用：改採後到者照套（先到者撤下）
  CASES.push(['double_supersede（擋住的是取代）', [...baseOps(), g0, sa, sb], sb.id, 'applied',
    (db) => assert.deepEqual([fact(db, 'ga').status, fact(db, 'gb').status, fact(db, 'g0').superseded_by], ['held', 'active', 'gb'])]);
  // 先到者已被引用：維持待決（7b 設計補充第 6 點）
  const dep = rf('rr', 22, { object: { kind: 'fact', id: 'ga' }, objectGen: sa.id });
  CASES.push(['double_supersede（先到者已被引用）', [...baseOps(), g0, sa, dep, sb], sb.id, 'pending']);
  // 擋住它的是失效：維持待決
  const iv = mkOp('invalidate', { factId: 'g0', at: 't1' }, 15, { dev: 'B' });
  CASES.push(['double_supersede（擋住的是失效）', [...baseOps(), g0, iv, sa], sa.id, 'pending']);
  // 第二輪 I4：版本 2 remember 的 supersedes 被另一筆取代擋住：改採後到者照套
  const rm = (factId, at, k, dev) => mkOp('remember', { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: factId }, audience: 'public',
    validFrom: at, validFromGen: seedNode(Number(at.slice(1))), supersedes: ['g0'], supersedesGen: [g0.id] }, k, { dev, v: 2 });
  CASES.push(['double_supersede（remember 版本 2）', [...baseOps(), g0, rm('ra', 't2', 20, 'A'), rm('rb', 't4', 21, 'B')], 'op-B-0021', 'applied',
    (db) => assert.deepEqual([fact(db, 'ra').status, fact(db, 'rb').status, fact(db, 'g0').superseded_by], ['held', 'active', 'rb'])]);
}

// ---- Task 8：double_correct、canon_downgrade 有專屬的 RESOLVERS（不走 retry 重跑；兩者都不適用 keep_both）----
{
  const h0 = mkOp('remember', { factId: 'h0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', canon: 'source', sourceRef: REF }, 10, { v: 4 });
  const co = (factId, k, dev, canon = 'source') => mkOp('correct', { oldFactId: 'h0', oldFactGen: h0.id, reason: '寫錯', audience: 'public',
    fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: factId }, audience: 'public', canon, sourceRef: REF } }, k, { dev, v: 4 });
  const ca = co('ca', 20, 'A'); const cb = co('cb', 21, 'B');
  // 先到者沒被引用：撤下先到者、後到者生效、corrected_by 換成後到者
  CASES.push(['double_correct（先到者沒被引用）', [...baseOps(), h0, ca, cb], cb.id, 'applied',
    (db) => assert.deepEqual([fact(db, 'ca').status, fact(db, 'cb').status, fact(db, 'h0').corrected_by], ['held', 'active', cb.id])]);
  const dep = rf('rr', 22, { object: { kind: 'fact', id: 'ca' }, objectGen: ca.id });
  CASES.push(['double_correct（先到者已被引用）', [...baseOps(), h0, ca, dep, cb], cb.id, 'pending']);
  // 後到者的等級低於舊事實（同時是兩種擱置時先判 double_correct）：撤下先到者之後重查等級不過，維持待決
  const cl = co('cl', 21, 'B', 'proposed');
  CASES.push(['double_correct（後到者等級較低）', [...baseOps(), h0, ca, cl], cl.id, 'pending']);
  const low = co('lo', 20, 'B', 'derived');
  CASES.push(['canon_downgrade', [...baseOps(), h0, low], low.id, 'applied',
    (db) => assert.deepEqual([fact(db, 'lo').status, fact(db, 'h0').corrected_by], ['active', low.id])]);
  // 決議前另一筆同範圍的更正已經生效：重查不過，維持待決
  CASES.push(['canon_downgrade（同範圍已有別的更正）', [...baseOps(), h0, low, co('ok', 21, 'A')], low.id, 'pending']);
}

// ---- Task 8 第二輪：corrected_target 有專屬的 RESOLVERS（SAVEPOINT 裡整筆重套；keep_both 不適用）----
{
  const k0 = mkOp('remember', { factId: 'k0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't2', validFromGen: 'op-A-0001:2',
    audience: 'public', canon: 'source', sourceRef: REF }, 10, { v: 4 });
  const kc = mkOp('correct', { oldFactId: 'k0', oldFactGen: k0.id, reason: '寫錯', audience: 'public',
    fact: { factId: 'kn', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '村裡' }, audience: 'public', canon: 'source', sourceRef: REF } }, 20, { v: 4 });
  const ksup = (factId, oldFactId, oldFactGen, at, k, dev) => mkOp('supersede', { oldFactId, oldFactGen, at, atGen: `op-A-0001:${at.slice(1)}`, route: null,
    fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: factId }, audience: 'public', canon: 'source', sourceRef: REF } }, k, { dev, v: 4 });
  const ks = ksup('ks', 'k0', k0.id, 't6', 21, 'B');
  // 取代不分作品已被更正的事實：改採後到者套到舊事實上，新事實沿用終止
  CASES.push(['corrected_target', [...baseOps(), k0, kc, ks], ks.id, 'applied',
    (db) => assert.deepEqual([fact(db, 'ks').status, fact(db, 'kn').valid_to, fact(db, 'kn').superseded_by], ['active', 't6', 'ks'])]);
  // 新事實自己已經被取代：重套仍被擋（會有兩種說法），維持待決
  const kns = ksup('kz', 'kn', kc.id, 't8', 22, 'C');
  CASES.push(['corrected_target（新事實已被取代）', [...baseOps(), k0, kc, kns, ks], ks.id, 'pending']);
}

// ---- Task 10：decide_on_corrected、decide_reject 有專屬的 RESOLVERS（SAVEPOINT 裡做；keep_both 不適用）----
{
  const conf = { channel: 'cli', ref: 'tty:測試', by: '作者', at: '一' };
  const d0 = mkOp('remember', { factId: 'd0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', canon: 'proposed' }, 10, { v: 4 });
  const dcor = mkOp('correct', { oldFactId: 'd0', oldFactGen: d0.id, reason: '寫錯', audience: 'public',
    fact: { factId: 'dn', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '村裡' }, audience: 'public', canon: 'proposed' } }, 20, { dev: 'B', v: 4 });
  const ddec = mkOp('decide', { factId: 'd0', factGen: d0.id, confirmation: conf }, 21, { v: 4 });
  // 更正的新事實沒被引用：撤下更正（事件 ignored、新事實 held、corrected_by 清空）後定案
  CASES.push(['decide_on_corrected', [...baseOps(), d0, dcor, ddec], ddec.id, 'applied',
    (db) => assert.deepEqual([fact(db, 'd0').canon, fact(db, 'd0').corrected_by, fact(db, 'dn').status], ['decided', null, 'held'])]);
  // 更正的新事實已被引用：維持待決
  const ddep = rf('rd', 22, { object: { kind: 'fact', id: 'dn' }, objectGen: dcor.id });
  CASES.push(['decide_on_corrected（新事實已被引用）', [...baseOps(), d0, dcor, ddep, ddec], ddec.id, 'pending']);
  const drej = mkOp('reject', { factId: 'd0', factGen: d0.id, confirmation: conf }, 22, { dev: 'B', v: 4 });
  // 先定案、後退回：改採後到者先重開再退回
  CASES.push(['decide_reject（擋住的是定案）', [...baseOps(), d0, ddec, drej], drej.id, 'applied',
    (db) => assert.deepEqual([fact(db, 'd0').canon, fact(db, 'd0').status, fact(db, 'd0').decision_op], ['proposed', 'rejected', drej.id])]);
  const drej2 = mkOp('reject', { factId: 'd0', factGen: d0.id, confirmation: conf }, 20, { dev: 'B', v: 4 });
  CASES.push(['decide_reject（擋住的是退回）', [...baseOps(), d0, drej2, ddec], ddec.id, 'applied',
    (db) => assert.deepEqual([fact(db, 'd0').canon, fact(db, 'd0').status, fact(db, 'd0').prior_canon], ['decided', 'active', 'proposed'])]);
}

test('只有 double_supersede、double_correct、canon_downgrade、corrected_target、decide_on_corrected、decide_reject、batch_dependent 登記了專屬的 RESOLVERS；其餘種類改採後到者一律帶 retry 重跑', () => {
  assert.deepEqual(Object.keys(RESOLVERS).sort(), ['batch_dependent', 'canon_downgrade', 'corrected_target', 'decide_on_corrected', 'decide_reject', 'double_correct', 'double_supersede']);
});

for (const [kind, ops, heldId, want, check] of CASES) {
  test(`決議限制：${kind} 選改採後到者 → ${want === 'applied' ? '照套' : '維持待決'}；保留先到者 → 結案`, () => {
    const base = kind.replace(/（.*）$/, '');
    const r = decide(ops, heldId);
    assert.deepEqual([r.before.kind, r.before.status], [base, 'pending'], '情境要先做出這種擱置');
    if (want === 'applied') assert.deepEqual([r.after.status, r.after.resolution], ['resolved', 'take_second']);
    else assert.deepEqual([r.after.status, r.after.resolution], ['pending', null]);
    check?.(r.db);
    r.db.close();
    const k = decide(ops, heldId, 'keep_first');
    assert.deepEqual([k.after.status, k.after.resolution], ['resolved', 'keep_first']);
    k.db.close();
  });
}
