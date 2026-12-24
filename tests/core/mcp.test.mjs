import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { openStore } from '../../core/store.mjs';
import { runMcp } from '../../core/mcp.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { everyone } from './helpers/everyone.mjs';
import { REF } from './helpers/ref.mjs';

process.env.GIT_AUTHOR_NAME = '測試';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = '測試';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

// 開一個 store 與 MCP 連線，送出若干行，等輸入結束後收回所有回應
async function session(lines) {
  const root = mkTmp('mcp-');
  const store = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops') });
  store.createSpace({ id: 'demo', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一', '二'] });
  const input = new PassThrough();
  const output = new PassThrough();
  let buf = '';
  output.on('data', (d) => { buf += d; });
  const done = runMcp(store, { input, output });
  for (const l of lines) input.write((typeof l === 'string' ? l : JSON.stringify(l)) + '\n');
  input.end();
  await done;
  return { store, out: buf.split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('initialize、tools/list、通知不回應', async () => {
  const { out } = await session([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'nope' },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(out[0].result.capabilities, { tools: {} });
  assert.equal(out[0].result.serverInfo.name, 'mycelium');
  const names = out[1].result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['add_alias', 'affected_facts', 'case_check', 'casebook', 'check_sources', 'correct', 'create_route', 'create_unit', 'decide', 'diverge', 'get_entity', 'get_unit', 'import_story', 'insert_time_point', 'invalidate', 'knowledge_of', 'list_conflicts', 'list_events', 'list_merges', 'list_repairs', 'list_review', 'list_routes', 'list_spaces',
    'list_time_points', 'list_units', 'log_episode', 'mark_doc_synced', 'merge_entities', 'move_time_point', 'move_unit', 'neighbors', 'open_threads', 'recall', 'reject', 'remember', 'remove_time_point',
    'resolve_conflict', 'resolve_merge', 'scene_brief', 'search', 'set_chapters', 'set_no_proactive', 'supersede', 'timeline', 'unmerge', 'update_route', 'update_time_point', 'update_unit', 'upsert_entity', 'who_knows']);
  const d = (n) => out[1].result.tools.find((t) => t.name === n).description;
  assert.match(d('recall'), /audiences 必填/);
  assert.match(d('upsert_entity'), /系統不會自動合併/);
  assert.match(d('remember'), /系統不會自動合併/);
  assert.match(d('merge_entities'), /person:<對象>/);
  assert.match(d('add_alias'), /audience 設成 person:<對象>/);
  assert.equal(out[2].error.code, -32601);
});

test('upsert_entity 後 recall；不帶 audiences 回 isError 且 server 繼續', async () => {
  const { out } = await session([
    call(1, 'upsert_entity', { space: 'demo', type: 'person', name: '林小雨', summary: '採藥少女' }),
    call(2, 'recall', { space: 'demo', names: ['林小雨'] }),
    call(3, 'recall', { space: 'demo', names: ['林小雨'], audiences: ['public'] }),
    call(4, 'list_spaces', {}),
    call(5, 'no_such_tool', {}),
  ]);
  const r1 = JSON.parse(out[0].result.content[0].text);
  assert.equal(r1.created, true);
  assert.equal(out[1].result.isError, true);
  assert.match(out[1].result.content[0].text, /audiences/);
  assert.equal(out[2].result.isError, undefined);
  assert.match(out[2].result.content[0].text, /林小雨/);
  assert.equal(JSON.parse(out[3].result.content[0].text)[0].id, 'demo');
  assert.equal(out[4].result.isError, true);
});

test('剖析錯誤回 -32700，之後仍可用', async () => {
  const { out } = await session(['{壞掉', { jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  assert.equal(out[0].error.code, -32700);
  assert.equal(out[0].id, null);
  assert.equal(out[1].result.tools.length, 50);
});

test('remember 與 log_episode 寫入並回傳同類事實', async () => {
  const { out, store } = await session([
    call(1, 'upsert_entity', { space: 'demo', type: 'person', name: '白衣客' }),
  ]);
  const id = JSON.parse(out[0].result.content[0].text).entityId;
  const input = new PassThrough(); const output = new PassThrough(); let buf = '';
  output.on('data', (d) => { buf += d; });
  const p = runMcp(store, { input, output });
  const fact = { space: 'demo', subjectId: id, predicate: 'wields', objectText: '落雨劍', validFrom: '一', audience: 'public', author: 'test' };
  input.write(JSON.stringify(call(1, 'remember', fact)) + '\n');
  input.write(JSON.stringify(call(2, 'remember', { ...fact, objectText: '木劍' })) + '\n');
  input.write(JSON.stringify(call(3, 'log_episode', { space: 'demo', at: '一', source: 'chat', audience: 'public', body: '白衣客登場' })) + '\n');
  input.end(); await p;
  const r = buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(JSON.parse(r[1].result.content[0].text).sameKindActive.length, 1);
  assert.equal(r[2].result.isError, undefined);
});

test('supersede 與 list_events：取代寫入、缺 at 回錯、列出事件', async () => {
  const { out, store } = await session([call(1, 'upsert_entity', { space: 'demo', type: 'person', name: '白衣客' })]);
  const id = JSON.parse(out[0].result.content[0].text).entityId;
  const old = store.remember('demo', { subjectId: id, predicate: 'wields', objectText: '木劍', validFrom: '一', audience: 'public', author: 'test' }).factId;
  const input = new PassThrough(); const output = new PassThrough(); let buf = '';
  output.on('data', (d) => { buf += d; });
  const p = runMcp(store, { input, output });
  input.write(JSON.stringify(call(1, 'supersede', { space: 'demo', oldFactId: old, audience: 'public', author: 'test', objectText: '落雨劍' })) + '\n');
  input.write(JSON.stringify(call(2, 'supersede', { space: 'demo', oldFactId: old, at: '二', audience: 'public', author: 'test', objectText: '落雨劍' })) + '\n');
  input.write(JSON.stringify(call(3, 'list_events', { space: 'demo', factId: old, audiences: ['public'] })) + '\n');
  input.write(JSON.stringify(call(4, 'list_events', { space: 'demo', factId: old })) + '\n');
  input.write(JSON.stringify(call(5, 'list_events', { space: 'demo', factId: old, audiences: ['person:別人'] })) + '\n');
  input.end(); await p;
  const r = buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(r[0].result.isError, true);
  assert.match(r[0].result.content[0].text, /at/);
  const g = JSON.parse(r[1].result.content[0].text).factId;
  assert.ok(g && g !== old);
  assert.deepEqual(JSON.parse(r[2].result.content[0].text).map((e) => [e.kind, e.at, e.byFact, e.status]), [['supersede', '二', g, 'active']]);
  assert.equal(r[3].result.isError, true); // 沒帶 audiences
  assert.match(r[3].result.content[0].text, /audiences|可見範圍/);
  assert.deepEqual(JSON.parse(r[4].result.content[0].text), []); // 只能看 person:別人，公開事實的事件不列（照它給的範圍，不自動加 public）
  assert.equal(store.recall('demo', { names: ['白衣客'], audiences: ['public'], at: '二' }).text.includes('落雨劍'), true);
});

// ---- 接入前：MCP 層的負控制 ----
test('upsert_entity 缺 type 回 isError，主本沒有新行', async () => {
  const { out, store } = await session([call(1, 'upsert_entity', { space: 'demo', name: '城主' })]);
  assert.equal(out[0].result.isError, true);
  assert.match(out[0].result.content[0].text, /type/);
  assert.equal(store.oplog.readAll().filter((o) => o.type === 'create_entity').length, 0);
});

test('remember 的 sameKindActive 不帶出私下事實；upsert_entity 不比對隱藏別名', async () => {
  const { out, store } = await session([
    call(1, 'upsert_entity', { space: 'demo', type: 'person', name: '林小雨' }),
    call(2, 'upsert_entity', { space: 'demo', type: 'person', name: '城主' }),
  ]);
  const lin = JSON.parse(out[0].result.content[0].text).entityId;
  const lord = JSON.parse(out[1].result.content[0].text).entityId;
  const input = new PassThrough(); const output = new PassThrough(); let buf = '';
  output.on('data', (d) => { buf += d; });
  const p = runMcp(store, { input, output });
  const base = { space: 'demo', subjectId: lin, predicate: '住在', validFrom: '一', author: 'test' };
  const lines = [
    call(1, 'remember', { ...base, objectText: '城主私下說的秘密地址', audience: `person:${lord}` }),
    call(2, 'remember', { ...base, objectText: '山腳', audience: 'public' }),
    call(3, 'add_alias', { space: 'demo', entityId: lin, alias: '小愛秘名', audience: `person:${lord}` }),
    call(4, 'upsert_entity', { space: 'demo', type: 'person', name: '小愛秘名' }),
    call(5, 'upsert_entity', { space: 'demo', type: 'person', name: '小愛秘名', audiences: ['public', `person:${lord}`] }),
  ];
  for (const l of lines) input.write(JSON.stringify(l) + '\n');
  input.end(); await p;
  const r = buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(!r[1].result.content[0].text.includes('秘密地址'));
  assert.equal(JSON.parse(r[1].result.content[0].text).sameKindActive.length, 0);
  assert.ok(!r[3].result.content[0].text.includes(lin));
  assert.ok(JSON.parse(r[4].result.content[0].text).candidates.some((c) => c.entityId === lin));
});

test('tools/list 的 inputSchema 頂層沒有 anyOf／oneOf／allOf', async () => {
  const { out } = await session([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  for (const t of out[0].result.tools) {
    for (const k of ['anyOf', 'oneOf', 'allOf']) assert.equal(t.inputSchema[k], undefined, `${t.name} 有 ${k}`);
  }
  const up = out[0].result.tools.find((t) => t.name === 'upsert_entity');
  assert.match(up.description, /type、name 必填/);
});

test('set_chapters：補上章節後就能用新章節寫入；移除已用到的章節回 isError', async () => {
  const { out, store } = await session([
    call(1, 'upsert_entity', { space: 'demo', type: 'person', name: '白衣客' }),
    call(2, 'set_chapters', { space: 'demo', chapters: ['一', '二', '三'] }),
  ]);
  assert.equal(out[1].result.isError, undefined, out[1].result.content[0].text);
  const bai = JSON.parse(out[0].result.content[0].text).entityId;
  const input = new PassThrough(); const output = new PassThrough(); let buf = '';
  output.on('data', (d) => { buf += d; });
  const p = runMcp(store, { input, output });
  const fact = { space: 'demo', subjectId: bai, predicate: '出場', objectText: '第三章登場', validFrom: '三', audience: 'public', author: 'test' };
  input.write(JSON.stringify(call(1, 'remember', fact)) + '\n');
  input.write(JSON.stringify(call(2, 'set_chapters', { space: 'demo', chapters: ['一', '二'] })) + '\n');
  input.end(); await p;
  const r = buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(r[0].result.isError, undefined, r[0].result.content[0].text);
  assert.equal(r[1].result.isError, true);
  assert.match(r[1].result.content[0].text, /三/);
});

test('時間點工具：插入、改名、移動、移除、列出；違規回 isError 且操作檔沒有新行', async () => {
  const body = (r) => JSON.parse(r.result.content[0].text);
  const { out, store } = await session([
    call(1, 'insert_time_point', { space: 'demo', id: '一點五', label: '第一章半', after: '一' }),
    call(2, 'insert_time_point', { space: 'demo', id: '序', before: '一' }),
    call(3, 'update_time_point', { space: 'demo', id: '序', label: '序章' }),
    call(4, 'move_time_point', { space: 'demo', id: '一點五', after: '二' }),
    call(5, 'list_time_points', { space: 'demo' }),
    call(6, 'insert_time_point', { space: 'demo', id: '丙', after: '沒有這個點' }),
    call(7, 'set_chapters', { space: 'demo', chapters: ['一', '二'] }),
    call(8, 'remove_time_point', { space: 'demo', id: '一點五' }),
    call(9, 'set_chapters', { space: 'demo', chapters: ['序', '一', { id: '二', label: '第二章' }, '三'] }),
    call(10, 'list_time_points', { space: 'demo' }),
  ]);
  assert.deepEqual(body(out[0]).timePoints.map((p) => p.id), ['一', '一點五', '二']);
  assert.deepEqual(body(out[4]), [{ id: '序', label: '序章' }, { id: '一', label: '一' }, { id: '二', label: '二' }, { id: '一點五', label: '第一章半' }]);
  assert.equal(out[5].result.isError, true);
  assert.match(out[5].result.content[0].text, /找不到時間點：沒有這個點/);
  assert.equal(out[6].result.isError, true);
  assert.match(out[6].result.content[0].text, /少了/);
  assert.equal(out[7].result.isError, undefined, out[7].result.content[0].text);
  assert.deepEqual(body(out[8]).chapters, ['序', '一', '二', '三']);
  assert.deepEqual(body(out[9]).map((p) => p.label), ['序章', '一', '第二章', '三']);
  const ops = store.oplog.readAll();
  assert.equal(ops.length, 1 + 6); // 建立空間＋六筆成功的寫入
  assert.ok(ops.slice(1).every((o) => o.v === (o.data.before !== undefined || o.data.afterUnit !== undefined ? 3 : 2)), JSON.stringify(ops.map((o) => [o.type, o.v]))); // 帶新引用欄位的寫版本 3（第五輪 I2）
  assert.deepEqual(store.listConflicts('demo', { audiences: everyone(store) }), []);
});

test('敘事單位工具：建立、改屬性、調順序、換上層、列出；違規回 isError 且操作檔沒有新行', async () => {
  const body = (r) => JSON.parse(r.result.content[0].text);
  const { out, store } = await session([
    call(1, 'create_unit', { space: 'demo', id: '作品', kind: 'work', title: '示範作品' }),
    call(2, 'create_unit', { space: 'demo', id: '卷二', parent: '作品', kind: '卷', title: '第二卷' }),
    call(3, 'create_unit', { space: 'demo', id: '卷一', parent: '作品', kind: '卷', title: '第一卷', after: null }),
    call(4, 'create_unit', { space: 'demo', id: '章', parent: '卷二', kind: '章', title: '倒敘的一章', timeFrom: '一', timeTo: '二', status: '草稿' }),
    call(5, 'update_unit', { space: 'demo', unitId: '章', title: '倒敘的第一章', status: null, timeTo: '一' }),
    call(6, 'move_unit', { space: 'demo', unitId: '章', parent: '卷一' }),
    call(7, 'move_unit', { space: 'demo', unitId: '卷二', after: null }),
    call(8, 'list_units', { space: 'demo' }),
    call(9, 'list_units', { space: 'demo', parent: '作品' }),
    call(10, 'create_unit', { space: 'demo', kind: '卷', title: '沒有上層的卷' }),
    call(11, 'create_unit', { space: 'demo', parent: '作品', kind: '章', title: '支線', route: 'r1' }),
    call(12, 'update_unit', { space: 'demo', unitId: '章', timeFrom: '二' }),
    call(13, 'move_unit', { space: 'demo', unitId: '卷一', parent: '章' }),
    call(14, 'remove_time_point', { space: 'demo', id: '一' }),
    call(15, 'create_unit', { space: 'demo', title: '沒給種類' }),
    call(16, 'list_units', { space: 'demo', top: true }),
    call(17, 'list_units', { space: 'demo', top: true, parent: '作品' }),
    call(18, 'create_unit', { space: 'demo', id: '續作', kind: 'work', title: '續作', basedOn: '作品' }),
    call(19, 'move_unit', { space: 'demo', unitId: '續作', after: null }),
    call(20, 'list_units', { space: 'demo', top: true }),
  ]);
  for (const i of [0, 1, 2, 3, 4, 5, 6]) assert.equal(out[i].result.isError, undefined, out[i].result.content[0].text);
  assert.deepEqual(body(out[0]), { unitId: '作品' });
  assert.deepEqual(body(out[7]).map((u) => u.id), ['作品', '卷二', '卷一', '章']);
  assert.deepEqual(body(out[8]).map((u) => u.id), ['卷二', '卷一']);
  const 章 = body(out[7])[3];
  assert.deepEqual([章.title, 章.status, 章.timeFrom, 章.timeTo, 章.parent, 章.present], ['倒敘的第一章', null, '一', '一', '卷一', []]);
  for (const [i, re] of [[9, /最上層/], [10, /找不到路線/], [11, /晚於/], [12, /底下/], [13, /已被引用/], [14, /缺少必填參數：kind/]]) {
    assert.equal(out[i].result.isError, true);
    assert.match(out[i].result.content[0].text, re);
  }
  assert.deepEqual(body(out[15]).map((u) => u.id), ['作品']);
  assert.equal(out[16].result.isError, true);
  assert.deepEqual(body(out[19]).map((u) => u.id), ['續作', '作品']); // 作品也能調順序
  const ops = store.oplog.readAll();
  assert.equal(ops.length, 1 + 5 + 3 + 3); // 建立空間、五筆建立、三筆欄位更新、三筆移動
  assert.ok(ops.slice(1).every((o) => o.v === (o.data.before !== undefined || o.data.afterUnit !== undefined ? 3 : 2)), JSON.stringify(ops.map((o) => [o.type, o.v]))); // 帶新引用欄位的寫版本 3（第五輪 I2）
  assert.deepEqual(store.listConflicts('demo', { audiences: everyone(store) }), []);
});

test('remember 的 subject／object 與 get_unit：主詞是敘事單位、受詞是時間點與文字；缺主詞、缺 validFrom、對象不存在回 isError', async () => {
  const body = (r) => JSON.parse(r.result.content[0].text);
  const base = { space: 'demo', audience: 'public', author: 'test' };
  const { out, store } = await session([
    call(1, 'create_unit', { space: 'demo', id: '作品', kind: 'work', title: '示範作品' }),
    call(2, 'create_unit', { space: 'demo', id: '章', parent: '作品', kind: '章', title: '第一章' }),
    call(3, 'remember', { ...base, subject: { kind: 'unit', id: '章' }, predicate: '預計收於', object: { kind: 'time_point', id: '二' } }),
    call(4, 'remember', { ...base, subject: { kind: 'unit', id: '章' }, predicate: '狀態', object: { kind: 'text', text: '初稿' } }),
    call(5, 'get_unit', { space: 'demo', unitId: '章', audiences: ['public'] }),
    call(6, 'remember', { ...base, predicate: '狀態', objectText: '沒有主詞', validFrom: '一' }),
    call(7, 'remember', { ...base, subject: { kind: 'entity', id: '某人' }, predicate: '狀態', objectText: '沒有時間' }),
    call(8, 'remember', { ...base, subject: { kind: 'unit', id: '沒有這個單位' }, predicate: '狀態', objectText: '初稿' }),
    call(9, 'remove_time_point', { space: 'demo', id: '二' }),
    call(10, 'get_unit', { space: 'demo', unitId: '章' }),
    call(11, 'get_unit', { space: 'demo', unitId: '沒有這個單位', audiences: ['public'] }),
    call(12, 'get_unit', { space: 'demo', unitId: '章', audiences: ['public'], work: '作品' }),
  ]);
  for (const i of [0, 1, 2, 3, 4, 10, 11]) assert.equal(out[i].result.isError, undefined, out[i].result.content[0].text);
  assert.deepEqual(body(out[3]).sameKindActive, []);
  const u = body(out[4]);
  assert.deepEqual([u.unit.id, u.unit.title, u.present], ['章', '第一章', []]);
  assert.deepEqual(u.facts.map((f) => [f.subject_kind, f.subject_id, f.predicate, f.object_kind, f.object_ref, f.object_text]),
    [['unit', '章', '預計收於', 'time_point', '二', null], ['unit', '章', '狀態', 'text', null, '初稿']]);
  for (const [i, re] of [[5, /缺少必填參數：subjectId/], [6, /缺少必填參數：validFrom/], [7, /找不到.*沒有這個單位/], [8, /已被引用/], [9, /缺少必填參數：audiences/]]) {
    assert.equal(out[i].result.isError, true);
    assert.match(out[i].result.content[0].text, re);
  }
  assert.equal(body(out[10]), null);
  assert.equal(body(out[11]).unit.id, '章');
  const ops = store.oplog.readAll().filter((o) => o.type === 'remember');
  assert.equal(ops.length, 2);
  assert.ok(ops.every((o) => o.v === 4 && o.data.canon === 'proposed' && o.data.subjectKind === 'unit' && typeof o.data.subjectGen === 'string'));
});

test('list_merges 列出待決定的合併，resolve_merge 選定後生效', async () => {
  const { out, store } = await session([
    call(1, 'upsert_entity', { space: 'demo', type: 'person', name: '林小雨' }),
    call(2, 'upsert_entity', { space: 'demo', type: 'person', name: '白衣客' }),
    call(3, 'upsert_entity', { space: 'demo', type: 'person', name: '黑袍人' }),
  ]);
  const [lin, bai, hei] = out.map((o) => JSON.parse(o.result.content[0].text).entityId);
  const m1 = store.mergeEntities('demo', lin, bai, '同一人');
  store.mergeEntities('demo', lin, hei, '另一台裝置認為是黑袍人');
  assert.equal(store.resolve(lin), lin); // 兩個對象：待決定、暫不指向任何人
  const input = new PassThrough(); const output = new PassThrough(); let buf = '';
  output.on('data', (d) => { buf += d; });
  const p = runMcp(store, { input, output });
  for (const l of [
    call(1, 'list_merges', { space: 'demo', status: 'pending' }),
    call(2, 'resolve_merge', { space: 'demo', keepMergeId: m1 }),
    call(3, 'list_merges', { space: 'demo', status: 'pending' }),
    call(4, 'list_merges', { space: 'demo' }),
    call(5, 'resolve_merge', { space: 'demo', keepMergeId: 'no-such-merge' }),
  ]) input.write(JSON.stringify(l) + '\n');
  input.end(); await p;
  const r = buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const pending = JSON.parse(r[0].result.content[0].text);
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map((m) => m.toName).sort(), ['白衣客', '黑袍人'].sort());
  assert.ok(pending.every((m) => m.fromName === '林小雨' && m.status === 'pending'));
  assert.equal(r[1].result.isError, undefined, r[1].result.content[0].text);
  assert.equal(JSON.parse(r[2].result.content[0].text).length, 0);
  const allM = JSON.parse(r[3].result.content[0].text);
  assert.deepEqual(allM.map((m) => m.status).sort(), ['active', 'undone']);
  assert.equal(store.resolve(lin), bai);
  assert.equal(r[4].result.isError, true);
});

test('list_conflicts 沒有衝突時回空陣列；resolve_conflict 找不到衝突回 isError、不留操作', async () => {
  const { out, store } = await session([
    call(1, 'list_conflicts', { space: 'demo', audiences: ['public'] }),
    call(2, 'list_conflicts', { space: 'demo', status: 'pending', audiences: ['public'] }),
    call(3, 'resolve_conflict', { space: 'demo', conflictId: 'none', choice: 'keep_first' }),
    call(4, 'resolve_conflict', { space: 'demo', conflictId: 'none', choice: 'maybe' }),
    call(5, 'list_conflicts', { space: 'demo' }),
  ]);
  assert.deepEqual(JSON.parse(out[0].result.content[0].text), []);
  assert.deepEqual(JSON.parse(out[1].result.content[0].text), []);
  assert.equal(out[2].result.isError, true);
  assert.match(out[2].result.content[0].text, /找不到衝突/);
  assert.equal(out[3].result.isError, true);
  assert.equal(out[4].result.isError, true); // 沒帶 audiences
  assert.match(out[4].result.content[0].text, /audiences|可見範圍/);
  assert.equal(store.oplog.readAll().some((o) => o.type === 'resolve_conflict'), false);
});

// ---- Task 8：correct、affected_facts；remember、supersede 的 canon、work、sourceRef；讀取工具的 work ----
test('correct 與 affected_facts：更正回傳受影響的事實；affected_facts 不帶 audiences 回 isError；讀取工具帶 work 只看那部作品', async () => {
  const r = mkTmp('mcp-');
  const st = openStore({ dbPath: path.join(r, 'm.db'), opsDir: path.join(r, 'ops') });
  st.createSpace({ id: 'demo', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一', '二'] });
  const a = st.upsertEntity('demo', { type: 'person', name: '甲某' }).entityId;
  const b = st.upsertEntity('demo', { type: 'person', name: '乙某' }).entityId;
  const w = st.createUnit('demo', { kind: 'work', title: '原作' });
  const w2 = st.createUnit('demo', { kind: 'work', title: '續作', basedOn: w });
  // 對同一個 Store 依序開 MCP 連線送幾行，收回回應
  const rpc = async (lines) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let buf = '';
    output.on('data', (d) => { buf += d; });
    const done = runMcp(st, { input, output });
    for (const l of lines) input.write(JSON.stringify(l) + '\n');
    input.end();
    await done;
    return buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const text = (x) => x.result.content[0].text;
  const [r0] = await rpc([call(1, 'remember', { space: 'demo', subjectId: a, predicate: '持有', objectText: '鑰匙', validFrom: '一', audience: 'public', author: 't', canon: 'source', sourceRef: REF, work: w })]);
  const f = JSON.parse(text(r0)).factId;
  assert.deepEqual({ ...st.db.prepare('SELECT canon, work FROM facts WHERE id = ?').get(f) }, { canon: 'source', work: w });
  const g = st.remember('demo', { subjectId: b, predicate: '知道', object: { kind: 'fact', id: f }, audience: 'public', author: 't' }).factId;
  const res = await rpc([
    call(1, 'correct', { space: 'demo', oldFactId: f, reason: '續作改寫', audience: 'public', work: w2, fact: { objectText: '令牌' } }),
    call(2, 'correct', { space: 'demo', oldFactId: f, reason: '續作改寫', audience: 'public', work: w2, fact: { objectText: '令牌', canon: 'source', sourceRef: REF } }),
    call(3, 'affected_facts', { space: 'demo' }),
    call(4, 'affected_facts', { space: 'demo', audiences: ['public'], work: w2 }),
    call(5, 'recall', { space: 'demo', names: ['甲某'], audiences: ['public'], work: w }),
    call(6, 'recall', { space: 'demo', names: ['甲某'], audiences: ['public'], work: w2 }),
    call(7, 'get_entity', { space: 'demo', entityId: b, audiences: ['public'], work: w2 }),
    call(8, 'remember', { space: 'demo', subjectId: a, predicate: '是', objectText: '工匠', validFrom: '一', audience: 'public', author: 't', canon: 'decided' }),
    call(9, 'correct', { space: 'demo', oldFactId: f, fact: { objectText: '令牌' }, audience: 'public' }),
  ]);
  assert.equal(res[0].result.isError, true);
  assert.match(text(res[0]), /等級/);
  assert.deepEqual(JSON.parse(text(res[1])).affected, [g]);
  assert.equal(res[2].result.isError, true);
  assert.deepEqual(JSON.parse(text(res[3])), [g]);
  assert.ok(JSON.parse(text(res[4])).text.includes('鑰匙') && !JSON.parse(text(res[4])).text.includes('令牌'));
  assert.ok(JSON.parse(text(res[5])).text.includes('令牌') && !JSON.parse(text(res[5])).text.includes('鑰匙'));
  // 乙知道的那條事實引用了被（續作範圍）更正的鑰匙：查續作時標待審閱
  assert.equal(JSON.parse(text(res[6])).activeFacts.find((x) => x.id === g).needs_review, true);
  assert.equal(res[7].result.isError, true);
  assert.match(text(res[7]), /定案要用 decide/);
  assert.equal(res[8].result.isError, true);
  assert.match(text(res[8]), /缺少必填參數：reason/);
  st.close();
});

// ---- Task 9：mark_doc_synced、list_repairs、check_sources；remember 的 docSync ----
import { makeSourceRef } from '../../core/sources.mjs';

test('待修復紀錄與出處檢查的工具：list_repairs、check_sources 要帶 audiences 且只回看得到的；mark_doc_synced 清掉待修復', async () => {
  const r = mkTmp('mcp-');
  const st = openStore({ dbPath: path.join(r, 'm.db'), opsDir: path.join(r, 'ops') });
  st.createSpace({ id: 'demo', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一', '二'] });
  const a = st.upsertEntity('demo', { type: 'person', name: '甲某' }).entityId;
  const DOC = '# 人物\n\n甲住在城裡，每天清晨到河邊打水。\n';
  fs.mkdirSync(path.join(r, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(r, 'docs', '人物.md'), DOC);
  const ref = makeSourceRef({ path: '人物.md', locator: 'L3', fileText: DOC, quote: '甲住在城裡，每天清晨到河邊打水。' });
  const rpc = async (lines) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let buf = '';
    output.on('data', (d) => { buf += d; });
    const done = runMcp(st, { input, output });
    for (const l of lines) input.write(JSON.stringify(l) + '\n');
    input.end();
    await done;
    return buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const text = (x) => x.result.content[0].text;
  const [r0, r1] = await rpc([
    call(1, 'remember', { space: 'demo', subjectId: a, predicate: '住在', objectText: '城裡', validFrom: '一', audience: 'public', author: 't', canon: 'source', sourceRef: ref, docSync: 'pending' }),
    call(2, 'remember', { space: 'demo', subjectId: a, predicate: '住在', objectText: '村裡', validFrom: '一', audience: 'person:p1', author: 't', canon: 'source', sourceRef: ref, docSync: 'pending' }),
  ]);
  const f = JSON.parse(text(r0)).factId;
  const p = JSON.parse(text(r1)).factId;
  const res = await rpc([
    call(1, 'list_repairs', { space: 'demo' }),
    call(2, 'list_repairs', { space: 'demo', audiences: ['public'] }),
    call(3, 'check_sources', { space: 'demo', root: path.join(r, 'docs') }),
    call(4, 'check_sources', { space: 'demo', root: path.join(r, 'docs'), audiences: ['public'] }),
    call(5, 'mark_doc_synced', { space: 'demo', factId: f }),
    call(6, 'list_repairs', { space: 'demo', audiences: ['public', 'person:p1'] }),
    call(7, 'mark_doc_synced', { space: 'demo', factId: p, sourceRef: { ...ref, quote_len: 0 } }),
  ]);
  assert.equal(res[0].result.isError, true);
  assert.deepEqual(JSON.parse(text(res[1])).map((x) => x.id), [f]);
  assert.ok(!text(res[1]).includes('村裡'));
  assert.equal(res[2].result.isError, true);
  assert.deepEqual(JSON.parse(text(res[3])), [{ factId: f, state: 'match', path: '人物.md', line: 3 }]);
  assert.deepEqual(JSON.parse(text(res[4])), { ok: true });
  assert.deepEqual(JSON.parse(text(res[5])).map((x) => x.id), [p]);
  assert.equal(res[6].result.isError, true);
  assert.match(text(res[6]), /sourceRef/);
  st.close();
});

// ---- Task 10：decide、reject、list_review（一律 via: 'mcp'；reopen 不開放）----
test('MCP 的 decide、reject 只收對話來源並附原話；list_review 要帶 audiences；沒有 reopen 工具', async () => {
  const r = mkTmp('mcp-');
  const st = openStore({ dbPath: path.join(r, 'm.db'), opsDir: path.join(r, 'ops') });
  st.createSpace({ id: 'demo', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一', '二'] });
  const a = st.upsertEntity('demo', { type: 'person', name: '甲某' }).entityId;
  const f = st.remember('demo', { subjectId: a, predicate: '住在', objectText: '城裡', validFrom: '一', audience: 'public', author: 't' }).factId;
  const g = st.remember('demo', { subjectId: a, predicate: '喜歡', objectText: '茶', validFrom: '一', audience: 'public', author: 't' }).factId;
  const conv = { channel: 'conversation', ref: 'conv-01', by: '作者', at: '2026-12-08', quote: '這條就這樣定了' };
  const input = new PassThrough();
  const output = new PassThrough();
  let buf = '';
  output.on('data', (d) => { buf += d; });
  const done = runMcp(st, { input, output });
  for (const l of [
    call(1, 'decide', { space: 'demo', factId: f, confirmation: { ...conv, channel: 'cli' } }),
    call(2, 'decide', { space: 'demo', factId: f, confirmation: { ...conv, quote: '' } }),
    call(3, 'decide', { space: 'demo', factId: f, confirmation: conv }),
    call(4, 'reject', { space: 'demo', factId: g, confirmation: conv }),
    call(5, 'list_review', { space: 'demo' }),
    call(6, 'list_review', { space: 'demo', audiences: ['public'] }),
    call(7, 'reopen', { space: 'demo', factId: f }),
  ]) input.write(JSON.stringify(l) + '\n');
  input.end();
  await done;
  const res = buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const text = (x) => x.result.content[0].text;
  assert.equal(res[0].result.isError, true);
  assert.equal(res[1].result.isError, true);
  assert.deepEqual(JSON.parse(text(res[2])), { ok: true });
  assert.deepEqual(JSON.parse(text(res[3])), { ok: true });
  assert.equal(res[4].result.isError, true);
  const review = JSON.parse(text(res[5]));
  assert.deepEqual(review.relayed.map((x) => x.id), [f]);
  assert.ok(!text(res[5]).includes(g));
  assert.equal(res[6].result.isError, true);
  assert.match(text(res[6]), /找不到工具/);
  assert.equal(st.db.prepare('SELECT canon FROM facts WHERE id = ?').get(f).canon, 'decided');
  assert.equal(st.db.prepare('SELECT status FROM facts WHERE id = ?').get(g).status, 'rejected');
  st.close();
});

// ---- Task 10 第三輪 C1：MCP reject 被擋時回固定文字、不帶任何 id ----
test('MCP reject：取代了別條事實的事實被擋，訊息固定、不帶任何 id', async () => {
  const r = mkTmp('mcp-');
  const st = openStore({ dbPath: path.join(r, 'm.db'), opsDir: path.join(r, 'ops') });
  st.createSpace({ id: 'demo', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一', '二'] });
  const a = st.upsertEntity('demo', { type: 'person', name: '甲某' }).entityId;
  const f = st.remember('demo', { subjectId: a, predicate: '住在', objectText: '城裡', validFrom: '一', audience: 'person:secret', author: 't' }).factId;
  const g = st.supersede('demo', f, { at: '二', objectText: '鄉下', audience: 'person:secret', author: 't' }).factId;
  const conv = { channel: 'conversation', ref: 'conv-01', by: '作者', at: '2026-12-08', quote: '這條不要' };
  const input = new PassThrough();
  const output = new PassThrough();
  let buf = '';
  output.on('data', (d) => { buf += d; });
  const done = runMcp(st, { input, output });
  input.write(JSON.stringify(call(1, 'reject', { space: 'demo', factId: g, confirmation: conv })) + '\n');
  input.end();
  await done;
  const res = JSON.parse(buf.split('\n').filter(Boolean)[0]);
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /這條事實取代或結束了 1 筆事實，不能退回；請由作者在命令列查看細節/);
  assert.ok(!res.result.content[0].text.includes(f));
  st.close();
});

// ---- Task 10 第五輪：MCP decide、reject 被擋的每一種情況，整份輸出都不含目標 id ----
test('MCP decide、reject 被擋：已定案、已退回、重複退回、找不到，整份輸出不含任何事實 id', async () => {
  const r = mkTmp('mcp-');
  const st = openStore({ dbPath: path.join(r, 'm.db'), opsDir: path.join(r, 'ops') });
  st.createSpace({ id: 'demo', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一', '二'] });
  const a = st.upsertEntity('demo', { type: 'person', name: '甲某' }).entityId;
  const f = st.remember('demo', { subjectId: a, predicate: '住在', objectText: '城裡', validFrom: '一', audience: 'public', author: 't' }).factId;
  const g = st.remember('demo', { subjectId: a, predicate: '喜歡', objectText: '茶', validFrom: '一', audience: 'public', author: 't' }).factId;
  const cli = { channel: 'cli', ref: 'tty:x', by: '作者', at: 'd' };
  st.decide('demo', f, cli);
  st.reject('demo', g, cli);
  const conv = { channel: 'conversation', ref: 'conv-01', by: '作者', at: '2026-12-08', quote: '就這樣' };
  const input = new PassThrough();
  const output = new PassThrough();
  let buf = '';
  output.on('data', (d) => { buf += d; });
  const done = runMcp(st, { input, output });
  for (const l of [
    call(1, 'reject', { space: 'demo', factId: f, confirmation: conv }),
    call(2, 'decide', { space: 'demo', factId: g, confirmation: conv }),
    call(3, 'reject', { space: 'demo', factId: g, confirmation: conv }),
    call(4, 'decide', { space: 'demo', factId: 'f-不存在的事實', confirmation: conv }),
  ]) input.write(JSON.stringify(l) + '\n');
  input.end();
  await done;
  const res = buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(res.length, 4);
  assert.ok(res.every((x) => x.result.isError === true));
  for (const id of [f, g, 'f-不存在的事實']) assert.ok(!buf.includes(id), `輸出含 ${id}`);
  assert.deepEqual(res.map((x) => x.result.content[0].text.replace(/^錯誤：/, '')), ['這條事實已經定案，要退回請先由作者重開',
    '這條事實已經被退回，要定案請先由作者重開', '這條事實已經被退回', '找不到這條事實，或你沒有權限']);
  st.close();
});

test('人物與時間點可以直接給名稱：完全相同才算、同名報錯並列出 id、私下的別名不算；連線時附使用說明', async () => {
  const A = { audience: 'public', author: 't' };
  const { store, out } = await session([
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} },
    call(1, 'insert_time_point', { space: 'demo', id: 'n3', label: '第三夜', after: '二' }),
    call(2, 'upsert_entity', { space: 'demo', type: 'person', name: '甲某' }),
    call(3, 'upsert_entity', { space: 'demo', type: 'person', name: '同名' }),
    call(4, 'upsert_entity', { space: 'demo', type: 'item', name: '同名' }),
    call(5, 'remember', { space: 'demo', subjectId: '甲某', predicate: '帶著', objectText: '銅鑰匙', validFrom: '第三夜', ...A }),
    call(6, 'get_entity', { space: 'demo', entityId: '甲某', at: '第三夜', audiences: ['public'], brief: true }),
    call(7, 'get_entity', { space: 'demo', entityId: '同名', audiences: ['public'] }),
    call(8, 'remember', { space: 'demo', subjectId: '甲', predicate: '帶著', objectText: 'x', validFrom: '一', ...A }),
    call(9, 'list_units', { space: 'demo', brief: true }),
  ]);
  const at = (id) => out.find((r) => r.id === id).result;
  assert.match(at(0).instructions, /audiences/);
  assert.match(at(0).instructions, /scene_brief/);
  assert.match(JSON.parse(at(6).content[0].text).text, /帶著：銅鑰匙（自 第三夜［n3］）/);
  assert.match(at(7).content[0].text, /對到 2 個人事物/);
  assert.equal(at(8).isError, true);
  assert.equal(JSON.parse(at(9).content[0].text).text, '沒有敘事單位');
  store.addAlias('demo', store.db.prepare("SELECT id FROM entities WHERE name = '甲某'").get().id, '暗號', { audience: 'person:x' });
  const input = new PassThrough(); const output = new PassThrough(); let buf = ''; output.on('data', (d) => { buf += d; });
  const done = runMcp(store, { input, output });
  input.write(JSON.stringify(call(1, 'get_entity', { space: 'demo', entityId: '暗號', audiences: ['public'] })) + '\n'); input.end();
  await done;
  assert.equal(JSON.parse(JSON.parse(buf).result.content[0].text), null);
  store.close();
});
