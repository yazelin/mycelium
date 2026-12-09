// 舊庫磁碟升級實測（7a 第六輪）：用 git 歷史裡真的舊程式在磁碟上建庫與操作檔，換新版開庫。
//   a18c4b7：資料庫格式 3、沒有重播語意版本。升到格式 4：衍生資料清空重播；向量照設計一起清（格式版本不同，見 sqlite.mjs）。
//   f045fce：格式 4、REPLAY_REV 4、衍生表結構較舊（沒有 tp_removed 等）。同格式版本：衍生資料清空重播，向量保留。
// 兩種都核對：user_version、meta 的 replay_rev 更新；applied 等於操作數；衍生資料等於新版從同一份操作檔刪庫重建的結果；
// 再開一次走快速路徑、不再重播。拿不到舊提交就略過（不算通過）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { DatabaseSync, SCHEMA_VERSION, REPLAY_REV } from '../../core/sqlite.mjs';
import { dumpDb } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { oldCore } from './helpers/old-core.mjs';

const mkdirs = () => {
  const root = mkTmp('diskup-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const raw = (cfg, q, ...p) => {
  const db = new DatabaseSync(cfg.dbPath, { readOnly: true });
  try { return db.prepare(q).get(...p); } finally { db.close(); }
};
const ver = (cfg) => raw(cfg, 'PRAGMA user_version').user_version;
const metaRev = (cfg) => {
  const db = new DatabaseSync(cfg.dbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'meta'").get()) return null;
    return db.prepare("SELECT value FROM meta WHERE key = 'replay_rev'").get()?.value ?? null;
  } finally { db.close(); }
};
const nVectors = (cfg) => raw(cfg, 'SELECT COUNT(*) AS n FROM vectors').n;

// 用舊程式寫一份有內容的記憶：小說空間（章節清單、人物、別名、事實、取代、失效、紀錄）與日期軸社交空間。
// withUnits：舊程式有時間點與敘事單位的介面時也寫一些。
function fill(s, { withUnits }) {
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['序', '一', '二', '三'] });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲' }).entityId;
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙' }).entityId;
  s.addAlias('s1', 甲, '阿甲');
  const f1 = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: '序', audience: 'public', author: '測' }).factId;
  s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: '二', audience: 'public', author: '測', supersedes: [f1] });
  const f3 = s.remember('s1', { subjectId: 乙, predicate: '認識', objectEntity: 甲, validFrom: '一', audience: 'public', author: '測' }).factId;
  s.invalidate('s1', f3, '三');
  s.logEpisode('s1', { at: '一', source: '旁白', audience: 'public', body: '甲與乙在城門口相遇', entityIds: [甲, 乙] });
  s.createSpace({ id: 'c', name: '聊天', kind: 'social', timeAxis: 'date' });
  const 丙 = s.upsertEntity('c', { type: 'person', name: '丙' }).entityId;
  s.remember('c', { subjectId: 丙, predicate: '喜歡', objectText: '茶', validFrom: '2026-01-02', audience: 'public', author: '測' });
  s.logEpisode('c', { at: '2026-01-03', source: '對話', audience: 'public', body: '丙說今天想喝茶', entityIds: [丙] });
  if (withUnits) {
    s.insertTimePoint('s1', { id: '一之後', after: '一' });
    const w = s.createUnit('s1', { kind: 'work', title: '作品' });
    s.createUnit('s1', { kind: '章', title: '第一章', parent: w, timeFrom: '一', timeTo: '一之後' });
  }
}

// 用舊程式在磁碟上建庫，加一列向量（嵌入流程另外寫的，不是操作衍生）
async function buildOld(rev, withUnits) {
  const old = await oldCore(rev);
  if (!old) return null;
  const cfg = mkdirs();
  // 盤點表核對是新程式的規則（例如 Task 8 起小說空間的 remember 一律版本 4），不套在舊程式寫的操作上
  const hook = globalThis.__myceliumOpCheck;
  globalThis.__myceliumOpCheck = undefined;
  let s, ops;
  try {
    s = old.openStore(cfg);
    fill(s, { withUnits });
    ops = s.oplog.readAll().length;
    s.close();
  } finally {
    globalThis.__myceliumOpCheck = hook;
  }
  const db = new DatabaseSync(cfg.dbPath);
  db.prepare('INSERT INTO vectors(ref_id, kind, model, dim, vec) VALUES (?,?,?,?,?)').run('f-x', 'fact', '測試模型', 2, Buffer.from([1, 2, 3, 4]));
  db.close();
  return { old, cfg, ops };
}

// 新版從同一份操作檔刪庫重建的結果
function rebuiltFrom(cfg) {
  const c = mkdirs();
  fs.mkdirSync(c.opsDir, { recursive: true });
  for (const f of fs.readdirSync(cfg.opsDir).filter((x) => x.endsWith('.jsonl'))) fs.copyFileSync(path.join(cfg.opsDir, f), path.join(c.opsDir, f));
  const s = openStore(c);
  const d = dumpDb(s.db);
  s.close();
  return d;
}

function upgradeAndCheck(t, { cfg, ops }, { fromVersion, fromRev, vectorsAfter, warnLike }) {
  assert.equal(ver(cfg), fromVersion);
  assert.equal(metaRev(cfg), fromRev);
  assert.equal(nVectors(cfg), 1);
  assert.ok(raw(cfg, 'SELECT COUNT(*) AS n FROM facts').n > 0);
  const warn = [];
  t.mock.method(console, 'warn', (m) => warn.push(String(m)));
  const want = rebuiltFrom(cfg);
  warn.length = 0;
  let s = openStore(cfg);
  assert.ok(warn.some((m) => warnLike.test(m)), `要有重建的警告：${JSON.stringify(warn)}`);
  assert.deepEqual(dumpDb(s.db), want);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM applied').get().n, ops);
  assert.equal(s.oplog.readAll().length, ops, '升級不寫操作');
  s.close();
  assert.equal(ver(cfg), SCHEMA_VERSION);
  assert.equal(metaRev(cfg), String(REPLAY_REV));
  assert.equal(nVectors(cfg), vectorsAfter);
  // 再開一次：走快速路徑，不警告、不重播（衍生表的記號還在）
  const db = new DatabaseSync(cfg.dbPath);
  db.exec("UPDATE entities SET summary = '記號' WHERE name = '甲'");
  db.close();
  warn.length = 0;
  s = openStore(cfg);
  assert.equal(s.db.prepare("SELECT summary FROM entities WHERE name = '甲'").get().summary, '記號');
  assert.deepEqual(warn, []);
  s.close();
}

test('a18c4b7 建的格式 3 磁碟庫：新版開啟後格式與重播語意版本更新、衍生資料等於刪庫重建；向量照設計一起清', async (t) => {
  const b = await buildOld('a18c4b7', false);
  if (!b) return t.skip('拿不到 a18c4b7');
  assert.equal(b.old.SCHEMA_VERSION, 3);
  upgradeAndCheck(t, b, { fromVersion: 3, fromRev: null, vectorsAfter: 0, warnLike: /格式版本 3 與程式的 4 不同/ });
});

test('f045fce 建的格式 4 磁碟庫（REPLAY_REV 4、衍生表結構較舊）：新版開啟後衍生資料清空重播、等於刪庫重建；向量保留', async (t) => {
  const b = await buildOld('f045fce', true);
  if (!b) return t.skip('拿不到 f045fce');
  assert.equal(b.old.REPLAY_REV, 4);
  upgradeAndCheck(t, b, { fromVersion: 4, fromRev: '4', vectorsAfter: 1, warnLike: /清空重建/ });
});
