// Task 8 第四輪（獨立複審 myc-1a2-task8-review2.md 的 K1、I-a、I-b、M-c）。
// 牽涉重播的一律證明三向相同或每一種到達順序相同。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { openStore } from '../../core/store.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';
import { cacheProblems } from './helpers/events-check.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const mkdirs = () => {
  const root = mkTmp('correct-r4-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
function story() {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙某' }).entityId;
  const W1 = s.createUnit('s1', { kind: 'work', title: '原作' });
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  return { s, 甲, 乙, W1, W2 };
}
const quiet = (t) => t.mock.method(console, 'warn', () => {});
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;
const TEXTS = ['城裡', '村裡', '鎮上', '山上', '河邊', '海邊', '堂兄', '表兄', '族兄', '兄長'];
const says = (text) => TEXTS.filter((x) => text.includes(x));
const ask = (s, work, at, names = ['甲某']) => says(s.recall('s1', { names, audiences: ['public'], ...(work ? { work } : {}), ...(at ? { at } : {}) }).text);

// ---- K1：更正的更正，最具體範圍要沿更正鏈往上比 ----

test('K1（審查 n1_nested）：勘誤的勘誤之後，查續作仍只有續作的說法（recall、search、sameKindActive）', () => {
  const { s, 甲, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '是乙的', objectText: '兄長', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const g = s.correct('s1', X, { fact: { objectText: '堂兄', canon: 'source' }, reason: '原作勘誤', audience: 'public' }).factId;
  s.correct('s1', X, { work: W2, fact: { objectText: '表兄', canon: 'source' }, reason: '續作改寫', audience: 'public' });
  s.correct('s1', g, { fact: { objectText: '族兄', canon: 'source' }, reason: '勘誤的勘誤', audience: 'public' });
  assert.deepEqual([ask(s, W1), ask(s, W2)], [['族兄'], ['表兄']]);
  const found = s.search('s1', '乙的', { audiences: ['public'], work: W2 }).filter((r) => r.kind === 'fact').map((r) => r.fact.object_text);
  assert.deepEqual(found, ['表兄']);
  const r = s.remember('s1', { subjectId: 甲, predicate: '是乙的', objectText: '弟弟', canon: 'proposed', work: W2, audience: 'public', author: 't' });
  assert.deepEqual(r.sameKindActive.map((x) => x.object), ['表兄']);
  s.close();
});

test('K1：三層更正鏈（不分作品 → 不分作品 → 不分作品）都被續作範圍蓋過；續作那條再被不分作品地更正時，續作取新的', () => {
  const { s, 甲, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const a = s.correct('s1', X, { fact: { objectText: '村裡', canon: 'source' }, reason: '一', audience: 'public' }).factId;
  const b = s.correct('s1', a, { fact: { objectText: '鎮上', canon: 'source' }, reason: '二', audience: 'public' }).factId;
  const w = s.correct('s1', X, { work: W2, fact: { objectText: '山上', canon: 'source' }, reason: '續作', audience: 'public' }).factId;
  s.correct('s1', b, { fact: { objectText: '河邊', canon: 'source' }, reason: '三', audience: 'public' });
  assert.deepEqual([ask(s, W1), ask(s, W2)], [['河邊'], ['山上']]);
  s.correct('s1', w, { fact: { objectText: '海邊', canon: 'source' }, reason: '續作再改', audience: 'public' });
  assert.deepEqual([ask(s, W1), ask(s, W2)], [['河邊'], ['海邊']]);
  s.close();
});

test('K1：續作範圍的更正會讓引用「勘誤的勘誤」新事實的事實在續作查詢時標待審閱，affected 也列', () => {
  const { s, 甲, 乙, W1, W2 } = story();
  const X = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const a = s.correct('s1', X, { fact: { objectText: '村裡', canon: 'source' }, reason: '一', audience: 'public' }).factId;
  const b = s.correct('s1', a, { fact: { objectText: '鎮上', canon: 'source' }, reason: '二', audience: 'public' }).factId;
  const z = s.remember('s1', { subjectId: 乙, predicate: '知道', object: { kind: 'fact', id: b }, canon: 'source', work: W1, audience: 'public', author: 't' }).factId;
  const r = s.correct('s1', X, { work: W2, fact: { objectText: '山上', canon: 'source' }, reason: '續作', audience: 'public' });
  assert.ok(r.affected.includes(z));
  assert.match(s.recall('s1', { names: ['乙某'], audiences: ['public'], work: W2 }).text, /待審閱/);
  assert.doesNotMatch(s.recall('s1', { names: ['乙某'], audiences: ['public'], work: W1 }).text, /待審閱/);
  s.close();
});

