// Task 9 第二輪：待修復紀錄、出處查詢、出處檢查的可見範圍（審查 C1、I1、I2）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { openStore } from '../../core/store.mjs';
import { runMcp } from '../../core/mcp.mjs';
import { makeSourceRef } from '../../core/sources.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
const DOC = '甲住在城裡。';
const ref = makeSourceRef({ path: 'a.md', locator: 'L1', fileText: DOC, quote: DOC });

// 公開事實引用私下事實、公開事實出自私下紀錄、公開舊事實被更正成私下新事實；各帶待修復與出處。
function leakyStory() {
  const root = mkTmp('srcpriv-');
  const s = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false });
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'a.md'), DOC);
  const R = (extra) => s.remember('s1', { subjectId: 甲, predicate: '住在', validFrom: 't2', author: 't', docSync: 'pending', sourceRef: ref, audience: 'public', ...extra }).factId;
  const secret = R({ objectText: '秘密原文', audience: 'person:secret' });
  const pub = R({ objectText: '公開舊文' });
  const heir = s.correct('s1', pub, { fact: { objectText: '隱藏新文', audience: 'person:secret' }, reason: '改', audience: 'public' });
  const refFact = R({ objectFact: secret });
  const refRef = R({ objectFact: refFact }); // 隔一層：引用「引用私下事實的事實」
  const ep = s.logEpisode('s1', { at: 't2', source: 't', audience: 'person:secret', body: '秘密紀錄', entityIds: [甲] });
  const epId = typeof ep === 'string' ? ep : ep.episodeId;
  const epFact = R({ objectText: '公開引用', sourceEpisode: epId });
  // 只撤回的更正：沒有新事實，更正事件 id 照 listEvents 的規則跟著對象事實
  const wd = R({ objectText: '撤回舊文' });
  const wdEv = s.correct('s1', wd, { reason: '撤回', audience: 'public' });
  return { s, root, docs, secret, pub, heir, refFact, refRef, epId, epFact, wd, wdEv };
}
const idOf = (x) => (typeof x === 'string' ? x : x.eventId ?? x.opId);

async function mcp(s, calls) {
  let out = '';
  await runMcp(s, {
    input: Readable.from(calls.map(([name, args], i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name, arguments: args } }) + '\n')),
    output: new Writable({ write(c, e, cb) { out += c; cb(); } }),
  });
  return out.trim().split('\n').map((l) => JSON.parse(l).result);
}

test('C1：listRepairs 沿用查詢的引用可見範圍——引用看不到的事實整筆不列，看不到的來源紀錄與更正事件清成 null', () => {
  const x = leakyStory();
  const heir = idOf(x.heir);
  const pub = x.s.listRepairs('s1', { audiences: ['public'] });
  const ids = pub.map((f) => f.id);
  assert.ok(!ids.includes(x.secret));
  assert.ok(!ids.includes(x.refFact), '引用看不到的事實：整筆不列');
  assert.ok(!ids.includes(x.refRef), '隔一層引用看不到的事實：逐層核對，整筆不列');
  const p = pub.find((f) => f.id === x.pub);
  assert.ok(p, '被更正的舊事實文件還沒改，照樣列');
  assert.equal(p.corrected_by, null, '更正成看不到的新事實：更正事件 id 不帶');
  assert.equal(pub.find((f) => f.id === x.epFact).source_episode, null);
  assert.equal(pub.find((f) => f.id === x.wd).corrected_by, idOf(x.wdEv), '只撤回的更正事件跟著對象事實');
  const text = JSON.stringify(pub);
  for (const hidden of [x.secret, heir, x.epId, x.refFact]) assert.ok(!text.includes(hidden), `不帶看不到的 id ${hidden}`);
  // 看得到全部時照實列出
  const all = x.s.listRepairs('s1', { audiences: ['public', 'person:secret'] });
  assert.equal(all.find((f) => f.id === x.pub).corrected_by, heir);
  assert.equal(all.find((f) => f.id === x.refFact).object_fact, x.secret);
  assert.equal(all.find((f) => f.id === x.refRef).object_fact, x.refFact);
  assert.equal(all.find((f) => f.id === x.epFact).source_episode, x.epId);
  x.s.close();
});

test('C1：findBySource 帶 audiences，輸出照同一套規則；不給 audiences 丟錯', () => {
  const x = leakyStory();
  const pub = x.s.findBySource('s1', ref.path, ref.quote_hash, { audiences: ['public'] });
  const ids = pub.map((f) => f.id);
  assert.ok(!ids.includes(x.secret) && !ids.includes(x.refFact) && !ids.includes(x.refRef));
  assert.ok(ids.includes(x.pub) && ids.includes(x.epFact));
  const text = JSON.stringify(pub);
  for (const hidden of [x.secret, idOf(x.heir), x.epId]) assert.ok(!text.includes(hidden));
  assert.ok(!pub.some((f) => f.object_text === '秘密原文'));
  assert.ok(x.s.findBySource('s1', ref.path, ref.quote_hash, { audiences: ['public', 'person:secret'] }).some((f) => f.id === x.secret));
  assert.throws(() => x.s.findBySource('s1', ref.path, ref.quote_hash), /可見範圍|audiences/);
  assert.throws(() => x.s.listRepairs('s1'), /可見範圍|audiences/);
  x.s.close();
});

test('C1：MCP list_repairs 公開範圍不帶看不到的事實、更正事件、來源紀錄 id', async () => {
  const x = leakyStory();
  const [r] = await mcp(x.s, [['list_repairs', { space: 's1', audiences: ['public'] }]]);
  assert.ok(!r.isError);
  const text = r.content[0].text;
  for (const hidden of [x.secret, idOf(x.heir), x.epId, x.refFact, x.refRef]) assert.ok(!text.includes(hidden), `MCP 不帶 ${hidden}`);
  x.s.close();
});

// ---- I1：三個讀取介面預設拒絕；作者本機全量檢查走獨立入口 ----
import { checkSources, checkSourcesAsAuthor } from '../../core/sources.mjs';

test('I1：checkSources 不給 audiences 丟錯；作者入口 checkSourcesAsAuthor 才回全部', () => {
  const x = leakyStory();
  assert.throws(() => checkSources(x.s, 's1', { root: x.docs }), /可見範圍|audiences/);
  const pub = checkSources(x.s, 's1', { root: x.docs, audiences: ['public'] }).map((r) => r.factId);
  assert.ok(!pub.includes(x.secret) && !pub.includes(x.refFact) && !pub.includes(x.refRef));
  assert.ok(pub.includes(x.pub) && pub.includes(x.epFact));
  const author = checkSourcesAsAuthor(x.s, 's1', { root: x.docs }).map((r) => r.factId);
  assert.ok(author.includes(x.secret) && author.includes(x.refFact));
  x.s.close();
});

// ---- I2：audiences 要是非空字串陣列、每個標籤合法，以集合完全相等比對；MCP 驗型別 ----
test('I2：三個介面拒絕字串、空陣列、不合法的標籤；標籤以完全相等比對', () => {
  const x = leakyStory();
  const calls = {
    listRepairs: (audiences) => x.s.listRepairs('s1', { audiences }),
    findBySource: (audiences) => x.s.findBySource('s1', ref.path, ref.quote_hash, { audiences }),
    checkSources: (audiences) => checkSources(x.s, 's1', { root: x.docs, audiences }),
  };
  for (const [name, call] of Object.entries(calls)) {
    for (const bad of ['person:secretpublic', 'public', [], [1], [null], ['公開'], ['person:'], { 0: 'public', length: 1 }]) {
      assert.throws(() => call(bad), /可見範圍|audiences/, `${name} 要拒絕 ${JSON.stringify(bad)}`);
    }
    // 合法但不相等的標籤：看不到 person:secret 的事實
    const out = JSON.stringify(call(['person:secretpublic', 'person:secre']));
    assert.ok(!out.includes(x.secret), `${name} 以完全相等比對`);
  }
  x.s.close();
});

test('I2：MCP check_sources、list_repairs 的 audiences 給字串回錯誤、不帶私下事實 id', async () => {
  const x = leakyStory();
  const replies = await mcp(x.s, [
    ['check_sources', { space: 's1', root: x.docs, audiences: 'person:secretpublic' }],
    ['list_repairs', { space: 's1', audiences: 'person:secretpublic' }],
    ['check_sources', { space: 's1', root: x.docs, audiences: ['public', 3] }],
    ['check_sources', { space: 's1', root: 7, audiences: ['public'] }],
  ]);
  for (const r of replies) {
    assert.equal(r.isError, true, r.content[0].text);
    assert.ok(!r.content[0].text.includes(x.secret));
  }
  // MCP 自己那一層照 schema 擋（不靠 Store 的檢查）
  assert.match(replies[0].content[0].text, /參數 audiences 要是字串陣列/);
  assert.match(replies[1].content[0].text, /參數 audiences 要是字串陣列/);
  assert.match(replies[2].content[0].text, /參數 audiences 要是字串陣列/);
  assert.match(replies[3].content[0].text, /參數 root 要是字串/);
  // 省略 audiences：MCP 自己那一層先擋（必填），不等 Store
  const omitted = await mcp(x.s, [['check_sources', { space: 's1', root: x.docs }], ['list_repairs', { space: 's1' }]]);
  for (const r of omitted) assert.match(r.content[0].text, /缺少必填參數：audiences/);
  x.s.close();
});

// ---- I3：check_sources 走 Store 受保護的入口（庫比程式新、遇過看不懂的操作都要停）----
import { NewerDbError } from '../../core/sqlite.mjs';
import { UnsupportedOpError } from '../../core/apply.mjs';

async function stopsEverywhere(x, isErr) {
  assert.throws(() => checkSources(x.s, 's1', { root: x.docs, audiences: ['public'] }), isErr);
  assert.throws(() => checkSourcesAsAuthor(x.s, 's1', { root: x.docs }), isErr);
  const replies = await mcp(x.s, [['list_repairs', { space: 's1', audiences: ['public'] }], ['check_sources', { space: 's1', root: x.docs, audiences: ['public'] }]]);
  for (const r of replies) assert.equal(r.isError, true, r.content[0].text);
  assert.equal(replies[1].content[0].text, replies[0].content[0].text, 'check_sources 跟 list_repairs 回同一個停用錯誤');
}

test('I3：庫被較新版升級後 checkSources、checkSourcesAsAuthor、MCP check_sources 都拒絕（source-newerdb）', async () => {
  const x = leakyStory();
  assert.ok(checkSources(x.s, 's1', { root: x.docs, audiences: ['public'] }).length > 0);
  x.s.db.exec('PRAGMA user_version = 999');
  await stopsEverywhere(x, NewerDbError);
  x.s.close();
});

test('I3：遇過看不懂的操作（黏著停用）後 checkSources、checkSourcesAsAuthor、MCP check_sources 都拒絕（source-guard）', async () => {
  const x = leakyStory();
  x.s.markUnsupported(new UnsupportedOpError({ id: 'future-op', type: 'remember', v: 5 }, 'future format'));
  await stopsEverywhere(x, UnsupportedOpError);
  x.s.close();
});

// ---- M1：出處路徑的 . 片段（path-alias）----
import { checkSourceRef, locate } from '../../core/sources.mjs';

test('M1：makeSourceRef 去掉路徑裡的 . 片段，沒動的檔判 match；直接給含 . 片段的 sourceRef 拒絕', () => {
  const r = makeSourceRef({ path: './a.md', locator: 'L1', fileText: '原文', quote: '原文' });
  assert.equal(r.path, 'a.md');
  assert.deepEqual(locate(r, (p) => (p === 'a.md' ? '原文' : null), () => ['a.md']), { state: 'match', path: 'a.md', line: 1 });
  assert.equal(makeSourceRef({ path: '設定/./人物/./a.md', locator: 'L1', fileText: '原文', quote: '原文' }).path, '設定/人物/a.md');
  for (const p of ['./a.md', '設定/./a.md', 'a.md/.', '.']) {
    assert.throws(() => checkSourceRef({ ...r, path: p }), /\. 片段/, p);
  }
  assert.throws(() => makeSourceRef({ path: './', locator: 'L1', fileText: '原文', quote: '原文' }), /path/);
  const x = leakyStory();
  const 甲 = x.s.db.prepare('SELECT subject_id FROM facts WHERE id = ?').get(x.pub).subject_id;
  assert.throws(() => x.s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: { ...r, path: './a.md' }, audience: 'public' }), /\. 片段/);
  x.s.close();
});
