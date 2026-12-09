// Task 11 第二輪：C1（晚到的 keep_first 指向已生效的子操作）、I1（多個批內上游）、I3（依賴鍵分空間）改了批次的重播結果，
// REPLAY_REV 升到 22。上一版（REPLAY_REV 21，7a6d06a 到 9fe7946）補套時會留下跟重建不同的庫。不靠 git show 取舊程式：
// 先用現行程式寫出庫，再把快取改成上一版會留下的樣子、meta 的 replay_rev 記 21。期望：升級重開＝全新重建＝再次重開。
// 內容全是虛構的甲、乙、丙。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore, rebuildAll } from '../../core/store.mjs';
import { openDb, DatabaseSync } from '../../core/sqlite.mjs';
import { mkOp, baseOps, dumpDb } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const batch = (subs, k, dev = 'A') => mkOp('batch', { label: '測試', ops: subs }, k, { dev, v: 4 });
const tpA = mkOp('insert_time_point', { id: 'x', label: 'x', after: 't0' }, 10, { v: 2 });

function cfgWith(ops) {
  const root = mkTmp('batchupg-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return cfg;
}
function check(cfg) {
  let s = openStore(cfg);
  const reopened = dumpDb(s.db);
  const ops = s.oplog.readAll();
  s.close();
  const fresh = openDb(':memory:');
  rebuildAll(fresh, ops);
  const rebuilt = dumpDb(fresh);
  fresh.close();
  s = openStore(cfg);
  const again = dumpDb(s.db);
  s.close();
  assert.deepEqual(reopened, rebuilt, '升級重開＝全新重建');
  assert.deepEqual(again, rebuilt, '再次重開＝全新重建');
  return rebuilt;
}

test('C1：上一版補套晚到 keep_first 留下的庫（子操作與依賴者仍生效），升級重開＝全新重建＝再次重開', (t) => {
  t.mock.method(console, 'warn', () => {});
  const rm = mkOp('remove_time_point', { id: 'x', fromNode: 'op-A-0010:0' }, 15, { v: 2 });
  const b = batch([{ type: 'insert_time_point', data: { id: 'x', label: 'x', after: 't5' }, v: 2 },
    { type: 'log_episode', data: { episodeId: 'p1', at: 'x', source: 's', audience: 'public', body: '甲到了' } }], 20, 'B');
  const kf = mkOp('resolve_conflict', { conflictId: 'op-B-0020:0', choice: 'keep_first' }, 30, { v: 2 });
  const cfg = cfgWith([...baseOps(), tpA, rm, b]);
  openStore(cfg).close();
  // 上一版：kf 補套時找不到待決衝突、略過並記成已處理，x 與 p1 留著
  fs.appendFileSync(path.join(cfg.opsDir, 'in.jsonl'), JSON.stringify(kf) + '\n');
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare('INSERT INTO applied(op_id, hlc) VALUES (?, ?)').run(kf.id, kf.hlc);
  raw.prepare("UPDATE meta SET value = '21' WHERE key = 'replay_rev'").run();
  raw.close();
  const d = check(cfg);
  assert.deepEqual(d.episodes, []);
  assert.equal(d.time_points.some((p) => p.id === 'x' && !p.vacated), false);
});

test('I3：上一版把別的空間的同名時間點當成同批依賴而擱置的庫，升級重開＝全新重建＝再次重開', () => {
  const s2 = mkOp('create_space', { name: '另一部', kind: 'story', timeAxis: 'chapter', chapters: ['x', 't0'] }, 6, { space: 's2' });
  const b = batch([{ type: 'insert_time_point', data: { id: 'x', label: 'x', after: 't5' }, v: 2 },
    { type: 'log_episode', space: 's2', data: { episodeId: 'p2', at: 'x', source: 's', audience: 'public', body: '丙到了' } }], 20, 'B');
  const cfg = cfgWith([...baseOps(), s2, tpA, b]);
  openStore(cfg).close();
  // 上一版：第二筆被擱置成 batch_dependent，p2 沒寫
  const raw = new DatabaseSync(cfg.dbPath);
  const sub = { id: 'op-B-0020:1', dev: 'B', hlc: `${b.hlc}#000001`, type: 'log_episode', space: 's2', data: b.data.ops[1].data, batch: b.id };
  raw.prepare('DELETE FROM episodes WHERE id = ?').run('p2');
  raw.prepare(`INSERT OR IGNORE INTO conflicts(id, space, kind, held_op, held_json, against, detail, status, hlc, facts_json)
    VALUES (?, 's2', 'batch_dependent', ?, ?, 'op-B-0020:0', '舊版', 'pending', ?, '[]')`).run(sub.id, sub.id, JSON.stringify(sub), sub.hlc);
  raw.prepare("UPDATE meta SET value = '21' WHERE key = 'replay_rev'").run();
  raw.close();
  const d = check(cfg);
  assert.deepEqual(d.episodes.map((e) => e.id), ['p2']);
  assert.deepEqual(d.conflicts.map((c) => c.kind), ['time_point_clash']);
});

// 第三輪 M1：REPLAY_REV 23。上一版（22）判斷 keep_first 是否排在子操作之後用的是子操作 hlc（帶 #序號），
// 跟批次同 hlc、靠 id 排在批次之後的 keep_first 不算數，較早的移除晚到後被拒絕的子操作又生效。
// 上一版留下的庫：x 與 p1 都在、沒有衝突（決議找不到待決衝突、略過並記成已處理）。
test('M1：上一版把同 hlc 的 keep_first 當成不算數的庫，升級重開＝全新重建＝再次重開', (t) => {
  t.mock.method(console, 'warn', () => {});
  const rm = mkOp('remove_time_point', { id: 'x', fromNode: 'op-A-0010:0' }, 15, { v: 2 });
  const b = batch([{ type: 'insert_time_point', data: { id: 'x', label: 'x', after: 't5' }, v: 2 },
    { type: 'log_episode', data: { episodeId: 'p1', at: 'x', source: 's', audience: 'public', body: '甲到了' } }], 20);
  const kf = { ...mkOp('resolve_conflict', { conflictId: `${b.id}:0`, choice: 'keep_first' }, 21, { v: 2 }), hlc: b.hlc };
  const cfg = cfgWith([...baseOps(), tpA, rm, b]);
  openStore(cfg).close();
  fs.appendFileSync(path.join(cfg.opsDir, 'in.jsonl'), JSON.stringify(kf) + '\n');
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare('INSERT INTO applied(op_id, hlc) VALUES (?, ?)').run(kf.id, kf.hlc);
  raw.prepare("UPDATE meta SET value = '22' WHERE key = 'replay_rev'").run();
  raw.close();
  const d = check(cfg);
  assert.deepEqual(d.episodes, []);
  assert.equal(d.time_points.some((p) => p.id === 'x' && !p.vacated), false);
});

// 第四輪 I2：REPLAY_REV 24。上一版（23）的 declinedOps 排除 create_space：清單被保留先到者之後，較早的移除晚到、
// 衝突理由消失，清單（多了 y）與依賴者 p 又生效。上一版留下的庫：y、p 都在、沒有衝突（決議找不到待決衝突、略過並記成已處理）。
test('第四輪 I2：上一版讓被拒絕的 create_space 清單復活的庫，升級重開＝全新重建＝再次重開', (t) => {
  t.mock.method(console, 'warn', () => {});
  const rm = mkOp('remove_time_point', { id: 'x', fromNode: 'op-A-0010:0' }, 15, { v: 2 });
  const b = batch([
    { type: 'create_space', v: 2, data: { name: '新名字', kind: 'story', timeAxis: 'chapter', chapters: [...Array.from({ length: 11 }, (_, i) => `t${i}`), 'y'] } },
    { type: 'log_episode', data: { episodeId: 'p', at: 'y', source: 's', audience: 'public', body: '丙到了' } }], 20, 'B');
  const kf = mkOp('resolve_conflict', { conflictId: 'op-B-0020:0', choice: 'keep_first' }, 30, { v: 2 });
  const cfg = cfgWith([...baseOps(), tpA, rm, b]);
  openStore(cfg).close();
  fs.appendFileSync(path.join(cfg.opsDir, 'in.jsonl'), JSON.stringify(kf) + '\n');
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare('INSERT INTO applied(op_id, hlc) VALUES (?, ?)').run(kf.id, kf.hlc);
  raw.prepare("UPDATE meta SET value = '23' WHERE key = 'replay_rev'").run();
  raw.close();
  const d = check(cfg);
  assert.deepEqual(d.episodes, []);
  assert.deepEqual(JSON.parse(d.spaces.find((x) => x.id === 's1').chapters_json), Array.from({ length: 11 }, (_, i) => `t${i}`));
});

// 第五輪 I1、I2：REPLAY_REV 25。上一版（24）沒有 held_points，被擱置的清單不登記清單裡的點；版本 1 的紀錄引用有擱置寫入的點也直接生效。
// 上一版留下的庫：清單擱置、紀錄 p 寫在另一台的 y 上、held_points 是空的。升級後要照新規則把 p 擱置。
test('第五輪：上一版讓版本 1 紀錄接到被擱置清單的同名點的庫，升級重開＝全新重建＝再次重開', () => {
  const remoteY = mkOp('insert_time_point', { id: 'y', label: 'A 的 y', after: 't0' }, 10, { v: 2 });
  const b1 = batch([{ type: 'set_chapters', v: 2, data: { chapters: [...Array.from({ length: 11 }, (_, i) => `t${i}`), 'y'] } }], 20, 'B');
  const ep = mkOp('log_episode', { episodeId: 'p', at: 'y', source: 's', audience: 'public', body: '丙到了' }, 21, { dev: 'B' });
  const cfg = cfgWith([...baseOps(), remoteY, b1]);
  openStore(cfg).close();
  fs.appendFileSync(path.join(cfg.opsDir, 'in.jsonl'), JSON.stringify(ep) + '\n');
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare('DELETE FROM held_points').run();
  raw.prepare(`INSERT INTO episodes(id, space, at, source, audience, body, entity_ids_json, hlc, created_op)
    VALUES ('p', 's1', 'y', 's', 'public', '丙到了', '[]', ?, ?)`).run(ep.hlc, ep.id);
  raw.prepare('INSERT INTO applied(op_id, hlc) VALUES (?, ?)').run(ep.id, ep.hlc);
  raw.prepare("UPDATE meta SET value = '24' WHERE key = 'replay_rev'").run();
  raw.close();
  const d = check(cfg);
  assert.deepEqual(d.episodes, []);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind]), [['op-B-0020:0', 'time_list_overwrite'], [ep.id, 'time_point_ref_held']]);
  // 第六輪起 t0 到 t10 也登記（相鄰點或先後跟 y 變了）
  assert.deepEqual(d.held_points.map((h) => h.id).sort(), [...Array.from({ length: 11 }, (_, i) => `t${i}`), 'y'].sort());
});

// 第五輪：沒有 held_points 的舊庫（這張表加入之前建的）開啟時要整個重播補回登記，不能留空表。
test('第五輪：少了 held_points 表的庫，重開＝全新重建（登記補回）', () => {
  const remoteY = mkOp('insert_time_point', { id: 'y', label: 'A 的 y', after: 't0' }, 10, { v: 2 });
  const b1 = batch([{ type: 'set_chapters', v: 2, data: { chapters: [...Array.from({ length: 11 }, (_, i) => `t${i}`), 'y'] } }], 20, 'B');
  const cfg = cfgWith([...baseOps(), remoteY, b1]);
  openStore(cfg).close();
  const raw = new DatabaseSync(cfg.dbPath);
  raw.exec('DROP TABLE held_points');
  raw.close();
  const d = check(cfg);
  assert.deepEqual(d.held_points.map((h) => h.id).sort(), [...Array.from({ length: 11 }, (_, i) => `t${i}`), 'y'].sort());
  assert.ok(d.held_points.every((h) => h.conflict === 'op-B-0020:0'));
});

// 第六輪 I1：REPLAY_REV 26。上一版（25）兩邊相鄰點都變才登記，整段搬移的兩點區塊一點都不登記，
// 下一筆版本 1 紀錄接到另一台的 b1。上一版留下的庫：held_points 沒有 b0、b1，紀錄 p 生效。
test('第六輪：上一版漏登整段搬移、紀錄接到另一台同名點的庫，升級重開＝全新重建＝再次重開', () => {
  const ids = ['b0', 'b1'];
  const remote = ids.map((id, i) => mkOp('insert_time_point', { id, label: `A 的 ${id}`, after: i ? ids[i - 1] : 't0' }, 10 + i, { v: 2 }));
  const up = batch([{ type: 'set_chapters', v: 2, data: { chapters: [...Array.from({ length: 11 }, (_, i) => `t${i}`), ...ids] } }], 20, 'B');
  const ep = mkOp('log_episode', { episodeId: 'p', at: 'b1', source: 's', audience: 'public', body: '丙到了' }, 21, { dev: 'B' });
  const cfg = cfgWith([...baseOps(), ...remote, up]);
  openStore(cfg).close();
  fs.appendFileSync(path.join(cfg.opsDir, 'in.jsonl'), JSON.stringify(ep) + '\n');
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare("DELETE FROM held_points WHERE id IN ('b0', 'b1')").run();
  raw.prepare(`INSERT INTO episodes(id, space, at, source, audience, body, entity_ids_json, hlc, created_op)
    VALUES ('p', 's1', 'b1', 's', 'public', '丙到了', '[]', ?, ?)`).run(ep.hlc, ep.id);
  raw.prepare('INSERT INTO applied(op_id, hlc) VALUES (?, ?)').run(ep.id, ep.hlc);
  raw.prepare("UPDATE meta SET value = '25' WHERE key = 'replay_rev'").run();
  raw.close();
  const d = check(cfg);
  assert.deepEqual(d.episodes, []);
  assert.ok(['b0', 'b1'].every((id) => d.held_points.some((h) => h.id === id)));
  assert.deepEqual(d.conflicts.find((c) => c.id === ep.id).kind, 'time_point_ref_held');
});

// 第七輪 I1：REPLAY_REV 27。上一版（26）改採後到者仍被清單登記的誤報錨點擋住：決議記成已處理、z 沒有生效。
// 升級後照新規則重播，z 生效。
test('第七輪：上一版改採後到者仍被誤報錨點擋住的庫，升級重開＝全新重建＝再次重開', () => {
  const remoteY = mkOp('insert_time_point', { id: 'y', label: 'A 的 y', after: 't0' }, 10, { v: 2 });
  const up = mkOp('set_chapters', { chapters: [...Array.from({ length: 11 }, (_, i) => `t${i}`), 'y'] }, 20, { dev: 'B', v: 2 });
  const z = mkOp('insert_time_point', { id: 'z', label: 'z', after: 't3' }, 30, { dev: 'B', v: 2 });
  const tk = mkOp('resolve_conflict', { conflictId: z.id, choice: 'take_second' }, 41, { v: 2 });
  const cfg = cfgWith([...baseOps(), remoteY, up, z]);
  openStore(cfg).close();
  fs.appendFileSync(path.join(cfg.opsDir, 'in.jsonl'), JSON.stringify(tk) + '\n');
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare('INSERT INTO applied(op_id, hlc) VALUES (?, ?)').run(tk.id, tk.hlc);
  raw.prepare("UPDATE meta SET value = '26' WHERE key = 'replay_rev'").run();
  raw.close();
  const d = check(cfg);
  assert.equal(d.conflicts.find((c) => c.id === z.id).status, 'resolved');
  assert.ok(d.time_points.some((p) => p.id === 'z' && !p.vacated));
});
