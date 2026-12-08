// 敘事單位的性質測試：固定種子的亂數產生三台裝置各自寫、隨機同步的操作序列。
//   1. 到達順序：隨機挑一部分操作晚到，換序套用、重開、整份重建三者相同（assertThreeWay）。
//   2. 每套用一筆之後都要成立的性質（不看實作怎麼判斷，直接查資料表）：
//      上層存在且同空間、最上層若且唯若是 work、沒有環、書裡的先後剛好列出每個單位一次、
//      單位引用的時間點都在清單裡、開始不晚於結束。
//   3. 規格斷言（獨立於實作的比對方式，用產生器記下的「寫這筆操作的裝置當時看過哪些操作」）：
//      一筆 move_unit 生效時，上一筆擺放這個單位的操作一定是寫的人看過的。沒看過就該擱置。
//   5. 規格斷言（建立身分）：幾台會各自用同一個 id 建立內容不同的單位（含不同空間），再各自對「自己那個」移動、更新、建子單位。
//      「兩筆建立是不是同一個身分」由測試自己從操作內容算（ident：建立寫的每個欄位，加上它帶的上層、basedOn 那筆建立的身分，
//      一路往上；不讀 unit_alias，也不讀 created_sig）。
//      生效的操作帶的 unitGen／parentGen／basedOnGen 所指的那筆建立，跟目前生效的那筆建立要是同一個身分；
//      unit_alias 的每一列，兩筆建立要是同一個身分；一筆建立之後，單位是它建的、或併進同一個身分的那筆，否則要有衝突紀錄。
//      產生器會產出兩種容易漏報的型態：撞 id 的上層底下各自建內容相同的子單位；另一台把先到的單位改到跟後到的建立碰巧相同。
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

// 預設固定一組種子；要多跑幾組就設環境變數 PROP_SEED（整數）
const SEED = Number.parseInt(process.env.PROP_SEED ?? '20261208', 10);
// 涵蓋量的門檻是照預設種子調的，只在預設種子檢查；另外指定種子時只驗正確性
const enough = (ok, msg) => { if (process.env.PROP_SEED == null) assert.ok(ok, msg); };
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
    // 這台看得到的共用 id 單位底下，還沒有那個固定內容的子單位
    const sharedSeen = units.filter((u) => SHARED.includes(u.id));
    const childless = sharedSeen.filter((u) => !units.some((x) => x.id === `${u.id}c`));
    if (childless.length && r.next() < 0.3) {
      // 各台在「自己看到的那個」共用 id 單位底下，建一個內容完全相同的子單位（上層的建立身分可能不同）
      const p = r.pick(childless);
      op = mk('create_unit', { unitId: `${p.id}c`, parent: p.id, parentGen: p.created_op, kind: '場', title: '共用子', ord: 'k' }, k, name, p.space);
    } else if (sharedSeen.length && r.next() < 0.15) {
      // 把看得到的共用 id 單位的出處改成另一個值：還沒看過它的那台，之後可能建出內容跟「改過之後」碰巧相同的單位
      const u = r.pick(sharedSeen);
      op = mk('update_unit', { unitId: u.id, unitGen: u.created_op, field: 'source', value: u.source === '甲' ? '乙' : '甲' }, k, name, u.space);
    } else if (free.length && r.next() < 0.2) {
      // 共用 id：這台還沒看過別人建的，自己建一個。一半內容固定（各台相同），一半各寫各的；空間也隨機
      const space = r.pick(['s1', 's1', 's2']);
      const root = units.find((u) => u.id === ROOT[space]);
      const id = r.pick(free);
      const fixed = r.next() < 0.7;
      const data = { unitId: id, parent: root.id, parentGen: root.created_op, kind: '章',
        title: fixed ? `共用${id}` : `${name}的${id}`, ord: fixed ? r.pick(['k', 'k', 'm']) : ordIn(space, root.id) };
      // 出處只有兩種值：另一台的更新有機會把先到的單位改到跟後到的建立碰巧相同
      if (r.next() < 0.8) data.source = r.pick(['甲', '乙']);
      if (r.next() < 0.1) data.status = '草稿';
      op = mk('create_unit', data, k, name, space);
    } else if (roll < 0.3 || units.length < 4) {
      const top = r.next() < 0.1;
      const p = top ? null : r.pick(units);
      const space = top ? r.pick(['s1', 's2']) : p.space;
      const points = pointsOf(space);
      const data = { unitId: `u${++uid}`, parent: p?.id ?? null, kind: top ? 'work' : r.pick(['卷', '章', '場']), title: `單位${uid}`, ord: ordIn(space, p?.id ?? null) };
      if (p) data.parentGen = p.created_op;
      const works = units.filter((u) => u.space === space && u.parent == null);
      if (top && works.length && r.next() < 0.5) { const b = r.pick(works); data.basedOn = b.id; data.basedOnGen = b.created_op; }
      if (r.next() < 0.4 && points.length) { const a = r.int(points.length); data.timeFrom = points[a]; data.timeTo = points[a + r.int(points.length - a)]; }
      if (r.next() < 0.2 && space === 's1') data.present = [r.pick(['e1', 'e2', 'e3'])];
      if (r.next() < 0.03) { const hit = r.pick(units).id; if (hit !== data.parent && hit !== data.basedOn) data.unitId = hit; } // 偶爾撞已經看過的 id（撞到自己的上層是格式錯誤，不產）
      if (p && r.next() < 0.03) delete data.parentGen;
      op = mk('create_unit', data, k, name, space);
    } else if (roll < 0.5) {
      const u = r.pick(units);
      const field = SHARED.includes(u.id) && r.next() < 0.7 ? 'source'
        : r.pick(['title', 'status', 'present', 'time_from', 'time_to', 'time_from', 'time_to', 'kind', 'source']);
      const value = field === 'present' ? r.pick(u.space === 's1' ? [null, ['e1'], ['e2', 'e3']] : [null, []])
        : field === 'time_from' || field === 'time_to' ? r.pick([null, ...pointsOf(u.space), 't9'])
          : field === 'kind' ? r.pick(u.parent == null ? ['work'] : ['卷', '章', '場', 'work'])
            : field === 'source' ? r.pick(['甲', '乙']) : `${field}${k}`;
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

// 測試自己判定的「建立身分」：兩筆 create_unit 的 ident 相同，才算建立同一個單位。只看操作內容，不讀實作的任何表。
// 內容＝空間、id、kind、title、source、status、present、timeFrom、timeTo，加上它帶的 parentGen、basedOnGen 那筆建立的 ident（遞迴）；
// 有上層或 basedOn 卻沒帶、或帶的不是建立那個 id 的操作，身分誰都不等（用自己的操作 id 當記號）。
// ord 不算：兩台各自建同一個單位時算出的排序鍵常常不同，位置以先到者為準（這是規格，不是從實作讀來的）。
function identities(byId) {
  const memo = new Map();
  const ref = (o, id, gen) => {
    if (id == null) return null;
    const g = typeof gen === 'string' ? byId.get(gen) : undefined;
    return g && g.type === 'create_unit' && g.data.unitId === id ? ident(g) : `認不出:${o.id}`;
  };
  const norm = (v) => (v == null || v === '' ? null : v); // 時間的空字串等於沒填
  function ident(o) {
    if (!memo.has(o.id)) {
      const d = o.data;
      memo.set(o.id, JSON.stringify([o.space, d.unitId, d.kind, d.title ?? null, d.source ?? null, d.status ?? null, d.present ?? null,
        norm(d.timeFrom), norm(d.timeTo), ref(o, d.parent ?? null, d.parentGen), ref(o, d.basedOn ?? null, d.basedOnGen)]));
    }
    return memo.get(o.id);
  }
  return ident;
}

const newStats = () => ({ moves: 0, applied: 0, held: 0, creates: 0, createsHeld: 0, timeUpdates: 0, timeHeld: 0, refHeld: 0, sawChecks: 0,
  aliasChecks: 0, dupRefHeld: 0, clashSameNow: 0, basedChecks: 0, ordNotes: 0, ordSame: 0, outApplied: 0, sameValue: 0, outLost: 0, outHeld: 0, outRejected: 0 });

// 依排序逐筆套用，檢查性質與規格斷言。回傳統計。
function stepCheck({ ops, seen }) {
  const db = openDb(':memory:');
  const stats = newStats();
  const byId = new Map(ops.map((o) => [o.id, o]));
  const ident = identities(byId);
  const row = (id) => (id == null ? undefined : db.prepare('SELECT * FROM units WHERE id = ?').get(id));
  // 目前生效的那筆建立。created_op 是哪一筆由下面的建立斷言另外核對（第一次建出單位的那筆，created_op 要是它自己）。
  const effective = (op, x) => {
    const eff = byId.get(x.created_op);
    assert.ok(eff && eff.type === 'create_unit' && eff.data.unitId === x.id, `${op.id}：${x.id} 的 created_op 不是建立它的操作`);
    return eff;
  };
  // 規格斷言：生效的操作指向單位 X 時，
  //   它帶的建立身分（gen）要是一筆建立 X 的操作，而且跟目前生效的那筆建立是同一個身分；
  //   寫的人看過的操作裡，也要有一筆同一個身分的建立。
  const assertSaw = (op, x, gen, what) => {
    stats.sawChecks++;
    const eff = effective(op, x);
    const g = typeof gen === 'string' ? byId.get(gen) : undefined;
    assert.ok(g && g.type === 'create_unit' && g.data.unitId === x.id, `${op.id} 生效了（${what}），但沒帶 ${x.id} 的建立身分，或帶的不是建立它的操作`);
    assert.equal(ident(g), ident(eff), `${op.id} 生效了（${what}），但它指的那筆建立（${g.id}）跟 ${x.id} 目前生效的建立（${eff.id}）不是同一個身分`);
    const mine = [...seen.get(op.id)].map((id) => byId.get(id)).filter((o) => o.type === 'create_unit' && o.data.unitId === x.id);
    assert.ok(mine.some((o) => ident(o) === ident(eff)),
      `${op.id} 生效了（${what}），但寫它的裝置看到的 ${x.id} 不是目前生效的那一個（生效的建立是 ${eff.id}）`);
  };
  // 規格斷言：unit_alias 的每一列，兩筆建立要是同一個身分。
  const assertAliases = (where) => {
    for (const a of db.prepare('SELECT alias, unit_id FROM unit_alias').all()) {
      stats.aliasChecks++;
      const x = row(a.unit_id);
      const o = byId.get(a.alias);
      assert.ok(x && o && o.type === 'create_unit' && o.data.unitId === x.id, `${where}：別名 ${a.alias} 不是建立 ${a.unit_id} 的操作`);
      // 規格斷言：別名成立而兩筆建立寫的排序鍵不同（位置採先到者的），overwrites 一定有一筆記下後到者想要的位置；相同就沒有。
      // 「位置是否不同」另外算，不放進 ident。
      const eff = effective(o, x);
      const note = db.prepare('SELECT entity_id, field, old_value, new_value, hlc FROM overwrites WHERE id = ?').get(`${a.alias}:unit:create_ord`);
      if (o.data.ord !== eff.data.ord) {
        stats.ordNotes++;
        assert.deepEqual(note && { ...note }, { entity_id: x.id, field: 'unit.create_ord', old_value: JSON.stringify({ op: o.id, ord: o.data.ord }),
          new_value: JSON.stringify({ op: eff.id, ord: eff.data.ord }), hlc: o.hlc }, `${where}：${a.alias} 併進 ${x.id}，它想要的位置（${o.data.ord}）沒被採用，卻沒有留下紀錄`);
      } else {
        stats.ordSame++;
        assert.equal(note, undefined, `${where}：${a.alias} 的排序鍵跟先到者相同，不該有位置差異的紀錄`);
      }
      assert.equal(ident(o), ident(eff), `${where}：${a.alias} 被當成 ${x.id}（${x.created_op} 建的）的同一筆建立，但兩筆建立的內容或上層的建立身分不同`);
    }
  };
  // 重播時「略過並警告」的操作（明確拒絕）：看警告訊息裡的操作 id
  let warned = [];
  const rejected = (op) => warned.some((m) => m.includes(`略過無法套用的操作 ${op.id}（`));
  const quiet = console.warn; console.warn = (m) => { warned.push(String(m)); };
  try {
    for (const op of ops.slice().sort(compareOps)) {
      warned = [];
      const d = op.data;
      const target = ['update_unit', 'move_unit', 'create_unit'].includes(op.type) ? row(d.unitId) : undefined;
      const parentBefore = (op.type === 'create_unit' || op.type === 'move_unit') ? row(d.parent) : undefined;
      const basedBefore = op.type === 'create_unit' ? row(d.basedOn) : undefined;
      replayOp(db, op);
      invariants(db, op.id);
      assertAliases(op.id);
      if (!seen.has(op.id)) continue; // 基底
      const conflict = () => !!db.prepare('SELECT 1 AS x FROM conflicts WHERE id = ?').get(op.id);
      const after = ['update_unit', 'move_unit', 'create_unit'].includes(op.type) ? row(d.unitId) : undefined;
      const changed = JSON.stringify(after) !== JSON.stringify(target);
      if (op.type === 'create_unit') {
        stats.creates++;
        // 規格斷言：建立不得無紀錄消失，也不得冒認別人的單位。
        // 這個 id 的單位是這筆建的、或這筆跟生效的那筆建立是同一個身分（併進去），否則要留下衝突紀錄。
        const isMine = !!after && (after.created_op === op.id || ident(op) === ident(effective(op, after)));
        if (!isMine) stats.createsHeld++;
        assert.ok(isMine || conflict(), `${op.id} 建立的單位 ${d.unitId} 不存在或是別筆建立的，也沒有留下衝突紀錄`);
        assert.ok(!(target && changed), `${op.id}：重複的建立改動了既有的單位 ${d.unitId}`);
        if (target) {
          // 重複的建立：同一個身分就併進去、不留衝突；不是同一個身分就要留衝突
          assert.equal(conflict(), ident(op) !== ident(effective(op, target)), `${op.id}：重複建立 ${d.unitId}，是不是同一個身分跟有沒有留衝突對不上`);
          const kind = db.prepare('SELECT kind FROM conflicts WHERE id = ?').get(op.id)?.kind;
          if (kind === 'unit_ref_held') stats.dupRefHeld++;
          // 內容跟單位目前的樣子一模一樣，卻不是同一個身分（別台把先到的改成碰巧相同）
          if (kind === 'unit_clash' && target.space === op.space && target.title === (d.title ?? null) && target.source === (d.source ?? null)
            && target.status === (d.status ?? null) && target.parent === d.parent && target.kind === d.kind
            && target.time_from === (d.timeFrom ?? null) && target.time_to === (d.timeTo ?? null) && target.present_json === (d.present ? JSON.stringify(d.present) : null)
            && ident(byId.get(d.parentGen) ?? op) === ident(effective(op, row(d.parent)))) stats.clashSameNow++;
        }
        if (!target && after) {
          assert.equal(after.created_op, op.id);
          if (d.parent != null) assertSaw(op, parentBefore, d.parentGen, '建在它底下');
          if (d.basedOn != null) { stats.basedChecks++; assertSaw(op, basedBefore, d.basedOnGen, '以它為本'); }
        }
      }
      // 規格斷言：每一筆 update_unit、move_unit 的結局只能是下面四種之一，各有各的條件。「資料列沒變」不算交代。
      //   生效：資料列就是操作寫的，而且建立身分核對過。
      //   較晚者勝輸了（只有更新）：overwrites 有這筆，記的是它沒被採用的值；建立身分一樣核對過。
      //     （這裡依排序逐筆套用，時間戳只會越來越大，實際上走不到這一類；較晚者勝的輸贏由定向測試與三向比對負責。）
      //   擱置：conflicts 有這筆，資料列沒變。
      //   明確拒絕（略過並警告）：只能是格式本身就錯的操作。產生器故意產的只有兩種：把非作品的 kind 改成 work、把單位移到自己底下。
      //     引用的對象從來不存在的操作，產生器不產；落到這一類就是有合法操作被當成無效輸入丟掉。
      if (op.type === 'update_unit') {
        const want = d.field === 'present' ? (d.value ? JSON.stringify(d.value) : null) : (d.value ?? null);
        const got = after ? after[d.field === 'present' ? 'present_json' : d.field] : undefined;
        const ow = db.prepare('SELECT old_value, new_value FROM overwrites WHERE id = ?').get(`${op.id}:unit:${d.field}`);
        const isTime = d.field === 'time_from' || d.field === 'time_to';
        if (isTime) stats.timeUpdates++;
        if (conflict()) {
          stats.outHeld++;
          if (isTime) stats.timeHeld++;
          assert.ok(!changed, `${op.id} 被擱置卻改了單位`);
        } else if (rejected(op)) {
          stats.outRejected++;
          assert.ok(!changed, `${op.id} 被拒絕卻改了單位`);
          const g = byId.get(d.unitGen);
          assert.ok(d.field === 'kind' && g?.type === 'create_unit' && g.data.unitId === d.unitId && (d.value === 'work') !== (g.data.parent == null),
            `${op.id} 被當成無效輸入略過，但它不是產生器故意產的格式錯誤（${JSON.stringify(d)}）`);
        } else if (after && got === want && (!ow || ow.new_value === want)) {
          stats.outApplied++;
          // 值相同不代表這筆真的套用了：寫的值等於現值時，實作若偷偷跳過，資料列看起來一模一樣。
          // 這裡依排序逐筆套用，這筆的時間戳一定最新，所以生效之後這個欄位的時間戳要是這筆操作的 hlc。
          const stamp = db.prepare('SELECT hlc FROM unit_fields WHERE unit_id = ? AND field = ?').get(d.unitId, d.field)?.hlc;
          assert.equal(stamp, op.hlc, `${op.id} 改 ${d.unitId} 的 ${d.field}：值對得上，但欄位的時間戳不是這筆操作的（這筆沒有真的套用）`);
          if (got === (target ? target[d.field === 'present' ? 'present_json' : d.field] : undefined)) stats.sameValue++;
          assertSaw(op, target, d.unitGen, '更新');
        } else if (ow && ow.old_value === want) {
          stats.outLost++;
          assert.ok(!changed, `${op.id} 較晚者勝輸了卻改了單位`);
          assertSaw(op, target, d.unitGen, '更新（較晚者勝輸了）');
        } else {
          assert.fail(`${op.id} 改 ${d.unitId} 的 ${d.field}：沒生效、沒有 overwrites、沒有衝突紀錄、也不是被拒絕的格式錯誤`);
        }
      }
      if (op.type === 'move_unit') {
        stats.moves++;
        if (after && after.placed_op === op.id) {
          stats.applied++;
          assert.ok(!conflict(), `${op.id} 生效了卻留著衝突紀錄`);
          assert.deepEqual([after.parent, after.ord], [d.parent ?? null, d.ord], `${op.id} 生效了，位置卻不是它寫的`);
          assertSaw(op, target, d.unitGen, '移動');
          if (d.parent != null) assertSaw(op, parentBefore, d.parentGen, '移到它底下');
          // 規格斷言：生效的移動，寫的人一定看過上一筆擺放它的操作（還沒被移動過的：看過同一個身分的建立，上面已核對）
          if (target.placed_op !== target.created_op) {
            assert.ok(seen.get(op.id).has(target.placed_op), `${op.id} 生效了，但寫它的裝置沒看過上一筆擺放（${target.placed_op}）`);
          }
        } else if (conflict()) {
          assert.ok(!changed, `${op.id} 被擱置卻改了單位`);
          if (db.prepare("SELECT 1 AS x FROM conflicts WHERE id = ? AND status = 'pending'").get(op.id)) stats.held++;
        } else if (rejected(op)) {
          stats.outRejected++;
          assert.ok(!changed, `${op.id} 被拒絕卻改了單位`);
          assert.ok(d.parent === d.unitId, `${op.id} 被當成無效輸入略過，但它不是產生器故意產的格式錯誤（${JSON.stringify(d)}）`);
        } else {
          assert.fail(`${op.id} 移動 ${d.unitId}：沒生效、沒有衝突紀錄、也不是被拒絕的格式錯誤`);
        }
      }
      if (db.prepare("SELECT 1 AS x FROM conflicts WHERE id = ? AND kind = 'unit_ref_held'").get(op.id)) stats.refHeld++;
    }
  } finally { console.warn = quiet; db.close(); }
  return stats;
}

test(`敘事單位性質測試：${FULL} 組到達順序＋${FULL + SPEC_ONLY} 組逐筆性質與規格斷言（種子 ${SEED}）`, (t) => {
  t.mock.method(console, 'warn', () => {});
  const total = newStats();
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
  enough(total.applied > 400, `生效的移動太少：${total.applied}`);
  enough(total.held > 100, `被擱置的移動太少：${total.held}`);
  enough(total.createsHeld > 15, `沒建立成功的建立太少：${JSON.stringify(total)}`);
  enough(total.timeHeld > 30, `被擱置的時間更新太少：${JSON.stringify(total)}`);
  enough(total.refHeld > 100, `因為認不出單位而擱置的操作太少：${JSON.stringify(total)}`);
  enough(total.sawChecks > 1500, `建立身分的規格斷言跑得太少：${JSON.stringify(total)}`);
  enough(total.aliasChecks > 300, `別名的規格斷言跑得太少：${JSON.stringify(total)}`);
  enough(total.basedChecks > 30, `basedOn 的建立身分斷言跑得太少：${JSON.stringify(total)}`);
  // 兩種容易漏報的型態，產生器要真的產出來
  enough(total.dupRefHeld >= 5, `「重複的建立，上層的建立身分對不上」太少：${JSON.stringify(total)}`);
  enough(total.clashSameNow >= 3, `「內容跟目前碰巧相同、但不是同一個身分的建立」太少：${JSON.stringify(total)}`);
  enough(total.ordNotes > 50 && total.ordSame > 50, `別名的位置差異（有、沒有）跑得太少：${JSON.stringify(total)}`);
  enough(total.outApplied > 300 && total.outHeld > 100 && total.outRejected > 10, `更新、移動的結局有的太少：${JSON.stringify(total)}`);
  enough(total.sameValue > 20, `「寫的值等於現值」的更新太少：${JSON.stringify(total)}`);
  if (process.env.UNITS_PROP_STATS) console.log(JSON.stringify(total));
});
