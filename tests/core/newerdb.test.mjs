// 庫檔格式比程式新時：拒絕開啟、完全不動庫檔（防止舊程式清空已被新版升級的庫）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA_VERSION, NewerDbError, _hooks } from '../../core/sqlite.mjs';
import { openStore, catchUp, replayOp } from '../../core/store.mjs';
import { rebuild } from '../../core/sync.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { everyone } from './helpers/everyone.mjs';

const BIN = path.resolve('bin/mycelium.mjs');
const tmp = () => mkTmp('newerdb-');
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
  insertTimePoint: (s) => s.insertTimePoint('demo', { id: '零', after: null }),
  updateTimePoint: (s) => s.updateTimePoint('demo', '零', { label: '序' }),
  moveTimePoint: (s) => s.moveTimePoint('demo', '零', { after: null }),
  removeTimePoint: (s) => s.removeTimePoint('demo', '零'),
  createUnit: (s) => s.createUnit('demo', { kind: 'work', title: '示範作品' }),
  updateUnit: (s) => s.updateUnit('demo', '作品', { title: '改名' }),
  moveUnit: (s) => s.moveUnit('demo', '卷', { after: null }),
  createRoute: (s) => s.createRoute('demo', { name: '乙線', forkAt: 'c1' }),
  updateRoute: (s) => s.updateRoute('demo', '乙線', { name: '丙線' }),
  listRoutes: (s) => s.listRoutes('demo'),
  upsertEntity: (s) => s.upsertEntity('demo', { type: 'person', name: '新來的人' }),
  addAlias: (s) => s.addAlias('demo', i.a, '小雨'),
  logEpisode: (s) => s.logEpisode('demo', { at: '一', source: '測試', audience: 'public', body: '一段紀錄', entityIds: [i.a] }),
  setNoProactive: (s) => s.setNoProactive('demo', { kind: 'fact', refId: i.fact, audience: 'public' }),
  remember: (s) => s.remember('demo', { subjectId: i.a, predicate: '喜歡', objectText: '茶', audience: 'public' }),
  invalidate: (s) => s.invalidate('demo', i.fact, '二', '測試'),
  diverge: (s) => s.diverge('demo', i.fact, { at: '二', work: 'x', audience: 'public', objectText: '咖啡' }),
  supersede: (s) => s.supersede('demo', i.fact, { at: '二', audience: 'public', objectText: '咖啡' }),
  correct: (s) => s.correct('demo', i.fact, { fact: { objectText: '紅茶' }, reason: '聽錯了', audience: 'public' }),
  markDocSynced: (s) => s.markDocSynced('demo', i.fact),
  decide: (s) => s.decide('demo', i.fact, { channel: 'cli', ref: 'tty:測試', by: '作者', at: '一' }),
  reject: (s) => s.reject('demo', i.fact, { channel: 'cli', ref: 'tty:測試', by: '作者', at: '一' }),
  reopen: (s) => s.reopen('demo', i.fact),
  emitBatch: (s) => s.emitBatch('demo', [{ type: 'create_entity', data: { entityId: 'bt', type: 'person', name: '庚某' } }]),
  mergeEntities: (s) => s.mergeEntities('demo', i.a, i.b, '再併'),
  unmerge: (s) => s.unmerge('demo', i.mergeId),
  resolveMerge: (s) => s.resolveMerge('demo', i.mergeId),
  resolveConflict: (s) => s.resolveConflict('demo', 'none', 'keep_first'),
  _emit: (s) => s._emit('create_space', 's3', { name: '三', kind: 'story', timeAxis: 'chapter' }),
});
const READ_CALLS = (i) => ({
  listSpaces: (s) => s.listSpaces(),
  findByHandle: (s) => s.findByHandle('demo', null, 'x'),
  listMerges: (s) => s.listMerges('demo'),
  listConflicts: (s) => s.listConflicts('demo', { audiences: everyone(s) }),
  affectedFacts: (s) => s.affectedFacts('demo', { audiences: ['public'] }),
  listRepairs: (s) => s.listRepairs('demo', { audiences: ['public'] }),
  findBySource: (s) => s.findBySource('demo', '設定/人物.md', `sha256:${'a'.repeat(64)}`, { audiences: ['public'] }),
  sourceFacts: (s) => s.sourceFacts('demo', { audiences: ['public'] }),
  authorSourceFacts: (s) => s.authorSourceFacts('demo'),
  caseCheck: (s) => s.caseCheck('demo', { audiences: ['public'] }),
  sceneBrief: (s) => s.sceneBrief('demo', { present: [i.a], audiences: ['public'] }),
  openThreads: (s) => s.openThreads('demo', { unitId: 'x', audiences: ['public'] }),
  whoKnows: (s) => s.whoKnows('demo', { factId: i.fact, audiences: ['public'] }),
  knowledgeOf: (s) => s.knowledgeOf('demo', { entityId: i.a, audiences: ['public'] }),
  casebook: (s) => s.casebook('demo', { view: 'statements', audiences: ['public'] }),
  listReview: (s) => s.listReview('demo', { audiences: ['public'] }),
  authorBlockers: (s) => s.authorBlockers('demo', i.fact),
  listTimePoints: (s) => s.listTimePoints('demo'),
  listUnits: (s) => s.listUnits('demo'),
  getUnit: (s) => s.getUnit('demo', '作品', {}),
  listEvents: (s) => s.listEvents('demo', i.fact, { audiences: ['public'] }),
  recall: (s) => s.recall('demo', {}),
  isNoProactive: (s) => s.isNoProactive('demo', 'fact', i.fact),
  listNoProactive: (s) => s.listNoProactive('demo', { audiences: ['public'] }),
  getEntity: (s) => s.getEntity('demo', i.a, {}),
  search: (s) => s.search('demo', '林小雨', {}),
  timeline: (s) => s.timeline('demo', {}),
  neighbors: (s) => s.neighbors('demo', i.a, {}),
  resolve: (s) => s.resolve(i.a),
});
// 真的不讀庫的函式才能列為例外，逐一寫理由：
// close：只關連線，不讀不寫。locked：包裝函式，進入最外層時自己 checkDb。markUnsupported：只改記憶體裡的黏著狀態。
const NOT_ENTRY = new Set(['close', 'locked', 'markUnsupported']);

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

test('openDb 的交易內重讀：探測通過、進交易前別的程序升級，交易內重讀仍拒絕且不清表', () => {
  // 舊庫走遷移路徑。掛鉤在「探測與首次讀版本都通過、BEGIN IMMEDIATE 之前」呼叫，用另一個子程序（同步）升級庫。
  const x = makeStore();
  setVer(x.dbPath, SCHEMA_VERSION - 1);
  const before = dump(x.dbPath);
  const bumper = path.join(x.root, 'bump.mjs');
  fs.writeFileSync(bumper, `import { DatabaseSync } from 'node:sqlite';
    const d = new DatabaseSync(process.argv[2]); d.exec('PRAGMA user_version = ${NEWER}'); d.close();`);
  let hooked = 0;
  _hooks.beforeMigrate = () => {
    hooked++;
    const r = spawnSync(process.execPath, [bumper, x.dbPath], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  try {
    assert.throws(() => openDb(x.dbPath), NewerDbError);
  } finally { _hooks.beforeMigrate = null; }
  assert.equal(hooked, 1); // 確實走到了「探測通過」之後
  const after = dump(x.dbPath);
  assert.equal(after.user_version, NEWER);
  assert.deepEqual(after.rows, before.rows);
});

test('格式相同的庫：另一條連線持有寫鎖不放，openDb 仍立即成功（不搶寫鎖）', () => {
  const x = makeStore();
  const holder = new DatabaseSync(x.dbPath);
  holder.exec('BEGIN IMMEDIATE');
  try {
    const t0 = Date.now();
    const db = openDb(x.dbPath);
    assert.ok(Date.now() - t0 < 1500, `耗時 ${Date.now() - t0} ms`);
    db.close();
  } finally { holder.exec('ROLLBACK'); holder.close(); }
});

test('replayOp 直接呼叫、庫是較新格式：被拒，資料表與 applied 不變', () => {
  const x = makeStore();
  setVer(x.dbPath, NEWER);
  const before = dump(x.dbPath);
  const db = new DatabaseSync(x.dbPath);
  const op = { id: 'zz-1', dev: 'd', hlc: '1900000000000-0000-d', type: 'create_space', space: 'q', data: { name: 'q', kind: 'story', timeAxis: 'chapter' } };
  assert.throws(() => replayOp(db, op), NewerDbError);
  db.close();
  assert.deepEqual(dump(x.dbPath), before);
});

test('讀操作檔期間庫被升版後：catchUp 拒絕補套，什麼都不寫', () => {
  const x = makeStore();
  const s = open(x);
  const other = openStore({ dbPath: path.join(x.root, 'other.db'), opsDir: x.opsDir, autoCommit: false });
  other.upsertEntity('demo', { type: 'person', name: '別處來的人' });
  other.close();
  const before = dump(x.dbPath);
  // 檢查之後、讀完操作檔之時：別的連線把庫升級
  const oplog = new Proxy(s.oplog, { get: (t, k) => (k === 'readAll'
    ? () => { setVer(x.dbPath, NEWER); return t.readAll(); }
    : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
  assert.throws(() => catchUp({ db: s.db, oplog, hlc: s.hlc }), NewerDbError);
  const after = dump(x.dbPath);
  assert.equal(after.user_version, NEWER);
  assert.deepEqual(after.rows, before.rows);
  s.close();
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
  let first;
  try { s.remember('demo', { subjectId: x.ids.a, predicate: '喜歡', objectText: '茶', audience: 'public' }); } catch (e) { first = e; }
  assert.ok(first instanceof NewerDbError);
  setVer(x.dbPath, SCHEMA_VERSION);
  for (const call of [() => s.listSpaces(), () => s.upsertEntity('demo', { type: 'person', name: '丙' }), () => s.resolve(x.ids.a)]) {
    let again;
    try { call(); } catch (e) { again = e; }
    assert.strictEqual(again, first); // 同一個錯誤物件，不是重新判斷出來的
  }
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
    import { openStore } from ${JSON.stringify(pathToFileURL(path.resolve('core/store.mjs')).href)};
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
  let exit = null;
  const closed = new Promise((res) => child.on('close', (code) => { exit = code; res(code); }));
  const until = (re) => new Promise((res, rej) => {
    const t = setInterval(() => {
      if (re.test(out)) { clearInterval(t); clearTimeout(k); res(); }
      // 甲提早結束（例如匯入失敗）就立刻報錯，不要等到逾時才看出來
      else if (exit !== null) { clearInterval(t); clearTimeout(k); rej(new Error(`甲提早結束（結束碼 ${exit}）：` + out)); }
    }, 20);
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

test('replayOp 的轉拋（Proxy 注入，只證明轉拋，不是防線的證明）：NewerDbError 不被略過也不記 applied', () => {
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

test('catchUp 補套到第 N 筆才遇到版本變新：前面的筆數也一起回滾（外層 SAVEPOINT）', () => {
  const x = makeStore();
  const s = open(x);
  const other = openStore({ dbPath: path.join(x.root, 'other.db'), opsDir: x.opsDir, autoCommit: false });
  for (const n of ['甲', '乙', '丙']) other.upsertEntity('demo', { type: 'person', name: n + '來的人' });
  other.close();
  const before = dump(x.dbPath);
  let selects = 0;
  const db = new Proxy(s.db, { get: (t, k) => (k === 'prepare'
    ? (sql) => {
      // 第二筆操作開始套用時（在交易內）把版本改新：第三筆的檢查會擋下
      if (/^SELECT 1 FROM applied/.test(sql) && ++selects === 2) t.exec(`PRAGMA user_version = ${NEWER}`);
      return t.prepare(sql);
    }
    : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
  assert.throws(() => catchUp({ db, oplog: s.oplog, hlc: s.hlc }), NewerDbError);
  assert.ok(selects >= 2);
  assert.deepEqual(dump(x.dbPath), before); // 前兩筆已套用的也回滾，applied 與各表都沒變
  s.close();
});

test('replayOp：同一個 db 物件 close 再 open 之後仍正確套用，不被當壞操作略過', () => {
  const x = makeStore();
  const db = new DatabaseSync(x.dbPath);
  const mk = (id, sp) => ({ id, dev: 'd', hlc: `19000000000${id.slice(-2)}-0000-d`, type: 'create_space', space: sp, data: { name: sp, kind: 'story', timeAxis: 'chapter' } });
  replayOp(db, mk('zz-11', 'q1'));
  db.close(); db.open();
  const warn = console.warn; let warned = 0; console.warn = () => { warned++; };
  try { replayOp(db, mk('zz-12', 'q2')); } finally { console.warn = warn; }
  assert.equal(warned, 0);
  const ids = db.prepare('SELECT id FROM spaces ORDER BY id').all().map((r) => r.id);
  assert.ok(ids.includes('q1') && ids.includes('q2'));
  assert.equal(db.prepare("SELECT COUNT(*) c FROM applied WHERE op_id IN ('zz-11','zz-12')").get().c, 2);
  db.close();
});

test('replayOp：版本檢查語句本身出錯（連線已關）往外拋，不記進 applied', () => {
  const x = makeStore();
  const db = new DatabaseSync(x.dbPath);
  let n = 0;
  const prox = new Proxy(db, { get: (t, k) => (k === 'prepare'
    ? (sql) => { if (/PRAGMA user_version/.test(sql)) { n++; throw new Error('statement has been finalized'); } return t.prepare(sql); }
    : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
  const op = { id: 'zz-21', dev: 'd', hlc: '1900000000021-0000-d', type: 'create_space', space: 'q3', data: { name: 'q', kind: 'story', timeAxis: 'chapter' } };
  assert.throws(() => replayOp(prox, op), /讀取資料庫格式版本失敗/);
  assert.equal(n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM applied WHERE op_id = 'zz-21'").get().c, 0);
  db.close();
});

test('快速路徑要求索引也齊全：缺索引時 openDb 補回；齊全時持寫鎖仍立即成功', () => {
  const x = makeStore();
  const d = new DatabaseSync(x.dbPath);
  d.exec('DROP INDEX facts_subject');
  d.close();
  const db = openDb(x.dbPath);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'facts_subject'").get());
  db.close();
  const holder = new DatabaseSync(x.dbPath);
  holder.exec('BEGIN IMMEDIATE');
  try {
    const t0 = Date.now();
    openDb(x.dbPath).close();
    assert.ok(Date.now() - t0 < 1500);
  } finally { holder.exec('ROLLBACK'); holder.close(); }
});
