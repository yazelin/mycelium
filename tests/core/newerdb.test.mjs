// 庫檔格式比程式新時：拒絕開啟、完全不動庫檔（防止舊程式清空已被新版升級的庫）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA_VERSION, NewerDbError } from '../../core/sqlite.mjs';
import { openStore } from '../../core/store.mjs';
import { rebuild } from '../../core/sync.mjs';

const BIN = path.resolve('bin/mycelium.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'newerdb-'));
const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const setVer = (f, v) => { const d = new DatabaseSync(f); d.exec(`PRAGMA user_version = ${v}`); d.close(); };
const counts = (f) => {
  const d = new DatabaseSync(f);
  const r = {};
  for (const t of ['spaces', 'entities', 'facts', 'applied']) r[t] = d.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
  d.close();
  return r;
};
// 做一個有資料的正常庫，關閉後回傳路徑
function makeStore() {
  const root = tmp();
  const dbPath = path.join(root, 'c.db'); const opsDir = path.join(root, 'ops');
  const s = openStore({ dbPath, opsDir, autoCommit: false });
  s.createSpace({ id: 'demo', name: '示範', kind: 'story', timeAxis: 'chapter' });
  s.upsertEntity('demo', { type: 'person', name: '林小雨' });
  s.close();
  return { root, dbPath, opsDir };
}
const NEWER = SCHEMA_VERSION + 1;

test('openDb 遇到較新格式：丟 NewerDbError，庫檔位元組不變、筆數不變', () => {
  const { dbPath } = makeStore();
  setVer(dbPath, NEWER);
  // 先把 WAL 併回主檔，之後比對主檔雜湊
  const before = hash(dbPath); const c0 = counts(dbPath);
  assert.ok(c0.entities > 0);
  assert.throws(() => openDb(dbPath), (e) => {
    assert.ok(e instanceof NewerDbError);
    assert.equal(e.dbVersion, NEWER); assert.equal(e.supported, SCHEMA_VERSION); assert.equal(e.path, dbPath);
    assert.match(e.message, /升級 mycelium/); assert.match(e.message, /不要刪/);
    return true;
  });
  assert.equal(hash(dbPath), before);
  assert.deepEqual(counts(dbPath), c0);
  assert.equal(new DatabaseSync(dbPath).prepare('PRAGMA user_version').get().user_version, NEWER);
});

test('openStore 遇到較新格式：丟 NewerDbError，不動庫檔，也不留下新建的檔', () => {
  const { dbPath, opsDir } = makeStore();
  setVer(dbPath, NEWER);
  const before = hash(dbPath); const c0 = counts(dbPath);
  assert.throws(() => openStore({ dbPath, opsDir, autoCommit: false }), NewerDbError);
  assert.equal(hash(dbPath), before);
  assert.deepEqual(counts(dbPath), c0);
});

test('較舊格式照原樣升級重建（對照）', () => {
  const { dbPath, opsDir } = makeStore();
  setVer(dbPath, SCHEMA_VERSION - 1);
  const s = openStore({ dbPath, opsDir, autoCommit: false });
  assert.equal(s.listSpaces().length, 1);
  s.close();
  assert.equal(new DatabaseSync(dbPath).prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
});

test('CLI 各指令遇到較新格式：非零、印出訊息、庫檔不變', () => {
  const { root, dbPath, opsDir } = makeStore();
  setVer(dbPath, NEWER);
  const before = hash(dbPath); const c0 = counts(dbPath);
  const env = { ...process.env, MYCELIUM_DB: dbPath, MYCELIUM_OPS: opsDir };
  const cmds = [['rebuild'], ['export', '--space', 'demo'], ['sync'], ['chapters', '--space', 'demo'],
    ['init', '--space', 'x', '--name', 'X', '--kind', 'story', '--axis', 'chapter']];
  for (const args of cmds) {
    const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8' });
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, /升級 mycelium/, args.join(' '));
  }
  // MCP 啟動：開 store 就失敗，不進入服務
  const m = spawnSync(process.execPath, [BIN, 'mcp'], { env, encoding: 'utf8', input: '' });
  assert.notEqual(m.status, 0);
  assert.match(m.stderr, /升級 mycelium/);
  assert.equal(hash(dbPath), before);
  assert.deepEqual(counts(dbPath), c0);
  assert.ok(fs.existsSync(dbPath), root);
});

test('兩個程序：甲以正常版本開著庫，庫被升到較新；乙被拒，甲的資料不受影響', () => {
  const { dbPath, opsDir } = makeStore();
  const a = openStore({ dbPath, opsDir, autoCommit: false });
  const other = new DatabaseSync(dbPath); // 模擬新版程式升級
  other.exec(`PRAGMA user_version = ${NEWER}`); other.close();
  const c0 = counts(dbPath);
  assert.throws(() => openStore({ dbPath, opsDir, autoCommit: false }), NewerDbError);
  assert.deepEqual(counts(dbPath), c0);
  assert.equal(a.listSpaces().length, 1);
  a.close();
  assert.deepEqual(counts(dbPath), c0);
});

test('已開著的 Store 發現庫被升到較新時，rebuild 也拒絕清空', () => {
  const { dbPath, opsDir } = makeStore();
  const a = openStore({ dbPath, opsDir, autoCommit: false });
  const other = new DatabaseSync(dbPath);
  other.exec(`PRAGMA user_version = ${NEWER}`); other.close();
  const c0 = counts(dbPath);
  assert.throws(() => rebuild(a), NewerDbError);
  assert.deepEqual(counts(dbPath), c0);
  a.close();
});
