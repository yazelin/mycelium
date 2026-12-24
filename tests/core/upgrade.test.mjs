// 格式 3 升 4：舊庫檔直接開啟、刪庫從操作檔重建，結果相同且等於升級前快照；升級中斷不留半套。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, replayOp, rebuildAll } from '../../core/store.mjs';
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
  const root = mkTmp('upgrade-');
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
  assert.deepEqual(undoSingleCharRecall(s, got.queries, snap.results).queries, snap.results);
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
import { _hooks, SCHEMA_DERIVED, SCHEMA_VECTORS, SCHEMA_FINGERPRINT, schemaFingerprints, NewerDbError, REPLAY_REV } from '../../core/sqlite.mjs';
import { mkOp, baseOps } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { undoSingleCharRecall } from './helpers/v3-diff.mjs';

// 做出「只有待決定衝突、還沒有時間點」那個開發版本開過的庫檔：
// 沒有 time_points、spaces 沒有 tp_incremental、沒有 meta（所以沒有指紋）；applied 記著全部操作、清單裡沒有 x。
function makeEarlierDevFile() {
  const root = mkTmp('upgrade-dev-');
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
  try { return Object.fromEntries(db.prepare("SELECT key, value FROM meta WHERE key IN ('schema', 'vectors') ORDER BY key").all().map((r) => [r.key, r.value])); } finally { db.close(); }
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
  assert.deepEqual(fingerprint(cfg.dbPath), SCHEMA_FINGERPRINT);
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

test('結構指紋：用建表文字原文算，改任何一個字（含註解、空白、字串常值裡的空白）都不同；兩段各算各的', () => {
  const base = schemaFingerprints(SCHEMA_DERIVED, SCHEMA_VECTORS);
  assert.deepEqual(base, SCHEMA_FINGERPRINT);
  assert.ok(!SCHEMA_DERIVED.includes('CREATE TABLE IF NOT EXISTS vectors') && SCHEMA_VECTORS.includes('CREATE TABLE IF NOT EXISTS vectors'));
  for (const changed of [`${SCHEMA_DERIVED}-- 多一行註解\n`, SCHEMA_DERIVED.replace('CREATE TABLE', 'CREATE  TABLE'),
    SCHEMA_DERIVED.replace('tp_incremental INTEGER DEFAULT 0', 'tp_incremental INTEGER DEFAULT 0, extra TEXT'),
    SCHEMA_DERIVED.replace("DEFAULT 'public'", "DEFAULT 'pub  lic'")]) {
    const f = schemaFingerprints(changed, SCHEMA_VECTORS);
    assert.notEqual(f.schema, base.schema);
    assert.equal(f.vectors, base.vectors);
  }
  // 正規化會看成一樣的兩組字串常值，原文雜湊分得出來
  assert.notEqual(schemaFingerprints("CREATE TABLE t(x TEXT DEFAULT 'a  b');", '').schema, schemaFingerprints("CREATE TABLE t(x TEXT DEFAULT 'a b');", '').schema);
  assert.notEqual(schemaFingerprints("CREATE TABLE t(x TEXT DEFAULT 'a--one');", '').schema, schemaFingerprints("CREATE TABLE t(x TEXT DEFAULT 'a--two');", '').schema);
  const vec = schemaFingerprints(SCHEMA_DERIVED, SCHEMA_VECTORS.replace('vec BLOB', 'vec BLOB, norm REAL'));
  assert.equal(vec.schema, base.schema);
  assert.notEqual(vec.vectors, base.vectors);
});

// 做一個正常的庫檔，放一列向量，再把庫檔記的某個指紋改掉（等於「程式那邊的建表文字變了」）。
function storeWithVector(staleKey, { marker = true } = {}) {
  const root = mkTmp('upgrade-vec-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  fs.mkdirSync(cfg.opsDir);
  const ops = [...baseOps(), mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 })];
  fs.writeFileSync(path.join(cfg.opsDir, 'a.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  openStore(cfg).close();
  const db = new DatabaseSync(cfg.dbPath);
  db.prepare('INSERT INTO vectors(ref_id, kind, model, dim, vec) VALUES (?,?,?,?,?)').run('e1', 'entity', '示範模型', 2, new Uint8Array([1, 2]));
  // 記號：重建會清掉 applied 再重播，這一列（不在操作紀錄裡）就會不見
  if (marker) db.prepare('INSERT INTO applied(op_id, hlc) VALUES (?,?)').run('marker-not-an-op', '0');
  if (staleKey) db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('0000000000000000', staleKey);
  db.close();
  return cfg;
}
const peek = (dbPath) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return { vectors: db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n,
      marker: !!db.prepare("SELECT 1 AS x FROM applied WHERE op_id = 'marker-not-an-op'").get(),
      points: db.prepare("SELECT COUNT(*) AS n FROM time_points WHERE vacated = 0").get().n };
  } finally { db.close(); }
};

test('衍生表那段建表文字變了（schema 指紋不同，改註解也算）：清空重建，vectors 的列還在', (t) => {
  t.mock.method(console, 'warn', () => {});
  const cfg = storeWithVector('schema');
  openDb(cfg.dbPath).close();
  assert.deepEqual(peek(cfg.dbPath), { vectors: 1, marker: false, points: 0 }); // 衍生表清空了，向量還在
  assert.deepEqual(fingerprint(cfg.dbPath), SCHEMA_FINGERPRINT);
});

test('vectors 的定義變了（vectors 指紋不同）：只清向量表，其他表不動', (t) => {
  t.mock.method(console, 'warn', () => {});
  const cfg = storeWithVector('vectors');
  openDb(cfg.dbPath).close();
  assert.deepEqual(peek(cfg.dbPath), { vectors: 0, marker: true, points: 12 });
  assert.deepEqual(fingerprint(cfg.dbPath), SCHEMA_FINGERPRINT);
});

test('指紋都相同：向量與其他表都不動；格式版本不同時照舊連向量一起清', (t) => {
  t.mock.method(console, 'warn', () => {});
  const cfg = storeWithVector(null);
  openDb(cfg.dbPath).close();
  assert.deepEqual(peek(cfg.dbPath), { vectors: 1, marker: true, points: 12 });
  const db = new DatabaseSync(cfg.dbPath);
  db.exec('PRAGMA user_version = 3');
  db.close();
  openDb(cfg.dbPath).close();
  assert.deepEqual(peek(cfg.dbPath), { vectors: 0, marker: false, points: 0 });
});

// 重播語意版本（REPLAY_REV）：套用層的語意改過，舊快取裡照舊語意算出來的結果不能留著。
test('庫檔記的重播語意版本跟程式不同、或沒記過：開啟時清空衍生表重播，結果等於整份重建；向量保留；再開一次不重播', (t) => {
  t.mock.method(console, 'warn', () => {});
  const want = (() => { const mem = openDb(':memory:'); rebuildAll(mem, [...baseOps(), mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 })]); const d = dumpDb(mem); mem.close(); return d; })();
  for (const how of ['不同', '沒記過']) {
    // 不放 applied 的記號：那會讓補套自己觸發重建，就驗不到是重播語意版本觸發的
    const cfg = storeWithVector(how === '不同' ? 'replay_rev' : null, { marker: false });
    // 舊快取：衍生表的內容跟現在重播的結果不一樣（照舊語意算的）
    const db = new DatabaseSync(cfg.dbPath);
    db.exec("UPDATE entities SET name = '舊語意算出來的' WHERE id = 'e1'; DELETE FROM entities WHERE id = 'e2'");
    if (how === '沒記過') db.exec("DELETE FROM meta WHERE key = 'replay_rev'");
    db.close();
    let s = openStore(cfg);
    assert.deepEqual(dumpDb(s.db), want, how);
    s.close();
    assert.deepEqual(peek(cfg.dbPath), { vectors: 1, marker: false, points: 12 }, how);
    assert.equal(new DatabaseSync(cfg.dbPath, { readOnly: true }).prepare("SELECT value FROM meta WHERE key = 'replay_rev'").get().value, String(REPLAY_REV));
    // 再開一次：版本相同，不重播（在衍生表留一個記號，還在）
    const db2 = new DatabaseSync(cfg.dbPath);
    db2.exec("UPDATE entities SET summary = '記號' WHERE id = 'e1'");
    db2.close();
    s = openStore(cfg);
    assert.equal(s.db.prepare("SELECT summary FROM entities WHERE id = 'e1'").get().summary, '記號', how);
    s.close();
  }
});

// ---- 指紋相同但少了表 ----
test('指紋相同但少了一張裝衍生資料的表：整個清空重播，節點樹與清單一致（不是只補一張空表）', (t) => {
  t.mock.method(console, 'warn', () => {});
  // 不放記號：applied 跟操作紀錄完全對得上，補套那一層看不出少了東西，只能靠開庫時發現缺表
  const cfg = storeWithVector(null, { marker: false });
  const db = new DatabaseSync(cfg.dbPath);
  db.exec('DROP TABLE time_points'); // meta、applied 都留著
  db.close();
  const s = openStore(cfg);
  try {
    const ids = s.listTimePoints('s1').map((p) => p.id);
    assert.deepEqual(ids.slice(0, 3), ['t0', 'x', 't1']);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM time_points WHERE vacated = 0').get().n, 12);
    assert.deepEqual(JSON.parse(s.db.prepare("SELECT chapters_json FROM spaces WHERE id = 's1'").get().chapters_json), ids);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM applied').get().n, s.oplog.readAll().length);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 1); // 向量不受影響
  } finally { s.close(); }
});

test('指紋相同、表都在、只少索引：只補索引，不清空', (t) => {
  t.mock.method(console, 'warn', () => {});
  const cfg = storeWithVector(null);
  const db = new DatabaseSync(cfg.dbPath);
  db.exec('DROP INDEX time_points_tree');
  db.close();
  openDb(cfg.dbPath).close();
  assert.deepEqual(peek(cfg.dbPath), { vectors: 1, marker: true, points: 12 });
  const chk = new DatabaseSync(cfg.dbPath, { readOnly: true });
  assert.ok(chk.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = 'time_points_tree'").get());
  chk.close();
});

// ---- 沒記過 vectors 指紋的庫（較早的開發版本建的）----
test('沒記過指紋的庫：vectors 的實際欄位跟現在的定義相同就留著，不同就清掉重建', (t) => {
  t.mock.method(console, 'warn', () => {});
  const columns = (dbPath) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare('PRAGMA table_info(vectors)').all().map((c) => c.name); } finally { db.close(); }
  };
  const same = storeWithVector(null);
  let db = new DatabaseSync(same.dbPath);
  db.exec('DROP TABLE meta');
  db.close();
  openDb(same.dbPath).close();
  assert.deepEqual(peek(same.dbPath), { vectors: 1, marker: false, points: 0 }); // 衍生表清空（沒指紋），向量留著
  assert.deepEqual(fingerprint(same.dbPath), SCHEMA_FINGERPRINT);

  const other = storeWithVector(null);
  db = new DatabaseSync(other.dbPath);
  db.exec('DROP TABLE meta; DROP TABLE vectors; CREATE TABLE vectors(ref_id TEXT, vec BLOB)');
  db.prepare('INSERT INTO vectors(ref_id, vec) VALUES (?,?)').run('e1', new Uint8Array([1]));
  db.close();
  openDb(other.dbPath).close();
  assert.deepEqual(columns(other.dbPath), ['ref_id', 'kind', 'model', 'dim', 'vec']);
  assert.equal(peek(other.dbPath).vectors, 0);
  assert.deepEqual(fingerprint(other.dbPath), SCHEMA_FINGERPRINT);
});
