// Task 8 第五輪（獨立第三次複審 myc-1a2-task8-review3.md 的 C-1、I-1、M-3）。
// 牽涉重播的一律證明三向相同。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { mkOp, baseOps, assertThreeWay } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { REF } from './helpers/ref.mjs';

const mkdirs = () => {
  const root = mkTmp('correct-r5-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
function story() {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const W1 = s.createUnit('s1', { kind: 'work', title: '原作' });
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  const W3 = s.createUnit('s1', { kind: 'work', title: '三部', basedOn: W2 });
  return { s, 甲, W1, W2, W3 };
}
const TEXTS = ['城裡', '村裡', '堂裡', '巷裡', '谷裡', '山上', '王城', '海邊'];
const says = (text) => TEXTS.filter((x) => text.includes(x));
const ask = (s, work, at) => says(s.recall('s1', { names: ['甲某'], audiences: ['public'], ...(work ? { work } : {}), ...(at ? { at } : {}) }).text);
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;

// ---- C-1：取代的新事實作品要等於舊事實的作品 ----

test('C-1（審查 q2）：原作的事實不能明寫續作作品去取代（會截斷原作）；Store 拒絕並指引先在續作範圍更正；同作品或不給作品照常', () => {
  const { s, 甲, W1, W2 } = story();
  const y = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('s1', y, { at: 't8', objectText: '王城', work: W2, audience: 'public', author: 't' }), /要等於舊事實的作品.*先在續作範圍更正/);
  assert.deepEqual([ask(s, W1, 't9'), ask(s, W2, 't9')], [['山上'], ['山上']]);
  // 照指引：先在 W2 範圍更正，再取代那條新事實
  const yw = s.correct('s1', y, { work: W2, fact: { objectText: '山上', canon: 'source', sourceRef: REF }, reason: '續作另走', audience: 'public' }).factId;
  s.supersede('s1', yw, { at: 't8', objectText: '王城', audience: 'public', author: 't' });
  assert.deepEqual([ask(s, W1, 't9'), ask(s, W2, 't9'), ask(s, W2, 't3')], [['山上'], ['王城'], ['山上']]);
  // 不分作品的事實也不能取代成某部作品的新事實（較窄）
  const z = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '海邊', validFrom: 't2', canon: 'source', sourceRef: REF, audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('s1', z, { at: 't5', objectText: '城裡', work: W1, audience: 'public', author: 't' }), /要等於舊事實的作品/);
  assert.ok(s.supersede('s1', z, { at: 't5', objectText: '城裡', audience: 'public', author: 't' }).factId);
  s.close();
});

test('C-1（審查 q1 甲）：續作有自己的時間線時，原作那條也不能明寫續作作品取代', () => {
  const { s, 甲, W1, W2 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const xw = s.correct('s1', x, { work: W2, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '續作改寫', audience: 'public' }).factId;
  s.supersede('s1', xw, { at: 't5', objectText: '海邊', audience: 'public', author: 't' });
  const y = s.supersede('s1', x, { at: 't6', objectText: '山上', audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('s1', y, { at: 't8', objectText: '王城', work: W2, audience: 'public', author: 't' }), /要等於舊事實的作品/);
  assert.deepEqual([ask(s, W1, 't9'), ask(s, W2, 't9')], [['山上'], ['海邊']]);
  s.close();
});

test('M-3：remember.supersedes 沒給 work 時沿用舊事實的作品；給了不同的作品拒絕；舊事實作品不一致又沒給 work 拒絕', () => {
  const { s, 甲, W1, W2 } = story();
  const mk = (work) => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, ...(work ? { work } : {}), audience: 'public', author: 't' }).factId;
  const a = mk(W1);
  const r = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't5', supersedes: [a], canon: 'source', sourceRef: REF, audience: 'public', author: 't' });
  assert.equal(s.db.prepare('SELECT work FROM facts WHERE id = ?').get(r.factId).work, W1);
  const b = mk(W1);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't5', supersedes: [b], canon: 'source', sourceRef: REF, work: W2, audience: 'public', author: 't' }), /要等於舊事實的作品/);
  const c1 = mk(W1);
  const c2 = mk(W2);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't5', supersedes: [c1, c2], canon: 'source', sourceRef: REF, audience: 'public', author: 't' }), /要等於舊事實的作品/);
  s.close();
});

// 重播用
const W = (id, k, basedOn) => mkOp('create_unit', { unitId: id, parent: null, kind: 'work', title: id, ord: `a${k}`, ...(basedOn ? { basedOn: basedOn.id, basedOnGen: basedOn.gen } : {}) }, k, { v: 2 });
const w1 = W('w1', 6); w1.gen = w1.id;
const w2 = W('w2', 7, { id: 'w1', gen: w1.id });
const y0 = mkOp('remember', { factId: 'y0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, work: 'w1', workGen: w1.id,
  validFrom: 't2', validFromGen: seedNode('t2'), audience: 'public', canon: 'source', sourceRef: REF }, 10, { v: 4 });
const wBase = () => [...baseOps(), w1, w2, y0];

test('C-1：套用層對明寫較窄作品的 supersede、remember.supersedes 當格式錯略過並警告（三向相同）', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const sup = mkOp('supersede', { oldFactId: 'y0', oldFactGen: y0.id, at: 't8', atGen: seedNode('t8'), route: null,
    fact: { factId: 'm1', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '王城' }, audience: 'public', canon: 'source', sourceRef: REF, work: 'w2', workGen: w2.id } }, 20, { v: 4 });
  const rem = mkOp('remember', { factId: 'm2', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '海邊' }, work: 'w2', workGen: w2.id,
    validFrom: 't6', validFromGen: seedNode('t6'), supersedes: ['y0'], supersedesGen: [y0.id], audience: 'public', canon: 'source', sourceRef: REF }, 21, { v: 4 });
  const d = assertThreeWay([...wBase(), sup, rem]);
  assert.deepEqual([d.facts.find((f) => f.id === 'm1'), d.facts.find((f) => f.id === 'm2'), d.facts.find((f) => f.id === 'y0').valid_to, d.conflicts],
    [undefined, undefined, null, []]);
  assert.ok(warns.some((w) => /要等於舊事實的作品/.test(w)));
});

// ---- I-1：Store.correct 寫入前判斷新事實會不會在自己的範圍被蓋過 ----

test('I-1（審查 q3 的 Xg2）：對勘誤後的新事實做續作範圍的更正，若續作已被較具體的更正蓋過就拒絕，指引改更正蓋過它的那條', () => {
  const { s, 甲, W1, W2, W3 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const xw2 = s.correct('s1', x, { work: W2, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '續作', audience: 'public' }).factId;
  const xg = s.correct('s1', x, { fact: { objectText: '堂裡', canon: 'source', sourceRef: REF }, reason: '勘誤', audience: 'public' }).factId;
  const n = s.oplog.readAll().length;
  assert.throws(() => s.correct('s1', xg, { work: W2, fact: { objectText: '巷裡', canon: 'source', sourceRef: REF }, reason: '再改', audience: 'public' }),
    new RegExp(`會被.*蓋過.*${xw2}`));
  assert.throws(() => s.correct('s1', xg, { work: W3, fact: { objectText: '巷裡', canon: 'source', sourceRef: REF }, reason: '再改', audience: 'public' }), /會被.*蓋過/);
  assert.equal(s.oplog.readAll().length, n);
  // 照指引改更正 Xw2：續作、三部都看得到
  s.correct('s1', xw2, { fact: { objectText: '巷裡', canon: 'source', sourceRef: REF }, reason: '再改', audience: 'public' });
  assert.deepEqual([ask(s, W1, 't3'), ask(s, W2, 't3'), ask(s, W3, 't3')], [['堂裡'], ['巷裡'], ['巷裡']]);
  // 不會被蓋過的照常可以（對 Xw2 的新事實再做三部範圍的更正）
  assert.ok(s.correct('s1', xw2, { work: W3, fact: { objectText: '谷裡', canon: 'source', sourceRef: REF }, reason: '三部', audience: 'public' }).factId);
  assert.deepEqual([ask(s, W2, 't3'), ask(s, W3, 't3')], [['巷裡'], ['谷裡']]);
  s.close();
});

test('I-1：對被蓋過的事實做不分作品的更正（新事實不分作品）不做這項判斷', () => {
  const { s, 甲, W1, W2 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  s.correct('s1', x, { work: W2, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '續作', audience: 'public' });
  const xg = s.correct('s1', x, { fact: { objectText: '堂裡', canon: 'source', sourceRef: REF }, reason: '勘誤', audience: 'public' }).factId;
  assert.ok(s.correct('s1', xg, { fact: { objectText: '巷裡', canon: 'source', sourceRef: REF }, reason: '再勘誤', audience: 'public' }).factId);
  assert.deepEqual([ask(s, W1, 't3'), ask(s, W2, 't3')], [['巷裡'], ['村裡']]);
  s.close();
});

test('I-1：好幾條較具體的更正時，指引指向新事實作品裡最具體的那條', () => {
  const { s, 甲, W1, W2, W3 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const xw2 = s.correct('s1', x, { work: W2, fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '續作', audience: 'public' }).factId;
  const xw3 = s.correct('s1', x, { work: W3, fact: { objectText: '谷裡', canon: 'source', sourceRef: REF }, reason: '三部', audience: 'public' }).factId;
  const xg = s.correct('s1', x, { fact: { objectText: '堂裡', canon: 'source', sourceRef: REF }, reason: '勘誤', audience: 'public' }).factId;
  assert.throws(() => s.correct('s1', xg, { work: W3, fact: { objectText: '巷裡', canon: 'source', sourceRef: REF }, reason: '再改', audience: 'public' }), new RegExp(`蓋過它的那條 ${xw3}`));
  assert.throws(() => s.correct('s1', xg, { work: W2, fact: { objectText: '巷裡', canon: 'source', sourceRef: REF }, reason: '再改', audience: 'public' }), new RegExp(`蓋過它的那條 ${xw2}`));
  s.close();
});

test('R4-M1：蓋過它的那條已再被更正時，指引往下追到那部作品現行的新事實；途中有看不到的就不帶 id', () => {
  const { s, 甲, W1, W2 } = story();
  const R = (text) => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: text, validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const C = (id, work, text, aud = 'public') => s.correct('s1', id, { ...(work ? { work } : {}), fact: { objectText: text, canon: 'source', sourceRef: REF, audience: aud }, reason: '改', audience: 'public' }).factId;
  const y = R('城裡');
  const y2 = C(y, W2, '村裡');
  const y2g = C(y2, null, '堂裡');
  const yg = C(y, null, '巷裡');
  let msg = '';
  try { C(yg, W2, '谷裡'); } catch (e) { msg = e.message; }
  assert.match(msg, new RegExp(`蓋過它的那條 ${y2g}`));
  assert.ok(!msg.includes(y2));
  assert.ok(C(y2g, null, '照指引'));
  // 往下追到的現行新事實是私下的（可見範圍不含這次根據的 public）：不帶 id
  const z = R('海邊');
  const z2 = C(z, W2, '山上');
  const z2p = C(z2, null, '王城', 'person:p1');
  const zg = C(z, null, '村裡');
  msg = '';
  try { C(zg, W2, '谷裡'); } catch (e) { msg = e.message; }
  assert.match(msg, /會被.*蓋過/);
  assert.ok(!msg.includes(z2) && !msg.includes(z2p));
  assert.match(msg, /list_events/);
  s.close();
});

test('R4-M2 性質測試找到：被取代的事實往下第二層才是作品範圍的更正、且它有自己的取代時，查那部作品不呈現原事實往下的取代', () => {
  const { s, 甲, W1, W2 } = story();
  const h = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't1', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  s.supersede('s1', h, { at: 't3', objectText: '海邊', audience: 'public', author: 't' });
  const hg = s.correct('s1', h, { fact: { objectText: '村裡', canon: 'source', sourceRef: REF }, reason: '勘誤', audience: 'public' }).factId;
  const hw = s.correct('s1', hg, { work: W2, fact: { objectText: '山上', canon: 'source', sourceRef: REF }, reason: '續作', audience: 'public' }).factId;
  s.supersede('s1', hw, { at: 't8', objectText: '王城', audience: 'public', author: 't' });
  // 原作：勘誤後的「村裡」到 t3，之後「海邊」；續作：自己的時間線，「山上」到 t8，之後「王城」
  assert.deepEqual([ask(s, W1, 't2'), ask(s, W1, 't5'), ask(s, W2, 't5'), ask(s, W2, 't9')], [['村裡'], ['海邊'], ['山上'], ['王城']]);
  s.close();
});

test('R4-M1：往下追時範圍在新事實作品鏈上最具體的優先；途中是撤回就不帶 id', () => {
  const { s, 甲, W1, W2, W3 } = story();
  const R = (text) => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: text, validFrom: 't2', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const C = (id, work, text) => s.correct('s1', id, { ...(work ? { work } : {}), fact: { objectText: text, canon: 'source', sourceRef: REF }, reason: '改', audience: 'public' }).factId;
  const msgOf = (fn) => { try { fn(); } catch (e) { return e.message; } return ''; };
  const y = R('城裡');
  const y2 = C(y, W2, '村裡');
  C(y2, W2, '堂裡');
  const y3 = C(y2, W3, '巷裡');
  const yg = C(y, null, '谷裡');
  assert.match(msgOf(() => C(yg, W3, '山上')), new RegExp(`蓋過它的那條 ${y3}`));
  const z = R('海邊');
  const z2 = C(z, W2, '王城');
  const ev = s.correct('s1', z2, { canon: 'source', reason: '撤回', audience: 'public' }).eventId;
  const zg = C(z, null, '谷裡');
  const m = msgOf(() => C(zg, W2, '山上'));
  assert.match(m, /會被.*蓋過/);
  assert.ok(!m.includes(z2) && !m.includes(ev), m);
  s.close();
});
