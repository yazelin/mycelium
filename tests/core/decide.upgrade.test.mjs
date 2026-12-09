// Task 10 第三輪 I1：第二輪改了 reject 的重播規則（取代或結束了別條事實的事實不准退回），REPLAY_REV 升到 21。
// 第一輪（REPLAY_REV 20，b15d289 到 f69380c）允許這種退回。不靠 git show 取舊程式：先用現行程式寫出取代，
// 再把操作檔與快取改成第一輪當時會寫出的樣子（多一筆 reject、事實 status = rejected、meta 的 replay_rev 記 20）。
// 期望：升級重開＝全新重建＝再次重開，退回被略過並警告。內容全是虛構的甲。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore, rebuildAll } from '../../core/store.mjs';
import { openDb, DatabaseSync } from '../../core/sqlite.mjs';
import { ulid } from '../../core/ids.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const facts = (db) => db.prepare('SELECT id, status, canon, decision_json, decision_op, relayed FROM facts ORDER BY id').all().map((r) => ({ ...r }));

test('I1：第一輪（REPLAY_REV 20）寫出的「取代後退回」庫，升級重開＝全新重建＝再次重開', (t) => {
  const root = mkTmp('decupg-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  let s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2'] });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'public', author: 't' }).factId;
  const g = s.supersede('s1', f, { at: 't2', objectText: '鄉下', audience: 'public', author: 't' }).factId;
  const gen = s.db.prepare('SELECT created_op FROM facts WHERE id = ?').get(g).created_op;
  const last = s.oplog.readAll().at(-1);
  s.close();
  // 第一輪的 Store 會寫出的 reject：版本 4、帶事實建立身分與確認來源
  const conf = { channel: 'cli', ref: 'tty:測試', by: '作者', at: 't' };
  const [ms, n, dev] = last.hlc.split('-');
  const op = { id: ulid(), dev: last.dev, hlc: `${ms}-${String(Number(n) + 1).padStart(n.length, '0')}-${dev}`, type: 'reject', space: 's1',
    data: { factId: g, factGen: gen, confirmation: conf }, v: 4 };
  const file = fs.readdirSync(cfg.opsDir).filter((x) => x.endsWith('.jsonl')).find((x) => fs.readFileSync(path.join(cfg.opsDir, x), 'utf8').includes(last.id));
  fs.appendFileSync(path.join(cfg.opsDir, file), JSON.stringify(op) + '\n');
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare("UPDATE facts SET status = 'rejected', decision_json = ?, decision_op = ?, relayed = 0 WHERE id = ?").run(JSON.stringify(conf), op.id, g);
  raw.prepare('INSERT INTO applied(op_id, hlc) VALUES (?, ?)').run(op.id, op.hlc);
  raw.prepare("UPDATE meta SET value = '20' WHERE key = 'replay_rev'").run();
  raw.close();

  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  s = openStore(cfg);
  const reopened = facts(s.db);
  const ops = s.oplog.readAll();
  assert.ok(ops.some((o) => o.id === op.id), '操作檔保留第一輪寫的 reject');
  s.close();
  const fresh = openDb(':memory:');
  rebuildAll(fresh, ops);
  const rebuilt = facts(fresh);
  fresh.close();
  s = openStore(cfg);
  const again = facts(s.db);
  s.close();
  assert.equal(rebuilt.find((x) => x.id === g).status, 'active', '全新重建：退回被略過');
  assert.deepEqual(reopened, rebuilt, '升級重開＝全新重建');
  assert.deepEqual(again, rebuilt, '再次重開＝全新重建');
  assert.ok(warns.some((m) => m.includes('取代、結束')), '略過時留下警告');
});
