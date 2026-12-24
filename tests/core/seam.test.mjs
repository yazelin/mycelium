// Task 7 前置：新舊格式並存的縫。每一個「用 id 指向既有對象」的入口，對象被擱置、被決定不採用、被並行移除或移動時，
// 結局只能是擱置（留待決定衝突）或明確拒絕，不可以靜默生效、不可以留下懸空的引用。
// 牽涉重播的一律用 assertEveryArrival（每一種到達順序都等於整份依排序重播）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../core/sqlite.mjs';
import { openStore, rebuildAll, catchUp } from '../../core/store.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival, assertFtsConsistent } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { everyone } from './helpers/everyone.mjs';

const mkdirs = () => {
  const root = mkTmp('seam-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
// 開一個已經收到 ops 的 Store（當成同步進來的操作檔）
function storeWith(ops) {
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return openStore(cfg);
}
const lines = (s) => s.oplog.readAll().length;
const byHlc = (a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0);
// 在 Store 上做一件事，回傳它寫出的操作（依時間排序）
function emitted(s, fn) {
  const before = new Set(s.oplog.readAll().map((o) => o.id));
  fn(s);
  return s.oplog.readAll().filter((o) => !before.has(o.id)).sort(byHlc);
}
const quiet = (t) => t.mock.method(console, 'warn', () => {});
const seedNode = (i) => `op-A-0001:${i}`; // baseOps 清單裡 t<i> 的節點
const fact = (d, id) => d.facts.find((f) => f.id === id);
const conflicts = (d) => d.conflicts.map((c) => [c.id, c.kind, c.status]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
const sortRows = (rows) => rows.slice().sort((x, y) => (x[0] < y[0] ? -1 : 1));
// 排在所有 Store 寫出的操作之後的時間戳（Store 用現在的時間）
const later = (n = 0) => `${String(Date.now() + 600000 + n).padStart(13, '0')}-0000-A`;

// 手寫操作
const rf = (factId, k, extra = {}, dev = 'A', space = 's1') => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '相關', audience: 'public', author: '測', object: { kind: 'text', text: `${dev}寫的${factId}` }, ...extra }, k, { dev, v: 2, space });
const v1 = (factId, k, extra = {}, dev = 'A', space = 's1') => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '住在', audience: 'public', author: '測', ...extra }, k, { dev, space });
const inv2 = (data, k, dev = 'B') => mkOp('invalidate', data, k, { dev, v: 2 });
const inv1 = (data, k, dev = 'B', space = 's1') => mkOp('invalidate', data, k, { dev, space });
const ep2 = (episodeId, at, k, dev = 'B', extra = {}) => mkOp('log_episode',
  { episodeId, at, atGen: seedNode(Number(at.slice(1))), source: '對話', audience: 'public', body: `${dev}記的${episodeId}`, ...extra }, k, { dev, v: 2 });
const rm = (id, fromNode, k, dev = 'A') => mkOp('remove_time_point', { id, fromNode }, k, { dev, v: 2 });
const mvp = (id, after, fromNode, k, dev = 'A') => mkOp('move_time_point', { id, after, fromNode }, k, { dev, v: 2 });
const ins = (id, after, k, dev = 'A') => mkOp('insert_time_point', { id, label: id, after }, k, { dev, v: 2 });
const pick = (id, choice, hlc) => ({ id: `pick-${id}-${choice}`, dev: 'A', hlc, type: 'resolve_conflict', space: 's1', v: 2, data: { conflictId: id, choice } });

// 記憶體資料庫整份重播，回資料庫（呼叫端自己關）
function replayed(ops) {
  const db = openDb(':memory:');
  rebuildAll(db, ops);
  return db;
}
// facts、episodes 沒有任何懸空的引用（時間點、事實、來源紀錄）
function assertNoDangling(ops, where = '') {
  const db = replayed(ops);
  try {
    const has = (sql, ...p) => !!db.prepare(sql).get(...p);
    for (const f of db.prepare('SELECT * FROM facts').all()) {
      const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(f.space);
      const list = sp?.chapters_json ? JSON.parse(sp.chapters_json) : [];
      if (sp?.time_axis === 'chapter') {
        for (const t of [f.valid_from, f.valid_to]) if (t != null && t !== '') assert.ok(list.includes(t), `${where}事實 ${f.id} 的時間 ${t} 不在清單裡（懸空）`);
      }
      if (f.object_fact != null) assert.ok(has('SELECT 1 FROM facts WHERE id = ? AND space = ?', f.object_fact, f.space), `${where}事實 ${f.id} 的 object_fact 懸空`);
      if (f.superseded_by != null) assert.ok(has('SELECT 1 FROM facts WHERE id = ? AND space = ?', f.superseded_by, f.space), `${where}事實 ${f.id} 的 superseded_by ${f.superseded_by} 懸空`);
      if (f.source_episode != null) assert.ok(has('SELECT 1 FROM episodes WHERE id = ? AND space = ?', f.source_episode, f.space), `${where}事實 ${f.id} 的 source_episode ${f.source_episode} 懸空`);
    }
    for (const e of db.prepare('SELECT * FROM episodes').all()) {
      const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(e.space);
      if (sp?.time_axis === 'chapter' && e.at != null && e.at !== '') {
        assert.ok(JSON.parse(sp.chapters_json).includes(e.at), `${where}紀錄 ${e.id} 的時間 ${e.at} 不在清單裡（懸空）`);
      }
    }
    assertFtsConsistent(db, where);
  } finally { db.close(); }
}

// ---- 1. 小說空間裡帶故事時間的寫入：一律版本 2、帶節點，並行移除、移動、同 id 重新插入都擱置 ----
const F0 = v1('f0', 10, { objectText: '城裡', validFrom: 't1' });
const TIME_ENTRIES = {
  'remember 的 validFrom（只用舊欄位）': { gen: 'validFromGen', run: (s) => s.remember('s1', { subjectId: 'e1', predicate: '住在', objectText: '山上', validFrom: 't3', audience: 'public', author: 't' }) },
  'remember 的 validTo（只用舊欄位）': { gen: 'validToGen', run: (s) => s.remember('s1', { subjectId: 'e1', predicate: '住在', objectEntity: 'e2', validFrom: 't1', validTo: 't3', audience: 'public', author: 't' }) },
  'remember 沒給客體': { gen: 'validFromGen', run: (s) => s.remember('s1', { subjectId: 'e1', predicate: '出發', validFrom: 't3', audience: 'public', author: 't' }) },
  'log_episode 的 at': { gen: 'atGen', run: (s) => s.logEpisode('s1', { at: 't3', source: '對話', audience: 'public', body: '甲說了一段話' }) },
  'invalidate 的 at': { gen: 'atGen', run: (s) => s.invalidate('s1', 'f0', 't3') },
};
// 這筆操作生效了沒有：facts、episodes 裡有沒有它寫的東西
function effect(d, op) {
  if (op.type === 'remember') return !!fact(d, op.data.factId);
  if (op.type === 'log_episode') return d.episodes.some((e) => e.id === op.data.episodeId);
  return fact(d, 'f0').valid_to === op.data.at;
}

for (const [name, entry] of Object.entries(TIME_ENTRIES)) {
  test(`時間寫入的入口（${name}）：小說空間寫新格式（remember 是版本 4，其餘版本 2）、帶節點；點被另一台移除、移動、移除後同 id 重新插入，都擱置`, (t) => {
    quiet(t);
    const base = [...baseOps(), F0];
    const s = storeWith(base);
    const [op] = emitted(s, entry.run);
    s.close();
    const wantV = op.type === 'remember' ? 4 : 2;
    assert.equal(op.v, wantV, `${op.type} 帶故事時間，在小說空間要寫成版本 ${wantV}：${JSON.stringify(op)}`);
    assert.equal(op.data[entry.gen], seedNode(3), `${op.type} 要帶寫入當下 t3 所在的節點（${entry.gen}）`);
    // 對照：沒有人動時間點，照常生效、沒有衝突
    const free = assertEveryArrival(base, [op]).d;
    assert.deepEqual([effect(free, op), free.conflicts], [true, []]);
    // 另一台並行移除了 t3（排在前面）
    const gone = rm('t3', seedNode(3), 20);
    let r = assertEveryArrival(base, [gone, op]);
    assert.deepEqual([effect(r.d, op), conflicts(r.d).map((c) => [c[0], c[2]])], [false, [[op.id, 'pending']]], '點被移除');
    assert.match(r.d.conflicts[0].kind, /time_missing$/);
    assertNoDangling([...base, gone, op], '點被移除：');
    // 移除後又插入同 id 的另一個點：寫的人看到的不是這一個
    const back = ins('t3', 't7', 21);
    r = assertEveryArrival(base, [gone, back, op]);
    assert.equal(r.count, 6);
    assert.deepEqual([effect(r.d, op), conflicts(r.d)], [false, [[op.id, r.d.conflicts[0].kind, 'pending']]], '同 id 重新插入');
    assert.match(r.d.conflicts[0].kind, /time_moved$/);
    // 被移動過：擱置；作者選改採後到者就生效
    const moved = mvp('t3', 't8', seedNode(3), 20);
    r = assertEveryArrival(base, [moved, op]);
    assert.deepEqual([effect(r.d, op), conflicts(r.d).map((c) => c[2])], [false, ['pending']], '被移動過');
    assert.match(r.d.conflicts[0].kind, /time_moved$/);
    const take = pick(op.id, 'take_second', later());
    r = assertEveryArrival(base, [moved, op, take]);
    assert.deepEqual([effect(r.d, op), r.d.conflicts.map((c) => [c.id, c.status, c.resolution])], [true, [[op.id, 'resolved', 'take_second']]]);
    // 保留先到者：不生效，之後怎麼到達都一樣
    const keep = pick(op.id, 'keep_first', later());
    r = assertEveryArrival(base, [moved, op, keep]);
    assert.deepEqual([effect(r.d, op), r.d.conflicts.map((c) => [c.id, c.status, c.resolution])], [false, [[op.id, 'resolved', 'keep_first']]]);
  });
}

test('日期軸的小說空間、社交空間：帶時間的寫入沒有時間點可核對（小說空間 Task 8 起帶 canon、寫版本 4，不帶節點）；社交空間照舊寫版本 1、逐欄位不變', () => {
  const s = storeWith([mkOp('create_space', { name: '日期軸的故事', kind: 'story', timeAxis: 'date' }, 1, { space: 'd1' }),
    mkOp('create_entity', { entityId: 'p1', type: 'person', name: '甲' }, 2, { space: 'd1' }),
    mkOp('create_space', { name: '聊天', kind: 'social', timeAxis: 'date' }, 3, { space: 'c' }),
    mkOp('create_entity', { entityId: 'q1', type: 'person', name: '乙' }, 4, { space: 'c' })]);
  let [op] = emitted(s, () => s.remember('d1', { subjectId: 'p1', predicate: '出發', validFrom: '2026-01-01', audience: 'public', author: 't' }));
  assert.deepEqual([op.v, op.data.canon, 'validFromGen' in op.data], [4, 'proposed', false]);
  [op] = emitted(s, () => s.logEpisode('d1', { at: '2026-01-01', source: '對話', audience: 'public', body: '甲說了一段話' }));
  assert.equal('v' in op, false);
  const ops = emitted(s, () => {
    const ep = s.logEpisode('c', { at: '2026-01-01', source: '對話', audience: 'public', body: '乙說了一段話' });
    const f = s.remember('c', { subjectId: 'q1', predicate: '住在', objectText: '城東', validFrom: '2026-01-01', audience: 'public', author: 't', sourceEpisode: ep }).factId;
    const g = s.remember('c', { subjectId: 'q1', predicate: '住在', objectText: '城西', validFrom: '2026-02-01', audience: 'public', author: 't', supersedes: [f] }).factId;
    s.remember('c', { subjectId: 'q1', predicate: '知道', objectFact: g, validFrom: '2026-02-01', audience: 'public', author: 't' });
    s.invalidate('c', g, '2026-03-01', f);
  });
  assert.deepEqual(ops.map((o) => [o.type, 'v' in o]), [['log_episode', false], ['remember', false], ['remember', false], ['remember', false], ['invalidate', false]]);
  assert.deepEqual(ops.map((o) => Object.keys(o.data)), [['episodeId', 'at', 'source', 'audience', 'body'],
    ['factId', 'subjectId', 'predicate', 'validFrom', 'audience', 'author', 'objectText', 'sourceEpisode'],
    ['factId', 'subjectId', 'predicate', 'validFrom', 'audience', 'author', 'objectText', 'supersedes'],
    ['factId', 'subjectId', 'predicate', 'validFrom', 'audience', 'author', 'objectFact'], ['factId', 'at', 'by']]);
  s.close();
});

// ---- 2. 失效：目標與 by 都核對建立身分、上游被擱置就連鎖擱置、檢查改完的區間 ----
test('invalidate 核對建立身分：兩台寫了同 id 的事實，後到那台對「自己那條」下的失效不得套到先到的那條上', () => {
  const fA = rf('fx', 20, {}, 'A');
  const fB = rf('fx', 21, {}, 'B');
  // B 只看過自己的 fx：用真的 Store 寫失效
  const s = storeWith([...baseOps(), fB]);
  const [op] = emitted(s, () => s.invalidate('s1', 'fx', 't5'));
  s.close();
  assert.deepEqual([op.v, op.data.factGen, op.data.atGen], [2, fB.id, seedNode(5)]);
  const r = assertEveryArrival(baseOps(), [fA, fB, op]);
  assert.equal(r.count, 6);
  assert.deepEqual([fact(r.d, 'fx').created_op, fact(r.d, 'fx').valid_to], [fA.id, null], '先到者的 fx 被別人的失效改到了');
  assert.deepEqual(conflicts(r.d), sortRows([[fB.id, 'fact_clash', 'pending'], [op.id, 'fact_ref_held', 'pending']]));
  // 沒帶身分的版本 2 失效：認不出指的是哪一條，擱置
  const bare = inv2({ factId: 'fx', at: 't5', atGen: seedNode(5) }, 30);
  const d = assertThreeWay([...baseOps(), fA, bare]);
  assert.deepEqual([fact(d, 'fx').valid_to, conflicts(d)], [null, [[bare.id, 'fact_ref_held', 'pending']]]);
  // 對照：身分對得上就生效
  const good = inv2({ factId: 'fx', factGen: fA.id, at: 't5', atGen: seedNode(5) }, 30);
  const ok = assertThreeWay([...baseOps(), fA, good]);
  assert.deepEqual([fact(ok, 'fx').valid_to, ok.conflicts], ['t5', []]);
});

test('invalidate 的目標或 by 指向被擱置、被決定不採用的事實：這筆失效跟著擱置，不讓目標失效、不留懸空的 superseded_by（版本 1、2 都是）', (t) => {
  quiet(t);
  const g = rf('g', 20, {}, 'A');
  const h = rf('h', 20, { predicate: '另一件' }, 'C');
  // f1 的時間點被另一台並行移除：f1 被擱置
  const gone = rm('t3', seedNode(3), 21, 'A');
  const f1 = rf('f1', 22, { validFrom: 't3', validFromGen: seedNode(3) }, 'B');
  const byV2 = inv2({ factId: 'g', factGen: g.id, at: 't5', atGen: seedNode(5), by: 'f1', byGen: f1.id }, 23);
  const byV1 = inv1({ factId: 'h', at: 't5', by: 'f1' }, 24);
  const targetV2 = inv2({ factId: 'f1', factGen: f1.id, at: 't6', atGen: seedNode(6) }, 25);
  const targetV1 = inv1({ factId: 'f1', at: 't6' }, 26);
  const base = [...baseOps(), g, h];
  const tail = [gone, f1, byV2, byV1, targetV2];
  const r = assertEveryArrival(base, tail);
  assert.equal(r.count, 120);
  for (const id of ['g', 'h']) assert.deepEqual([fact(r.d, id).valid_to, fact(r.d, id).superseded_by], [null, null], `${id} 被失效了，superseded_by 指向沒生效的 f1`);
  assert.equal(fact(r.d, 'f1'), undefined);
  assert.deepEqual(conflicts(r.d), sortRows([[f1.id, 'fact_time_missing', 'pending'], [byV2.id, 'fact_ref_held', 'pending'],
    [byV1.id, 'fact_ref_held', 'pending'], [targetV2.id, 'fact_ref_held', 'pending']]));
  assertNoDangling([...base, ...tail]);
  // 版本 1 的失效指向被擱置的事實（目標）：也要有紀錄，不是無聲略過
  const d1 = assertThreeWay([...base, gone, f1, targetV1], { late: [gone.id] });
  assert.deepEqual(conflicts(d1), sortRows([[f1.id, 'fact_time_missing', 'pending'], [targetV1.id, 'fact_ref_held', 'pending']]));
  // 作者決定不採用 f1 之後才到的失效：一樣擱置
  const keep = pick(f1.id, 'keep_first', later());
  const lateBy = { ...inv1({ factId: 'h', at: 't5', by: 'f1' }, 0), id: 'late-by', hlc: later(5) };
  const d2 = assertThreeWay([...base, gone, f1, keep, lateBy], { late: [lateBy.id] });
  assert.deepEqual([fact(d2, 'h').valid_to, d2.conflicts.find((c) => c.id === 'late-by')?.kind], [null, 'fact_ref_held']);
  // 對照：沒有人移除時間點，整串照常生效、零衝突
  const free = assertEveryArrival(base, [f1, byV2, byV1, targetV2]).d;
  assert.deepEqual([fact(free, 'g').valid_to, fact(free, 'g').superseded_by, fact(free, 'h').superseded_by, fact(free, 'f1').valid_to, free.conflicts],
    ['t5', 'f1', 'f1', 't6', []]);
});

test('Store 的 invalidate：by 指的事實不存在（被擱置而沒生效）就拒絕；會讓事實開始晚於結束也拒絕；都不寫操作', (t) => {
  quiet(t);
  const g = rf('g', 20, { validFrom: 't4', validFromGen: seedNode(4) }, 'A');
  const gone = rm('t3', seedNode(3), 21, 'A');
  const f1 = rf('f1', 22, { validFrom: 't3', validFromGen: seedNode(3) }, 'B');
  const s = storeWith([...baseOps(), g, gone, f1]);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM facts WHERE id = 'f1'").get().n, 0);
  const n = lines(s);
  assert.throws(() => s.invalidate('s1', 'g', 't5', 'f1'), /找不到事實/);
  assert.throws(() => s.invalidate('s1', 'g', 't2'), /晚於|先後/);
  assert.equal(lines(s), n);
  assert.deepEqual(Object.values(s.db.prepare("SELECT valid_to, superseded_by FROM facts WHERE id = 'g'").get()), [null, null]);
  s.close();
  // 社交空間也檢查 by 存在
  const c = storeWith([mkOp('create_space', { name: '聊天', kind: 'social', timeAxis: 'date' }, 1, { space: 'c' }),
    mkOp('create_entity', { entityId: 'q1', type: 'person', name: '乙' }, 2, { space: 'c' }),
    v1('x', 3, { subjectId: 'q1', objectText: '城東', validFrom: '2026-01-01' }, 'A', 'c')]);
  const m = lines(c);
  assert.throws(() => c.invalidate('c', 'x', '2026-02-01', '沒有這條'), /找不到事實/);
  assert.equal(lines(c), m);
  c.close();
});

test('重播版本 2 的 invalidate：會讓事實開始晚於結束就擱置成 fact_time_inverted；較早的結束照舊優先；目標從來不存在就略過並警告', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const f = rf('f', 20, { validFrom: 't4', validFromGen: seedNode(4) });
  const early = inv2({ factId: 'f', factGen: f.id, at: 't2', atGen: seedNode(2) }, 21);
  let d = assertThreeWay([...baseOps(), f, early]);
  assert.deepEqual([fact(d, 'f').valid_to, conflicts(d)], [null, [[early.id, 'fact_time_inverted', 'pending']]]);
  const a = inv2({ factId: 'f', factGen: f.id, at: 't6', atGen: seedNode(6) }, 21);
  const b = inv2({ factId: 'f', factGen: f.id, at: 't8', atGen: seedNode(8) }, 22, 'C');
  const c = inv2({ factId: 'f', factGen: f.id, at: 't5', atGen: seedNode(5), by: 'f', byGen: f.id }, 23, 'C');
  const r = assertEveryArrival([...baseOps(), f], [a, b, c]);
  assert.deepEqual([fact(r.d, 'f').valid_to, r.d.conflicts], ['t5', []]);
  const none = inv2({ factId: '沒有這條', factGen: 'x', at: 't5', atGen: seedNode(5) }, 21);
  warn.mock.resetCalls();
  d = assertThreeWay([...baseOps(), none]);
  assert.deepEqual(d.conflicts, []);
  assert.ok(warn.mock.calls.some((x) => String(x.arguments[0]).includes(none.id)), '目標從來不存在的失效要留警告');
});

test('版本 1 的取代與失效不跨空間：操作的空間跟事實所在的空間不同就不生效（匯入路徑）', () => {
  const other = [mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] }, 6, { space: 's2' }),
    mkOp('create_entity', { entityId: 'x1', type: 'person', name: '丁' }, 7, { space: 's2' })];
  const g = v1('g', 10, { objectText: '城裡', validFrom: 't1' });
  const sup = v1('y', 11, { subjectId: 'x1', objectText: '山上', validFrom: 't1', supersedes: ['g'] }, 'B', 's2');
  const inv = inv1({ factId: 'g', at: 't1' }, 12, 'B', 's2');
  const d = assertThreeWay([...baseOps(), ...other, g, sup, inv]);
  assert.deepEqual([fact(d, 'g').valid_to, fact(d, 'g').superseded_by], [null, null]);
});

// ---- 3. 社交空間：兩台用版本 1 寫了同 id 的事實 ----
const soc = () => [mkOp('create_space', { name: '聊天', kind: 'social', timeAxis: 'date' }, 1, { space: 'c' }),
  mkOp('create_entity', { entityId: 'p1', type: 'person', name: '甲' }, 2, { space: 'c' }),
  mkOp('create_entity', { entityId: 'p2', type: 'person', name: '乙' }, 3, { space: 'c' })];
const sv1 = (factId, k, extra = {}, dev = 'A') => mkOp('remember',
  { factId, subjectId: 'p1', predicate: '住在', validFrom: '2026-01-01', audience: 'public', author: '測', ...extra }, k, { dev, space: 'c' });

test('社交空間（版本 1）兩台寫了同 id、內容不同的事實：後到的留一筆 fact_clash；之後用 id 取代、引用、失效它的版本 1 操作都擱置，先到者不被改', () => {
  const xA = sv1('x', 10, { objectText: '城東' }, 'A');
  const xB = sv1('x', 11, { objectText: '城西' }, 'B');
  const y = sv1('y', 12, { objectText: '山上', validFrom: '2026-02-01', supersedes: ['x'] }, 'B');
  const ref = sv1('r', 13, { predicate: '知道', objectFact: 'x' }, 'B');
  const inv = mkOp('invalidate', { factId: 'x', at: '2026-03-01' }, 14, { dev: 'B', space: 'c' });
  const tail = [xA, xB, y, ref, inv];
  const r = assertEveryArrival(soc(), tail);
  assert.equal(r.count, 120);
  assert.deepEqual(r.d.facts.map((f) => [f.id, f.object_text, f.valid_to, f.superseded_by, f.created_op]), [['x', '城東', null, null, xA.id]]);
  assert.deepEqual(conflicts(r.d), sortRows([[xB.id, 'fact_clash', 'pending'], [y.id, 'fact_ref_held', 'pending'],
    [ref.id, 'fact_ref_held', 'pending'], [inv.id, 'fact_ref_held', 'pending']]));
  assertNoDangling([...soc(), ...tail]);
  // 對照一：沒有相撞，版本 1 的取代、引用、失效照舊語意，零衝突
  const plain = assertEveryArrival(soc(), [xA, y, ref]).d;
  assert.deepEqual([fact(plain, 'x').valid_to, fact(plain, 'x').superseded_by, fact(plain, 'r').object_fact, plain.conflicts], ['2026-02-01', 'y', 'x', []]);
  // 對照二：兩台寫的內容完全相同，視為同一筆，不留衝突，取代照常
  const same = sv1('x', 11, { objectText: '城東' }, 'B');
  const dup = assertEveryArrival(soc(), [xA, same, y]).d;
  assert.deepEqual([fact(dup, 'x').valid_to, fact(dup, 'x').created_op, dup.conflicts], ['2026-02-01', xA.id, []]);
});

test('社交空間：同 id 相撞之後，Store 對留下來的那條寫取代、引用、失效，改帶建立身分（版本 2）才寫得進去；沒有相撞時照舊版本 1', () => {
  const xA = sv1('x', 10, { objectText: '城東' }, 'A');
  const xB = sv1('x', 11, { objectText: '城西' }, 'B');
  const other = sv1('z', 12, { subjectId: 'p2', objectText: '城南' }, 'A');
  const s = storeWith([...soc(), xA, xB, other]);
  const base = { audience: 'public', author: 't' };
  const ops = emitted(s, () => {
    s.remember('c', { ...base, subjectId: 'p2', predicate: '知道', objectFact: 'x', validFrom: '2026-02-01' });
    s.remember('c', { ...base, subjectId: 'p1', predicate: '住在', objectText: '海邊', validFrom: '2026-04-01', supersedes: ['x'] });
    s.remember('c', { ...base, subjectId: 'p2', predicate: '住在', objectText: '城北', validFrom: '2026-04-01', supersedes: ['z'] });
  });
  assert.deepEqual(ops.map((o) => [o.v, o.data.objectGen, o.data.supersedesGen]), [[2, xA.id, undefined], [2, undefined, [xA.id]], [undefined, undefined, undefined]]);
  assert.deepEqual(Object.values(s.db.prepare("SELECT valid_to, superseded_by FROM facts WHERE id = 'x'").get()), ['2026-04-01', ops[1].data.factId]);
  assert.equal(s.listConflicts('c', { status: 'pending', audiences: everyone(s) }).length, 1); // 只有 xB 那筆
  s.close();
  const s2 = storeWith([...soc(), xA, xB]);
  const [inv] = emitted(s2, () => s2.invalidate('c', 'x', '2026-05-01'));
  assert.deepEqual([inv.v, inv.data.factGen], [2, xA.id]);
  assert.equal(s2.db.prepare("SELECT valid_to FROM facts WHERE id = 'x'").get().valid_to, '2026-05-01');
  s2.close();
});

// ---- 4. sourceEpisode ----
test('Store 的 remember：sourceEpisode 指向不存在、或別的空間的紀錄就拒絕（小說、社交空間都是），不寫操作；小說空間帶上紀錄的建立身分', () => {
  const s = storeWith([...baseOps(), mkOp('create_space', { name: '聊天', kind: 'social', timeAxis: 'date' }, 6, { space: 'c' }),
    mkOp('create_entity', { entityId: 'p1', type: 'person', name: '甲' }, 7, { space: 'c' })]);
  const epS = s.logEpisode('s1', { at: 't1', source: '對話', audience: 'public', body: '甲說了一段話' });
  const epC = s.logEpisode('c', { at: '2026-01-01', source: '對話', audience: 'public', body: '甲在聊天室說的' });
  const n = lines(s);
  const st = { subjectId: 'e1', predicate: '住在', objectText: '城裡', audience: 'public', author: 't' };
  const so = { subjectId: 'p1', predicate: '住在', objectText: '城東', validFrom: '2026-01-01', audience: 'public', author: 't' };
  assert.throws(() => s.remember('s1', { ...st, sourceEpisode: '沒有這筆' }), /找不到來源紀錄/);
  assert.throws(() => s.remember('s1', { ...st, sourceEpisode: epC }), /找不到來源紀錄/);
  assert.throws(() => s.remember('c', { ...so, sourceEpisode: '沒有這筆' }), /找不到來源紀錄/);
  assert.throws(() => s.remember('c', { ...so, sourceEpisode: epS }), /找不到來源紀錄/);
  assert.equal(lines(s), n);
  const [a] = emitted(s, () => s.remember('s1', { ...st, sourceEpisode: epS }));
  const epOp = s.oplog.readAll().find((o) => o.data?.episodeId === epS);
  assert.deepEqual([a.v, a.data.sourceEpisode, a.data.sourceEpisodeGen], [4, epS, epOp.id]);
  const [b] = emitted(s, () => s.remember('c', { ...so, sourceEpisode: epC }));
  assert.deepEqual(['v' in b, b.data.sourceEpisode, 'sourceEpisodeGen' in b.data], [false, epC, false]);
  s.close();
});

test('重播：sourceEpisode 指的紀錄被擱置、被決定不採用，事實連鎖擱置（版本 1、2）；同 id 的紀錄相撞，對後到那筆寫的事實擱置；從來不存在的略過並警告', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const gone = rm('t3', seedNode(3), 21, 'A');
  const ep = ep2('ep1', 't3', 22);
  const fV2 = rf('f1', 23, { sourceEpisode: 'ep1', sourceEpisodeGen: ep.id }, 'B');
  const fV1 = v1('f2', 24, { objectText: '城裡', sourceEpisode: 'ep1' }, 'B');
  const tail = [gone, ep, fV2, fV1];
  const r = assertEveryArrival(baseOps(), tail);
  assert.equal(r.count, 24);
  assert.deepEqual([r.d.episodes, r.d.facts], [[], []]);
  assert.deepEqual(conflicts(r.d), sortRows([[ep.id, 'episode_time_missing', 'pending'], [fV2.id, 'fact_ref_held', 'pending'], [fV1.id, 'fact_ref_held', 'pending']]));
  // 決定不採用那筆紀錄之後才到的引用：一樣擱置
  const keep = pick(ep.id, 'keep_first', later());
  const lateRef = { ...v1('f3', 0, { objectText: '山上', sourceEpisode: 'ep1' }, 'B'), id: 'late-ref', hlc: later(5) };
  const d2 = assertThreeWay([...baseOps(), gone, ep, keep, lateRef], { late: [lateRef.id] });
  assert.deepEqual([d2.facts, d2.conflicts.find((c) => c.id === 'late-ref')?.kind], [[], 'fact_ref_held']);
  // 對照：沒有人移除時間點，全部生效
  const free = assertEveryArrival(baseOps(), [ep, fV2, fV1]).d;
  assert.deepEqual([free.episodes.map((e) => e.id), free.facts.map((f) => [f.id, f.source_episode]), free.conflicts], [['ep1'], [['f1', 'ep1'], ['f2', 'ep1']], []]);
  // 同 id 的紀錄被兩台各寫一筆：後到的擱置成 episode_clash；對後到那筆寫的事實不得掛到先到的紀錄上
  const epA = ep2('ep1', 't1', 20, 'A');
  const epB = ep2('ep1', 't2', 22, 'B');
  const c = assertEveryArrival(baseOps(), [epA, epB, fV2]);
  assert.deepEqual([c.d.episodes.map((e) => [e.id, e.at, e.body]), c.d.facts], [[['ep1', 't1', 'A記的ep1']], []]);
  assert.deepEqual(conflicts(c.d), sortRows([[epB.id, 'episode_clash', 'pending'], [fV2.id, 'fact_ref_held', 'pending']]));
  assertNoDangling([...baseOps(), epA, epB, fV2]);
  // 從來不存在的紀錄：版本 2 整筆略過並警告
  const lost = rf('f9', 30, { sourceEpisode: '沒有這筆', sourceEpisodeGen: 'x' });
  warn.mock.resetCalls();
  const d9 = assertThreeWay([...baseOps(), lost]);
  assert.deepEqual([d9.facts, d9.conflicts], [[], []]);
  assert.ok(warn.mock.calls.some((x) => String(x.arguments[0]).includes(lost.id)), '來源紀錄從來不存在要留警告');
  // 沒帶身分的版本 2：認不出指的是哪一筆紀錄，擱置
  const bare = rf('f8', 30, { sourceEpisode: 'ep1' });
  const d8 = assertThreeWay([...baseOps(), epA, bare]);
  assert.deepEqual([d8.facts, conflicts(d8)], [[], [[bare.id, 'fact_ref_held', 'pending']]]);
});

// ---- 5. 同 id 相撞後，全文索引跟資料表一致 ----
test('版本 1 同 id 的事實、紀錄、別名相撞：資料表留先到者，全文索引也是先到者的文字（整份重播與晚到補套都是）', () => {
  const base = soc();
  const ops = [...base,
    sv1('x', 10, { objectText: '城東' }, 'A'), sv1('x', 11, { objectText: '城西' }, 'B'),
    mkOp('log_episode', { episodeId: 'ep', at: '2026-01-01', source: '對話', audience: 'public', body: '甲說先到的話' }, 12, { dev: 'A', space: 'c' }),
    mkOp('log_episode', { episodeId: 'ep', at: '2026-01-02', source: '對話', audience: 'public', body: '乙說後到的話' }, 13, { dev: 'B', space: 'c' }),
    mkOp('add_alias', { aliasId: 'al', entityId: 'p1', alias: '先到的阿甲' }, 14, { dev: 'A', space: 'c' }),
    mkOp('add_alias', { aliasId: 'al', entityId: 'p2', alias: '後到的阿乙' }, 15, { dev: 'B', space: 'c' })];
  const db = replayed(ops);
  assertFtsConsistent(db, '整份重播：');
  const text = (kind, id) => db.prepare('SELECT text FROM fts WHERE kind = ? AND ref_id = ?').get(kind, id).text;
  assert.deepEqual([text('fact', 'x'), text('episode', 'ep'), text('alias', 'al')], ['住在 城東', '甲說先到的話', '先到的阿甲']);
  assert.deepEqual(db.prepare('SELECT object_text FROM facts').all().map((f) => f.object_text), ['城東']);
  // 內容不同的後到者都留下衝突紀錄（事實、紀錄、別名）
  assert.deepEqual(db.prepare('SELECT kind, held_op FROM conflicts ORDER BY id').all().map((c) => [c.kind, c.held_op]),
    [['fact_clash', ops[4].id], ['episode_clash', ops[6].id], ['alias_clash', ops[8].id]]);
  db.close();
  // 一筆一筆補套
  const inc = openDb(':memory:');
  const have = [];
  for (const op of ops) { have.push(op); catchUp({ db: inc, oplog: { readAll: () => have }, hlc: { observe() {} } }); }
  assertFtsConsistent(inc, '逐筆補套：');
  inc.close();
});

// ---- 性質測試找到的：還沒用過增量操作的空間，整份清單覆寫不檢查順序 ----
// 新版 Store 寫的整份覆寫一律是版本 2：換序讓任何事實或敘事單位從不倒置變成倒置就整筆擱置；版本 1（舊程式寫的）照舊語意。
const ORDER = ['t0', 't2', 't1', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']; // t2 換到 t1 前面
const list2 = (k, dev = 'B') => mkOp('set_chapters', { chapters: ORDER }, k, { dev, v: 2 });
const list1 = (k, dev = 'B') => mkOp('set_chapters', { chapters: ORDER }, k, { dev });
const chaptersOf = (d) => JSON.parse(d.spaces.find((x) => x.id === 's1').chapters_json);
const SPANS = {
  '版本 1 建立的事實（t1 到 t2）': () => [v1('f', 10, { objectText: '城裡', validFrom: 't1', validTo: 't2' }, 'A')],
  '版本 1 建立、再被版本 2 的失效設了結束（t1 到 t2）': () => {
    const f = v1('f', 10, { objectText: '城裡', validFrom: 't1' }, 'A');
    return [f, inv2({ factId: 'f', factGen: f.id, at: 't2', atGen: seedNode(2) }, 11, 'A')];
  },
  '版本 2 的事實（t1 到 t2）': () => [rf('f', 10, { validFrom: 't1', validFromGen: seedNode(1), validTo: 't2', validToGen: seedNode(2) }, 'A')],
  '版本 2 的敘事單位（timeFrom t1、timeTo t2）': () => {
    const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
    return [w, mkOp('create_unit', { unitId: 'c1', parent: 'w', parentGen: w.id, kind: '章', title: '第一章', ord: 'g', timeFrom: 't1', timeTo: 't2' }, 10, { v: 2 })];
  },
};
for (const [name, make] of Object.entries(SPANS)) {
  test(`整份清單覆寫（版本 2）讓${name}倒置：擱置成 time_list_overwrite；版本 1 的覆寫照舊生效`, () => {
    const spans = make();
    const flip = list2(20);
    const r = assertEveryArrival(baseOps(), [...spans, flip]);
    assert.deepEqual(conflicts(r.d), [[flip.id, 'time_list_overwrite', 'pending']]);
    assert.deepEqual(chaptersOf(r.d), Array.from({ length: 11 }, (_, i) => `t${i}`));
    // 版本 1（舊程式寫的）：照舊語意
    const old = assertThreeWay([...baseOps(), ...spans, list1(20)]);
    assert.deepEqual([old.conflicts, chaptersOf(old)], [[], ORDER]);
  });
}

test('整份清單覆寫：不影響區間的換序照舊生效；本來就倒置的舊資料不擋；Store 一律寫版本 2，會倒置就拒絕、不寫操作', (t) => {
  quiet(t);
  const f = v1('f', 10, { objectText: '城裡', validFrom: 't3', validTo: 't5' }, 'A');
  assert.deepEqual(assertThreeWay([...baseOps(), f, list2(20)]).conflicts, []);
  const bad = v1('g', 10, { objectText: '山上', validFrom: 't2', validTo: 't1' }, 'A'); // 舊程式寫下、本來就倒置
  assert.deepEqual(assertThreeWay([...baseOps(), bad, list2(20)]).conflicts, []);
  const s = storeWith([...baseOps(), v1('h', 10, { objectText: '海邊', validFrom: 't1', validTo: 't2' }, 'A')]);
  const n = lines(s);
  assert.throws(() => s.setChapters('s1', ORDER), /時間先後會矛盾/);
  assert.equal(lines(s), n);
  const [op] = emitted(s, () => s.setChapters('s1', [...ORDER.slice(0, 1), 't1', 't2', ...ORDER.slice(3), 't11']));
  assert.equal(op.v, 2);
  s.close();
});

test('版本 1 的 sourceEpisode 指向從來不存在的紀錄：照舊寫入（歷史重播結果不變），但留警告', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const lost = v1('f1', 10, { objectText: '城裡', sourceEpisode: '沒有這筆' });
  const d = assertThreeWay([...baseOps(), lost]);
  assert.deepEqual([fact(d, 'f1')?.source_episode, d.conflicts], ['沒有這筆', []]);
  assert.ok(warn.mock.calls.some((x) => String(x.arguments[0]).includes(lost.id) && String(x.arguments[0]).includes('沒有這筆')), '要留警告');
  // 對照：紀錄存在就沒有警告
  warn.mock.resetCalls();
  const ep = mkOp('log_episode', { episodeId: 'ep', at: 't1', source: '對話', audience: 'public', body: '甲說的' }, 9);
  assertThreeWay([...baseOps(), ep, { ...lost, data: { ...lost.data, sourceEpisode: 'ep' } }]);
  assert.equal(warn.mock.calls.filter((x) => String(x.arguments[0]).includes('來源紀錄')).length, 0);
});

test('Store：小說空間的取代即使不帶故事時間，也寫新格式（Task 8 起版本 4）、帶被取代事實的建立身分', () => {
  const s = storeWith(baseOps());
  const f = s.remember('s1', { subjectId: 'e1', predicate: '住在', objectText: '城裡', audience: 'public', author: 't' }).factId;
  const fOp = s.oplog.readAll().find((o) => o.data?.factId === f);
  const [op] = emitted(s, () => s.remember('s1', { subjectId: 'e1', predicate: '住在', objectText: '山上', supersedes: [f], audience: 'public', author: 't' }));
  assert.deepEqual([op.v, op.data.supersedesGen, 'validFrom' in op.data], [4, [fOp.id], false]);
  s.close();
});

// 7a 改了重播語意（見 sqlite.mjs 的 REPLAY_REV 註解），舊快取要清掉重播。這個數字只在語意再變時往上加。
test('重播語意版本：最終審查 I1（內容指紋改取操作檔形狀）是 28，不主動提是 29，說詞與信念是 30，路線是 31', async () => {
  const { REPLAY_REV } = await import('../../core/sqlite.mjs');
  assert.equal(REPLAY_REV, 31);
});

// ---- 第二輪 3(a)：錨點是一個被擱置的同 id 插入 ----
test('插入的錨點 id 有一筆插入被擱置（同 id 相撞）：依賴它的插入、移動連鎖擱置，不接到先到者的那個點上（六種排列）', () => {
  const xA = ins('x', 't0', 20, 'A');
  const xB = ins('x', 't5', 21, 'B');
  const yB = ins('y', 'x', 22, 'B');
  const r = assertEveryArrival(baseOps(), [xA, xB, yB]);
  assert.equal(r.count, 6);
  assert.deepEqual(conflicts(r.d), sortRows([[xB.id, 'time_point_clash', 'pending'], [yB.id, 'time_point_ref_held', 'pending']]));
  assert.equal(chaptersOf(r.d).includes('y'), false);
  const mv = mvp('t7', 'x', seedNode(7), 22, 'B');
  const m = assertEveryArrival(baseOps(), [xA, xB, mv]);
  assert.deepEqual(conflicts(m.d), sortRows([[xB.id, 'time_point_clash', 'pending'], [mv.id, 'time_point_ref_held', 'pending']]));
  // 作者對 xB 選保留先到者之後，依賴它的照樣擱置；選改採後到者（xB 生效）之後，y 改採後到者就接在 B 的 x 後面
  const keep = pick(xB.id, 'keep_first', later());
  assert.deepEqual(conflicts(assertThreeWay([...baseOps(), xA, xB, keep, yB])).map((c) => [c[0], c[2]]),
    sortRows([[xB.id, 'resolved'], [yB.id, 'pending']]));
  const take = pick(xB.id, 'take_second', later());
  const takeY = pick(yB.id, 'take_second', later(1));
  const d = assertThreeWay([...baseOps(), xA, xB, yB, take, takeY]);
  const ch = chaptersOf(d);
  assert.deepEqual([ch.indexOf('x'), ch.indexOf('y')], [ch.indexOf('t5') + 1, ch.indexOf('t5') + 2]);
  // 對照：沒有相撞，照常插入
  assert.deepEqual(assertEveryArrival(baseOps(), [xA, ins('y', 'x', 22, 'B')]).d.conflicts, []);
});

// ---- 第二輪 3(b)：同 id 的合併 ----
test('兩台用同一個合併 id 寫了內容不同的合併：後到的擱置成 merge_clash，e1 的 merged_into 跟 merges 表一致；用 id 撤銷它的跟著擱置', () => {
  const mA = mkOp('merge', { mergeId: 'm', fromId: 'e1', toId: 'e2', reason: '同一人' }, 20, { dev: 'A' });
  const mB = mkOp('merge', { mergeId: 'm', fromId: 'e3', toId: 'e4', reason: '同一人' }, 21, { dev: 'B' });
  const un = mkOp('unmerge', { mergeId: 'm' }, 22, { dev: 'B' });
  const r = assertEveryArrival(baseOps(), [mA, mB]);
  assert.deepEqual(conflicts(r.d), [[mB.id, 'merge_clash', 'pending']]);
  assert.deepEqual(r.d.merges.map((m) => [m.id, m.from_id, m.to_id, m.status]), [['m', 'e1', 'e2', 'active']]);
  const ent = (d, id) => d.entities.find((e) => e.id === id);
  assert.deepEqual([ent(r.d, 'e1').merged_into, ent(r.d, 'e3').merged_into], ['e2', null]);
  const u = assertEveryArrival(baseOps(), [mA, mB, un]);
  assert.deepEqual(conflicts(u.d), sortRows([[mB.id, 'merge_clash', 'pending'], [un.id, 'merge_ref_held', 'pending']]));
  assert.equal(ent(u.d, 'e1').merged_into, 'e2');
  // 對照：同一筆內容重送不留衝突；沒有相撞時撤銷照常
  const same = { ...mA, id: 'm-resend', hlc: later() };
  assert.deepEqual(assertThreeWay([...baseOps(), mA, same]).conflicts, []);
  const plain = assertEveryArrival(baseOps(), [mA, un]).d;
  assert.deepEqual([plain.conflicts, ent(plain, 'e1').merged_into], [[], null]);
});

// ---- 第二輪 6：同 id 的別名 ----
test('兩台用同一個別名 id 寫了內容不同的別名：後到的擱置成 alias_clash（不靜默丟掉），資料表與全文索引都是先到者', () => {
  const a = mkOp('add_alias', { aliasId: 'a', entityId: 'e1', alias: '阿甲' }, 20, { dev: 'A' });
  const b = mkOp('add_alias', { aliasId: 'a', entityId: 'e2', alias: '阿乙' }, 21, { dev: 'B' });
  const r = assertEveryArrival(baseOps(), [a, b]);
  assert.deepEqual(conflicts(r.d), [[b.id, 'alias_clash', 'pending']]);
  assert.deepEqual(r.d.aliases.map((x) => [x.id, x.entity_id, x.alias]), [['a', 'e1', '阿甲']]);
  assertNoDangling([...baseOps(), a, b]);
  assert.deepEqual(assertThreeWay([...baseOps(), a, { ...a, id: 'a-resend', hlc: later() }]).conflicts, []);
});

test('全文索引一致的斷言真的會查實體：刪掉實體的索引列就不過', () => {
  const db = replayed(baseOps());
  assertFtsConsistent(db);
  db.prepare("DELETE FROM fts WHERE kind = 'entity' AND ref_id = 'e1'").run();
  assert.throws(() => assertFtsConsistent(db), /不一致/);
  db.close();
});

// ---- 第三輪 1：同內容插入的「等同」判斷不能繞過錨點連鎖擱置 ----
test('B 的上游 x 被擱置，B 插的同 id、同內容 y 不得被當成 A 的 y；依賴 y 的 z 也擱置（120 種排列）', () => {
  const xA = ins('x', 't0', 20, 'A');
  const yA = ins('y', 'x', 21, 'A');
  const xB = ins('x', 't5', 22, 'B');
  const yB = ins('y', 'x', 23, 'B');
  const zB = ins('z', 'y', 24, 'B');
  const r = assertEveryArrival(baseOps(), [xA, yA, xB, yB, zB]);
  assert.equal(r.count, 120);
  assert.deepEqual(conflicts(r.d), sortRows([[xB.id, 'time_point_clash', 'pending'], [yB.id, 'time_point_ref_held', 'pending'], [zB.id, 'time_point_ref_held', 'pending']]));
  assert.equal(chaptersOf(r.d).includes('z'), false);
  assert.equal(r.d.tp_alias.some((a) => a.alias === `${yB.id}:0`), false, 'B 的 y 不該被登記成 A 的 y 的別名');
  // 對照：B 看過 A 的 x（沒有自己插 x），同內容的 y 視為同一筆，z 照常
  const ok = assertEveryArrival(baseOps(), [xA, yA, yB, zB]).d;
  assert.deepEqual([ok.conflicts, chaptersOf(ok).slice(0, 4)], [[], ['t0', 'x', 'y', 'z']]);
});

// ---- 第三輪 2：帶清單的 create_space 也是整份覆寫；增量模式的清單也要檢查倒置 ----
test('Store 的 createSpace 帶清單一律寫版本 2：已存在的空間換序會倒置就拒絕、不寫操作；新空間照常', (t) => {
  quiet(t);
  const s = storeWith([...baseOps(), v1('h', 10, { objectText: '海邊', validFrom: 't1', validTo: 't2' }, 'A')]);
  const n = lines(s);
  assert.throws(() => s.createSpace({ id: 's1', name: '新名', kind: 'story', timeAxis: 'chapter', chapters: ORDER }), /時間先後會矛盾/);
  assert.equal(lines(s), n);
  const [ok] = emitted(s, () => s.createSpace({ id: 's2', name: '乙', kind: 'story', timeAxis: 'chapter', chapters: ['a', 'b'] }));
  assert.equal(ok.v, 2);
  const [plain] = emitted(s, () => s.createSpace({ id: 's3', name: '丙', kind: 'story', timeAxis: 'chapter' }));
  assert.equal(plain.v, undefined, '不帶清單的 create_space 維持版本 1');
  s.close();
  // 套用層：版本 2 的 create_space 換序會倒置 → 清單擱置；版本 1 的照舊生效
  const h = v1('h', 10, { objectText: '海邊', validFrom: 't1', validTo: 't2' }, 'A');
  const cs2 = mkOp('create_space', { name: '新名', kind: 'story', timeAxis: 'chapter', chapters: ORDER }, 20, { dev: 'B', v: 2 });
  const r = assertEveryArrival(baseOps(), [h, cs2]);
  assert.deepEqual([conflicts(r.d), chaptersOf(r.d)], [[[cs2.id, 'time_list_overwrite', 'pending']], Array.from({ length: 11 }, (_, i) => `t${i}`)]);
  const cs1 = mkOp('create_space', { name: '新名', kind: 'story', timeAxis: 'chapter', chapters: ORDER }, 20, { dev: 'B' });
  const old = assertThreeWay([...baseOps(), h, cs1]);
  assert.deepEqual([old.conflicts, chaptersOf(old)], [[], ORDER]);
});

test('增量模式的版本 2 清單：歷史懸空的端點被補回、排在另一端之後 → 擱置；版本 1 照舊', (t) => {
  quiet(t);
  const f = v1('f', 10, { objectText: '城裡', validFrom: 'missing', validTo: 't1' }, 'A');
  const extra = ins('extra', 't10', 15);
  const all = [...Array.from({ length: 11 }, (_, i) => `t${i}`), 'extra'];
  const add2 = mkOp('set_chapters', { chapters: [...all, 'missing'] }, 20, { dev: 'B', v: 2 });
  const r = assertEveryArrival(baseOps(), [f, extra, add2]);
  assert.deepEqual([conflicts(r.d), chaptersOf(r.d)], [[[add2.id, 'time_list_overwrite', 'pending']], all]);
  // 補回的端點排在另一端之前：不倒置，照常生效
  const ok = mkOp('set_chapters', { chapters: ['missing', ...all] }, 20, { dev: 'B', v: 2 });
  const r2 = assertEveryArrival(baseOps(), [f, extra, ok]);
  assert.deepEqual([r2.d.conflicts, chaptersOf(r2.d)], [[], ['missing', ...all]]);
  // 版本 1：照舊語意
  const add1 = mkOp('set_chapters', { chapters: [...all, 'missing'] }, 20, { dev: 'B' });
  const old = assertThreeWay([...baseOps(), f, extra, add1]);
  assert.deepEqual([old.conflicts, chaptersOf(old)], [[], [...all, 'missing']]);
  // Store：增量模式下也先給說明再拒絕
  const s = storeWith([...baseOps(), f, extra]);
  const n = lines(s);
  assert.throws(() => s.setChapters('s1', [...all, 'missing']), /時間先後會矛盾/);
  assert.equal(lines(s), n);
  s.close();
});

// ---- 第三輪 6：只認 id 的時間點引用，比照錨點：同 id 有一筆插入被擱置（認不出指的是哪一個點）就連鎖擱置 ----
test('改名、單位的時間欄位指向的時間點 id 有被擱置的插入：連鎖擱置成 time_point_ref_held', () => {
  const xA = ins('x', 't0', 20, 'A');
  const xB = ins('x', 't5', 22, 'B');
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const c0 = mkOp('create_unit', { unitId: 'c0', parent: 'w', parentGen: w.id, kind: '章', title: '序章', ord: 'a' }, 9, { v: 2 });
  const ren = mkOp('update_time_point', { id: 'x', label: '新名' }, 23, { dev: 'B', v: 2 });
  const cu = mkOp('create_unit', { unitId: 'c1', parent: 'w', parentGen: w.id, kind: '章', title: '第一章', ord: 'g', timeFrom: 'x' }, 24, { dev: 'B', v: 2 });
  const uu = mkOp('update_unit', { unitId: 'c0', unitGen: c0.id, field: 'time_to', value: 'x' }, 25, { dev: 'B', v: 2 });
  const r = assertEveryArrival([...baseOps(), w, c0], [xA, xB, ren, cu, uu]);
  assert.deepEqual(conflicts(r.d), sortRows([[xB.id, 'time_point_clash', 'pending'], [ren.id, 'time_point_ref_held', 'pending'],
    [cu.id, 'time_point_ref_held', 'pending'], [uu.id, 'time_point_ref_held', 'pending']]));
  // 對照：沒有撞 id 時照常生效
  const ok = assertEveryArrival([...baseOps(), w, c0], [xA, ren, cu, uu]).d;
  assert.deepEqual(ok.conflicts, []);
});

test('resolve_merge 指向從來不存在的合併：照舊略過（重播結果不變），但留警告', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const rm = mkOp('resolve_merge', { keepMergeId: '沒有這筆' }, 20, { dev: 'B' });
  const d = assertThreeWay([...baseOps(), rm]);
  assert.deepEqual(d.conflicts, []);
  assert.ok(warn.mock.calls.some((x) => String(x.arguments[0]).includes('沒有這筆')), '要留警告');
});

// ---- 第四輪 I1：create_unit 的時間引用核對要排在「同內容視為同一筆」、登記別名之前 ----
test('B 的 x 被擱置，B 建的同內容單位（timeFrom=x）不得被當成 A 的單位；用它當主體的事實也擱置（120 種排列）', () => {
  const xA = ins('x', 't0', 20, 'A');
  const mkU = (k, dev) => mkOp('create_unit', { unitId: 'u', parent: null, kind: 'work', title: '作品', ord: 'a', timeFrom: 'x' }, k, { dev, v: 2 });
  const uA = mkU(21, 'A');
  const xB = ins('x', 't5', 22, 'B');
  const uB = mkU(23, 'B');
  const dep = rf('dep', 24, { subjectKind: 'unit', subjectId: 'u', subjectGen: uB.id }, 'B');
  const r = assertEveryArrival(baseOps(), [xA, uA, xB, uB, dep]);
  const got = conflicts(r.d);
  assert.deepEqual(got.map((c) => c[0]), sortRows([[xB.id], [uB.id], [dep.id]]).map((c) => c[0]));
  assert.equal(got.find((c) => c[0] === uB.id)[1], 'time_point_ref_held');
  assert.equal(r.d.unit_alias.some((a) => a.alias === uB.id), false, 'B 的單位不該登記成 A 的單位的別名');
  assert.equal(fact(r.d, 'dep'), undefined);
  // 對照：B 沒有自己插 x，同內容視為同一筆，dep 照常
  const ok = assertEveryArrival(baseOps(), [xA, uA, uB, dep]).d;
  assert.deepEqual([ok.conflicts, !!fact(ok, 'dep')], [[], true]);
});

// ---- 第四輪 I3：時間點移除後同 id 重插。沒帶世代資訊的引用，認不出寫的人看過重插沒有，寧可誤報：擱置 ----
test('A 移除 t1 再同 id 重插；B 沒帶世代的改名、單位時間：擱置成 time_point_reinserted（120 種排列）；重插那台之後寫的照常；改採後到者照套', () => {
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const c0 = mkOp('create_unit', { unitId: 'c0', parent: 'w', parentGen: w.id, kind: '章', title: '序章', ord: 'a' }, 9, { v: 2 });
  const gone = rm('t1', seedNode(1), 20, 'A');
  const back = ins('t1', 't8', 21, 'A');
  const ren = (k, dev) => mkOp('update_time_point', { id: 't1', label: '新名' }, k, { dev, v: 2 });
  const cu = (k, dev) => mkOp('create_unit', { unitId: `c1${dev}`, parent: 'w', parentGen: w.id, kind: '章', title: '第一章', ord: 'g', timeFrom: 't1' }, k, { dev, v: 2 });
  const uu = (k, dev) => mkOp('update_unit', { unitId: 'c0', unitGen: c0.id, field: 'time_to', value: 't1' }, k, { dev, v: 2 });
  const [rB, cB, uB] = [ren(22, 'B'), cu(23, 'B'), uu(24, 'B')];
  const r = assertEveryArrival([...baseOps(), w, c0], [gone, back, rB, cB, uB]);
  assert.deepEqual(conflicts(r.d), sortRows([[rB.id, 'time_point_reinserted', 'pending'], [cB.id, 'time_point_reinserted', 'pending'], [uB.id, 'time_point_reinserted', 'pending']]));
  // 重插那台（A）之後寫的：看過重插，照常
  const ok = assertEveryArrival([...baseOps(), w, c0], [gone, back, ren(22, 'A'), cu(23, 'A'), uu(24, 'A')]).d;
  assert.deepEqual(ok.conflicts, []);
  // 作者選改採後到者：照套
  const picked = assertEveryArrival([...baseOps(), w, c0], [gone, back, rB, pick(rB.id, 'take_second', '0000000001050-0000-A')]).d;
  assert.deepEqual(picked.conflicts.map((c) => c.status), ['resolved']);
  assert.equal(picked.time_points.find((p) => p.id === 't1' && !p.vacated).label, '新名');
});

test('章節軸社交空間：A 移除 t1 再同 id 重插；B 的版本 1 紀錄、事實起訖、失效指向 t1：擱置成 time_point_reinserted', () => {
  const cs = mkOp('create_space', { name: '聊天', kind: 'social', timeAxis: 'chapter', chapters: ['t0', 't1', 't2'] }, 6, { space: 'c' });
  const ent = mkOp('create_entity', { entityId: 'q1', type: 'person', name: '丙' }, 7, { space: 'c' });
  const f0 = mkOp('remember', { factId: 'f0', subjectId: 'q1', predicate: '住在', audience: 'public', author: '測', objectText: '城裡', validFrom: 't0' }, 8, { space: 'c' });
  const gone = mkOp('remove_time_point', { id: 't1', fromNode: `${cs.id}:1` }, 20, { dev: 'A', v: 2, space: 'c' });
  const back = mkOp('insert_time_point', { id: 't1', label: 't1', after: 't2' }, 21, { dev: 'A', v: 2, space: 'c' });
  const ep = mkOp('log_episode', { episodeId: 'p1', at: 't1', source: '對話', audience: 'public', body: '丙說的話' }, 22, { dev: 'B', space: 'c' });
  const fr = mkOp('remember', { factId: 'f1', subjectId: 'q1', predicate: '出發', audience: 'public', author: '測', objectText: '海邊', validFrom: 't1' }, 23, { dev: 'B', space: 'c' });
  const fto = mkOp('remember', { factId: 'f2', subjectId: 'q1', predicate: '停留', audience: 'public', author: '測', objectText: '山上', validFrom: 't0', validTo: 't1' }, 24, { dev: 'B', space: 'c' });
  const iv = mkOp('invalidate', { factId: 'f0', at: 't1' }, 25, { dev: 'B', space: 'c' });
  const r = assertEveryArrival([...baseOps(), cs, ent, f0], [gone, back, ep, fr, fto, iv]);
  assert.deepEqual(r.d.conflicts.map((c) => [c.id, c.kind]).sort(), [ep, fr, fto, iv].map((o) => [o.id, 'time_point_reinserted']).sort());
  assert.equal(fact(r.d, 'f0').valid_to, null);
});

// ---- 第五輪 I1：版本 1 的整份清單拿掉的點也記移除（標來源 v1）。純 v1 的歷史照舊；v2 的引用、v2 重插後的引用受保護 ----
const NO_T1 = ['t0', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10'];
const WITH_T1 = ['t0', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't1', 't9', 't10'];
test('A 用版本 1 清單拿掉 t1、再用 v2 同 id 重插；B 的改名、單位時間、版本 1 的事實起點：擱置成 time_point_reinserted（120 種排列）', () => {
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const gone = mkOp('set_chapters', { chapters: NO_T1 }, 20, { dev: 'A' });
  const back = ins('t1', 't8', 21, 'A');
  const ren = mkOp('update_time_point', { id: 't1', label: '新名' }, 22, { dev: 'B', v: 2 });
  const cu = mkOp('create_unit', { unitId: 'c1', parent: 'w', parentGen: w.id, kind: '章', title: '第一章', ord: 'g', timeFrom: 't1' }, 23, { dev: 'B', v: 2 });
  const f1 = v1('f1', 24, { objectText: '海邊', validFrom: 't1' }, 'B');
  const r = assertEveryArrival([...baseOps(), w], [gone, back, ren, cu, f1]);
  assert.deepEqual(conflicts(r.d), sortRows([[ren.id, 'time_point_reinserted', 'pending'], [cu.id, 'time_point_reinserted', 'pending'], [f1.id, 'time_point_reinserted', 'pending']]));
  assert.deepEqual(r.d.tp_removed.map((x) => [x.id, x.src, x.reinsert_src]), [['t1', 'v1', 'v2']]);
});

test('純版本 1 的歷史不變：v1 清單拿掉 t1 又加回，v1 的紀錄、事實起訖照常套用；同一段移除重插碰到 v2 引用就擱置', () => {
  const gone = mkOp('set_chapters', { chapters: NO_T1 }, 20, { dev: 'A' });
  const back = mkOp('set_chapters', { chapters: WITH_T1 }, 21, { dev: 'A' });
  const f1 = v1('f1', 22, { objectText: '海邊', validFrom: 't1' }, 'B');
  const ep = mkOp('log_episode', { episodeId: 'p1', at: 't1', source: '對話', audience: 'public', body: '甲說的話' }, 23, { dev: 'B' });
  const r = assertEveryArrival(baseOps(), [gone, back, f1, ep]);
  assert.deepEqual(r.d.conflicts, []);
  assert.equal(fact(r.d, 'f1').valid_from, 't1');
  assert.deepEqual(r.d.tp_removed.map((x) => [x.id, x.src, x.reinsert_src]), [['t1', 'v1', 'v1']]);
  // 同一段 v1 移除重插，之後的 v2 引用（帶新格式的寫入者）要受保護
  const ren = mkOp('update_time_point', { id: 't1', label: '新名' }, 24, { dev: 'B', v: 2 });
  const held = assertEveryArrival(baseOps(), [gone, back, f1, ren]).d;
  assert.deepEqual(conflicts(held), [[ren.id, 'time_point_reinserted', 'pending']]);
});

// ---- 第五輪 Minor：Store 入口拒絕跟同步後擱置不同。入口拒絕不寫操作、不留衝突，待決清單沒有東西可選；錯誤訊息要講原因與做法 ----
test('Store 入口拒絕：B 已同步 A 的移除重插，再改名、建立帶時間的單位、改單位時間：寫入前丟錯，訊息帶原因與做法；不寫操作、不留衝突', () => {
  const ca = mkdirs();
  const a = openStore(ca);
  a.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2'] });
  const w = a.createUnit('s1', { kind: 'work', title: '作品' });
  const c0 = a.createUnit('s1', { kind: '章', title: '序章', parent: w });
  a.removeTimePoint('s1', 't1');
  a.insertTimePoint('s1', { id: 't1', after: 't2' });
  // B 完整同步 A 的操作檔
  const cb = mkdirs();
  fs.mkdirSync(cb.opsDir, { recursive: true });
  for (const f of fs.readdirSync(ca.opsDir).filter((x) => x.endsWith('.jsonl'))) fs.copyFileSync(path.join(ca.opsDir, f), path.join(cb.opsDir, f));
  const b = openStore(cb);
  const n = lines(b);
  const why = /被移除後又以同一個 id 重插過/;
  const how = /沒有寫入操作紀錄，也沒有留下待決衝突/;
  const fix = /做重插的那台裝置.*另一個 id 的時間點/;
  for (const fn of [() => b.updateTimePoint('s1', 't1', { label: '新名' }),
    () => b.createUnit('s1', { kind: '章', title: '一', parent: w, timeFrom: 't1' }),
    () => b.updateUnit('s1', c0, { timeTo: 't1' })]) {
    assert.throws(fn, (e) => why.test(e.message) && how.test(e.message) && fix.test(e.message), '訊息要帶原因與做法');
  }
  assert.equal(lines(b), n);
  assert.deepEqual(b.listConflicts('s1', { audiences: everyone(b) }), []);
  // 照建議做：在重插那台（A）寫，照常
  a.updateTimePoint('s1', 't1', { label: '新名' });
  a.createUnit('s1', { kind: '章', title: '一', parent: w, timeFrom: 't1' });
  assert.deepEqual(a.listConflicts('s1', { audiences: everyone(a) }), []);
});

// ---- 第六輪 Minor：入口拒絕的做法要分上游待決與上游已結案（保留先到者是永久的，再決議做不到） ----
test('Store 入口拒絕：before 指向的同 id 插入已被決定保留先到者：訊息說已結案、給改用別的點的做法；上游待決時才叫人去決定', () => {
  const xA = ins('x', 't0', 20, 'A');
  const xB = ins('x', 't5', 22, 'B');
  const kept = pick(xB.id, 'keep_first', '0000000001050-0000-A');
  const s = storeWith([...baseOps(), xA, xB, kept]);
  const n = lines(s);
  assert.throws(() => s.insertTimePoint('s1', { id: 'qq', before: 'x' }),
    (e) => /已經結案/.test(e.message) && /永久不採用/.test(e.message) && /另一個點/.test(e.message) && !/正等作者決定/.test(e.message) && !/resolve_conflict/.test(e.message),
    '上游已結案：不能叫作者再去決定');
  assert.equal(lines(s), n);
  // 照做法：改用別的點當位置，照常
  s.insertTimePoint('s1', { id: 'qq', before: 't2' }); // x 排在 t0、t1 之間，before t1 會換算成 after x，所以用 t2
  assert.equal(s.listTimePoints('s1').some((p) => p.id === 'qq'), true);
  s.close();
  // 對照：上游還在待決，叫作者先決定
  const p2 = storeWith([...baseOps(), xA, xB]);
  assert.throws(() => p2.insertTimePoint('s1', { id: 'qq', before: 'x' }), (e) => /正等作者決定/.test(e.message) && /resolve_conflict/.test(e.message));
  p2.close();
});

test('連鎖擱置類衝突（*_ref_held、cross_space_ref）都有分上游狀態的入口指引', async () => {
  const { HELD_ADVICE } = await import('../../core/store.mjs');
  const dir = fileURLToPath(new URL('../../core/', import.meta.url));
  const kinds = new Set();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mjs'))) {
    for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/'([a-z_]+_ref_held|cross_space_ref)'/g)) kinds.add(m[1]);
  }
  assert.ok(kinds.size >= 5);
  assert.deepEqual([...kinds].filter((k) => !HELD_ADVICE[k]), []);
});

// ---- 第七輪 Minor 1：cross_space_ref 的入口指引要分「真的跨空間」與「別的空間有同 id 寫入被擱置（待決／已結案）」 ----
test('Store 入口拒絕 cross_space_ref：別的空間同 id 的事實被擱置時，指引帶那筆衝突並依待決、已結案分流（真的跨空間在入口就是找不到事實）', () => {
  const sp = (id, k) => mkOp('create_space', { name: id, kind: 'social', timeAxis: 'date' }, k, { space: id });
  const ent = (space, k) => mkOp('create_entity', { entityId: `p-${space}`, type: 'person', name: '丙' }, k, { space });
  const rem = (space, text, k, dev) => mkOp('remember', { factId: 'f', subjectId: `p-${space}`, predicate: '喜歡', audience: 'public', author: '測', objectText: text, validFrom: '2026-01-01' }, k, { space, dev });
  const fB = rem('s2', '咖啡', 11, 'B');
  const base = [sp('s1', 1), sp('s2', 2), ent('s1', 3), ent('s2', 4), rem('s1', '茶', 10, 'A'), fB];
  const s = storeWith(base);
  assert.equal(s.listConflicts('s2', { audiences: everyone(s) })[0]?.kind, 'fact_clash');
  const n = lines(s);
  let msg = '';
  assert.throws(() => s.invalidate('s1', 'f', '2026-02-01'), (e) => { msg = e.message; return /cross_space_ref/.test(msg); });
  assert.match(msg, new RegExp(`衝突 ${fB.id}`));
  assert.match(msg, /正等作者決定/);
  assert.doesNotMatch(msg, /在別的空間，不能跨空間引用/);
  assert.equal(lines(s), n);
  s.close();
  // 那筆被決定保留先到者：已結案，給改用新 id 的做法
  const kept = { id: 'pick-fB', dev: 'A', hlc: '0000000009000-0000-A', type: 'resolve_conflict', space: 's2', v: 2, data: { conflictId: fB.id, choice: 'keep_first' } };
  const s2 = storeWith([...base, kept]);
  assert.throws(() => s2.invalidate('s1', 'f', '2026-02-01'),
    (e) => /已經結案/.test(e.message) && /永久不採用/.test(e.message) && /新的 id/.test(e.message) && !/正等作者決定/.test(e.message));
  s2.close();
  // 對照：事實真的只在別的空間時，Store 寫入前就以「找不到事實」拒絕（只找這個空間），不會落到 cross_space_ref 的指引
  const g = mkOp('remember', { factId: 'g', subjectId: 'p-s2', predicate: '喜歡', audience: 'public', author: '測', objectText: '酒', validFrom: '2026-01-01' }, 12, { space: 's2', dev: 'B' });
  const s3 = storeWith([...base, g]);
  assert.throws(() => s3.invalidate('s1', 'g', '2026-02-01'), /找不到事實：g/);
  s3.close();
});

// ---- 第四輪 I4：轉換型引用（before、單位的 after）保留引用資訊，上游被擱置就連鎖擱置 ----
test('insert／move 的 before 指向被擱置的插入：連鎖擱置（不能只看換算出來的 after）', () => {
  const xA = ins('x', 't0', 20, 'A');
  const xB = ins('x', 't5', 22, 'B');
  const q = mkOp('insert_time_point', { id: 'q', label: 'q', after: 't5', before: 'x' }, 23, { dev: 'B', v: 2 });
  const mv = mkOp('move_time_point', { id: 't10', after: 't5', before: 'x', fromNode: seedNode(10) }, 24, { dev: 'B', v: 2 });
  const r = assertEveryArrival(baseOps(), [xA, xB, q, mv]);
  assert.deepEqual(conflicts(r.d), sortRows([[xB.id, 'time_point_clash', 'pending'], [q.id, 'time_point_ref_held', 'pending'], [mv.id, 'time_point_ref_held', 'pending']]));
  // 對照：before 指的點沒問題就照常
  const ok = assertEveryArrival(baseOps(), [xA, mkOp('insert_time_point', { id: 'q', label: 'q', after: 't0', before: 'x' }, 23, { dev: 'B', v: 2 })]).d;
  assert.deepEqual(ok.conflicts, []);
});

test('create_unit／move_unit 的 afterUnit 指向被擱置的單位建立：連鎖擱置', () => {
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const ch = (id, ord, k, dev = 'A', title = id, extra = {}) => mkOp('create_unit', { unitId: id, parent: 'w', parentGen: w.id, kind: '章', title, ord, ...extra }, k, { dev, v: 2 });
  const m = ch('m', 'm', 9);
  const c = ch('c', 'q', 10);
  const uA = ch('u', 'z', 20, 'A', '甲章');
  const uB = ch('u', 'a', 21, 'B', '乙章');
  const v = ch('v', 'g', 22, 'B', 'v', { afterUnit: 'u', afterUnitGen: uB.id });
  const mv = mkOp('move_unit', { unitId: 'c', unitGen: c.id, parent: 'w', parentGen: w.id, fromParent: 'w', fromPlaced: c.id, ord: 'b', afterUnit: 'u', afterUnitGen: uB.id }, 23, { dev: 'B', v: 2 });
  const r = assertEveryArrival([...baseOps(), w, m, c], [uA, uB, v, mv]);
  assert.deepEqual(conflicts(r.d).map((x) => x[0]), sortRows([[uB.id], [v.id], [mv.id]]).map((x) => x[0]));
  // 對照：afterUnit 指向同一次建立就照常
  const ok = assertEveryArrival([...baseOps(), w, m, c], [uA, ch('v', 'zz', 22, 'B', 'v', { afterUnit: 'u', afterUnitGen: uA.id })]).d;
  assert.deepEqual(ok.conflicts, []);
});

test('Store：before、after 換算之外也把引用寫進版本 2 操作（before；afterUnit＋afterUnitGen）', () => {
  const s = storeWith(baseOps());
  const [i] = emitted(s, () => s.insertTimePoint('s1', { id: 'q', before: 't3' }));
  assert.deepEqual([i.data.after, i.data.before], ['t2', 't3']);
  const [m] = emitted(s, () => s.moveTimePoint('s1', 't9', { before: 't3' }));
  assert.deepEqual([m.data.after, m.data.before], ['q', 't3']);
  const w = s.createUnit('s1', { id: 'w', kind: 'work', title: '作品' });
  const a = s.createUnit('s1', { id: 'a', parent: w, kind: '章', title: '一' });
  const [cu] = emitted(s, () => s.createUnit('s1', { id: 'b', parent: w, kind: '章', title: '二', after: a }));
  const aGen = s.db.prepare('SELECT created_op FROM units WHERE id = ?').get('a').created_op;
  assert.deepEqual([cu.data.afterUnit, cu.data.afterUnitGen], ['a', aGen]);
  const [mu] = emitted(s, () => s.moveUnit('s1', 'a', { after: 'b' }));
  assert.deepEqual([mu.data.afterUnit, mu.data.afterUnitGen], ['b', cu.id]);
  s.close();
});

// ---- 第四輪 I5：add_alias 的實體 ----
test('Store.addAlias：實體不存在或在別的空間就拒絕、不寫操作；歷史操作照舊寫入但留警告', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const s = storeWith(baseOps());
  s.createSpace({ id: 's2', name: '乙', kind: 'social' });
  const other = s.upsertEntity('s2', { type: 'person', name: '戊' }).entityId;
  const n = lines(s);
  assert.throws(() => s.addAlias('s1', 'ghost', '幽靈', { platform: 'p', isHandle: true }), /找不到人物/);
  assert.throws(() => s.addAlias('s1', other, '戊仔'), /找不到人物/);
  assert.equal(lines(s), n);
  assert.equal(s.findByHandle('s1', 'p', '幽靈'), null);
  s.addAlias('s1', 'e1', '阿甲');
  s.close();
  // 歷史操作（舊程式寫的）：照舊寫入，留警告
  const old = mkOp('add_alias', { aliasId: 'a-ghost', entityId: 'ghost', alias: '幽靈' }, 20, { dev: 'B' });
  const d = assertThreeWay([...baseOps(), old]);
  assert.equal(d.aliases.find((a) => a.id === 'a-ghost')?.entity_id, 'ghost');
  assert.ok(warn.mock.calls.some((x) => String(x.arguments[0]).includes('ghost')), '要留警告');
});
