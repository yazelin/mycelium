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

// ---- 待修復紀錄（docSync、doc_state、mark_doc_synced）----
import { assertEveryArrival } from './helpers/threeway.mjs';
import { opVersion } from '../../core/registry.mjs';

test('docSync pending 出現在 listRepairs；markDocSynced 之後消失；三向相同', (t) => {
  const { s, 甲 } = story();
  const base = { subjectId: 甲, predicate: '住在', validFrom: 't2', audience: 'public', author: 't' };
  const a = s.remember('s1', { ...base, objectText: '城裡', canon: 'proposed', docSync: 'pending' }).factId;
  const b = s.remember('s1', { ...base, objectText: '村裡', canon: 'source', sourceRef: ref }).factId;
  const p = s.remember('s1', { ...base, objectText: '谷裡', canon: 'proposed', docSync: 'pending', audience: 'person:p1' }).factId;
  assert.equal(s.oplog.readAll().find((o) => o.data?.factId === a).data.docSync, 'pending');
  assert.equal(opVersion('remember', { docSync: 'pending' }), 4);
  assert.equal(opVersion('mark_doc_synced', { factId: 'x' }), 4);
  assert.deepEqual(s.listRepairs('s1', { audiences: ['public', 'person:p1'] }).map((f) => f.id).sort(), [a, p].sort());
  assert.deepEqual(s.listRepairs('s1', { audiences: ['public'] }).map((f) => f.id), [a]);
  // supersede、correct 的新事實也能帶 docSync
  const c = s.supersede('s1', b, { at: 't5', objectText: '山上', canon: 'proposed', docSync: 'pending', audience: 'public', author: 't' }).factId;
  const d = s.correct('s1', a, { fact: { objectText: '堂裡', canon: 'proposed', docSync: 'pending' }, reason: '改', audience: 'public' }).factId;
  assert.deepEqual(s.listRepairs('s1', { audiences: ['public'] }).map((f) => f.id).sort(), [a, c, d].sort());
  // 給錯的值、社交空間都拒絕
  assert.throws(() => s.remember('s1', { ...base, objectText: '巷裡', docSync: 'done' }), /docSync/);
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  const 乙 = s.upsertEntity('soc', { type: 'person', name: '乙某' }).entityId;
  assert.throws(() => s.remember('soc', { subjectId: 乙, predicate: '住在', objectText: '城裡', audience: 'public', docSync: 'pending' }), /docSync/);
  // markDocSynced：清掉待修復；有給 sourceRef 就更新出處
  const n = s.oplog.readAll().length;
  s.markDocSynced('s1', a);
  const ref2 = makeSourceRef({ path: '設定/角色.md', locator: 'L1', fileText: '甲住在山上。', quote: '甲住在山上。' });
  s.markDocSynced('s1', c, { sourceRef: ref2 });
  assert.equal(s.oplog.readAll().length, n + 2);
  assert.deepEqual(s.listRepairs('s1', { audiences: ['public'] }).map((f) => f.id), [d]);
  assert.deepEqual(JSON.parse(s.db.prepare('SELECT source_ref_json FROM facts WHERE id = ?').get(c).source_ref_json), ref2);
  assert.throws(() => s.markDocSynced('s1', d, { sourceRef: { ...ref2, quote_len: 0 } }), /sourceRef/);
  assert.throws(() => s.markDocSynced('s1', 'f-沒有這條'), /找不到事實/);
  assert.throws(() => s.markDocSynced('soc', a), /找不到事實|小說空間/);
  // findBySource：出處的檔案與引用雜湊相同的生效事實
  assert.deepEqual(s.findBySource('s1', ref.path, ref.quote_hash, { audiences: ['public'] }).map((f) => f.id), [b]);
  assert.deepEqual(s.findBySource('s1', ref2.path, ref2.quote_hash, { audiences: ['public'] }).map((f) => f.id), [c]);
  assert.deepEqual(s.findBySource('s1', ref.path, ref2.quote_hash, { audiences: ['public'] }), []);
  s.close();

  // 重播：版本 4 的 remember 帶 docSync、mark_doc_synced；三向相同
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const fact = (id, extra) => ({ factId: id, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', validFrom: 't2', validFromGen: seedNode('t2'), ...extra });
  const r1 = mkOp('remember', fact('f1', { canon: 'proposed', docSync: 'pending' }), 10, { v: 4 });
  const r2 = mkOp('remember', fact('f2', { canon: 'proposed', docSync: 'pending' }), 11, { v: 4 });
  const bad = mkOp('remember', fact('f3', { canon: 'proposed', docSync: 'yes' }), 12, { v: 4 });
  const m1 = mkOp('mark_doc_synced', { factId: 'f1', factGen: r1.id }, 20, { v: 4 });
  const m2 = mkOp('mark_doc_synced', { factId: 'f2', factGen: 'op-Z-9999' }, 21, { v: 4 }); // 身分對不上：擱置
  const m3 = mkOp('mark_doc_synced', { factId: 'f1', factGen: r1.id, sourceRef: { ...ref, quote_len: 0 } }, 22, { v: 4 }); // 格式錯：略過
  const dd = assertThreeWay([...baseOps(), r1, r2, bad, m1, m2, m3]);
  const row = (id) => dd.facts.find((f) => f.id === id);
  assert.deepEqual([row('f1').doc_state, row('f2').doc_state, row('f3'), row('f1').source_ref_json], [null, 'pending', undefined, null]);
  assert.deepEqual(dd.conflicts.map((x) => [x.id, x.status]), [[m2.id, 'pending']]);
  assert.ok(warns.some((w) => /docSync/.test(w)) && warns.some((w) => /sourceRef/.test(w)));
});

test('mark_doc_synced：兩台各自更新出處，依 hlc 後寫者為準；每種到達順序相同；事實被擱置時連鎖擱置', () => {
  const fact = (id, extra) => ({ factId: id, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', validFrom: 't2', validFromGen: seedNode('t2'), ...extra });
  const r1 = mkOp('remember', fact('f1', { canon: 'proposed', docSync: 'pending' }), 10, { v: 4 });
  const refB = { ...ref, locator: 'L9' };
  const a = mkOp('mark_doc_synced', { factId: 'f1', factGen: r1.id, sourceRef: ref }, 20, { dev: 'A', v: 4 });
  const b = mkOp('mark_doc_synced', { factId: 'f1', factGen: r1.id, sourceRef: refB }, 21, { dev: 'B', v: 4 });
  const { d } = assertEveryArrival([...baseOps(), r1], [a, b]);
  assert.deepEqual(JSON.parse(d.facts.find((f) => f.id === 'f1').source_ref_json), refB);
  // 只清待修復、不給出處的那筆在後：出處留著前一筆的
  const c = mkOp('mark_doc_synced', { factId: 'f1', factGen: r1.id }, 22, { dev: 'C', v: 4 });
  const { d: d2 } = assertEveryArrival([...baseOps(), r1], [a, b, c]);
  assert.deepEqual([d2.facts.find((f) => f.id === 'f1').doc_state, JSON.parse(d2.facts.find((f) => f.id === 'f1').source_ref_json)], [null, refB]);
  // 事實的寫入被擱置（同 id 兩筆不同內容）：引用它的 mark_doc_synced 連鎖擱置
  const r1b = mkOp('remember', fact('f1', { canon: 'proposed', object: { kind: 'text', text: '村裡' } }), 11, { dev: 'B', v: 4 });
  const m = mkOp('mark_doc_synced', { factId: 'f1', factGen: r1b.id }, 30, { v: 4 });
  const d3 = assertThreeWay([...baseOps(), r1, r1b, m]);
  assert.deepEqual(d3.conflicts.map((x) => x.id).sort(), [r1b.id, m.id].sort());
  assert.equal(d3.facts.find((f) => f.id === 'f1').doc_state, 'pending');
});

// ---- checkSources（讀 root 底下的 .md 檔）----
import fs from 'node:fs';
import { checkSources, checkSourcesAsAuthor } from '../../core/sources.mjs';

const write = (root, rel, text) => { const p = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
function sourcedStory() {
  const x = story();
  const docs = path.join(x.root, 'docs');
  write(docs, '設定/人物.md', DOC);
  const R = (text, r, extra = {}) => x.s.remember('s1', { subjectId: x.甲, predicate: '住在', objectText: text, validFrom: 't2', canon: 'source', sourceRef: r, audience: 'public', author: 't', ...extra }).factId;
  const q2 = '乙是甲的鄰居，兩家只隔一道矮牆。';
  const a = R('城裡', ref);
  const b = R('村裡', makeSourceRef({ path: '設定/人物.md', locator: 'L5', fileText: DOC, quote: q2 }));
  return { ...x, docs, a, b, R, q2 };
}

test('checkSources：每條帶出處的生效事實一列，依事實 id 排序；檔案改了照四種類別回報', () => {
  const { s, docs, a, b, R } = sourcedStory();
  const c = R('谷裡', ref, { audience: 'person:p1' });
  const p = s.remember('s1', { subjectId: s.db.prepare('SELECT subject_id FROM facts WHERE id = ?').get(a).subject_id, predicate: '住在', objectText: '巷裡', canon: 'proposed', audience: 'public', author: 't' }).factId;
  const all = checkSourcesAsAuthor(s, 's1', { root: docs });
  assert.deepEqual(all.map((r) => r.factId), [a, b, c].sort());
  assert.ok(!all.some((r) => r.factId === p));
  assert.ok(all.every((r) => r.state === 'match'));
  // 只回看得到的
  assert.deepEqual(checkSources(s, 's1', { root: docs, audiences: ['public'] }).map((r) => r.factId), [a, b].sort());
  const now = () => Object.fromEntries(checkSources(s, 's1', { root: docs, audiences: ['public'] }).map((r) => [r.factId, r]));
  // 改寫第三行：a 是 rewritten，b 還在原處
  write(docs, '設定/人物.md', DOC.replace('每天清晨', '每天傍晚'));
  assert.deepEqual([now()[a], now()[b].state], [{ factId: a, state: 'rewritten', path: '設定/人物.md', line: 3 }, 'match']);
  // 前面多兩行：兩條都 moved 帶新行號
  write(docs, '設定/人物.md', '前言\n\n' + DOC);
  assert.deepEqual([now()[a], now()[b]], [{ factId: a, state: 'moved', path: '設定/人物.md', line: 5 }, { factId: b, state: 'moved', path: '設定/人物.md', line: 7 }]);
  // 第五行搬到別的檔
  write(docs, '設定/人物.md', DOC.replace('乙是甲的鄰居，兩家只隔一道矮牆。', ''));
  write(docs, '設定/鄰居.md', '# 鄰居\n\n乙是甲的鄰居，兩家只隔一道矮牆。\n');
  assert.deepEqual(now()[b], { factId: b, state: 'moved', path: '設定/鄰居.md', line: 3 });
  // 檔案都不見：missing，path 是原本記的檔案
  fs.rmSync(path.join(docs, '設定'), { recursive: true });
  assert.deepEqual(now()[a], { factId: a, state: 'missing', path: '設定/人物.md' });
  assert.ok(Object.values(now()).every((r) => r.state === 'missing'));
  s.close();
});

test('checkSources：略過 .git 與 node_modules 底下的檔、不是 .md 的檔；不讀 root 以外', () => {
  const { s, docs, a } = sourcedStory();
  fs.rmSync(path.join(docs, '設定'), { recursive: true });
  for (const dir of ['.git', 'node_modules', 'sub/node_modules']) write(docs, `${dir}/人物.md`, DOC);
  write(docs, '設定/人物.txt', DOC);
  assert.equal(checkSourcesAsAuthor(s, 's1', { root: docs }).find((r) => r.factId === a).state, 'missing');
  write(docs, '其他/人物.md', DOC);
  assert.deepEqual(checkSourcesAsAuthor(s, 's1', { root: docs }).find((r) => r.factId === a), { factId: a, state: 'moved', path: '其他/人物.md', line: 3 });
  assert.throws(() => checkSourcesAsAuthor(s, 's1', { root: path.join(docs, '沒有這個資料夾') }), /root/);
  s.close();
});

test('待修復與出處檢查只看生效的事實（被擱置的不列）；社交空間的事實不能 markDocSynced；擱置的 mark_doc_synced 衝突帶相關事實', () => {
  const { s, docs, a, b } = sourcedStory();
  const r = s.remember('s1', { subjectId: s.db.prepare('SELECT subject_id FROM facts WHERE id = ?').get(a).subject_id, predicate: '住在', objectText: '巷裡', canon: 'proposed', docSync: 'pending', audience: 'public', author: 't' }).factId;
  s.db.prepare("UPDATE facts SET doc_state = 'pending' WHERE id = ?").run(b);
  s.db.prepare("UPDATE facts SET status = 'held' WHERE id IN (?, ?)").run(b, r);
  assert.deepEqual(s.listRepairs('s1', { audiences: ['public'] }), []);
  assert.deepEqual(checkSourcesAsAuthor(s, 's1', { root: docs }).map((x) => x.factId), [a]);
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  const 乙 = s.upsertEntity('soc', { type: 'person', name: '乙某' }).entityId;
  const g = s.remember('soc', { subjectId: 乙, predicate: '住在', objectText: '城裡', audience: 'public' }).factId;
  assert.throws(() => s.markDocSynced('soc', g), /小說空間/);
  s.close();
  const fact = (id, extra) => ({ factId: id, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', validFrom: 't2', validFromGen: seedNode('t2'), ...extra });
  const r1 = mkOp('remember', fact('f1', { canon: 'proposed' }), 10, { v: 4 });
  const m = mkOp('mark_doc_synced', { factId: 'f1', factGen: 'op-Z-9999' }, 20, { v: 4 });
  const d = assertThreeWay([...baseOps(), r1, m]);
  assert.deepEqual(JSON.parse(d.conflicts.find((x) => x.id === m.id).facts_json), ['f1']);
});
