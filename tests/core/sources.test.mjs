// Task 9：出處位置（sourceRef）的雜湊、指紋與四種類別。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { normalizeQuote, hashQuote, makeSourceRef, checkSourceRef, locate } from '../../core/sources.mjs';

const DOC = ['# 人物', '', '甲住在城裡，每天清晨到河邊打水。', '', '乙是甲的鄰居，兩家只隔一道矮牆。', ''].join('\n');
const QUOTE = '甲住在城裡，每天清晨到河邊打水。';
const ref = makeSourceRef({ path: '設定/人物.md', locator: 'L3', fileText: DOC, quote: QUOTE });
const fsOf = (files) => [(p) => files[p] ?? null, () => Object.keys(files)];
const sha = (s) => createHash('sha256').update(s).digest('hex');

test('makeSourceRef：長度與雜湊照規定', () => {
  assert.equal(ref.quote_len, [...QUOTE].length);
  assert.match(ref.quote_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hashQuote(' 甲住在城裡，\n每天清晨到河邊打水。 '), ref.quote_hash);
  const q = normalizeQuote(QUOTE); // 全形逗號經 NFKC 變半形
  assert.equal(q, '甲住在城裡,每天清晨到河邊打水。');
  assert.equal(ref.quote_hash, `sha256:${sha(q)}`);
  // 前後文：正規化後引用前 16 個碼位（靠近檔頭只有「#人物」三個）、後 16 個
  const norm = normalizeQuote(DOC);
  const at = norm.indexOf(q);
  const pre = [...norm.slice(0, at)].slice(-16).join('');
  const post = [...norm.slice(at + q.length)].slice(0, 16).join('');
  assert.equal(pre, '#人物');
  assert.equal(ref.context_hash, `sha256:${sha(pre).slice(0, 32)}${sha(post).slice(0, 32)}`);
  assert.deepEqual(Object.keys(ref).sort(), ['context_hash', 'locator', 'path', 'quote_hash', 'quote_len']);
  assert.equal(makeSourceRef({ path: 'a.md', locator: 'L1', fileText: '甲乙', quote: '甲乙', commit: 'abc' }).commit, 'abc');
});

test('normalizeQuote：NFKC 加去掉所有空白；quote_len 是正規化後的碼位數', () => {
  assert.equal(normalizeQuote('ＡＢ　c\t d\n'), 'ABcd');
  const r = makeSourceRef({ path: 'a.md', locator: 'L1', fileText: '甲 乙\n丙', quote: '甲乙 丙' });
  assert.equal(r.quote_len, 3);
});

test('makeSourceRef：引用不在檔案裡丟錯；引用正規化後是空的丟錯', () => {
  assert.throws(() => makeSourceRef({ path: '設定/人物.md', locator: 'L3', fileText: DOC, quote: '丙是外地人' }), /引用的文字不在/);
  assert.throws(() => makeSourceRef({ path: '設定/人物.md', locator: 'L3', fileText: DOC, quote: ' \n' }), /引用的文字是空的/);
});

test('makeSourceRef：同一段文字出現兩次時，前後文取行號那一處', () => {
  const doc = ['甲來了。', '乙說：甲來了。'].join('\n');
  const a = makeSourceRef({ path: 'a.md', locator: 'L1', fileText: doc, quote: '甲來了。' });
  const b = makeSourceRef({ path: 'a.md', locator: 'L2', fileText: doc, quote: '甲來了。' });
  assert.notEqual(a.context_hash, b.context_hash);
  assert.equal(locate(b, ...fsOf({ 'a.md': doc })).state, 'match');
  assert.deepEqual(locate(a, ...fsOf({ 'a.md': doc })), { state: 'match', path: 'a.md', line: 1 });
});

test('四種類別', () => {
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': DOC })).state, 'match');
  assert.deepEqual(locate(ref, ...fsOf({ '設定/人物.md': '前言\n\n' + DOC })), { state: 'moved', path: '設定/人物.md', line: 5 });
  assert.equal(locate(ref, ...fsOf({ '設定/角色.md': DOC })).state, 'moved');
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': DOC.replace('每天清晨', '每天傍晚') })).state, 'rewritten');
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': '# 人物\n\n丙是外地人。\n' })).state, 'missing');
});

test('四種類別的細節：搬到別的檔帶檔名與行號；改寫帶行號；只改空白與全形半形仍相符', () => {
  assert.deepEqual(locate(ref, ...fsOf({ '設定/角色.md': '\n\n\n' + DOC })), { state: 'moved', path: '設定/角色.md', line: 6 });
  assert.deepEqual(locate(ref, ...fsOf({ '設定/人物.md': DOC.replace('每天清晨', '每天傍晚') })), { state: 'rewritten', path: '設定/人物.md', line: 3 });
  assert.deepEqual(locate(ref, ...fsOf({ '其他.md': '\n\n\n' + DOC.replace('每天清晨', '每天傍晚') })), { state: 'rewritten', path: '其他.md', line: 6 });
  // 靠近檔頭的前段比 16 個碼位短：前面多了字就對不上
  assert.equal(locate(ref, ...fsOf({ '其他.md': '丙\n' + DOC.replace('每天清晨', '每天傍晚') })).state, 'missing');
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': DOC.replace('甲住在城裡，', '甲住在\n城裡， ') })).state, 'match');
  // 原檔還在、引用也還在，但別的檔也有：以原檔為準
  assert.equal(locate(ref, ...fsOf({ '其他.md': DOC, '設定/人物.md': DOC })).state, 'match');
});

test('自由文字的位置：前後文兩半都相符才算 match，否則 moved', () => {
  const free = makeSourceRef({ path: '設定/人物.md', locator: '第一段', fileText: DOC, quote: QUOTE });
  assert.equal(locate(free, ...fsOf({ '設定/人物.md': DOC })).state, 'match');
  assert.equal(locate(free, ...fsOf({ '設定/人物.md': '前言\n\n' + DOC })).state, 'moved');
  assert.equal(locate(free, ...fsOf({ '設定/人物.md': DOC.replace('乙是甲的鄰居', '丁是甲的鄰居') })).state, 'moved');
});

test('改寫的判定：前後段指紋相距超過引用長度的四倍不算改寫', () => {
  const long = DOC.replace('每天清晨', '每天清晨' + '丙'.repeat(4 * ref.quote_len));
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': long })).state, 'missing');
  const near = DOC.replace('每天清晨', '每天清晨' + '丙'.repeat(2 * ref.quote_len));
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': near })).state, 'rewritten');
});

test('checkSourceRef：形狀不對丟錯', () => {
  checkSourceRef(ref);
  checkSourceRef({ ...ref, commit: 'abc123' });
  const bad = [
    null, [], 'x', { ...ref, path: '' }, { ...ref, path: 3 }, { ...ref, locator: 3 }, { ...ref, quote_len: 0 }, { ...ref, quote_len: 1.5 },
    { ...ref, quote_hash: 'sha256:x' }, { ...ref, context_hash: `sha256:${'A'.repeat(64)}` }, { ...ref, commit: 3 }, { ...ref, extra: 1 },
    { ...ref, path: '/etc/甲.md' }, { ...ref, path: '../甲.md' }, { ...ref, path: '設定/../../甲.md' }, { ...ref, path: '設定\\甲.md' }, { ...ref, path: 'C:/甲.md' },
  ];
  for (const b of bad) assert.throws(() => checkSourceRef(b), /sourceRef/, JSON.stringify(b));
  const { locator, ...noLocator } = ref;
  void locator;
  assert.throws(() => checkSourceRef(noLocator), /sourceRef/);
});

// ---- 事實的出處位置（Store 與套用層）----
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { mkOp, baseOps, assertThreeWay } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;
function story() {
  const root = mkTmp('sources-');
  const s = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false });
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  return { s, 甲, root };
}

test('source 等級沒有 sourceRef：Store 丟錯；重播同樣的操作被略過', (t) => {
  const { s, 甲 } = story();
  const base = { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', audience: 'public', author: 't' };
  for (const canon of ['source', 'derived']) {
    assert.throws(() => s.remember('s1', { ...base, canon }), /sourceRef/);
  }
  assert.throws(() => s.remember('s1', { ...base, canon: 'source', sourceRef: { ...ref, quote_hash: 'sha256:x' } }), /sourceRef/);
  const n = s.oplog.readAll().length;
  const f = s.remember('s1', { ...base, canon: 'source', sourceRef: ref }).factId;
  assert.deepEqual(JSON.parse(s.db.prepare('SELECT source_ref_json FROM facts WHERE id = ?').get(f).source_ref_json), ref);
  assert.ok(s.remember('s1', { ...base, objectText: '村裡', canon: 'proposed' }).factId);
  assert.equal(s.oplog.readAll().length, n + 2);
  // supersede、correct 的新事實同樣適用
  assert.throws(() => s.supersede('s1', f, { at: 't5', objectText: '山上', canon: 'source', audience: 'public', author: 't' }), /sourceRef/);
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '村裡', canon: 'derived' }, reason: '改', audience: 'public' }), /sourceRef/);
  assert.ok(s.correct('s1', f, { fact: { objectText: '村裡', canon: 'source', sourceRef: ref }, reason: '改', audience: 'public' }).factId);
  s.close();

  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const fact = (id, extra) => ({ factId: id, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', ...extra });
  const ok = mkOp('remember', { ...fact('f1', { canon: 'source', sourceRef: ref }), validFrom: 't2', validFromGen: seedNode('t2') }, 10, { v: 4 });
  const ops = [
    ok,
    mkOp('remember', { ...fact('f2', { canon: 'source' }), validFrom: 't2', validFromGen: seedNode('t2') }, 11, { v: 4 }),
    mkOp('remember', { ...fact('f3', { canon: 'derived', sourceRef: { ...ref, context_hash: 'x' } }), validFrom: 't2', validFromGen: seedNode('t2') }, 12, { v: 4 }),
    mkOp('supersede', { oldFactId: 'f1', oldFactGen: ok.id, at: 't5', atGen: seedNode('t5'), route: null, fact: fact('f4', { canon: 'derived' }) }, 13, { v: 4 }),
    mkOp('correct', { oldFactId: 'f1', oldFactGen: ok.id, reason: '改', audience: 'public', fact: fact('f5', { canon: 'source' }) }, 14, { v: 4 }),
    mkOp('remember', { ...fact('f6', { canon: 'proposed' }), validFrom: 't2', validFromGen: seedNode('t2') }, 15, { v: 4 }),
  ];
  const d = assertThreeWay([...baseOps(), ...ops]);
  assert.deepEqual(d.facts.map((x) => x.id).sort(), ['f1', 'f6']);
  assert.deepEqual([d.facts.find((x) => x.id === 'f1').valid_to, d.conflicts], [null, []]);
  assert.ok(warns.filter((w) => /sourceRef/.test(w)).length >= 4);
});
