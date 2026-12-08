// 格式 3 升 4：舊庫檔直接開啟、刪庫從操作檔重建，結果相同且等於升級前快照；升級中斷不留半套。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, replayOp } from '../../core/store.mjs';
import { compareOps } from '../../core/apply.mjs';
import { OpLog, loadDevice } from '../../core/oplog.mjs';
import { openDb, DatabaseSync, SCHEMA_VERSION } from '../../core/sqlite.mjs';
import { snapshotStore } from '../../scripts/compat-snapshot.mjs';
import { dumpDb } from './helpers/threeway.mjs';

process.env.GIT_AUTHOR_NAME = '測試';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = '測試';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'v3');
const want = () => JSON.parse(fs.readFileSync(path.join(FIX, 'snapshot.json'), 'utf8'));

function fixtureCfg() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-'));
  const opsDir = path.join(root, 'ops');
  fs.mkdirSync(opsDir);
  for (const f of fs.readdirSync(path.join(FIX, 'ops'))) fs.copyFileSync(path.join(FIX, 'ops', f), path.join(opsDir, f));
  return { dbPath: path.join(root, 'm.db'), opsDir, autoCommit: false };
}

// 做出一個格式 3 的庫檔：格式 4 只多了 conflicts 一張表，把它拿掉、版本號改回 3，其餘資料表與內容照舊。
function makeV3File(cfg) {
  openStore(cfg).close();
  const db = openDb(cfg.dbPath);
  db.exec('DROP TABLE conflicts');
  db.exec('DROP INDEX IF EXISTS conflicts_space_status');
  db.exec('PRAGMA user_version = 3');
  db.close();
}

// 不經 openDb、不觸發升級地讀庫檔
const rawOpen = (cfg) => new DatabaseSync(cfg.dbPath);
const rmDb = (cfg) => { for (const x of ['', '-wal', '-shm']) fs.rmSync(cfg.dbPath + x, { force: true }); };
const hasTable = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t);
const version = (db) => db.prepare('PRAGMA user_version').get().user_version;

// 開啟、傾印、對照升級前快照，回傳資料表傾印
function openAndCheck(cfg) {
  const s = openStore(cfg);
  const snap = want();
  const got = snapshotStore(s);
  assert.deepEqual(got.queries, snap.results);
  assert.deepEqual(got.tables, snap.tables);
  assert.equal(version(s.db), SCHEMA_VERSION);
  const dump = dumpDb(s.db);
  const applied = s.db.prepare('SELECT COUNT(*) AS n FROM applied').get().n;
  assert.equal(applied, s.oplog.readAll().length);
  s.close();
  return dump;
}

test('兩條路徑結果相同：格式 3 的庫檔直接開啟、刪庫從操作檔重建，都等於升級前快照', () => {
  const a = fixtureCfg();
  makeV3File(a);
  const old = rawOpen(a);
  assert.equal(version(old), 3);
  assert.equal(hasTable(old, 'conflicts'), false);
  assert.ok(old.prepare('SELECT COUNT(*) AS n FROM facts').get().n > 0);
  old.close();
  const warn = [];
  const orig = console.warn; console.warn = (m) => warn.push(String(m));
  let viaFile;
  try { viaFile = openAndCheck(a); } finally { console.warn = orig; }
  assert.ok(warn.some((m) => /格式版本 3/.test(m) && /重播/.test(m)));

  const b = fixtureCfg();
  openStore(b).close();
  rmDb(b);
  const viaOps = openAndCheck(b);

  assert.deepEqual(viaFile, viaOps);
  assert.deepEqual(viaFile.conflicts, []);
});

const quiet = (fn) => {
  const orig = console.warn; console.warn = () => {};
  try { return fn(); } finally { console.warn = orig; }
};
const counts = (db) => Object.fromEntries(['spaces', 'entities', 'aliases', 'facts', 'episodes', 'merges', 'overwrites', 'applied']
  .map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));

// 期望的最終傾印：刪庫重建的結果
function expected() {
  const c = fixtureCfg();
  return openAndCheck(c);
}

test('升級中途當機（交易提交前丟錯）：庫檔回到升級前的完整樣子，沒有半套；下次開啟照常升完', () => {
  const cfg = fixtureCfg();
  makeV3File(cfg);
  const db3 = rawOpen(cfg);
  const before = counts(db3);
  assert.ok(before.facts > 0 && before.applied > 0);
  db3.close();

  assert.throws(() => quiet(() => openDb(cfg.dbPath, { beforeCommit: () => { throw new Error('模擬當機'); } })), /模擬當機/);

  const mid = rawOpen(cfg);
  assert.equal(version(mid), 3);
  assert.equal(hasTable(mid, 'conflicts'), false);
  assert.deepEqual(counts(mid), before);
  mid.close();

  assert.deepEqual(quiet(() => openAndCheck(cfg)), expected());
});

test('升級提交後、重播完成前當機：下次開啟從頭補齊，結果相同', () => {
  const cfg = fixtureCfg();
  makeV3File(cfg);
  // 只升版、不重播就關掉
  quiet(() => openDb(cfg.dbPath)).close();
  const mid = rawOpen(cfg);
  assert.equal(version(mid), 4);
  assert.equal(counts(mid).applied, 0);
  mid.close();
  assert.deepEqual(openAndCheck(cfg), expected());
});

test('重播到一半當機（只套用了前幾筆）：下次開啟補完，結果相同', () => {
  const cfg = fixtureCfg();
  makeV3File(cfg);
  const db = quiet(() => openDb(cfg.dbPath));
  const { device, deviceName } = loadDevice(cfg.opsDir);
  const ops = new OpLog({ dir: cfg.opsDir, device, deviceName, autoCommit: false }).readAll().sort(compareOps);
  for (const op of ops.slice(0, Math.floor(ops.length / 2))) replayOp(db, op);
  const half = counts(db);
  assert.ok(half.applied > 0 && half.applied < ops.length);
  db.close();
  assert.deepEqual(openAndCheck(cfg), expected());
});
