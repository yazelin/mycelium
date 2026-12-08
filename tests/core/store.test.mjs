import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore, rebuildAll, catchUp } from '../../core/store.mjs';
import { UnsupportedOpError, OP_VERSION } from '../../core/apply.mjs';
import { rebuild } from '../../core/sync.mjs';
import { openDb } from '../../core/sqlite.mjs';
import { mkTmp } from './helpers/tmp.mjs';

process.env.GIT_AUTHOR_NAME = '測試';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = '測試';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

const mkdirs = () => {
  const root = mkTmp('store-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const SP = 'demo';
function seed(s) {
  s.createSpace({ id: SP, name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一', '二'] });
  const a = s.upsertEntity(SP, { type: 'person', name: '林小雨' }).entityId;
  const b = s.upsertEntity(SP, { type: 'person', name: '白衣客' }).entityId;
  const f = s.remember(SP, { subjectId: a, predicate: '師父', objectEntity: b, validFrom: '一', audience: 'public', author: 'test' });
  return { a, b, f };
}

test('寫入後重開同一路徑，資料都在', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { a, b, f } = seed(s);
  s.close();
  const s2 = openStore(cfg);
  assert.equal(s2.db.prepare('SELECT name FROM entities WHERE id=?').get(a).name, '林小雨');
  assert.equal(s2.db.prepare('SELECT object_entity o FROM facts WHERE id=?').get(f.factId).o, b);
  assert.equal(s2.listSpaces().length, 1);
  s2.close();
});

test('刪掉 SQLite 檔再開，由操作重建', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { f } = seed(s);
  s.close();
  fs.rmSync(cfg.dbPath);
  const s2 = openStore(cfg);
  assert.ok(s2.db.prepare('SELECT 1 FROM facts WHERE id=?').get(f.factId));
  s2.close();
});

test('重開後新操作的時鐘晚於既有操作', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  seed(s);
  s.close();
  const s2 = openStore(cfg);
  const before = s2.oplog.readAll().map((o) => o.hlc).sort().at(-1);
  s2.upsertEntity(SP, { type: 'person', name: '黑袍人' });
  const last = s2.oplog.readAll().at(-1);
  assert.ok(last.hlc > before);
  s2.close();
});

test('upsertEntity 回傳重複候選；有 entityId 時只更新', () => {
  const s = openStore(mkdirs());
  const { a } = seed(s);
  const r = s.upsertEntity(SP, { type: 'person', name: '林 小雨' });
  assert.equal(r.created, true);
  assert.ok(r.candidates.some((c) => c.entityId === a && c.why === 'name'));
  const u = s.upsertEntity(SP, { entityId: a, type: 'person', name: '林小雨', summary: '劍客學徒' });
  assert.equal(u.created, false);
  assert.equal(s.db.prepare('SELECT summary FROM entities WHERE id=?').get(a).summary, '劍客學徒');
  s.addAlias(SP, a, '落雨劍客');
  const r2 = s.upsertEntity(SP, { type: 'person', name: '落雨劍客' });
  assert.ok(r2.candidates.some((c) => c.entityId === a && c.why === 'alias'));
  s.close();
});

test('remember 回傳同類仍成立的事實', () => {
  const s = openStore(mkdirs());
  const { a, f } = seed(s);
  const black = s.upsertEntity(SP, { type: 'person', name: '黑袍人' }).entityId;
  const r = s.remember(SP, { subjectId: a, predicate: '師父', objectEntity: black, validFrom: '二', audience: 'public', author: 'test' });
  assert.ok(r.sameKindActive.some((x) => x.factId === f.factId));
  s.invalidate(SP, f.factId, '二');
  const r2 = s.remember(SP, { subjectId: a, predicate: '師父', objectText: '城主', validFrom: '二', audience: 'public', author: 'test' });
  assert.ok(!r2.sameKindActive.some((x) => x.factId === f.factId));
  s.close();
});

test('壞的 audience 在寫檔前就被擋下', () => {
  const s = openStore(mkdirs());
  const { a } = seed(s);
  const n = s.oplog.readAll().length;
  assert.throws(() => s.remember(SP, { subjectId: a, predicate: 'x', objectText: 'y', validFrom: '一', audience: 'private', author: 't' }), /未知的可見範圍/);
  assert.equal(s.oplog.readAll().length, n);
  s.close();
});

test('addAlias 太短丟錯；findByHandle', () => {
  const s = openStore(mkdirs());
  const { a } = seed(s);
  assert.throws(() => s.addAlias(SP, a, '小'), /別名至少兩個字/);
  s.addAlias(SP, a, '@xiaoyu', { platform: 'line', isHandle: true });
  assert.deepEqual(s.findByHandle(SP, 'line', '@XiaoYu'), { entityId: a, resolvedId: a });
  assert.equal(s.findByHandle(SP, 'line', '@nobody'), null);
  s.close();
});

test('合併、resolve、unmerge；自併與迴圈被拒', () => {
  const s = openStore(mkdirs());
  const { a, b } = seed(s);
  assert.throws(() => s.mergeEntities(SP, a, a, 'x'), /不能把人物併到自己/);
  const m = s.mergeEntities(SP, a, b, '同一人');
  assert.equal(s.resolve(a), b);
  assert.throws(() => s.mergeEntities(SP, b, a, 'x'), /這個合併會形成迴圈/);
  s.unmerge(SP, m);
  assert.equal(s.resolve(a), a);
  s.close();
});

test('未套用的操作比已套用的舊：整個重建，結果等於排序後重播', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { f } = seed(s);
  s.close();
  // 另一台裝置較舊的操作：取代林小雨的師父事實。依排序重播時該事實尚不存在，所以不會被取代；
  // 若只是照到達順序就地套用，舊事實會被錯誤地標失效。
  const old = { id: '00OLD', dev: 'ZZZ', hlc: '0000000000001-0000-ZZZ', type: 'remember', space: SP,
    data: { factId: 'oldfact', subjectId: 'x', predicate: '師父', objectText: '城主', validFrom: '二',
      audience: 'public', author: 'test', supersedes: [f.factId] } };
  fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), JSON.stringify(old) + '\n');
  const s2 = openStore(cfg);
  assert.ok(s2.db.prepare('SELECT 1 FROM facts WHERE id=?').get('oldfact'));
  const row = s2.db.prepare('SELECT valid_to, superseded_by FROM facts WHERE id=?').get(f.factId);
  assert.equal(row.valid_to, null);
  assert.equal(row.superseded_by, null);
  s2.close();
});

test('未套用的操作都比已套用的新：就地補套，不清空既有資料', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { a } = seed(s);
  // 哨兵列：重建會清掉 overwrites 與 applied，補套則不會
  s.db.prepare("INSERT INTO overwrites(id, entity_id, field, old_value, new_value, hlc) VALUES ('sentinel',?,?,?,?,?)")
    .run(a, 'name', 'x', 'y', '0');
  s.db.prepare("INSERT INTO vectors(ref_id, kind, model, dim, vec) VALUES ('v1','entity','m',1,x'00')").run();
  s.close();
  const fresh = { id: '99NEW', dev: 'ZZZ', hlc: '9999999999999-0000-ZZZ', type: 'create_entity', space: SP,
    data: { entityId: 'new1', type: 'person', name: '城主' } };
  fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), JSON.stringify(fresh) + '\n');
  const s2 = openStore(cfg);
  assert.ok(s2.db.prepare('SELECT 1 FROM entities WHERE id=?').get('new1'));
  assert.ok(s2.db.prepare("SELECT 1 FROM overwrites WHERE id='sentinel'").get());
  assert.ok(s2.db.prepare("SELECT 1 FROM vectors WHERE ref_id='v1'").get());
  s2.close();
});

// ---- C1：毒操作 ----
test('upsertEntity 缺 type 或 name 丟錯，主本沒有新行，重開正常', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  seed(s);
  const n = s.oplog.readAll().length;
  assert.throws(() => s.upsertEntity(SP, { name: '城主' }), /type/);
  assert.throws(() => s.upsertEntity(SP, { type: 'person' }), /name/);
  assert.equal(s.oplog.readAll().length, n);
  s.close();
  const s2 = openStore(cfg);
  assert.equal(s2.oplog.readAll().length, n);
  s2.close();
});

test('套用失敗的操作不寫進主本（先套用、成功才 append）', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { a } = seed(s);
  const n = s.oplog.readAll().length;
  assert.throws(() => s._emit('update_entity', SP, { entityId: a, field: 'bogus', value: 'x' }), /未知的實體欄位/);
  assert.equal(s.oplog.readAll().length, n);
  s.close();
  const s2 = openStore(cfg);
  assert.equal(s2.db.prepare('SELECT name FROM entities WHERE id=?').get(a).name, '林小雨');
  s2.close();
});

test('主本裡套用不了的操作：重開時略過並 warn，其餘資料正常', (t) => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { a } = seed(s);
  s.close();
  const bad = { id: '01BAD', dev: 'ZZZ', hlc: '9999999999990-0000-ZZZ', type: 'update_entity', space: SP,
    data: { entityId: a, field: 'bogus', value: 'x' } };
  const good = { id: '01GOOD', dev: 'ZZZ', hlc: '9999999999991-0000-ZZZ', type: 'create_entity', space: SP,
    data: { entityId: 'new1', type: 'person', name: '城主' } };
  fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), [bad, good].map((o) => JSON.stringify(o) + '\n').join(''));
  const warn = t.mock.method(console, 'warn', () => {});
  const s2 = openStore(cfg);
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes('01BAD')));
  assert.ok(s2.db.prepare('SELECT 1 FROM entities WHERE id=?').get('new1'));
  assert.equal(s2.db.prepare('SELECT name FROM entities WHERE id=?').get(a).name, '林小雨');
  s2.close();
  const s3 = openStore(cfg); // 再開一次也不丟錯
  assert.ok(s3.db.prepare('SELECT 1 FROM entities WHERE id=?').get('new1'));
  s3.close();
});

test('章節軸寫入未知章節被拒且不寫入', () => {
  const s = openStore(mkdirs());
  const { a, f } = seed(s);
  const n = s.oplog.readAll().length;
  const base = { subjectId: a, predicate: '有', objectText: '劍', audience: 'public', author: 't' };
  assert.throws(() => s.remember(SP, { ...base, validFrom: '九' }), /未知的章節：九/);
  assert.throws(() => s.remember(SP, { ...base, validFrom: '一', validTo: '九' }), /未知的章節：九/);
  assert.throws(() => s.invalidate(SP, f.factId, '九'), /未知的章節：九/);
  assert.throws(() => s.logEpisode(SP, { at: '九', source: 'x', audience: 'public', body: 'b' }), /未知的章節：九/);
  assert.equal(s.oplog.readAll().length, n);
  s.close();
});

test('setChapters 不准移除已被用到的章節', () => {
  const s = openStore(mkdirs());
  seed(s);
  assert.throws(() => s.setChapters(SP, ['二']), /一/);
  s.setChapters(SP, ['一', '二', '三']);
  assert.deepEqual(JSON.parse(s.listSpaces()[0].chapters_json), ['一', '二', '三']);
  s.close();
});

// ---- I3：多程序同時使用同一個 db 與 ops ----
test('兩個 Store 交錯寫入：時鐘嚴格遞增、沒有重複、重開一致', (t) => {
  const cfg = mkdirs();
  const fixed = Date.now();
  t.mock.method(Date, 'now', () => fixed); // 同一毫秒內交錯寫入，最容易撞出相同的時鐘
  const s1 = openStore(cfg);
  const s2 = openStore(cfg);
  s1.createSpace({ id: SP, name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一', '二'] });
  const ids = [];
  for (let i = 0; i < 10; i++) {
    ids.push(s1.upsertEntity(SP, { type: 'person', name: `林小雨${i}` }).entityId);
    ids.push(s2.upsertEntity(SP, { type: 'person', name: `白衣客${i}` }).entityId);
  }
  const ops = s1.oplog.readAll();
  const hlcs = ops.map((o) => o.hlc);
  for (let i = 1; i < hlcs.length; i++) assert.ok(hlcs[i] > hlcs[i - 1], `第 ${i} 筆時鐘沒有遞增：${hlcs[i - 1]} ${hlcs[i]}`);
  assert.equal(new Set(ops.map((o) => o.id)).size, ops.length);
  for (const id of ids) {
    assert.ok(s1.db.prepare('SELECT 1 FROM entities WHERE id=?').get(id));
    assert.ok(s2.db.prepare('SELECT 1 FROM entities WHERE id=?').get(id));
  }
  assert.equal(s1.db.prepare('SELECT COUNT(*) n FROM applied').get().n, ops.length);
  s1.close(); s2.close();
  assert.ok(!fs.existsSync(path.join(cfg.opsDir, '.lock')));
  assert.match(fs.readFileSync(path.join(cfg.opsDir, '.gitignore'), 'utf8'), /^\.lock$/m);
});

test('另一個程序套用了時鐘較快的遠端操作後，這邊下一筆寫入仍排在後面', () => {
  const cfg = mkdirs();
  const mcp = openStore(cfg); // 長駐的 MCP server
  const { a } = seed(mcp);
  // 另一台裝置（時鐘快 10 分鐘）改了摘要；命令列 sync（另一個程序）把它拉進來
  const fut = `${String(Date.now() + 600000).padStart(13, '0')}-0000-OTHERDEV`;
  fs.writeFileSync(path.join(cfg.opsDir, 'other-OTHERDEV.jsonl'), JSON.stringify({ id: '01ZZZZZZZZZZZZZZZZZZZZZZZZ', dev: 'OTHERDEV',
    hlc: fut, type: 'update_entity', space: SP, data: { entityId: a, field: 'summary', value: '遠端的舊改動' } }) + '\n');
  const cli = openStore(cfg);
  cli.close();
  mcp.upsertEntity(SP, { entityId: a, summary: '本機最新改動' });
  assert.equal(mcp.db.prepare('SELECT summary FROM entities WHERE id=?').get(a).summary, '本機最新改動');
  assert.ok(mcp.oplog.readAll().filter((o) => o.dev === mcp.device).at(-1).hlc > fut);
  mcp.close();
});

test('殘留超過 60 秒的鎖檔視為殘留並移除', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const lock = path.join(cfg.opsDir, '.lock');
  fs.writeFileSync(lock, 'old');
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(lock, old, old);
  seed(s);
  assert.ok(!fs.existsSync(lock));
  s.close();
});

test('同 pid 重啟留下的鎖（pid 是自己、token 不是本程序持有、一小時前）：openStore 能取得', async () => {
  const { LOCK_HOST } = await import('../../core/oplog.mjs');
  const cfg = mkdirs();
  openStore(cfg).close();
  const lock = path.join(cfg.opsDir, '.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, tid: 0, host: LOCK_HOST, token: 'crashed-run' }));
  const old = new Date(Date.now() - 3600000);
  fs.utimesSync(lock, old, old);
  const t = Date.now();
  const s = openStore(cfg);
  assert.ok(Date.now() - t < 5000);
  s.close();
  assert.ok(!fs.existsSync(lock));
});

test('兩個子程序同時寫同一個 db 與 ops：全部寫進、時鐘不重複', async () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  s.createSpace({ id: SP, name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['一'] });
  s.close();
  const storeUrl = new URL('../../core/store.mjs', import.meta.url).href;
  const code = (tag) => `const { openStore } = await import(${JSON.stringify(storeUrl)});
    const s = openStore(${JSON.stringify(cfg)});
    for (let i = 0; i < 15; i++) s.upsertEntity('${SP}', { type: 'person', name: '${tag}' + i });
    s.close();`;
  const { spawn } = await import('node:child_process');
  const run = (tag) => new Promise((res, rej) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code(tag)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (c) => (c === 0 ? res() : rej(new Error(err))));
  });
  await Promise.all([run('林小雨'), run('白衣客')]);
  const s2 = openStore(cfg);
  const ops = s2.oplog.readAll();
  assert.equal(ops.length, 31);
  assert.equal(new Set(ops.map((o) => o.hlc)).size, 31);
  assert.equal(s2.db.prepare('SELECT COUNT(*) n FROM entities').get().n, 30);
  assert.equal(s2.db.prepare('SELECT COUNT(*) n FROM applied').get().n, 31);
  s2.close();
});

// ---- I4：rebuildAll 包在交易裡 ----
test('rebuildAll 中途失敗：回滾，舊資料保留', () => {
  const s = openStore(mkdirs());
  const { a } = seed(s);
  const ops = s.oplog.readAll();
  // 注入：一筆認得的操作，寫 applied 時被觸發器擋下（replayOp 的善後也寫 applied，所以錯誤會往外丟）。
  // 這時 rebuildAll 已經清空衍生資料表，要靠 SAVEPOINT 回滾才能保住舊資料。注入的操作排在最前面，失敗時其餘操作還沒重播。
  const boom = { id: 'x-boom', dev: 'A', hlc: '0000000000001-0000-A', type: 'create_entity', space: SP,
    data: { entityId: 'boom', type: 'person', name: '丁' } };
  s.db.exec(`CREATE TEMP TRIGGER boom BEFORE INSERT ON applied WHEN NEW.op_id = 'x-boom'
    BEGIN SELECT RAISE(ABORT, '注入的失敗'); END`);
  assert.throws(() => rebuildAll(s.db, [...ops, boom]), /注入的失敗/);
  assert.equal(s.db.prepare('SELECT name FROM entities WHERE id=?').get(a).name, '林小雨');
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM applied').get().n, ops.length);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM facts').get().n, 1);
  s.close();
});

// ---- I5：資料庫裡有主本沒有的已套用操作 ----
test('資料庫搭配另一個 ops 目錄開啟：整個重建成只含新 ops 的內容並 warn', (t) => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { a } = seed(s);
  s.close();
  const other = { ...mkdirs(), dbPath: cfg.dbPath };
  const warn = t.mock.method(console, 'warn', () => {});
  const s2 = openStore(other);
  assert.ok(warn.mock.calls.some((c) => /重建/.test(String(c.arguments[0]))));
  assert.equal(s2.db.prepare('SELECT 1 FROM entities WHERE id=?').get(a), undefined);
  assert.equal(s2.db.prepare('SELECT COUNT(*) n FROM applied').get().n, 0);
  assert.equal(s2.listSpaces().length, 0);
  s2.close();
});

// ---- schema 版本 ----
test('舊版資料庫（user_version 1、aliases 沒有 audience）：清空重建並從主本重播', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { a, f } = seed(s);
  s.addAlias(SP, a, '落雨劍客', { audience: `person:${a}` });
  s.close();
  const db = openDb(cfg.dbPath);
  db.exec('DROP TABLE aliases');
  db.exec(`CREATE TABLE aliases(id TEXT PRIMARY KEY, space TEXT, entity_id TEXT, alias TEXT, alias_key TEXT,
    platform TEXT, is_handle INTEGER DEFAULT 0, conflict INTEGER DEFAULT 0)`);
  db.exec('PRAGMA user_version = 1');
  db.close();
  const s2 = openStore(cfg);
  assert.equal(s2.db.prepare('PRAGMA user_version').get().user_version, 4);
  assert.equal(s2.db.prepare('SELECT audience FROM aliases WHERE entity_id=?').get(a).audience, `person:${a}`);
  assert.ok(s2.db.prepare('SELECT 1 FROM facts WHERE id=?').get(f.factId));
  s2.close();
});

// ---- minor ----
test('日期軸寫入要用 ISO 格式', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 'sns', name: '社群', kind: 'social', timeAxis: 'date' });
  const a = s.upsertEntity('sns', { type: 'person', name: '林小雨' }).entityId;
  const base = { subjectId: a, predicate: '在', objectText: '城裡', audience: 'public', author: 't' };
  const n = s.oplog.readAll().length;
  for (const bad of ['2026/01/01', '昨天', '2026-1-1', 'ch01']) {
    assert.throws(() => s.remember('sns', { ...base, validFrom: bad }), /日期格式/, bad);
  }
  assert.throws(() => s.logEpisode('sns', { at: '上週', source: 'x', audience: 'public', body: 'b' }), /日期格式/);
  assert.equal(s.oplog.readAll().length, n);
  const f = s.remember('sns', { ...base, validFrom: '2026-01-01' }).factId;
  s.remember('sns', { ...base, validFrom: '2026-01-01T10:00:00Z' });
  s.remember('sns', { ...base, validFrom: '2026-01-01T10:00:00.123+08:00' });
  assert.throws(() => s.invalidate('sns', f, '明天'), /日期格式/);
  s.invalidate('sns', f, '2026-02-01');
  s.close();
});

test('mergeEntities 兩邊要在同一個空間', () => {
  const s = openStore(mkdirs());
  const { a } = seed(s);
  s.createSpace({ id: 'other', name: '別處', kind: 'story', timeAxis: 'chapter', chapters: ['一'] });
  const x = s.upsertEntity('other', { type: 'person', name: '城主' }).entityId;
  assert.throws(() => s.mergeEntities(SP, a, x, '同一人'), /同一個空間/);
  assert.throws(() => s.mergeEntities('other', a, x, '同一人'), /同一個空間/);
  assert.throws(() => s.mergeEntities(SP, a, 'nobody', '同一人'), /找不到人物/);
  s.close();
});

test('格式不合的操作行：開啟不丟錯、資料都在、各警告一次、重開不重建', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { a } = seed(s);
  s.close();
  const file = fs.readdirSync(cfg.opsDir).find((f) => f.endsWith('.jsonl'));
  fs.appendFileSync(path.join(cfg.opsDir, file), [
    '{"id":"x","hlc":"garbage","type":"create_entity","space":"demo","data":{}}',
    'null',
    '{"hlc":"0000000000001-0000-dev","type":"create_entity"}',
    '',
  ].join('\n'));
  const warns = [];
  const orig = console.warn;
  console.warn = (m) => warns.push(String(m));
  let s2;
  try {
    s2 = openStore(cfg);
  } finally { console.warn = orig; }
  assert.equal(s2.db.prepare('SELECT name FROM entities WHERE id=?').get(a).name, '林小雨');
  assert.equal(warns.filter((m) => m.startsWith('略過格式不合的操作')).length, 3);
  assert.ok(warns.includes('略過格式不合的操作：x'));
  assert.ok(warns.includes('略過格式不合的操作：(無 id)'));
  const n = s2.db.prepare('SELECT COUNT(*) c FROM applied').get().c;
  s2.close();
  const s3 = openStore(cfg);
  assert.equal(s3.db.prepare('SELECT COUNT(*) c FROM applied').get().c, n);
  assert.equal(s3.db.prepare('SELECT name FROM entities WHERE id=?').get(a).name, '林小雨');
  s3.close();
});

test('改名後全文索引只留新名字：舊名搜不到、新名搜得到，別名與事實的索引不受影響', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  const a = s.upsertEntity('soc', { type: 'person', name: '落雨劍客' }).entityId;
  s.addAlias('soc', a, '雨中客人');
  s.remember('soc', { subjectId: a, predicate: '常去', objectText: '城東茶館', validFrom: '2026-01-01', audience: 'public', author: 't' });
  s.upsertEntity('soc', { entityId: a, name: '黑袍人甲' });
  const kinds = (q) => s.search('soc', q, { audiences: ['public'] }).map((h) => h.kind).sort();
  assert.deepEqual(kinds('落雨劍客'), []);
  assert.deepEqual(kinds('黑袍人甲'), ['entity']);
  assert.deepEqual(kinds('雨中客人'), ['entity']);
  assert.deepEqual(kinds('城東茶館'), ['fact']);
  // 重建後結果相同
  rebuildAll(s.db, s.oplog.readAll());
  assert.deepEqual(kinds('落雨劍客'), []);
  assert.deepEqual(kinds('黑袍人甲'), ['entity']);
  s.close();
});

test('寫入時不把整個操作檔讀回（檔案變大寫入不變慢）', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  const orig = fs.readFileSync;
  const reads = [];
  fs.readFileSync = function (p, ...rest) {
    if (String(p).endsWith('.jsonl')) reads.push(String(p));
    return orig.call(this, p, ...rest);
  };
  try {
    s.upsertEntity('soc', { type: 'person', name: '城主' });
  } finally {
    fs.readFileSync = orig;
  }
  assert.deepEqual(reads, []);
  s.close();
});

test('常用查詢有索引：別名、事實、紀錄依空間與主體查詢不做全表掃描', () => {
  const s = openStore(mkdirs());
  const plan = (sql) => s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');
  assert.match(plan("SELECT entity_id FROM aliases WHERE space = 'x' AND alias_key = 'y'"), /USING (COVERING )?INDEX/);
  assert.match(plan("SELECT 1 FROM aliases WHERE entity_id = 'x'"), /USING (COVERING )?INDEX/);
  assert.match(plan("SELECT * FROM facts WHERE space = 'x' AND predicate = 'y'"), /USING INDEX/);
  assert.match(plan("SELECT * FROM facts WHERE subject_id = 'x'"), /USING INDEX/);
  assert.match(plan("SELECT * FROM episodes WHERE space = 'x'"), /USING INDEX/);
  s.close();
});

for (const [label, patch] of [['格式版本過高', { v: OP_VERSION + 1, type: 'create_entity' }], ['類型未知', { type: 'zz_unknown_type' }]]) {
  test(`看不懂的操作（${label}）：開啟失敗、沒記成已處理、拿掉後可開`, () => {
    const cfg = mkdirs();
    const s = openStore(cfg);
    const { a } = seed(s);
    s.close();
    const alien = { id: '01ALIEN', dev: 'ZZZ', hlc: '9999999999990-0000-ZZZ', space: SP,
      data: { entityId: 'n1', type: 'person', name: '甲' }, ...patch };
    const file = path.join(cfg.opsDir, 'other-ZZZ.jsonl');
    fs.writeFileSync(file, JSON.stringify(alien) + '\n');
    assert.throws(() => openStore(cfg), (e) => e instanceof UnsupportedOpError && /升級 mycelium/.test(e.message) && e.opId === '01ALIEN');
    const db = openDb(cfg.dbPath);
    assert.equal(db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get('01ALIEN'), undefined);
    assert.equal(db.prepare('SELECT name FROM entities WHERE id = ?').get(a).name, '林小雨');
    db.close();
    fs.rmSync(file);
    const s2 = openStore(cfg);
    assert.equal(s2.listSpaces().length, 1);
    s2.close();
  });
}

test('看不懂的操作排在已套用的操作之前（走重建路徑）：一樣丟錯，舊資料保留', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  seed(s);
  s.close();
  const alien = { id: '00EARLY', dev: 'ZZZ', hlc: '0000000000001-0000-ZZZ', type: 'nope', space: SP, data: {} };
  fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), JSON.stringify(alien) + '\n');
  assert.throws(() => openStore(cfg), UnsupportedOpError);
  const db = openDb(cfg.dbPath);
  assert.equal(db.prepare('SELECT count(*) c FROM entities').get().c, 2);
  db.close();
});

// 混有看不懂操作的操作檔：開啟（補套）、已開啟後補套（同步後）、整份重建三條路徑，
// 要停在同一筆、丟同一種錯、訊息指出檔名與行號，那筆不進 applied；相容檢查在套用之前，資料庫完全不變。
test('混有看不懂的操作：三條路徑停在同一處、同一種錯，資料庫不變、那筆不記成已處理', () => {
  const mk = () => {
    const cfg = mkdirs();
    const s = openStore(cfg);
    s.createSpace({ id: SP, name: '示範', kind: 'story', timeAxis: 'date' });
    s.close();
    // 甲（hlc 較早，應生效）、丙（看不懂，v 太新）、丁（排在丙之後，不應被套用）
    const ok = (id, hlc, entityId, name) => ({ id, dev: 'ZZZ', hlc, type: 'create_entity', space: SP, data: { entityId, type: 'person', name } });
    const ops = [
      ok('01JIA', '9999999999001-0000-ZZZ', 'jia', '甲'),
      { ...ok('01BING', '9999999999002-0000-ZZZ', 'bing', '丙'), v: 99 },
      ok('01DING', '9999999999003-0000-ZZZ', 'ding', '丁'),
    ];
    const file = path.join(cfg.opsDir, 'other-ZZZ.jsonl');
    fs.writeFileSync(file, ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
    return cfg;
  };
  const check = (e) => {
    assert.ok(e instanceof UnsupportedOpError);
    assert.equal(e.opId, '01BING');
    assert.match(e.message, /other-ZZZ\.jsonl 第 2 行/);
    assert.match(e.message, /格式版本 99/);
    assert.match(e.message, /升級/);
    return true;
  };
  const state = (cfg) => {
    const db = openDb(cfg.dbPath);
    const r = {
      ids: db.prepare('SELECT op_id FROM applied WHERE op_id IN (\'01JIA\', \'01BING\', \'01DING\') ORDER BY op_id').all().map((x) => x.op_id),
      names: db.prepare('SELECT name FROM entities ORDER BY name').all().map((x) => x.name),
    };
    db.close();
    return r;
  };
  // 路徑一：開啟時補套
  const c1 = mk();
  assert.throws(() => openStore(c1), check);
  assert.deepEqual(state(c1), { ids: [], names: [] });
  // 路徑二：已開啟的 Store 在別處（同步）寫入新操作檔後補套
  const c2 = mkdirs();
  const s2 = openStore(c2);
  s2.createSpace({ id: SP, name: '示範', kind: 'story', timeAxis: 'date' });
  const lines = fs.readFileSync(path.join(c1.opsDir, 'other-ZZZ.jsonl'), 'utf8');
  fs.writeFileSync(path.join(c2.opsDir, 'other-ZZZ.jsonl'), lines);
  assert.throws(() => catchUp(s2), check);
  assert.deepEqual(state({ dbPath: c2.dbPath }), { ids: [], names: [] });
  s2.close();
  // 路徑三：整份重建（回滾，舊資料保留，同一種錯）
  const c3 = mkdirs();
  const s3 = openStore(c3);
  s3.createSpace({ id: SP, name: '示範', kind: 'story', timeAxis: 'date' });
  fs.writeFileSync(path.join(c3.opsDir, 'other-ZZZ.jsonl'), lines);
  assert.throws(() => rebuild(s3), check);
  assert.equal(s3.db.prepare('SELECT count(*) c FROM spaces').get().c, 1);
  assert.equal(s3.db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get('01BING'), undefined);
  s3.close();
});

test('格式 3 的舊操作（沒有 v 欄）與每筆 v:1 的重播結果、applied 逐表相同', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  seed(s);
  s.close();
  const src = fs.readdirSync(cfg.opsDir).filter((f) => f.endsWith('.jsonl'));
  const dump = (c) => {
    const db = openDb(c.dbPath);
    const r = {};
    for (const t of ['spaces', 'entities', 'aliases', 'facts', 'episodes', 'merges', 'overwrites', 'applied']) {
      r[t] = db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all().map((x) => ({ ...x }));
    }
    db.close();
    return r;
  };
  let v1Count = 0;
  const build = (withV) => {
    const c = mkdirs();
    fs.mkdirSync(c.opsDir, { recursive: true });
    for (const f of src) {
      const lines = fs.readFileSync(path.join(cfg.opsDir, f), 'utf8').split('\n').filter(Boolean)
        // 小說空間裡帶故事時間的 remember 現在由 Store 寫成版本 2（已經帶 v），不動它；其餘沒有 v 的才補上 v: 1
        .map((l) => { const o = JSON.parse(l); if (!('v' in o)) { v1Count++; if (withV) o.v = 1; } return JSON.stringify(o); });
      fs.writeFileSync(path.join(c.opsDir, f), lines.join('\n') + '\n');
    }
    const x = openStore(c); // 沒有資料庫：整份重建
    x.close();
    return c;
  };
  const plain = build(false);
  const withV = build(true);
  const a = dump(plain);
  assert.deepEqual([a.applied.length >= 4, a.facts.length, v1Count >= 4], [true, 1, true]); // v1Count 兩次 build 各算一次；帶清單的 create_space 現在寫版本 2（第三輪 2），每次少一筆
  assert.deepEqual(dump(withV), a);
});

test('資料有誤的一般錯誤（不是看不懂）仍照原樣略過並記入 applied', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  seed(s);
  s.close();
  // 認得的類型、v 合法，但內容有誤（對不存在的人物改名）
  const bad = { id: '01BAD', dev: 'ZZZ', hlc: '9999999999990-0000-ZZZ', type: 'update_entity', space: SP,
    data: { entityId: 'not-exist', field: 'name', value: '丙' } };
  fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), JSON.stringify(bad) + '\n');
  const s2 = openStore(cfg);
  s2.close();
  const db = openDb(cfg.dbPath);
  assert.ok(db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get('01BAD'));
  db.close();
});

// 取得一個已經把 v:99 操作寫進操作檔（模擬別的程序／同步帶入）的 Store 與其資料。
function openWithAlienAppended() {
  const cfg = mkdirs();
  const s = openStore(cfg);
  const { a } = seed(s);
  const alien = { id: '01ALIEN', dev: 'ZZZ', hlc: '9999999999990-0000-ZZZ', type: 'create_entity', v: 99, space: SP,
    data: { entityId: 'n1', type: 'person', name: '丙' } };
  fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), JSON.stringify(alien) + '\n');
  return { cfg, s, a };
}
const write = (s, a) => s.remember(SP, { subjectId: a, predicate: '住在', objectText: '甲地', validFrom: '一', audience: 'public', author: 'test' });

test('寫入入口遇到看不懂的操作：第一次、第二次、第三次寫入都丟同一種錯，沒有寫出新操作、沒假裝補套完', () => {
  const { cfg, s, a } = openWithAlienAppended();
  const own = path.join(cfg.opsDir, fs.readdirSync(cfg.opsDir).find((f) => f.endsWith('.jsonl') && !f.startsWith('other')));
  const ownBytes = fs.statSync(own).size;
  const errs = [];
  for (let i = 0; i < 3; i++) {
    try { write(s, a); assert.fail('不該寫入成功'); } catch (e) {
      assert.ok(e instanceof UnsupportedOpError, `第 ${i + 1} 次：${e.message}`);
      errs.push(e.opId);
    }
  }
  assert.deepEqual(errs, ['01ALIEN', '01ALIEN', '01ALIEN']);
  assert.equal(fs.statSync(own).size, ownBytes);
  assert.equal(s.db.prepare('SELECT count(*) c FROM facts WHERE predicate = ?').get('住在').c, 0);
  s.close();
});

test('遇過看不懂的操作後 Store 黏著：查詢也丟同一個錯；沒遇過時查詢照舊', () => {
  const { s, a } = openWithAlienAppended();
  // 沒遇過之前（旗標未設）：查詢不重讀操作檔，行為照舊
  assert.equal(s.listSpaces().length, 1);
  assert.equal(s.getEntity(SP, a, { audiences: ['public'] }).entity.name, '林小雨');
  assert.throws(() => write(s, a), UnsupportedOpError);
  assert.throws(() => s.listSpaces(), UnsupportedOpError);
  assert.throws(() => s.getEntity(SP, a, { audiences: ['public'] }), UnsupportedOpError);
  assert.throws(() => s.search(SP, '林', { audiences: ['public'] }), UnsupportedOpError);
  assert.throws(() => s.recall(SP, { audiences: ['public'] }), UnsupportedOpError);
  assert.throws(() => s.timeline(SP, { audiences: ['public'] }), UnsupportedOpError);
  assert.throws(() => s.listMerges(SP), UnsupportedOpError);
  s.close();
});

test('舊版略過並記成已處理的看不懂操作：開啟、補套、重建三條路徑都停下', () => {
  const mk = () => {
    const cfg = mkdirs();
    const s = openStore(cfg);
    seed(s);
    s.close();
    const alien = { id: '01OLD', dev: 'ZZZ', hlc: '9999999999990-0000-ZZZ', type: 'zz_unknown_type', space: SP, data: {} };
    fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), JSON.stringify(alien) + '\n');
    // 模擬舊版：記成已處理（繞過檢查）
    const db = openDb(cfg.dbPath);
    db.prepare('INSERT INTO applied(op_id, hlc) VALUES (?,?)').run('01OLD', alien.hlc);
    db.close();
    return cfg;
  };
  const only = (e) => e instanceof UnsupportedOpError && e.opId === '01OLD' && /other-ZZZ\.jsonl 第 1 行/.test(e.message);
  assert.throws(() => openStore(mk()), only); // 開啟
  const c2 = mk(); // 補套：先讓 Store 在操作檔不含它時開啟，再把操作檔放進來（資料庫已記過）
  const alienFile = path.join(c2.opsDir, 'other-ZZZ.jsonl');
  const text = fs.readFileSync(alienFile, 'utf8');
  fs.rmSync(alienFile);
  const db = openDb(c2.dbPath); db.prepare('DELETE FROM applied WHERE op_id = ?').run('01OLD'); db.close();
  const s2 = openStore(c2);
  const db2 = s2.db; db2.prepare('INSERT INTO applied(op_id, hlc) VALUES (?,?)').run('01OLD', '9999999999990-0000-ZZZ');
  fs.writeFileSync(alienFile, text);
  assert.throws(() => catchUp(s2), only);
  assert.throws(() => rebuild(s2), only); // 重建
  s2.close();
});

test('兩筆看不懂的操作（檔案順序與排序鍵相反）：三條路徑都回報排序鍵最前的那一筆', () => {
  const mk = () => {
    const cfg = mkdirs();
    const s = openStore(cfg);
    s.createSpace({ id: SP, name: '示範', kind: 'story', timeAxis: 'date' });
    s.close();
    const late = { id: '01LATE', dev: 'ZZZ', hlc: '9999999999005-0000-ZZZ', type: 'nope', space: SP, data: {} };
    const early = { id: '01EARLY', dev: 'ZZZ', hlc: '9999999999001-0000-ZZZ', v: 7, type: 'create_entity', space: SP, data: {} };
    // 檔案順序：晚的在前、早的在後
    fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), [late, early].map((o) => JSON.stringify(o)).join('\n') + '\n');
    return cfg;
  };
  const first = (e) => e instanceof UnsupportedOpError && e.opId === '01EARLY' && /第 2 行/.test(e.message);
  assert.throws(() => openStore(mk()), first);
  const c2 = mk();
  const keep = fs.readFileSync(path.join(c2.opsDir, 'other-ZZZ.jsonl'), 'utf8');
  fs.rmSync(path.join(c2.opsDir, 'other-ZZZ.jsonl'));
  const s2 = openStore(c2);
  fs.writeFileSync(path.join(c2.opsDir, 'other-ZZZ.jsonl'), keep);
  assert.throws(() => catchUp(s2), first);
  assert.throws(() => rebuild(s2), first);
  s2.close();
});
