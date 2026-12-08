// 敘事單位的性質測試：固定種子的亂數產生三台裝置各自寫、隨機同步的操作序列。
//   1. 到達順序：隨機挑一部分操作晚到，換序套用、重開、整份重建三者相同（assertThreeWay）。
//   2. 每套用一筆之後都要成立的性質（不看實作怎麼判斷，直接查資料表）：
//      上層存在且同空間、最上層若且唯若是 work、沒有環、書裡的先後剛好列出每個單位一次、
//      單位引用的時間點都在清單裡、開始不晚於結束。
//   3. 規格斷言（獨立於實作的比對方式，用產生器記下的「寫這筆操作的裝置當時看過哪些操作」）：
//      一筆 move_unit 生效時，上一筆擺放這個單位的操作一定是寫的人看過的。沒看過就該擱置。
//   5. 規格斷言（建立身分）：幾台會各自用同一個 id 建立內容不同的單位（含不同空間），再各自對「自己那個」移動、更新、建子單位。
//      生效的操作指向的單位，寫的人看過的操作裡要有一筆內容跟「目前生效的那筆建立」相同的建立；
//      建立之後，那個 id 的單位內容就是這筆建立寫的，否則要有衝突紀錄。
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

const ROOT = { s1: 'w', s2: 'v' };
const SHARED = ['d1', 'd2', 'd3']; // 幾台會各自拿來建立的 id：製造「同 id 不同內容」與跨空間撞 id

function generate(seed) {
  const r = rng(seed);
  let serial = 0;
  const mk = (type, data, k, dev, space = SP, v = 2) => {
    const op = { id: `op-${dev}-${String(k).padStart(4, '0')}-${String(++serial).padStart(4, '0')}`, dev,
      hlc: `${String(1000 + k).padStart(13, '0')}-0000-${dev}`, type, space, data };
    if (v) op.v = v;
    return op;
  };
  const base = [mk('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2', 't3', 't4', 't5'] }, 1, 'A', 's1', 0),
    mk('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] }, 2, 'A', 's2', 0),
    ...['甲', '乙', '丙'].map((name, i) => mk('create_entity', { entityId: `e${i + 1}`, type: 'person', name }, 3 + i, 'A', 's1', 0)),
    mk('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '示範作品', ord: 'i' }, 6, 'A', 's1'),
    mk('create_unit', { unitId: 'v', parent: null, kind: 'work', title: '另一部作品', ord: 'i' }, 7, 'A', 's2')];
  const all = base.slice();
  const dev = Object.fromEntries(DEVS.map((d) => [d, { known: new Set(base), db: openDb(':memory:'), k: 7 }]));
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
    const units = q('SELECT * FROM units');
    const pointsOf = (space) => JSON.parse(q('SELECT chapters_json FROM spaces WHERE id = ?', space)[0].chapters_json);
    const k = ++me.k;
    const ordIn = (space, parent) => {
      const sibs = units.filter((u) => u.space === space && u.parent === parent).map((u) => u.ord).sort();
      const at = r.int(sibs.length + 1);
      const lo = sibs[at - 1] ?? null;
      const hi = sibs.slice(at).find((o) => lo == null || o > lo) ?? null;
      return keyBetween(lo, hi);
    };
    const roll = r.next();
    let op;
    const free = SHARED.filter((id) => !units.some((u) => u.id === id));
    if (free.length && r.next() < 0.1) {
      // 共用 id：這台還沒看過別人建的，自己建一個。一半內容固定（各台相同），一半各寫各的；空間也隨機
      const space = r.pick(['s1', 's1', 's2']);
      const root = units.find((u) => u.id === ROOT[space]);
      const id = r.pick(free);
      const fixed = r.next() < 0.5;
      op = mk('create_unit', { unitId: id, parent: root.id, parentGen: root.created_op, kind: '章',
        title: fixed ? `共用${id}` : `${name}的${id}`, ord: fixed ? 'k' : ordIn(space, root.id) }, k, name, space);
    } else if (roll < 0.3 || units.length < 4) {
      const top = r.next() < 0.1;
      const p = top ? null : r.pick(units);
      const space = top ? r.pick(['s1', 's2']) : p.space;
      const points = pointsOf(space);
      const data = { unitId: `u${++uid}`, parent: p?.id ?? null, kind: top ? 'work' : r.pick(['卷', '章', '場']), title: `單位${uid}`, ord: ordIn(space, p?.id ?? null) };
      if (p) data.parentGen = p.created_op;
      if (r.next() < 0.4 && points.length) { const a = r.int(points.length); data.timeFrom = points[a]; data.timeTo = points[a + r.int(points.length - a)]; }
      if (r.next() < 0.2 && space === 's1') data.present = [r.pick(['e1', 'e2', 'e3'])];
      if (r.next() < 0.03) { const hit = r.pick(units).id; if (hit !== data.parent) data.unitId = hit; } // 偶爾撞已經看過的 id（撞到自己的上層是格式錯誤，不產）
      if (p && r.next() < 0.03) delete data.parentGen;
      op = mk('create_unit', data, k, name, space);
    } else if (roll < 0.5) {
      const u = r.pick(units);
      const field = r.pick(['title', 'status', 'present', 'time_from', 'time_to', 'time_from', 'time_to', 'kind']);
      const value = field === 'present' ? r.pick(u.space === 's1' ? [null, ['e1'], ['e2', 'e3']] : [null, []])
        : field === 'time_from' || field === 'time_to' ? r.pick([null, ...pointsOf(u.space), 't9'])
          : field === 'kind' ? r.pick(u.parent == null ? ['work'] : ['卷', '章', '場', 'work']) : `${field}${k}`;
      const data = { unitId: u.id, unitGen: u.created_op, field, value };
      if (r.next() < 0.03) delete data.unitGen;
      op = mk('update_unit', data, k, name, u.space);
    } else if (roll < 0.8) {
      const u = r.pick(units);
      const p = u.parent == null ? null : r.pick(units.filter((x) => x.space === u.space));
      const data = { unitId: u.id, unitGen: u.created_op, parent: p?.id ?? null, fromParent: u.parent, fromPlaced: u.placed_op, ord: ordIn(u.space, p?.id ?? null) };
      if (p) data.parentGen = p.created_op;
      if (r.next() < 0.04) delete data.fromPlaced;
      op = mk('move_unit', data, k, name, u.space);
    } else if (roll < 0.92) {
      const points = pointsOf(SP);
      if (points.length < 2) { me.k--; continue; }
      const id = r.pick(points);
      const node = q('SELECT node FROM time_points WHERE space = ? AND id = ? AND vacated = 0', SP, id)[0]?.node;
      op = r.next() < 0.5
        ? mk('remove_time_point', { id, fromNode: node }, k, name)
        : mk('move_time_point', { id, after: r.pick([null, ...points.filter((x) => x !== id)]), fromNode: node }, k, name);
    } else {
      const pending = q("SELECT id, space FROM conflicts WHERE status = 'pending' ORDER BY id");
      if (!pending.length) { me.k--; continue; }
      const c = r.pick(pending);
      op = mk('resolve_conflict', { conflictId: c.id, choice: r.pick(['take_second', 'take_second', 'keep_first']) }, k, name, c.space);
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
  const ranks = {};
  for (const sp of db.prepare('SELECT id, chapters_json FROM spaces').all()) ranks[sp.id] = new Map(JSON.parse(sp.chapters_json).map((id, i) => [id, i]));
  for (const u of units) {
    const rank = ranks[u.space];
    assert.equal(u.parent == null, u.kind === 'work', `${where}：${u.id} 最上層若且唯若是 work`);
    if (u.parent != null) assert.ok(by.has(u.parent) && by.get(u.parent).space === u.space, `${where}：${u.id} 的上層不存在或不同空間`);
    const walked = new Set();
    for (let cur = u; cur.parent != null; cur = by.get(cur.parent)) {
      assert.ok(!walked.has(cur.id), `${where}：${u.id} 在環裡`);
      walked.add(cur.id);
    }
    for (const t of [u.time_from, u.time_to]) if (t != null) assert.ok(rank.has(t), `${where}：${u.id} 引用的時間點 ${t} 不在清單裡`);
    if (u.time_from != null && u.time_to != null) assert.ok(rank.get(u.time_from) <= rank.get(u.time_to), `${where}：${u.id} 的開始晚於結束`);
    for (const e of JSON.parse(u.present_json ?? '[]')) assert.ok(db.prepare('SELECT 1 AS x FROM entities WHERE id = ? AND space = ?').get(e, u.space), `${where}：在場者 ${e} 不存在`);
  }
  for (const sp of Object.keys(ranks)) {
    assert.deepEqual(unitOrder(db, sp).slice().sort(), units.filter((u) => u.space === sp).map((u) => u.id).sort(), `${where}：${sp} 書裡的先後沒有剛好列出每個單位一次`);
  }
}

// 建立的內容（不含寫的人看到的建立身分）：兩筆建立「內容相同」的判準。
const content = (o) => JSON.stringify([o.space, o.data.unitId, o.data.parent ?? null, o.data.kind, o.data.title, o.data.ord,
  o.data.timeFrom ?? null, o.data.timeTo ?? null, o.data.present ?? null]);

// 依排序逐筆套用，檢查性質與規格斷言。回傳統計。
function stepCheck({ ops, seen }) {
  const db = openDb(':memory:');
  const stats = { moves: 0, applied: 0, held: 0, creates: 0, createsHeld: 0, timeUpdates: 0, timeHeld: 0, refHeld: 0, sawChecks: 0 };
  const byId = new Map(ops.map((o) => [o.id, o]));
  const row = (id) => (id == null ? undefined : db.prepare('SELECT * FROM units WHERE id = ?').get(id));
  // 規格斷言：生效的操作指向單位 X 時，寫的人看過的操作裡，要有一筆建立 X 的操作，內容跟「目前生效的那筆建立」相同。
  // 「目前生效的那筆建立」取自 created_op；它是哪一筆由下面的建立斷言另外核對（內容要對得上資料列）。
  const assertSaw = (op, x, what) => {
    stats.sawChecks++;
    const eff = byId.get(x.created_op);
    assert.ok(eff && eff.type === 'create_unit' && eff.data.unitId === x.id, `${op.id}：${x.id} 的 created_op 不是建立它的操作`);
    const mine = [...seen.get(op.id)].map((id) => byId.get(id)).filter((o) => o.type === 'create_unit' && o.data.unitId === x.id);
    assert.ok(mine.some((o) => content(o) === content(eff)),
      `${op.id} 生效了（${what}），但寫它的裝置看到的 ${x.id} 不是目前生效的那一個（生效的建立是 ${eff.id}）`);
  };
  const quiet = console.warn; console.warn = () => {};
  try {
    for (const op of ops.slice().sort(compareOps)) {
      const d = op.data;
      const target = ['update_unit', 'move_unit', 'create_unit'].includes(op.type) ? row(d.unitId) : undefined;
      const parentBefore = (op.type === 'create_unit' || op.type === 'move_unit') ? row(d.parent) : undefined;
      replayOp(db, op);
      invariants(db, op.id);
      if (!seen.has(op.id)) continue; // 基底
      const conflict = () => !!db.prepare('SELECT 1 AS x FROM conflicts WHERE id = ?').get(op.id);
      const after = ['update_unit', 'move_unit', 'create_unit'].includes(op.type) ? row(d.unitId) : undefined;
      const changed = JSON.stringify(after) !== JSON.stringify(target);
      if (op.type === 'create_unit') {
        stats.creates++;
        // 規格斷言：建立不得無紀錄消失，也不得冒認別人的單位。
        // 這個 id 的單位存在而且內容就是這筆建立寫的（這筆生效，或併進內容相同的那一筆），否則要留下衝突紀錄。
        const isMine = !!after && after.space === op.space && after.title === d.title && after.parent === (d.parent ?? null) && after.kind === d.kind && after.ord === d.ord;
        if (!isMine) stats.createsHeld++;
        assert.ok(isMine || conflict(), `${op.id} 建立的單位 ${d.unitId} 不存在或內容是別筆建立的，也沒有留下衝突紀錄`);
        assert.ok(!(target && changed), `${op.id}：重複的建立改動了既有的單位 ${d.unitId}`);
        if (!target && after) {
          assert.equal(after.created_op, op.id);
          if (d.parent != null) assertSaw(op, parentBefore, '建在它底下');
        }
      }
      if (op.type === 'update_unit') {
        if (changed) assertSaw(op, target, '更新');
        if (d.field === 'time_from' || d.field === 'time_to') {
          // 規格斷言：改時間範圍的更新只能是「生效」「較晚者勝輸了（有 overwrites）」「留下衝突紀錄」三者之一。
          stats.timeUpdates++;
          const lost = !!db.prepare('SELECT 1 AS x FROM overwrites WHERE id = ?').get(`${op.id}:unit:${d.field}`);
          const inEffect = !!after && !conflict() && after[d.field] === (d.value ?? null);
          if (!inEffect && !lost) stats.timeHeld++;
          assert.ok(inEffect || lost || conflict(), `${op.id} 改 ${d.unitId} 的 ${d.field} 沒生效，也沒有留下紀錄`);
        }
      }
      if (op.type === 'move_unit') {
        stats.moves++;
        if (after && after.placed_op === op.id) {
          stats.applied++;
          assertSaw(op, target, '移動');
          if (d.parent != null) assertSaw(op, parentBefore, '移到它底下');
          // 規格斷言：生效的移動，寫的人一定看過上一筆擺放它的操作（還沒被移動過的：看過內容相同的建立，上面已核對）
          if (target.placed_op !== target.created_op) {
            assert.ok(seen.get(op.id).has(target.placed_op), `${op.id} 生效了，但寫它的裝置沒看過上一筆擺放（${target.placed_op}）`);
          }
        } else {
          assert.ok(!changed, `${op.id} 沒生效卻改了單位`);
          if (db.prepare("SELECT 1 AS x FROM conflicts WHERE id = ? AND status = 'pending'").get(op.id)) stats.held++;
        }
      }
      if (db.prepare("SELECT 1 AS x FROM conflicts WHERE id = ? AND kind = 'unit_ref_held'").get(op.id)) stats.refHeld++;
    }
  } finally { console.warn = quiet; db.close(); }
  return stats;
}

test(`敘事單位性質測試：${FULL} 組到達順序＋${FULL + SPEC_ONLY} 組逐筆性質與規格斷言（種子 ${SEED}）`, (t) => {
  t.mock.method(console, 'warn', () => {});
  const total = { moves: 0, applied: 0, held: 0, creates: 0, createsHeld: 0, timeUpdates: 0, timeHeld: 0, refHeld: 0, sawChecks: 0 };
  for (let i = 0; i < FULL + SPEC_ONLY; i++) {
    const g = generate(SEED + i);
    let stats;
    try {
      stats = stepCheck(g);
      if (i < FULL) {
        const late = g.ops.slice(7).filter(() => g.r.next() < 0.3).map((o) => o.id);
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
  assert.ok(total.refHeld > 100, `因為認不出單位而擱置的操作太少：${JSON.stringify(total)}`);
  assert.ok(total.sawChecks > 1500, `建立身分的規格斷言跑得太少：${JSON.stringify(total)}`);
});
