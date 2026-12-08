// 敘事單位的性質測試：固定種子的亂數產生三台裝置各自寫、隨機同步的操作序列。
//   1. 到達順序：隨機挑一部分操作晚到，換序套用、重開、整份重建三者相同（assertThreeWay）。
//   2. 每套用一筆之後都要成立的性質（不看實作怎麼判斷，直接查資料表）：
//      上層存在且同空間、最上層若且唯若是 work、沒有環、書裡的先後剛好列出每個單位一次、
//      單位引用的時間點都在清單裡、開始不晚於結束。
//   3. 規格斷言（獨立於實作的比對方式，用產生器記下的「寫這筆操作的裝置當時看過哪些操作」）：
//      一筆 move_unit 生效時，上一筆擺放這個單位的操作一定是寫的人看過的。沒看過就該擱置。
//   4. 規格斷言：不得無紀錄消失。每筆 create_unit 之後，單位存在或留下一筆衝突紀錄；
//      每筆改時間範圍的 update_unit 之後，生效、較晚者勝輸了（有 overwrites）、或留下衝突紀錄。
// 產生器用各裝置自己的資料庫視圖挑大多合法的操作；斷言不依賴那個視圖。內容全是虛構的甲乙丙丁與 u1、u2…。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll, replayOp } from '../../core/store.mjs';
import { compareOps } from '../../core/apply.mjs';
import { unitOrder } from '../../core/units.mjs';
import { keyBetween } from '../../core/ordkey.mjs';
import { assertThreeWay } from './helpers/threeway.mjs';

const SEED = 20261208;
const FULL = 60; // 跑三向比對的組數
const SPEC_ONLY = 340; // 另外只跑逐筆性質與規格斷言的組數
const SP = 's1';
const DEVS = ['A', 'B', 'C'];

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (xs) => xs[int(xs.length)] };
}

function generate(seed) {
  const r = rng(seed);
  let serial = 0;
  const mk = (type, data, k, dev, v = 2) => {
    const op = { id: `op-${dev}-${String(k).padStart(4, '0')}-${String(++serial).padStart(4, '0')}`, dev,
      hlc: `${String(1000 + k).padStart(13, '0')}-0000-${dev}`, type, space: SP, data };
    if (v) op.v = v;
    return op;
  };
  const base = [mk('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2', 't3', 't4', 't5'] }, 1, 'A', 0),
    ...['甲', '乙', '丙'].map((name, i) => mk('create_entity', { entityId: `e${i + 1}`, type: 'person', name }, 2 + i, 'A', 0)),
    mk('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '示範作品', ord: 'i' }, 5, 'A')];
  const all = base.slice();
  const dev = Object.fromEntries(DEVS.map((d) => [d, { known: new Set(base), db: openDb(':memory:'), k: 5 }]));
  for (const d of DEVS) rebuildAll(dev[d].db, base);
  const seen = new Map(); // 操作 id → 寫的那台當時看過的操作 id
  let uid = 0;
  const steps = 12 + r.int(24);
  for (let i = 0; i < steps; i++) {
    const name = r.pick(DEVS);
    const me = dev[name];
    if (r.next() < 0.22) { // 跟另一台同步（單向或雙向）
      const other = dev[r.pick(DEVS.filter((d) => d !== name))];
      for (const o of other.known) me.known.add(o);
      if (r.next() < 0.5) for (const o of me.known) other.known.add(o);
      for (const x of [me, other]) { rebuildAll(x.db, [...x.known]); x.k = Math.max(x.k, ...[...x.known].map((o) => Number(o.hlc.slice(0, 13)) - 1000)); }
      continue;
    }
    const q = (sql, ...p) => me.db.prepare(sql).all(...p);
    const units = q('SELECT * FROM units WHERE space = ?', SP);
    const points = JSON.parse(q('SELECT chapters_json FROM spaces WHERE id = ?', SP)[0].chapters_json);
    const k = ++me.k;
    const ordIn = (parent) => {
      const sibs = units.filter((u) => u.parent === parent).map((u) => u.ord).sort();
      const at = r.int(sibs.length + 1);
      const lo = sibs[at - 1] ?? null;
      const hi = sibs.slice(at).find((o) => lo == null || o > lo) ?? null;
      return keyBetween(lo, hi);
    };
    const roll = r.next();
    let op;
    if (roll < 0.3 || units.length < 3) {
      const top = r.next() < 0.1;
      const parent = top ? null : r.pick(units).id;
      const data = { unitId: `u${++uid}`, parent, kind: top ? 'work' : r.pick(['卷', '章', '場']), title: `單位${uid}`, ord: ordIn(parent) };
      if (r.next() < 0.4 && points.length) { const a = r.int(points.length); data.timeFrom = points[a]; data.timeTo = points[a + r.int(points.length - a)]; }
      if (r.next() < 0.2) data.present = [r.pick(['e1', 'e2', 'e3'])];
      if (r.next() < 0.03) data.unitId = r.pick(units).id; // 偶爾撞 id
      op = mk('create_unit', data, k, name);
    } else if (roll < 0.5) {
      const u = r.pick(units);
      const field = r.pick(['title', 'status', 'present', 'time_from', 'time_to', 'time_from', 'time_to', 'kind']);
      const value = field === 'present' ? r.pick([null, ['e1'], ['e2', 'e3']])
        : field === 'time_from' || field === 'time_to' ? r.pick([null, ...points, 't9'])
          : field === 'kind' ? r.pick(u.parent == null ? ['work'] : ['卷', '章', '場', 'work']) : `${field}${k}`;
      op = mk('update_unit', { unitId: u.id, field, value }, k, name);
    } else if (roll < 0.8) {
      const u = r.pick(units);
      const parent = r.pick(units).id;
      const data = { unitId: u.id, parent, fromParent: u.parent, fromPlaced: u.placed_op, ord: ordIn(parent) };
      if (r.next() < 0.04) delete data.fromPlaced;
      op = mk('move_unit', data, k, name);
    } else if (roll < 0.92 && points.length > 1) {
      const id = r.pick(points);
      const node = q('SELECT node FROM time_points WHERE space = ? AND id = ? AND vacated = 0', SP, id)[0]?.node;
      op = r.next() < 0.5
        ? mk('remove_time_point', { id, fromNode: node }, k, name)
        : mk('move_time_point', { id, after: r.pick([null, ...points.filter((p) => p !== id)]), fromNode: node }, k, name);
    } else {
      const pending = q("SELECT id FROM conflicts WHERE space = ? AND status = 'pending' ORDER BY id", SP);
      if (!pending.length) { me.k--; continue; }
      op = mk('resolve_conflict', { conflictId: r.pick(pending).id, choice: r.pick(['take_second', 'take_second', 'keep_first']) }, k, name);
    }
    seen.set(op.id, new Set([...me.known].map((o) => o.id)));
    all.push(op);
    me.known.add(op);
    const quiet = console.warn; console.warn = () => {};
    try { replayOp(me.db, op); } finally { console.warn = quiet; }
  }
  for (const d of DEVS) dev[d].db.close();
  return { ops: all, seen, r };
}

// 每套用一筆之後都要成立的性質。
function invariants(db, where) {
  const units = db.prepare('SELECT * FROM units').all();
  const by = new Map(units.map((u) => [u.id, u]));
  const rank = new Map(JSON.parse(db.prepare('SELECT chapters_json FROM spaces WHERE id = ?').get(SP).chapters_json).map((id, i) => [id, i]));
  for (const u of units) {
    assert.equal(u.parent == null, u.kind === 'work', `${where}：${u.id} 最上層若且唯若是 work`);
    if (u.parent != null) assert.ok(by.has(u.parent) && by.get(u.parent).space === u.space, `${where}：${u.id} 的上層不存在`);
    const walked = new Set();
    for (let cur = u; cur.parent != null; cur = by.get(cur.parent)) {
      assert.ok(!walked.has(cur.id), `${where}：${u.id} 在環裡`);
      walked.add(cur.id);
    }
    for (const t of [u.time_from, u.time_to]) if (t != null) assert.ok(rank.has(t), `${where}：${u.id} 引用的時間點 ${t} 不在清單裡`);
    if (u.time_from != null && u.time_to != null) assert.ok(rank.get(u.time_from) <= rank.get(u.time_to), `${where}：${u.id} 的開始晚於結束`);
    for (const e of JSON.parse(u.present_json ?? '[]')) assert.ok(db.prepare('SELECT 1 AS x FROM entities WHERE id = ? AND space = ?').get(e, SP), `${where}：在場者 ${e} 不存在`);
  }
  assert.deepEqual(unitOrder(db, SP).slice().sort(), units.map((u) => u.id).sort(), `${where}：書裡的先後沒有剛好列出每個單位一次`);
}

// 依排序逐筆套用，檢查性質與規格斷言。回傳統計。
function stepCheck({ ops, seen }) {
  const db = openDb(':memory:');
  const stats = { moves: 0, applied: 0, held: 0, creates: 0, createsHeld: 0, timeUpdates: 0, timeHeld: 0 };
  const quiet = console.warn; console.warn = () => {};
  try {
    for (const op of ops.slice().sort(compareOps)) {
      const before = op.type === 'move_unit' ? db.prepare('SELECT parent, placed_op FROM units WHERE id = ?').get(op.data.unitId) : null;
      replayOp(db, op);
      invariants(db, op.id);
      const conflict = () => !!db.prepare('SELECT 1 AS x FROM conflicts WHERE id = ?').get(op.id);
      // 規格斷言：建立不得無紀錄消失。產生器寫的建立在寫的那台當下都合法，合併後只能是「單位存在」或「留下一筆衝突紀錄」。
      if (op.type === 'create_unit') {
        stats.creates++;
        const exists = !!db.prepare('SELECT 1 AS x FROM units WHERE id = ?').get(op.data.unitId);
        if (!exists) stats.createsHeld++;
        assert.ok(exists || conflict(), `${op.id} 建立的單位 ${op.data.unitId} 不存在，也沒有留下衝突紀錄`);
      }
      // 規格斷言：改時間範圍的更新只能是「生效」「較晚者勝輸了（有 overwrites）」「留下衝突紀錄」三者之一，不得無紀錄消失。
      // 生效之後引用的點都在清單裡、開始不晚於結束，由上面每筆之後的性質檢查把關。
      if (op.type === 'update_unit' && (op.data.field === 'time_from' || op.data.field === 'time_to')) {
        stats.timeUpdates++;
        const u = db.prepare('SELECT time_from, time_to FROM units WHERE id = ?').get(op.data.unitId);
        const lost = !!db.prepare('SELECT 1 AS x FROM overwrites WHERE id = ?').get(`${op.id}:unit:${op.data.field}`);
        const inEffect = !!u && u[op.data.field] === (op.data.value ?? null);
        if (!inEffect && !lost) stats.timeHeld++;
        assert.ok(inEffect || lost || conflict(), `${op.id} 改 ${op.data.unitId} 的 ${op.data.field} 沒生效，也沒有留下紀錄`);
      }
      if (!before) continue;
      stats.moves++;
      const after = db.prepare('SELECT parent, placed_op FROM units WHERE id = ?').get(op.data.unitId);
      if (after.placed_op === op.id) {
        stats.applied++;
        // 規格斷言：生效的移動，寫的人一定看過上一筆擺放它的操作
        // （還沒被移動過的單位：看過任何一筆建立它的操作就算）
        const sawIt = before.placed_op === 'create'
          ? ops.some((o) => o.type === 'create_unit' && o.data.unitId === op.data.unitId && seen.get(op.id).has(o.id))
          : seen.get(op.id).has(before.placed_op);
        assert.ok(sawIt, `${op.id} 生效了，但寫它的裝置沒看過上一筆擺放（${before.placed_op}）`);
      } else {
        assert.deepEqual(after, before, `${op.id} 沒生效卻改了擺放`);
        if (db.prepare("SELECT 1 AS x FROM conflicts WHERE id = ? AND status = 'pending'").get(op.id)) stats.held++;
      }
    }
  } finally { console.warn = quiet; db.close(); }
  return stats;
}

test(`敘事單位性質測試：${FULL} 組到達順序＋${FULL + SPEC_ONLY} 組逐筆性質與規格斷言（種子 ${SEED}）`, (t) => {
  t.mock.method(console, 'warn', () => {});
  const total = { moves: 0, applied: 0, held: 0, creates: 0, createsHeld: 0, timeUpdates: 0, timeHeld: 0 };
  for (let i = 0; i < FULL + SPEC_ONLY; i++) {
    const g = generate(SEED + i);
    let stats;
    try {
      stats = stepCheck(g);
      if (i < FULL) {
        const late = g.ops.slice(5).filter(() => g.r.next() < 0.3).map((o) => o.id);
        assertThreeWay(g.ops, { late });
      }
    } catch (e) {
      e.message = `種子 ${SEED + i}：${e.message}\n操作：\n${g.ops.slice().sort(compareOps).map((o) => JSON.stringify(o)).join('\n')}`;
      throw e;
    }
    for (const k of Object.keys(total)) total[k] += stats[k];
  }
  // 產生器要真的走到這幾條路，不然上面的斷言是空的
  assert.ok(total.applied > 400, `生效的移動太少：${total.applied}`);
  assert.ok(total.held > 100, `被擱置的移動太少：${total.held}`);
  assert.ok(total.createsHeld > 15, `沒建立成功的建立太少：${JSON.stringify(total)}`);
  assert.ok(total.timeHeld > 30, `被擱置的時間更新太少：${JSON.stringify(total)}`);
});
