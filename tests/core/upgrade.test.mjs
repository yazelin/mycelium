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

// ---- 同一個格式版本、開發中途加了表與欄位：靠結構指紋清空重建 ----
// 格式 4 在發布前只升一次版本號，但每個任務都會加表。較早的開發版本開過的庫檔版本號相同、結構不同，
// 只做 CREATE TABLE IF NOT EXISTS 補不了新欄位，applied 也不會清，新操作就不會重播。
import { _hooks, SCHEMA_FINGERPRINT, NewerDbError } from '../../core/sqlite.mjs';
import { mkOp, baseOps } from './helpers/threeway.mjs';

// 做出「只有待決定衝突、還沒有時間點」那個開發版本開過的庫檔：
// 沒有 time_points、spaces 沒有 tp_incremental、沒有 meta（所以沒有指紋）；applied 記著全部操作、清單裡沒有 x。
function makeEarlierDevFile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-dev-'));
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  fs.mkdirSync(cfg.opsDir);
  const ops = [...baseOps(), mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 })];
  fs.writeFileSync(path.join(cfg.opsDir, 'a.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  openStore(cfg).close();
  const db = new DatabaseSync(cfg.dbPath);
  db.exec('DROP TABLE time_points');
  db.exec('DROP TABLE meta');
  db.exec('ALTER TABLE spaces DROP COLUMN tp_incremental');
  db.prepare('UPDATE spaces SET chapters_json = ?').run(JSON.stringify(baseOps()[0].data.chapters));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM applied').get().n, ops.length);
  db.close();
  return { cfg, ops };
}
const fingerprint = (dbPath) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value; } finally { db.close(); }
};

test('同版本、結構較舊的庫檔（較早的開發版本開過）：開啟時清空重建，新表新欄都在，操作整份重播', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { cfg, ops } = makeEarlierDevFile();
  const s = openStore(cfg);
  assert.ok(warn.mock.calls.some((c) => /資料表結構與程式不同/.test(c.arguments[0])));
  assert.deepEqual(s.listTimePoints('s1').map((p) => p.id).slice(0, 3), ['t0', 'x', 't1']);
  assert.equal(s.db.prepare('SELECT tp_incremental FROM spaces WHERE id = ?').get('s1').tp_incremental, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM applied').get().n, ops.length);
  assert.equal(s.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  s.insertTimePoint('s1', { id: 'y', after: 'x' }); // 重建後照常寫入
  s.close();
  assert.equal(fingerprint(cfg.dbPath), SCHEMA_FINGERPRINT);
});

test('指紋相同：走快速路徑，不進建表交易、不清空、不警告', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { cfg } = makeEarlierDevFile();
  openStore(cfg).close(); // 第一次開：重建
  const n = warn.mock.callCount();
  let migrated = 0;
  _hooks.beforeMigrate = () => { migrated++; };
  try {
    const s = openStore(cfg);
    assert.deepEqual(s.listTimePoints('s1').map((p) => p.id).slice(0, 3), ['t0', 'x', 't1']);
    s.close();
  } finally { _hooks.beforeMigrate = null; }
  assert.equal(migrated, 0);
  assert.equal(warn.mock.callCount(), n);
});

test('指紋不同的重建中途當機（交易提交前丟錯）：庫檔原封不動；下次開啟照常重建', (t) => {
  t.mock.method(console, 'warn', () => {});
  const { cfg } = makeEarlierDevFile();
  const tables = () => {
    const db = new DatabaseSync(cfg.dbPath, { readOnly: true });
    try {
      return { names: db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name),
        applied: db.prepare('SELECT COUNT(*) AS n FROM applied').get().n, spaces: db.prepare('SELECT * FROM spaces').all().map((r) => ({ ...r })) };
    } finally { db.close(); }
  };
  const before = tables();
  assert.ok(!before.names.includes('time_points'));
  assert.throws(() => openDb(cfg.dbPath, { beforeCommit: () => { throw new Error('模擬當機'); } }), /模擬當機/);
  assert.deepEqual(tables(), before);
  const s = openStore(cfg);
  assert.deepEqual(s.listTimePoints('s1').map((p) => p.id).slice(0, 3), ['t0', 'x', 't1']);
  s.close();
});

test('指紋不同但庫檔格式比程式新：照樣拒絕，不清空', (t) => {
  t.mock.method(console, 'warn', () => {});
  const { cfg, ops } = makeEarlierDevFile();
  let db = new DatabaseSync(cfg.dbPath);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  db.close();
  assert.throws(() => openDb(cfg.dbPath), NewerDbError);
  db = new DatabaseSync(cfg.dbPath, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM applied').get().n, ops.length);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION + 1);
  db.close();
});
