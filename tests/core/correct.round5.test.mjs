// Task 8 第五輪（獨立第三次複審 myc-1a2-task8-review3.md 的 C-1、I-1、M-3）。
// 牽涉重播的一律證明三向相同。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { mkOp, baseOps, assertThreeWay } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';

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
  const y = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't2', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('s1', y, { at: 't8', objectText: '王城', work: W2, audience: 'public', author: 't' }), /要等於舊事實的作品.*先在續作範圍更正/);
  assert.deepEqual([ask(s, W1, 't9'), ask(s, W2, 't9')], [['山上'], ['山上']]);
  // 照指引：先在 W2 範圍更正，再取代那條新事實
  const yw = s.correct('s1', y, { work: W2, fact: { objectText: '山上', canon: 'source' }, reason: '續作另走', audience: 'public' }).factId;
  s.supersede('s1', yw, { at: 't8', objectText: '王城', audience: 'public', author: 't' });
  assert.deepEqual([ask(s, W1, 't9'), ask(s, W2, 't9'), ask(s, W2, 't3')], [['山上'], ['王城'], ['山上']]);
  // 不分作品的事實也不能取代成某部作品的新事實（較窄）
  const z = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '海邊', validFrom: 't2', canon: 'source', audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('s1', z, { at: 't5', objectText: '城裡', work: W1, audience: 'public', author: 't' }), /要等於舊事實的作品/);
  assert.ok(s.supersede('s1', z, { at: 't5', objectText: '城裡', audience: 'public', author: 't' }).factId);
  s.close();
});

test('C-1（審查 q1 甲）：續作有自己的時間線時，原作那條也不能明寫續作作品取代', () => {
  const { s, 甲, W1, W2 } = story();
  const x = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const xw = s.correct('s1', x, { work: W2, fact: { objectText: '村裡', canon: 'source' }, reason: '續作改寫', audience: 'public' }).factId;
  s.supersede('s1', xw, { at: 't5', objectText: '海邊', audience: 'public', author: 't' });
  const y = s.supersede('s1', x, { at: 't6', objectText: '山上', audience: 'public', author: 't' }).factId;
  assert.throws(() => s.supersede('s1', y, { at: 't8', objectText: '王城', work: W2, audience: 'public', author: 't' }), /要等於舊事實的作品/);
  assert.deepEqual([ask(s, W1, 't9'), ask(s, W2, 't9')], [['山上'], ['海邊']]);
  s.close();
});

// 重播用
const W = (id, k, basedOn) => mkOp('create_unit', { unitId: id, parent: null, kind: 'work', title: id, ord: `a${k}`, ...(basedOn ? { basedOn: basedOn.id, basedOnGen: basedOn.gen } : {}) }, k, { v: 2 });
const w1 = W('w1', 6); w1.gen = w1.id;
const w2 = W('w2', 7, { id: 'w1', gen: w1.id });
const y0 = mkOp('remember', { factId: 'y0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, work: 'w1', workGen: w1.id,
  validFrom: 't2', validFromGen: seedNode('t2'), audience: 'public', canon: 'source' }, 10, { v: 4 });
const wBase = () => [...baseOps(), w1, w2, y0];

test('C-1：套用層對明寫較窄作品的 supersede、remember.supersedes 當格式錯略過並警告（三向相同）', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const sup = mkOp('supersede', { oldFactId: 'y0', oldFactGen: y0.id, at: 't8', atGen: seedNode('t8'), route: null,
    fact: { factId: 'm1', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '王城' }, audience: 'public', canon: 'source', work: 'w2', workGen: w2.id } }, 20, { v: 4 });
  const rem = mkOp('remember', { factId: 'm2', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '海邊' }, work: 'w2', workGen: w2.id,
    validFrom: 't6', validFromGen: seedNode('t6'), supersedes: ['y0'], supersedesGen: [y0.id], audience: 'public', canon: 'source' }, 21, { v: 4 });
  const d = assertThreeWay([...wBase(), sup, rem]);
  assert.deepEqual([d.facts.find((f) => f.id === 'm1'), d.facts.find((f) => f.id === 'm2'), d.facts.find((f) => f.id === 'y0').valid_to, d.conflicts],
    [undefined, undefined, null, []]);
  assert.ok(warns.some((w) => /要等於舊事實的作品/.test(w)));
});

