// Task 12：import_story 整批匯入（設計第七節）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openStore } from '../../core/store.mjs';
import { rebuild } from '../../core/sync.mjs';
import { importStory, parseStory } from '../../core/import.mjs';
import { makeSourceRef } from '../../core/sources.mjs';
import { TOOLS } from '../../core/mcp.mjs';
import { dumpDb } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const L = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n');
const FIXTURE = fs.readFileSync(path.resolve('tests/core/fixtures/story-demo.jsonl'), 'utf8');
const DOC = '# 人物\n甲住在城裡，是個鐵匠，每天早上替丙磨刀。\n乙住在山上，養了一隻白狗。\n';
const ref = (quote) => makeSourceRef({ path: '設定/人物.md', locator: 'L2', fileText: DOC, quote });

function emptyStory() {
  const root = mkTmp('import-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '甲乙丙丁', kind: 'story', timeAxis: 'chapter' });
  return { s, cfg, root };
}
const batches = (s) => s.oplog.readAll().filter((o) => o.type === 'batch');
const msgOf = (fn) => { try { fn(); } catch (e) { return e.message; } return null; };
const rem = (factId, subjectId, predicate, objectText, extra = {}) => ({ type: 'remember',
  data: { factId, subjectId, predicate, objectText, validFrom: 't1', audience: 'public', author: '匯入', ...extra } });
// 時間點、人物先用 Store 建好（重複匯入的測試用：檔案只放 remember）
function seeded() {
  const t = emptyStory();
  t.s.setChapters('s1', ['t0', 't1', 't2']);
  t.甲 = t.s.upsertEntity('s1', { type: 'person', name: '甲' }).entityId;
  t.乙 = t.s.upsertEntity('s1', { type: 'person', name: '乙' }).entityId;
  return t;
}

test('區域代號：先定義後引用；引用未定義的代號回報行號，整批不寫', () => {
  const { s } = emptyStory();
  const bad = L({ type: 'remember', data: { factId: '@f1', subjectId: '@甲', predicate: '住在', objectText: '城裡', audience: 'public' } },
    { type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲' } });
  assert.throws(() => importStory(s, 's1', bad), /第 1 行：.*@甲.*尚未定義/);
  assert.equal(s.oplog.readAll().filter((o) => o.type === 'batch').length, 0);
  // 同一行裡先引用自己定義的代號也不行（要在前面的行定義）
  assert.match(msgOf(() => importStory(s, 's1', L({ type: 'remember', data: { factId: '@f1', subjectId: '@f1', predicate: 'p', objectText: 'x', audience: 'public' } }))),
    /第 1 行：.*@f1.*尚未定義/);
  s.close();
});

test('解析錯誤逐行列出：JSON 壞掉、類型不在清單、代號重複定義、未知欄位；一行都不寫', () => {
  const { s } = emptyStory();
  const text = [
    '# 註解',
    JSON.stringify({ type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲' } }),
    '{壞掉',
    JSON.stringify({ type: 'decide', data: { factId: 'x' } }),
    JSON.stringify({ type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲二' } }),
    JSON.stringify({ type: 'create_entity', data: { entityId: '@乙', type: 'person', name: '乙' }, extra: 1 }),
    JSON.stringify({ type: 'create_entity', data: { entityId: '@丙', type: 'person', name: '丙' }, authorDecided: true }),
    JSON.stringify({ type: 'remember', data: { factId: '@f', subjectId: '@甲', subjectGen: 'g', predicate: 'p', objectText: 'x', audience: 'public' } }),
  ].join('\n');
  const { errors } = parseStory(text);
  assert.deepEqual(errors.map((e) => e.line), [3, 4, 5, 6, 7, 8]);
  const m = msgOf(() => importStory(s, 's1', text));
  assert.match(m, /第 3 行：JSON 解析失敗/);
  assert.match(m, /第 4 行：.*decide.*不能匯入/);
  assert.match(m, /第 5 行：代號 @甲 重複定義（第 2 行已定義）/);
  assert.match(m, /第 6 行：不認得的欄位 extra/);
  assert.match(m, /第 7 行：authorDecided 只能標在會建立事實的行/);
  assert.match(m, /第 8 行：建立身分欄位 subjectGen 由匯入器自動補/);
  assert.equal(m.split('\n').length, 6);
  assert.equal(batches(s).length, 0);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM entities').get().n, 0);
  s.close();
});

test('匯入示範故事：一筆批次；重開、重建結果相同；recall 查得到', () => {
  const { s, cfg } = emptyStory();
  const before = s.oplog.readAll().length;
  const r = importStory(s, 's1', FIXTURE, { label: '示範' });
  const dataLines = FIXTURE.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#')).length;
  assert.equal(r.written, dataLines);
  assert.equal(r.skipped, 0);
  assert.equal(s.oplog.readAll().length, before + 1);
  assert.equal(batches(s).length, 1);
  assert.equal(batches(s)[0].id, r.batchId);
  assert.equal(batches(s)[0].data.label, '示範');
  // 時間點、作品與兩章（檔案裡有作品，不另補）
  assert.deepEqual(s.listTimePoints('s1').map((p) => p.id), ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']);
  assert.equal(s.listTimePoints('s1').at(-1).label, '終');
  assert.deepEqual(s.listUnits('s1').map((u) => [u.kind, u.title]), [['work', '甲乙丙丁'], ['chapter', '第一章 城裡'], ['chapter', '第二章 山上']]);
  assert.equal(s.listUnits('s1')[2].status, '草稿');
  // 等級：沒給的是 proposed；supersede、correct 都生效
  const fact = (pred, obj) => s.db.prepare('SELECT * FROM facts WHERE predicate = ? AND object_text IS ?').get(pred, obj);
  assert.equal(fact('住在', '城裡').canon, 'source');
  assert.equal(fact('住在', '城裡').valid_to, 't6');
  assert.equal(fact('年紀', '十九').canon, 'proposed');
  assert.ok(fact('年紀', '二十').corrected_by);
  assert.equal(fact('喜歡', '茶').valid_to, 't8');
  assert.equal(fact('收到', '@甲的信').canon, 'proposed');
  const r1 = s.recall('s1', { names: ['阿甲'], audiences: ['public'] }) // 名稱至少兩個字，用檔案裡的別名查;
  assert.ok(r1.facts.some((f) => f.predicate === '住在'), JSON.stringify(r1.facts));
  const snap = dumpDb(s.db);
  s.close();
  const s2 = openStore(cfg);
  assert.deepEqual(dumpDb(s2.db), snap);
  rebuild(s2);
  assert.deepEqual(dumpDb(s2.db), snap);
  s2.close();
});

test('canon: decided 被拒；authorDecided 的事實仍是 proposed 或 source，列在 pendingDecide', () => {
  const { s } = emptyStory();
  const ent = { type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲' } };
  const tp = { type: 'insert_time_point', data: { id: 't1', label: 't1', after: null } };
  const m = msgOf(() => importStory(s, 's1', L(tp, ent, rem('@f1', '@甲', '住在', '城裡', { canon: 'decided' }))));
  assert.equal(m, '第 3 行：匯入不能直接定案，請標 authorDecided');
  // 取代、更正的新事實也一樣
  const sup = { type: 'supersede', data: { oldFactId: '@f1', at: 't1', fact: { factId: '@f2', subjectId: '@甲', predicate: '住在', objectText: '山上', audience: 'public', canon: 'decided' } } };
  assert.match(msgOf(() => importStory(s, 's1', L(tp, ent, rem('@f1', '@甲', '住在', '城裡'), sup))), /^第 4 行：匯入不能直接定案，請標 authorDecided$/);
  assert.equal(batches(s).length, 0);
  // 示範故事：「甲 職業 鐵匠」標了 authorDecided，寫成 source、列在待定案
  const r = importStory(s, 's1', FIXTURE);
  assert.equal(r.pendingDecide.length, 1);
  const f = s.db.prepare('SELECT * FROM facts WHERE id = ?').get(r.pendingDecide[0]);
  assert.equal(f.predicate, '職業');
  assert.equal(f.canon, 'source');
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM facts WHERE canon = 'decided'").get().n, 0);
  // 沒給等級的標 authorDecided：proposed
  const r2 = importStory(s, 's1', L({ ...rem('@g1', s.db.prepare("SELECT id FROM entities WHERE name = '甲'").get().id, '喜歡', '酒'), authorDecided: true }));
  assert.equal(s.db.prepare('SELECT canon FROM facts WHERE id = ?').get(r2.pendingDecide[0]).canon, 'proposed');
  s.close();
});

test('每條事實都帶 sourceRef 的檔案匯入兩次：第二次 written 0、skipped 等於事實數、batchId 為 null、沒有第二筆批次', () => {
  // 檔案另含時間點與實體時，第二次會因時間點同名、實體重複而不同；這個測試的檔案只放 remember，時間點與實體先用 Store 建好
  const { s, 甲, 乙 } = seeded();
  const file = L({ ...rem('@f1', 甲, '住在', '城裡', { canon: 'source', sourceRef: ref('甲住在城裡') }), authorDecided: true },
    rem('@f2', 乙, '住在', '山上', { canon: 'source', sourceRef: ref('乙住在山上') }));
  const a = importStory(s, 's1', file);
  assert.equal(a.written, 2);
  assert.equal(a.skipped, 0);
  assert.equal(batches(s).length, 1);
  const b = importStory(s, 's1', file);
  assert.deepEqual(b, { batchId: null, written: 0, skipped: 2, pendingDecide: a.pendingDecide });
  assert.equal(batches(s).length, 1);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM facts WHERE predicate = '住在'").get().n, 2);
  // 內容改了（客體不同）的那條照寫，相同的略過
  const c = importStory(s, 's1', L(rem('@f1', 甲, '住在', '城外', { canon: 'source', sourceRef: ref('甲住在城裡') }),
    rem('@f2', 乙, '住在', '山上', { canon: 'source', sourceRef: ref('乙住在山上') })));
  assert.equal(c.written, 1);
  assert.equal(c.skipped, 1);
  // 略過的那行，後面引用它的代號對應到既有的事實
  const d = importStory(s, 's1', L(rem('@f2', 乙, '住在', '山上', { canon: 'source', sourceRef: ref('乙住在山上') }),
    { type: 'remember', data: { factId: '@f3', subjectId: 甲, predicate: '知道', object: { kind: 'fact', id: '@f2' }, validFrom: 't2', audience: 'public', author: '匯入' } }));
  assert.equal(d.skipped, 1);
  const known = s.db.prepare("SELECT object_ref FROM facts WHERE predicate = '知道'").get().object_ref;
  assert.equal(known, s.db.prepare("SELECT id FROM facts WHERE object_text = '山上'").get().id);
  s.close();
});

test('重複判斷只比同一個可見範圍：既有的私下事實不會讓公開的那行被略過', () => {
  const { s, 甲 } = seeded();
  importStory(s, 's1', L(rem('@p', 甲, '住在', '城裡', { audience: 'person:乙', sourceRef: ref('甲住在城裡'), canon: 'source' })));
  const r = importStory(s, 's1', L(rem('@q', 甲, '住在', '城裡', { sourceRef: ref('甲住在城裡'), canon: 'source' })));
  assert.equal(r.written, 1);
  assert.equal(r.skipped, 0);
  s.close();
});

test('文字欄位裡的 @ 不當代號', () => {
  const { s } = emptyStory();
  const r = importStory(s, 's1', L(
    { type: 'insert_time_point', data: { id: 't1', label: '@第一天', after: null } },
    { type: 'create_entity', data: { entityId: '@丁', type: 'person', name: '@丁', summary: '@某處的人' } },
    rem('@f1', '@丁', '收到', '@甲的信'),
    { type: 'remember', data: { factId: '@f2', subjectId: '@丁', predicate: '@寫下', object: { kind: 'text', text: '@乙' }, validFrom: 't1', audience: 'public', author: '匯入' } },
  ));
  assert.equal(r.written, 4);
  assert.equal(s.db.prepare("SELECT name FROM entities WHERE summary = '@某處的人'").get().name, '@丁');
  assert.equal(s.db.prepare("SELECT object_text FROM facts WHERE predicate = '收到'").get().object_text, '@甲的信');
  assert.equal(s.db.prepare("SELECT object_text FROM facts WHERE predicate = '@寫下'").get().object_text, '@乙');
  assert.equal(s.listTimePoints('s1')[0].label, '@第一天');
  s.close();
});

test('沒有 work 單位時自動補一個；社交空間不補', () => {
  const { s } = emptyStory();
  const ent = (n) => L({ type: 'create_entity', data: { entityId: '@x', type: 'person', name: n } });
  const r = importStory(s, 's1', ent('甲'));
  assert.equal(r.written, 1);
  assert.deepEqual(s.listUnits('s1').map((u) => [u.kind, u.title]), [['work', '甲乙丙丁']]);
  // 已有作品：不再補
  importStory(s, 's1', ent('乙'));
  assert.equal(s.listUnits('s1').length, 1);
  // 檔案裡有作品：不補（只有檔案那一部）
  s.createSpace({ id: 's2', name: '另一部', kind: 'story', timeAxis: 'chapter' });
  importStory(s, 's2', L({ type: 'create_unit', data: { unitId: '@w', kind: 'work', title: '乙的故事' } }));
  assert.deepEqual(s.listUnits('s2').map((u) => u.title), ['乙的故事']);
  // 社交空間
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  const r2 = importStory(s, 'soc', L({ type: 'create_entity', data: { entityId: '@丙', type: 'person', name: '丙' } },
    { type: 'remember', data: { factId: '@f', subjectId: '@丙', predicate: '住在', objectText: '城裡', validFrom: '2026-01-01', audience: 'public' } }));
  assert.equal(r2.written, 2);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM units WHERE space = 'soc'").get().n, 0);
  // 社交空間的事實沒有等級
  assert.equal(s.db.prepare("SELECT canon FROM facts WHERE space = 'soc'").get().canon, null);
  s.close();
});

test('emitBatch 的「第 i 筆」換算回原檔行號（含空行與註解行）', () => {
  const { s } = emptyStory();
  const text = ['# 開頭的註解', '', JSON.stringify({ type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲' } }),
    '   ', '# 中間的註解',
    JSON.stringify({ type: 'add_alias', data: { aliasId: '@a', entityId: '@甲', alias: '甲' } }), // 別名至少兩個字（emitBatch 試跑時擋下）
  ].join('\n');
  const m = msgOf(() => importStory(s, 's1', text));
  assert.match(m, /^第 6 行：/);
  assert.doesNotMatch(m, /筆/);
  assert.equal(batches(s).length, 0);
  // 套用層擋下的錯誤：訊息裡自動產生的 id 換回代號（作者入口；MCP 在前面就因為不是本檔新建的事實擋下）
  const m2 = msgOf(() => importStory(s, 's1', L({ type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲' } },
    { type: 'supersede', data: { oldFactId: '@甲', at: 't1', fact: { factId: '@f', subjectId: '@甲', predicate: 'p', objectText: 'x', audience: 'public' } } }), { author: true }));
  assert.match(m2, /^第 2 行：/);
  assert.match(m2, /@甲/);
  s.close();
});

test('預設（MCP）只能取代、更正、失效同一份檔案裡新建的事實；作者入口才能改既有事實；錯誤不帶 id', () => {
  const { s, 甲 } = seeded();
  const { factId } = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'person:乙', author: '甲' });
  for (const line of [
    { type: 'invalidate', data: { factId, at: 't2' } },
    { type: 'supersede', data: { oldFactId: factId, at: 't2', fact: { subjectId: 甲, predicate: '住在', objectText: '山上', audience: 'public' } } },
    { type: 'correct', data: { oldFactId: factId, reason: '寫錯', audience: 'public' } },
    rem('@n', 甲, '住在', '海邊', { validFrom: 't2', supersedes: [factId] }),
  ]) {
    const m = msgOf(() => importStory(s, 's1', L(line)));
    assert.match(m, /^第 1 行：從 MCP 匯入只能/, JSON.stringify(line));
    assert.ok(!m.includes(factId), m);
  }
  assert.equal(batches(s).length, 0);
  // 同一份檔案裡新建的：可以
  const r = importStory(s, 's1', L(rem('@a', 甲, '喜歡', '茶', { validFrom: 't0' }), { type: 'invalidate', data: { factId: '@a', at: 't2' } }));
  assert.equal(r.written, 2);
  // 作者入口（命令列）：可以改既有事實
  const r2 = importStory(s, 's1', L({ type: 'invalidate', data: { factId, at: 't2' } }), { author: true });
  assert.equal(r2.written, 1);
  assert.equal(s.db.prepare('SELECT valid_to FROM facts WHERE id = ?').get(factId).valid_to, 't2');
  s.close();
});

test('MCP import_story：寫入並回傳筆數；錯誤逐行列出', () => {
  const { s } = emptyStory();
  const tool = TOOLS.find((t) => t.name === 'import_story');
  assert.deepEqual(tool.inputSchema.required, ['space', 'text']);
  const r = tool.run(s, { space: 's1', text: FIXTURE, label: '從對話匯入' });
  assert.equal(r.skipped, 0);
  assert.equal(r.pendingDecide.length, 1);
  assert.equal(batches(s)[0].data.label, '從對話匯入');
  assert.throws(() => tool.run(s, { space: 's1', text: '{壞掉' }), /第 1 行：JSON 解析失敗/);
  s.close();
});

test('CLI import：成功訊息與失敗時的結束碼', () => {
  const root = mkTmp('import-cli-');
  const env = { ...process.env, MYCELIUM_DB: path.join(root, 'c.db'), MYCELIUM_OPS: path.join(root, 'ops'),
    GIT_AUTHOR_NAME: '測試', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: '測試', GIT_COMMITTER_EMAIL: 't@example.com' };
  const run = (...args) => spawnSync(process.execPath, [path.resolve('bin/mycelium.mjs'), ...args], { env, encoding: 'utf8' });
  assert.equal(run('init', '--space', 's1', '--name', '甲乙丙丁', '--kind', 'story', '--axis', 'chapter').status, 0);
  const ok = run('import', '--space', 's1', '--file', path.resolve('tests/core/fixtures/story-demo.jsonl'));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^已匯入 35 筆，略過 0 筆，待定案 1 筆\n/);
  assert.match(ok.stdout, /待定案：\S+/);
  const bad = path.join(root, 'bad.jsonl');
  fs.writeFileSync(bad, '# 壞檔\n{壞掉\n' + JSON.stringify({ type: 'decide', data: {} }) + '\n');
  const ng = run('import', '--space', 's1', '--file', bad);
  assert.equal(ng.status, 1);
  assert.match(ng.stderr, /第 2 行：JSON 解析失敗/);
  assert.match(ng.stderr, /第 3 行：/);
  assert.equal(ng.stdout, '');
  // 缺參數
  assert.equal(run('import', '--space', 's1').status, 1);
});

// ---- 第二輪（審查 rev12）----
// 兩部作品：甲的故事（work-甲）、乙的故事（work-乙）
function twoWorks(kind = 'story') {
  const t = seeded();
  t.s.createUnit('s1', { id: 'work-甲', kind: 'work', title: '甲的故事' });
  t.s.createUnit('s1', { id: 'work-乙', kind: 'work', title: '乙的故事' });
  return t;
}
const tool = () => TOOLS.find((x) => x.name === 'import_story');

test('第二輪 I1：remember.supersedes 沒給作品時沿用舊事實的作品（跟單筆寫入相同），不會出現在別部作品', () => {
  const { s, 甲 } = twoWorks();
  importStory(s, 's1', L(rem('@舊', 甲, '住在', '城裡', { validFrom: 't0', work: 'work-甲' }),
    rem('@新', 甲, '住在', '山上', { validFrom: 't1', supersedes: ['@舊'] })));
  assert.equal(s.db.prepare("SELECT work FROM facts WHERE object_text = '山上'").get().work, 'work-甲');
  const other = s.getEntity('s1', 甲, { audiences: ['public'], work: 'work-乙' }).activeFacts.map((f) => f.object_text);
  assert.ok(!other.includes('山上'), JSON.stringify(other));
  // 明寫不同的作品：照單筆寫入拒絕，整批不寫
  const n = batches(s).length;
  const m = msgOf(() => importStory(s, 's1', L(rem('@舊', 甲, '住在', '海邊', { validFrom: 't0', work: 'work-甲' }),
    rem('@新', 甲, '住在', '河邊', { validFrom: 't1', supersedes: ['@舊'], work: 'work-乙' }))));
  assert.match(m, /^第 2 行：取代的新事實的作品（work-乙）要等於舊事實的作品（work-甲）/);
  assert.match(m, /請先在續作範圍更正/); // 跟單筆寫入同一句（含指引）
  assert.equal(batches(s).length, n);
  s.close();
});

test('第二輪 I2：sourceEpisode 要在這個空間（含同批前面建立的紀錄）；別的空間或不存在就整批拒絕', () => {
  const root = mkTmp('import-');
  const s = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false });
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  s.createSpace({ id: 'other', name: '乙丙丁', kind: 'social', timeAxis: 'date' });
  const 甲 = s.upsertEntity('soc', { type: 'person', name: '甲' }).entityId;
  const ep = s.logEpisode('other', { at: '2026-12-01', source: '甲', audience: 'person:乙', body: '乙的私下紀錄' });
  const line = (sourceEpisode) => ({ type: 'remember', data: { factId: '@f', subjectId: 甲, predicate: '住在', objectText: '城裡', audience: 'public', validFrom: '2026-12-01', sourceEpisode } });
  for (const bad of [ep, 'no-such-episode']) {
    assert.equal(msgOf(() => importStory(s, 'soc', L(line(bad)))), `第 1 行：找不到來源紀錄，或它不在這個空間：${bad}`);
  }
  assert.equal(batches(s).length, 0);
  // 同批前面建立的紀錄：可以
  const r = importStory(s, 'soc', L({ type: 'log_episode', data: { episodeId: '@p', at: '2026-12-01', source: '甲', audience: 'public', body: '甲說住在城裡' } }, line('@p')));
  assert.equal(r.written, 2);
  // 小說空間：取代、更正的新事實也一樣
  const t = seeded();
  const sup = { type: 'supersede', data: { oldFactId: '@a', at: 't2', fact: { factId: '@b', subjectId: t.甲, predicate: '住在', objectText: '山上', audience: 'public', sourceEpisode: ep } } };
  assert.match(msgOf(() => importStory(t.s, 's1', L(rem('@a', t.甲, '住在', '城裡'), sup))), /^第 2 行：找不到來源紀錄，或它不在這個空間/);
  s.close(); t.s.close();
});

test('第二輪 M1：別種紀錄用了既有事實的 id，不算本檔新建的事實；錯誤不帶看不到的作品 id', () => {
  const { s, 甲 } = twoWorks();
  const hidden = s.createUnit('s1', { kind: 'work', title: '丙的故事' });
  const { factId } = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '甲的私下住處', validFrom: 't0', audience: 'person:乙', author: '甲', work: hidden });
  const ent = { type: 'create_entity', data: { entityId: factId, type: 'person', name: '丁' } };
  for (const second of [{ type: 'invalidate', data: { factId, at: 't2' } }, { type: 'correct', data: { oldFactId: factId, work: 'work-甲', reason: '甲的更正', audience: 'public' } }]) {
    const m = msgOf(() => tool().run(s, { space: 's1', text: L(ent, second) }));
    assert.match(m, /^第 2 行：從 MCP 匯入只能/);
    assert.ok(!m.includes(hidden) && !m.includes(factId), m);
  }
  assert.equal(s.db.prepare('SELECT valid_to FROM facts WHERE id = ?').get(factId).valid_to, null);
  // 作者入口：範圍不相容的更正用固定文字，不帶舊事實的作品
  const m = msgOf(() => importStory(s, 's1', L({ type: 'correct', data: { oldFactId: factId, work: 'work-甲', reason: '甲的更正', audience: 'person:乙' } }), { author: true }));
  assert.equal(m, '第 1 行：更正的範圍（作品 work-甲）要是舊事實的作品或以它為本的作品：不然新事實會出現在舊事實本來看不到的作品');
  s.close();
});

test('第二輪 M2：重複略過、代號對到既有事實之後，再查一次能不能改它', () => {
  const { s, 甲 } = seeded();
  const r0 = importStory(s, 's1', L(rem('@甲住', 甲, '住在', '城裡', { validFrom: 't0', sourceRef: ref('甲住在城裡'), canon: 'source' })));
  const existing = s.db.prepare('SELECT id FROM facts').get().id;
  const text = L(rem('@甲住', 甲, '住在', '城裡', { validFrom: 't0', sourceRef: ref('甲住在城裡'), canon: 'source' }), { type: 'invalidate', data: { factId: '@甲住', at: 't2' } });
  const m = msgOf(() => tool().run(s, { space: 's1', text }));
  assert.match(m, /^第 2 行：從 MCP 匯入只能/);
  assert.ok(!m.includes(existing), m);
  assert.equal(s.db.prepare('SELECT valid_to FROM facts WHERE id = ?').get(existing).valid_to, null);
  assert.equal(batches(s).length, 1, JSON.stringify(r0));
  // 作者入口：可以
  assert.equal(importStory(s, 's1', text, { author: true }).written, 1);
  assert.equal(s.db.prepare('SELECT valid_to FROM facts WHERE id = ?').get(existing).valid_to, 't2');
  s.close();
});

test('第二輪 M3：correct 的新事實沿用舊事實的主詞、謂詞、客體、可見範圍（跟單筆寫入相同），變寬照樣拒絕', () => {
  const { s, 甲 } = seeded();
  const pub = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'public', author: '甲' }).factId;
  const r = importStory(s, 's1', L({ type: 'correct', data: { oldFactId: pub, reason: '甲的更正', audience: 'public', fact: { factId: '@新', objectText: '山上' } } }), { author: true });
  assert.equal(r.written, 1);
  const nf = s.db.prepare("SELECT * FROM facts WHERE object_text = '山上'").get();
  assert.deepEqual([nf.subject_id, nf.predicate, nf.audience], [甲, '住在', 'public']);
  // 私下的舊事實：沒給 audience 就沿用私下（不補 public）
  const priv = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '茶', validFrom: 't0', audience: 'person:乙', author: '甲' }).factId;
  importStory(s, 's1', L({ type: 'correct', data: { oldFactId: priv, reason: '甲的更正', audience: 'person:乙', fact: { factId: '@新', objectText: '酒' } } }), { author: true });
  assert.equal(s.db.prepare("SELECT audience FROM facts WHERE object_text = '酒'").get().audience, 'person:乙');
  // 沿用了主詞、謂詞，卻寫成公開：拒絕（跟 Store 同一句）
  const priv2 = s.remember('s1', { subjectId: 甲, predicate: '討厭', objectText: '雨', validFrom: 't0', audience: 'person:乙', author: '甲' }).factId;
  const n = batches(s).length;
  const m = msgOf(() => importStory(s, 's1', L({ type: 'correct', data: { oldFactId: priv2, reason: '甲的更正', audience: 'person:乙', fact: { factId: '@新', objectText: '雪', audience: 'public' } } }), { author: true }));
  assert.match(m, /^第 1 行：新事實的可見範圍（public）比要改的事實 .* 寬/);
  // 這次根據的資訊範圍比舊事實私下：拒絕
  const m2 = msgOf(() => importStory(s, 's1', L({ type: 'correct', data: { oldFactId: pub, reason: '甲的更正', audience: 'person:丙', fact: { factId: '@新', subjectId: 甲, predicate: '住在', objectText: '海邊', audience: 'person:丙' } } }), { author: true }));
  assert.match(m2, /^第 1 行：不能用較私下的資訊改動較公開的事實/);
  assert.equal(batches(s).length, n);
  s.close();
});

test('第二輪補充：supersede、invalidate 跟單筆寫入一樣做根據範圍檢查（作者入口也做）', () => {
  const { s, 甲 } = seeded();
  const pub = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'public', author: '甲' }).factId;
  const n = batches(s).length;
  const sup = (aud) => ({ type: 'supersede', data: { oldFactId: pub, at: 't1', fact: { factId: '@新', subjectId: 甲, predicate: '住在', objectText: '山上', audience: aud } } });
  assert.match(msgOf(() => importStory(s, 's1', L(sup('person:丙')), { author: true })), /^第 1 行：不能用較私下的資訊改動較公開的事實/);
  const inv = (extra = {}) => ({ type: 'invalidate', data: { factId: pub, at: 't2', ...extra } });
  assert.match(msgOf(() => importStory(s, 's1', L(inv({ audience: 'person:丙' })), { author: true })), /^第 1 行：不能用較私下的資訊改動較公開的事實/);
  assert.match(msgOf(() => importStory(s, 's1', L(inv({ audience: '亂寫' })), { author: true })), /^第 1 行：未知的可見範圍/);
  assert.equal(batches(s).length, n);
  // 私下的舊事實：另一人的私下資訊也不行
  const priv = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '茶', validFrom: 't0', audience: 'person:乙', author: '甲' }).factId;
  assert.match(msgOf(() => importStory(s, 's1', L({ type: 'invalidate', data: { factId: priv, at: 't2', audience: 'person:丙' } }), { author: true })),
    /^第 1 行：不能用另一人的私下資訊改動這條事實/);
  // 同一個範圍或公開：可以；invalidate 的 audience 只用來檢查，不寫進操作（跟 Store 一樣）
  importStory(s, 's1', L({ type: 'invalidate', data: { factId: priv, at: 't2', audience: 'person:乙' } }), { author: true });
  const last = batches(s).at(-1).data.ops.find((x) => x.type === 'invalidate'); // 前面可能有自動補的作品
  assert.ok(last);
  assert.equal(last.data.audience, undefined);
  assert.equal(importStory(s, 's1', L(sup('public')), { author: true }).written, 1);
  s.close();
});
