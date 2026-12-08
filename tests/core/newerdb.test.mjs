// 庫檔格式比程式新時：拒絕開啟、完全不動庫檔（防止舊程式清空已被新版升級的庫）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA_VERSION, NewerDbError } from '../../core/sqlite.mjs';
import { openStore, catchUp, replayOp } from '../../core/store.mjs';
import { rebuild } from '../../core/sync.mjs';

const BIN = path.resolve('bin/mycelium.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'newerdb-'));
const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const setVer = (f, v) => { const d = new DatabaseSync(f); d.exec(`PRAGMA user_version = ${v}`); d.close(); };
// 邏輯內容快照：user_version、所有資料表（含 applied、FTS 影子表）逐列內容、表清單。不含檔案位元組。
const dump = (f) => {
  const d = new DatabaseSync(f);
  try {
    const tables = d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
    const out = { user_version: d.prepare('PRAGMA user_version').get().user_version, tables, rows: {} };
    for (const t of tables) out.rows[t] = JSON.stringify(d.prepare(`SELECT * FROM "${t}" ORDER BY 1, 2`).all());
    return out;
  } finally { d.close(); }
};
const opsBytes = (dir) => JSON.stringify(fs.readdirSync(dir).sort().map((n) => [n, fs.statSync(path.join(dir, n)).isFile() ? fs.readFileSync(path.join(dir, n)).toString('base64') : 'dir']));
// 做一個有資料的正常庫，回傳路徑與可用的 id
function makeStore(keepOpen = false) {
  const root = tmp();
  const dbPath = path.join(root, 'c.db'); const opsDir = path.join(root, 'ops');
  const s = openStore({ dbPath, opsDir, autoCommit: false });
  s.createSpace({ id: 'demo', name: '示範', kind: 'story', timeAxis: 'chapter' });
  const a = s.upsertEntity('demo', { type: 'person', name: '林小雨' }).entityId;
  const b = s.upsertEntity('demo', { type: 'person', name: '黑袍人' }).entityId;
  const fact = s.remember('demo', { subjectId: a, predicate: '住在', objectText: '山上', audience: 'public' });
  s.mergeEntities('demo', b, a, '同一人');
  const ids = { a, b, fact: fact.factId, mergeId: s.listMerges('demo')[0].mergeId };
  if (!keepOpen) s.close();
  return { root, dbPath, opsDir, ids, store: keepOpen ? s : null };
}
const NEWER = SCHEMA_VERSION + 1;
const open = (x) => openStore({ dbPath: x.dbPath, opsDir: x.opsDir, autoCommit: false });

// 每個公開入口的呼叫方式；測試會核對它涵蓋了 Store 的全部函式
const WRITE_CALLS = (i) => ({
  createSpace: (s) => s.createSpace({ id: 's2', name: '二', kind: 'story', timeAxis: 'chapter' }),
  setChapters: (s) => s.setChapters('demo', ['一', '二']),
  upsertEntity: (s) => s.upsertEntity('demo', { type: 'person', name: '新來的人' }),
  addAlias: (s) => s.addAlias('demo', i.a, '小雨'),
  logEpisode: (s) => s.logEpisode('demo', { at: '一', source: '測試', audience: 'public', body: '一段紀錄', entityIds: [i.a] }),
  remember: (s) => s.remember('demo', { subjectId: i.a, predicate: '喜歡', objectText: '茶', audience: 'public' }),
  invalidate: (s) => s.invalidate('demo', i.fact, '二', '測試'),
  mergeEntities: (s) => s.mergeEntities('demo', i.a, i.b, '再併'),
  unmerge: (s) => s.unmerge('demo', i.mergeId),
  resolveMerge: (s) => s.resolveMerge('demo', i.mergeId),
  _emit: (s) => s._emit('create_space', 's3', { name: '三', kind: 'story', timeAxis: 'chapter' }),
});
const READ_CALLS = (i) => ({
  listSpaces: (s) => s.listSpaces(),
  findByHandle: (s) => s.findByHandle('demo', null, 'x'),
  listMerges: (s) => s.listMerges('demo'),
  recall: (s) => s.recall('demo', {}),
  getEntity: (s) => s.getEntity('demo', i.a, {}),
  search: (s) => s.search('demo', '林小雨', {}),
  timeline: (s) => s.timeline('demo', {}),
  neighbors: (s) => s.neighbors('demo', i.a, {}),
});
const NOT_ENTRY = new Set(['close', 'locked', 'resolve', 'markUnsupported']);

test('openDb 遇到較新格式：丟 NewerDbError，user_version、所有資料表逐列內容、表清單都不變', () => {
  const x = makeStore();
  setVer(x.dbPath, NEWER);
  const before = dump(x.dbPath);
  assert.ok(JSON.parse(before.rows.entities).length > 0);
  assert.throws(() => openDb(x.dbPath), (e) => {
    assert.ok(e instanceof NewerDbError);
    assert.equal(e.dbVersion, NEWER); assert.equal(e.supported, SCHEMA_VERSION); assert.equal(e.path, x.dbPath);
    assert.match(e.message, /升級 mycelium/); assert.match(e.message, /不要刪/);
    return true;
  });
  assert.deepEqual(dump(x.dbPath), before);
});

test('庫有未併入的 WAL（另一條連線寫了不關、不 checkpoint）：本版開啟被拒，內容不變', () => {
  const x = makeStore();
  const w = new DatabaseSync(x.dbPath);
  w.exec('PRAGMA journal_mode = WAL'); w.exec('PRAGMA wal_autocheckpoint = 0');
  w.exec("INSERT INTO spaces(id, name, kind, time_axis) VALUES ('wal', '只在WAL', 'story', 'chapter')");
  w.exec(`PRAGMA user_version = ${NEWER}`);
  assert.ok(fs.existsSync(x.dbPath + '-wal') && fs.statSync(x.dbPath + '-wal').size > 0);
  const before = dump(x.dbPath);
  assert.ok(before.rows.spaces.includes('只在WAL'));
  assert.throws(() => openDb(x.dbPath), NewerDbError);
  assert.throws(() => open(x), NewerDbError);
  assert.deepEqual(dump(x.dbPath), before);
  w.close();
});

test('openStore 遇到較新格式：丟 NewerDbError，庫與操作檔都不變', () => {
  const x = makeStore();
  setVer(x.dbPath, NEWER);
  const before = dump(x.dbPath); const ob = opsBytes(x.opsDir);
  assert.throws(() => open(x), NewerDbError);
  assert.deepEqual(dump(x.dbPath), before);
  assert.equal(opsBytes(x.opsDir), ob);
});

test('較舊格式照原樣升級重建（對照）', () => {
  const x = makeStore();
  setVer(x.dbPath, SCHEMA_VERSION - 1);
  const s = open(x);
  assert.equal(s.listSpaces().length, 1);
  s.close();
  assert.equal(new DatabaseSync(x.dbPath).prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
});

test('openDb 的交易內重讀：探測之後、交易之前版本被升級，仍丟 NewerDbError 且不清表', async () => {
  // 模擬沒拿操作鎖的競爭：舊庫（版本 SCHEMA-1）在 openDb 的探測通過後被另一連線升級。
  // 用 busy 的做法難以精準插入，這裡直接驗證交易內檢查：把版本設成較舊，另一條連線持有 IMMEDIATE 交易升級後提交，
  // 本連線等鎖後重讀要看到新版本。
  const x = makeStore();
  setVer(x.dbPath, SCHEMA_VERSION - 1);
  const before = dump(x.dbPath);
  const holder = path.join(x.root, 'holder.mjs');
  fs.writeFileSync(holder, `
    import { DatabaseSync } from 'node:sqlite';
    const d = new DatabaseSync(process.argv[2]);
    d.exec('PRAGMA busy_timeout = 5000');
    d.exec('BEGIN IMMEDIATE');
    process.stdout.write('LOCKED\\n');
    await new Promise((r) => setTimeout(r, 400));
    d.exec('PRAGMA user_version = ${NEWER}');
    d.exec('COMMIT');
    d.close();
  `);
  const child = spawn(process.execPath, [holder, x.dbPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  const hClosed = new Promise((res) => child.on('close', res));
  await new Promise((res) => child.stdout.once('data', res));
  assert.throws(() => openDb(x.dbPath), NewerDbError);
  await hClosed;
  const after = dump(x.dbPath);
  assert.equal(after.user_version, NEWER);
  assert.deepEqual(after.rows, before.rows);
});

test('CLI 各指令遇到較新格式：非零、印出訊息、庫與操作檔不變', () => {
  const x = makeStore();
  setVer(x.dbPath, NEWER);
  const before = dump(x.dbPath); const ob = opsBytes(x.opsDir);
  const env = { ...process.env, MYCELIUM_DB: x.dbPath, MYCELIUM_OPS: x.opsDir };
  const cmds = [['rebuild'], ['export', '--space', 'demo'], ['sync'], ['chapters', '--space', 'demo'],
    ['init', '--space', 'x', '--name', 'X', '--kind', 'story', '--axis', 'chapter'], ['mcp']];
  for (const args of cmds) {
    const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', input: '' });
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, /升級 mycelium/, args.join(' '));
  }
  assert.deepEqual(dump(x.dbPath), before);
  assert.equal(opsBytes(x.opsDir), ob);
});

test('Store 開著、庫被升到較新、操作檔大小不變：每個寫入入口都被拒，操作檔與庫內容不變', () => {
  const x = makeStore();
  const calls = WRITE_CALLS(x.ids);
  for (const [name, call] of Object.entries(calls)) {
    const s = open(x);
    setVer(x.dbPath, NEWER);
    const before = dump(x.dbPath); const ob = opsBytes(x.opsDir);
    assert.throws(() => call(s), NewerDbError, name);
    assert.deepEqual(dump(x.dbPath), before, name);
    assert.equal(opsBytes(x.opsDir), ob, name);
    s.close();
    setVer(x.dbPath, SCHEMA_VERSION);
  }
});

test('Store 開著、庫被升到較新：每個查詢入口都被拒', () => {
  const x = makeStore();
  for (const [name, call] of Object.entries(READ_CALLS(x.ids))) {
    const s = open(x);
    setVer(x.dbPath, NEWER);
    assert.throws(() => call(s), NewerDbError, name);
    s.close();
    setVer(x.dbPath, SCHEMA_VERSION);
  }
});

test('入口清單涵蓋 Store 的全部函式（新增方法沒列進來會失敗）', () => {
  const x = makeStore(true);
  const names = Object.entries(x.store).filter(([, f]) => typeof f === 'function').map(([k]) => k)
    .filter((k) => !NOT_ENTRY.has(k));
  const covered = new Set([...Object.keys(WRITE_CALLS(x.ids)), ...Object.keys(READ_CALLS(x.ids))]);
  assert.deepEqual(names.filter((k) => !covered.has(k)), []);
  x.store.close();
});

test('黏著：被拒一次之後，即使版本改回、也不重開，讀寫仍丟同一個錯', () => {
  const x = makeStore();
  const s = open(x);
  setVer(x.dbPath, NEWER);
  assert.throws(() => s.remember('demo', { subjectId: x.ids.a, predicate: '喜歡', objectText: '茶', audience: 'public' }), NewerDbError);
  setVer(x.dbPath, SCHEMA_VERSION);
  assert.throws(() => s.listSpaces(), NewerDbError);
  assert.throws(() => s.upsertEntity('demo', { type: 'person', name: '丙' }), NewerDbError);
  s.close();
});

test('操作檔大小有變（別的程序寫過）時的增量補套也被拒，applied 不變', () => {
  const x = makeStore();
  const s = open(x);
  // 另一個 Store 共用同一個操作目錄、各用自己的庫，寫一筆讓操作檔變大
  const other = openStore({ dbPath: path.join(x.root, 'other.db'), opsDir: x.opsDir, autoCommit: false });
  other.upsertEntity('demo', { type: 'person', name: '別處來的人' });
  other.close();
  setVer(x.dbPath, NEWER);
  const before = dump(x.dbPath);
  assert.throws(() => s.upsertEntity('demo', { type: 'person', name: '丙' }), NewerDbError);
  assert.deepEqual(dump(x.dbPath), before);
  s.close();
});

test('獨立呼叫 catchUp 與 rebuild 遇到較新的庫：被拒，rebuild 之後寫入仍被拒（黏著）', () => {
  const x = makeStore();
  const s = open(x);
  setVer(x.dbPath, NEWER);
  const before = dump(x.dbPath);
  assert.throws(() => catchUp({ db: s.db, oplog: s.oplog, hlc: s.hlc }), NewerDbError);
  assert.throws(() => rebuild(s), NewerDbError);
  assert.throws(() => s.remember('demo', { subjectId: x.ids.a, predicate: '喜歡', objectText: '茶', audience: 'public' }), NewerDbError);
  assert.deepEqual(dump(x.dbPath), before);
  s.close();
});

test('真正的兩個程序：甲開著，乙（本程序）把版本改新，甲寫入被拒、操作檔不變', async () => {
  const x = makeStore();
  const script = path.join(x.root, 'a.mjs');
  fs.writeFileSync(script, `
    import readline from 'node:readline';
    import { openStore } from ${JSON.stringify(path.resolve('core/store.mjs'))};
    const s = openStore({ dbPath: process.argv[2], opsDir: process.argv[3], autoCommit: false });
    const rl = readline.createInterface({ input: process.stdin });
    console.log('READY');
    rl.on('line', () => {
      try { s.remember('demo', { subjectId: process.argv[4], predicate: '喜歡', objectText: '茶', audience: 'public' }); console.log('WROTE'); }
      catch (e) { console.log('REFUSED ' + e.name); }
      s.close(); process.exit(0);
    });
  `);
  const child = spawn(process.execPath, [script, x.dbPath, x.opsDir, x.ids.a], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; });
  const closed = new Promise((res) => child.on('close', res));
  const until = (re) => new Promise((res, rej) => {
    const t = setInterval(() => { if (re.test(out)) { clearInterval(t); clearTimeout(k); res(); } }, 20);
    const k = setTimeout(() => { clearInterval(t); rej(new Error('逾時：' + out)); }, 8000);
  });
  await until(/READY/);
  setVer(x.dbPath, NEWER);
  const before = dump(x.dbPath); const ob = opsBytes(x.opsDir);
  child.stdin.write('go\n');
  await until(/REFUSED|WROTE/);
  assert.match(out, /REFUSED NewerDbError/);
  await closed;
  assert.deepEqual(dump(x.dbPath), before);
  assert.equal(opsBytes(x.opsDir), ob);
});

test('replayOp：NewerDbError 不被當成一般錯誤略過，也不記進 applied', () => {
  const x = makeStore();
  const real = new DatabaseSync(x.dbPath);
  let n = 0;
  const db = new Proxy(real, { get: (t, k) => (k === 'prepare'
    ? (sql) => { if (n++ === 0) throw new NewerDbError(NEWER, SCHEMA_VERSION, x.dbPath); return t.prepare(sql); }
    : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
  const before = dump(x.dbPath);
  const op = { id: 'zz-1', dev: 'd', hlc: '1900000000000-0000-d', type: 'create_space', space: 'q', data: { name: 'q', kind: 'story', timeAxis: 'chapter' } };
  assert.throws(() => replayOp(db, op), NewerDbError);
  assert.deepEqual(dump(x.dbPath), before);
  real.close();
});
