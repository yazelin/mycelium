import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { openStore } from '../../core/store.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const BIN = path.resolve('bin/mycelium.mjs');
const env = (root) => ({ ...process.env, MYCELIUM_DB: path.join(root, 'c.db'), MYCELIUM_OPS: path.join(root, 'ops'),
  GIT_AUTHOR_NAME: '測試', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: '測試', GIT_COMMITTER_EMAIL: 't@example.com' });
const run = (root, ...args) => spawnSync(process.execPath, [BIN, ...args], { env: env(root), encoding: 'utf8' });
const tmp = () => mkTmp('cli-');

test('init 後 export 行數等於操作數，且依 hlc 排序', () => {
  const root = tmp();
  const r = run(root, 'init', '--space', 'demo', '--name', '示範', '--kind', 'story', '--axis', 'chapter');
  assert.equal(r.status, 0, r.stderr);
  const store = openStore({ dbPath: path.join(root, 'c.db'), opsDir: path.join(root, 'ops') });
  store.upsertEntity('demo', { type: 'person', name: '林小雨' });
  store.upsertEntity('demo', { type: 'person', name: '黑袍人' });
  store.close();
  const e = run(root, 'export', '--space', 'demo');
  assert.equal(e.status, 0, e.stderr);
  const ops = e.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(ops.length, 3);
  assert.deepEqual(ops.map((o) => o.hlc), ops.map((o) => o.hlc).sort());
  assert.equal(ops[0].type, 'create_space');
});

test('rebuild 成功；--db / --ops 選項可用', () => {
  const root = tmp();
  const db = path.join(root, 'x.db'); const ops = path.join(root, 'xo');
  const r = spawnSync(process.execPath, [BIN, 'init', '--space', 's', '--name', 'S', '--kind', 'social', '--axis', 'date', '--db', db, '--ops', ops],
    { env: env(root), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(db));
  assert.equal(run(root, 'rebuild').status, 0);
});

test('sync 沒有 remote 回非 0 與中文錯誤', () => {
  const root = tmp();
  run(root, 'init', '--space', 'demo', '--name', '示範', '--kind', 'story', '--axis', 'chapter');
  const s = run(root, 'sync');
  assert.notEqual(s.status, 0);
  assert.match(s.stderr, /同步失敗/);
  const s2 = run(root, 'sync', '--require-private');
  assert.notEqual(s2.status, 0);
});

test('未知指令印用法並以 1 結束', () => {
  const r = run(tmp(), 'foo');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /用法/);
});

test('export 遇到 null 行不丟錯，只輸出有效操作', () => {
  const root = tmp();
  assert.equal(run(root, 'init', '--space', 'demo', '--name', '示範', '--kind', 'story', '--axis', 'chapter').status, 0);
  const ops = path.join(root, 'ops');
  const f = fs.readdirSync(ops).find((n) => n.endsWith('.jsonl'));
  fs.appendFileSync(path.join(ops, f), 'null\n');
  const e = run(root, 'export', '--space', 'demo');
  assert.equal(e.status, 0, e.stderr);
  assert.equal(e.stdout.split('\n').filter(Boolean).length, 1);
});

test('init --chapters 設定章節清單；chapters 指令可改；移除已用到的章節被拒', () => {
  const root = tmp();
  const r = run(root, 'init', '--space', 'demo', '--name', '示範', '--kind', 'story', '--axis', 'chapter', '--chapters', '序章,第一章，第二章');
  assert.equal(r.status, 0, r.stderr);
  let store = openStore({ dbPath: path.join(root, 'c.db'), opsDir: path.join(root, 'ops') });
  assert.deepEqual(JSON.parse(store.listSpaces()[0].chapters_json), ['序章', '第一章', '第二章']);
  const a = store.upsertEntity('demo', { type: 'person', name: '林小雨' }).entityId;
  store.remember('demo', { subjectId: a, predicate: '出場', objectText: '採藥', validFrom: '第二章', audience: 'public', author: 't' });
  store.close();
  const c = run(root, 'chapters', '--space', 'demo', '--chapters', '序章,第一章,第二章,第三章');
  assert.equal(c.status, 0, c.stderr);
  const bad = run(root, 'chapters', '--space', 'demo', '--chapters', '序章,第一章');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /第二章/);
  const show = run(root, 'chapters', '--space', 'demo');
  assert.equal(show.status, 0, show.stderr);
  assert.equal(show.stdout.trim(), '序章\n第一章\n第二章\n第三章');
  store = openStore({ dbPath: path.join(root, 'c.db'), opsDir: path.join(root, 'ops') });
  assert.deepEqual(JSON.parse(store.listSpaces()[0].chapters_json), ['序章', '第一章', '第二章', '第三章']);
  store.close();
});

test('--chapters 只能用在章節軸；chapters 指令找不到空間時報錯', () => {
  const root = tmp();
  const r = run(root, 'init', '--space', 'soc', '--name', '社交', '--kind', 'social', '--axis', 'date', '--chapters', '一,二');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /chapter/);
  const c = run(root, 'chapters', '--space', 'nope', '--chapters', '一');
  assert.equal(c.status, 1);
  assert.match(c.stderr, /找不到空間/);
});

// ---- Task 9：check-sources ----
import { makeSourceRef } from '../../core/sources.mjs';

test('CLI check-sources：全部相符結束碼 0，有一筆 rewritten 結束碼 1 且輸出含該事實 id', () => {
  const root = tmp();
  assert.equal(run(root, 'init', '--space', 's1', '--name', '示範', '--kind', 'story', '--axis', 'chapter', '--chapters', 't0,t1,t2').status, 0);
  const DOC = ['# 人物', '', '甲住在城裡，每天清晨到河邊打水。', '', '乙是甲的鄰居，兩家只隔一道矮牆。', ''].join('\n');
  const docs = path.join(root, 'docs');
  fs.mkdirSync(path.join(docs, '設定'), { recursive: true });
  fs.writeFileSync(path.join(docs, '設定', '人物.md'), DOC);
  const store = openStore({ dbPath: path.join(root, 'c.db'), opsDir: path.join(root, 'ops') });
  const 甲 = store.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const ref = (q, l) => makeSourceRef({ path: '設定/人物.md', locator: l, fileText: DOC, quote: q });
  const a = store.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', canon: 'source', sourceRef: ref('甲住在城裡，每天清晨到河邊打水。', 'L3'), audience: 'public' }).factId;
  const b = store.remember('s1', { subjectId: 甲, predicate: '鄰居', objectText: '乙', canon: 'source', sourceRef: ref('乙是甲的鄰居，兩家只隔一道矮牆。', 'L5'), audience: 'person:p1' }).factId; // 作者本機的全量檢查：私下的也列
  store.close();
  const ok = run(root, 'check-sources', '--space', 's1', '--root', docs);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.stdout.trim().split('\n').sort(), [`match\t${a}\t設定/人物.md:3`, `match\t${b}\t設定/人物.md:5`].sort());
  fs.writeFileSync(path.join(docs, '設定', '人物.md'), DOC.replace('每天清晨', '每天傍晚'));
  const bad = run(root, 'check-sources', '--space', 's1', '--root', docs);
  assert.equal(bad.status, 1);
  assert.ok(bad.stdout.split('\n').includes(`rewritten\t${a}\t設定/人物.md:3`), bad.stdout);
  fs.rmSync(path.join(docs, '設定'), { recursive: true });
  const gone = run(root, 'check-sources', '--space', 's1', '--root', docs);
  assert.equal(gone.status, 1);
  assert.ok(gone.stdout.split('\n').includes(`missing\t${a}\t設定/人物.md`), gone.stdout);
  // 缺參數、找不到空間
  assert.equal(run(root, 'check-sources', '--space', 's1').status, 1);
  assert.equal(run(root, 'check-sources', '--space', '沒有', '--root', docs).status, 1);
});

// ---- Task 10：decide ----
test('decide 在非互動環境被拒絕', () => {
  const root = tmp();
  assert.equal(run(root, 'init', '--space', 'demo', '--name', '示範', '--kind', 'story', '--axis', 'chapter', '--chapters', 't0,t1').status, 0);
  const r = run(root, 'decide', '--space', 'demo', '--fact', 'x'); // spawnSync 沒有終端機
  assert.equal(r.status, 1);
  assert.match(r.stderr, /定案需要互動式終端機/);
});

// ---- Task 10 第三輪 C1：作者看退回、定案被擋的細節 ----
test('review --blocked 列出這條事實帶來的取代、結束與對它的更正（作者入口）', () => {
  const root = tmp();
  assert.equal(run(root, 'init', '--space', 'demo', '--name', '示範', '--kind', 'story', '--axis', 'chapter', '--chapters', 't0,t1,t2').status, 0);
  const s = openStore({ dbPath: path.join(root, 'c.db'), opsDir: path.join(root, 'ops') });
  const a = s.upsertEntity('demo', { type: 'person', name: '甲某' }).entityId;
  const f = s.remember('demo', { subjectId: a, predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'person:secret', author: 't' }).factId;
  const g = s.supersede('demo', f, { at: 't2', objectText: '鄉下', audience: 'person:secret', author: 't' }).factId;
  const ev = s.db.prepare('SELECT id FROM fact_events WHERE by_fact = ?').get(g).id;
  s.close();
  const r = run(root, 'review', '--space', 'demo', '--blocked', g);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `fact\tproposed\tactive\nsupersede\t${ev}\t${f}\tt2\n`);
  assert.equal(run(root, 'review', '--space', 'demo').status, 1);
});
