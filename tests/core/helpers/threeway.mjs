// 三向測試輔助：牽涉重播的測試都要證明「換序套用、重開、整份重建三者結果相同」。
// 保證層級：證明的是「經由 Store 的增量補套（含晚到的較早操作觸發整份重建）、重開、整份重建」三者相同；
// 不保證「直接對 applyOp 以任意順序呼叫」結果相同，套用順序的約定由 catchUp／rebuildAll 負責。
// 之後的任務重用：assertThreeWay(ops, { late })，ops 是一組操作，late 是晚到操作的 id。
// 內容全是虛構的甲、乙、丙、丁。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../../../core/sqlite.mjs';
import { openStore, rebuildAll, catchUp, TABLES } from '../../../core/store.mjs';
import { mkTmp } from './tmp.mjs';

process.env.GIT_AUTHOR_NAME ??= '測試';
process.env.GIT_AUTHOR_EMAIL ??= 'test@example.com';
process.env.GIT_COMMITTER_NAME ??= '測試';
process.env.GIT_COMMITTER_EMAIL ??= 'test@example.com';

// 手寫一筆操作：id 與 hlc 由序號 k 決定，不讀系統時鐘與亂數。v 有給才寫進去。
export function mkOp(type, data, k, { dev = 'A', space = 's1', v } = {}) {
  const op = {
    id: `op-${dev}-${String(k).padStart(4, '0')}`,
    dev,
    hlc: `${String(1000 + k).padStart(13, '0')}-0000-${dev}`,
    type,
    space,
    data,
  };
  if (v !== undefined) op.v = v;
  return op;
}

// 基底：k = 1 建立故事空間 s1（章節軸、t0 到 t10），k = 2 到 5 建立甲乙丙丁四個實體 e1 到 e4。
export function baseOps() {
  const ops = [mkOp('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter',
    chapters: Array.from({ length: 11 }, (_, i) => `t${i}`) }, 1)];
  ['甲', '乙', '丙', '丁'].forEach((name, i) => {
    ops.push(mkOp('create_entity', { entityId: `e${i + 1}`, type: 'person', name }, i + 2));
  });
  return ops;
}

// 傾印資料表：TABLES 裡除了 applied、fts、fts_rows 的每張表，SELECT * 依主鍵排序。
export function dumpDb(db) {
  const out = {};
  for (const t of TABLES) {
    if (['applied', 'fts', 'fts_rows'].includes(t)) continue;
    const pk = db.prepare(`PRAGMA table_info(${t})`).all().filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    out[t] = db.prepare(`SELECT * FROM ${t} ORDER BY ${pk.length ? pk.join(', ') : 'rowid'}`).all().map((r) => ({ ...r }));
  }
  return out;
}

function writeOps(dir, name, ops) {
  if (!ops.length) return;
  fs.writeFileSync(path.join(dir, name), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
}

// 同一組操作走四條路，各自傾印：
//  sorted   記憶體資料庫整份依排序重播
//  arrived  先寫入不在 late 的操作並開啟，再把 late 的操作當成同步晚到的另一個檔寫入並重開（可能觸發整份重建）
//  reopened 關掉再開
//  rebuilt  對同一個資料庫再整份重建
export function threeWay(ops, { late = [] } = {}) {
  const lateIds = new Set(late);
  const mem = openDb(':memory:');
  rebuildAll(mem, ops);
  const sorted = dumpDb(mem);
  mem.close();

  const root = mkTmp('threeway-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  writeOps(cfg.opsDir, 'first.jsonl', ops.filter((o) => !lateIds.has(o.id)));
  openStore(cfg).close();
  writeOps(cfg.opsDir, 'late.jsonl', ops.filter((o) => lateIds.has(o.id)));
  let s = openStore(cfg);
  const arrived = dumpDb(s.db);
  s.close();
  s = openStore(cfg);
  const reopened = dumpDb(s.db);
  rebuildAll(s.db, s.oplog.readAll());
  const rebuilt = dumpDb(s.db);
  s.close();
  fs.rmSync(root, { recursive: true, force: true });
  return { sorted, arrived, reopened, rebuilt };
}

// 四份結果逐表逐筆相同；回傳 sorted 讓呼叫端再斷言內容。
export function assertThreeWay(ops, opts) {
  const r = threeWay(ops, opts);
  assert.deepEqual(r.arrived, r.sorted, '換序套用（晚到）與整份排序重播不同');
  assert.deepEqual(r.reopened, r.sorted, '重開之後與整份排序重播不同');
  assert.deepEqual(r.rebuilt, r.sorted, '整份重建與整份排序重播不同');
  return r.sorted;
}

// 到達排列：base 先到，tail 的每一種到達順序都一筆一筆補套，每一種的結果都要跟整份依排序重播相同。
export function assertEveryArrival(base, tail) {
  const mem = openDb(':memory:'); rebuildAll(mem, [...base, ...tail]);
  const want = dumpDb(mem); mem.close();
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms(xs.filter((_, j) => j !== i)).map((p) => [x, ...p])));
  const all = perms(tail);
  for (const order of all) {
    const db = openDb(':memory:');
    const have = base.slice();
    rebuildAll(db, have);
    for (const op of order) { have.push(op); catchUp({ db, oplog: { readAll: () => have }, hlc: { observe() {} } }); }
    assert.deepEqual(dumpDb(db), want, `到達順序 ${order.map((o) => o.id).join('、')}`);
    db.close();
  }
  return { d: want, count: all.length };
}

// 全文索引跟資料表逐列一致：每條事實、每筆紀錄、每個別名、每個實體在 fts 恰好一列，文字是那一列現在的內容；
// fts 裡沒有資料表沒有的列。（同 id 的寫入相撞時，資料表留先到者，索引也要是先到者的文字。）
export function assertFtsConsistent(db, where = '') {
  const join = (...xs) => xs.filter((x) => x != null && x !== '').join(' ');
  const want = new Map();
  for (const f of db.prepare('SELECT id, space, predicate, object_text FROM facts').all()) want.set(`fact|${f.id}`, [f.space, join(f.predicate, f.object_text)]);
  for (const e of db.prepare('SELECT id, space, body FROM episodes').all()) want.set(`episode|${e.id}`, [e.space, e.body]);
  for (const a of db.prepare('SELECT id, space, alias FROM aliases').all()) want.set(`alias|${a.id}`, [a.space, a.alias]);
  for (const e of db.prepare('SELECT id, space, name, summary FROM entities').all()) want.set(`entity|${e.id}`, [e.space, join(e.name, e.summary)]);
  const got = new Map();
  for (const r of db.prepare("SELECT kind, ref_id, space, text FROM fts WHERE kind IN ('fact', 'episode', 'alias', 'entity')").all()) {
    const key = `${r.kind}|${r.ref_id}`;
    assert.ok(!got.has(key), `${where}全文索引裡 ${key} 不只一列`);
    got.set(key, [r.space, r.text]);
  }
  assert.deepEqual([...got].sort(), [...want].sort(), `${where}全文索引跟資料表不一致`);
}
