// 時間點的性質測試：固定種子的亂數產生幾百組操作序列，逐筆跟獨立的對照模型比，並確認任意到達順序結果相同。
//
// 對照模型（helpers/timepoint-model.mjs）不讀實作的資料庫：它自己維護清單、節點、引用與衝突，
// 獨立預測每筆操作該生效、該擱置（哪一種）、還是資料有誤被略過，以及解決衝突之後的位置。
// 產生器也只看模型：三台裝置各有自己看得到的操作（自己的視圖），操作從各自的視圖產生（大多在當下合法），
// 裝置之間隨機同步。所有操作的 hlc 用同一個裝置尾碼，所以兩台沒同步時會寫出「完整 hlc 相同、dev 不同」的操作，
// 先後只靠 dev 決定；同一台偶爾也會用同一個 hlc 寫兩筆，先後只靠操作 id。
// 失敗時把序列縮小（保留同一種失敗）再印出來。內容全是虛構的甲與 a、b、c、p0 到 p9。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { applyOp } from '../../core/apply.mjs';
import { Hlc } from '../../core/ids.mjs';
import { catchUp, rebuildAll } from '../../core/store.mjs';
import { cmpTime } from '../../core/time.mjs';
import { orderedIds } from '../../core/timepoints.mjs';
import { dumpDb, assertThreeWay } from './helpers/threeway.mjs';
import * as M from './helpers/timepoint-model.mjs';

const SEED = 20261208;
const SEQUENCES = 300;
const SP = 's1';
const DEVS = ['A', 'B', 'C'];

// 固定種子的亂數（mulberry32）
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
  const pick = (xs) => xs[int(xs.length)];
  const shuffle = (xs) => {
    const out = xs.slice();
    for (let i = out.length - 1; i > 0; i--) { const j = int(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
    return out;
  };
  return { next, int, pick, shuffle };
}

// hlc 的裝置尾碼固定成 Z：不同裝置在同一個數字寫的操作，完整 hlc 相同，排序只靠 dev；同一台同數字只靠 id。
let serial = 0;
function mk(type, data, k, dev, v) {
  const op = { id: `op-${dev}${String(k).padStart(4, '0')}-${String(++serial).padStart(4, '0')}`, dev,
    hlc: `${String(1000 + k).padStart(13, '0')}-0000-Z`, type, space: SP, data };
  if (v) op.v = v;
  return op;
}
const kOf = (op) => Number(op.hlc.slice(0, 13)) - 1000;

// 產生一組操作。每台裝置有自己看得到的操作集合；新操作從那台的模型視圖產生，不讀實作。
function generate(seed) {
  serial = 0;
  const r = rng(seed);
  const pool = Array.from({ length: 10 }, (_, i) => `p${i}`);
  const first = r.pick([
    { chapters: ['a', 'b', 'c'] }, { chapters: ['a', 'b', 'c'] }, { chapters: ['a'] }, { chapters: [] }, {},
    { chapters: ['a', { id: 'b', label: '乙日' }, 'c', 'd'], v: 2 },
    { chapters: ['a', 'b', 'a', '', 7, 'c'] }, // 舊程式寫得出來的不規則清單
    { chapters: ['a', { id: 'b', label: '乙日' }, 'c'] }, // 不帶 v：物件不算時間點
  ]);
  const base = [mk('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', ...(first.chapters ? { chapters: first.chapters } : {}) }, 1, 'A', first.v),
    mk('create_entity', { entityId: 'e1', type: 'person', name: '甲' }, 2, 'A')];
  const all = base.slice();
  const known = Object.fromEntries(DEVS.map((d) => [d, new Set(base)]));
  const stats = { ties: 0, selfTies: 0, discarded: 0 };
  let fid = 0;
  const steps = 14 + r.int(26);
  // 三成的序列前面一段（或整組）只用舊操作：整份清單、事實、紀錄、重送 create_space，測「還沒用過增量操作」的規則
  const legacyUntil = r.next() < 0.3 ? 5 + r.int(steps) : 0;
  for (let i = 0; i < steps; i++) {
    if (r.next() < 0.22) { // 同步：一台收到另一台看得到的全部操作
      const [x, y] = r.shuffle(DEVS);
      for (const op of known[y]) known[x].add(op);
      continue;
    }
    const dev = r.pick(DEVS);
    const mine = [...known[dev]];
    const maxK = Math.max(...mine.map(kOf));
    const sameK = r.next() < 0.08 && mine.some((o) => o.dev === dev && kOf(o) === maxK); // 同一台兩個程序撞號
    const k = sameK ? maxK : maxK + 1;
    let op = null;
    for (let attempt = 0; attempt < 6 && !op; attempt++) {
      const st = M.replay(mine);
      const sp = st.spaces.get(SP);
      const ids = M.order(sp);
      const nodeOf = (id) => [...sp.nodes.values()].find((n) => !n.vacated && n.id === id)?.node;
      const anyId = () => (ids.length && r.next() < 0.92 ? r.pick(ids) : r.pick(pool));
      const anchor = () => (r.next() < 0.15 ? null : anyId());
      // 舊操作階段：把擲出來的數字對到整份清單（0.84–0.92）、事實（0.73–0.81）、紀錄（0.81–0.84）、重送（0.92–0.94）
      const roll = i < legacyUntil ? r.pick([0.86, 0.86, 0.86, 0.75, 0.75, 0.75, 0.82, 0.93]) : r.next();
      let cand;
      if (roll < 0.34) {
        const fresh = pool.filter((p) => !ids.includes(p));
        const id = fresh.length && r.next() < 0.9 ? r.pick(fresh) : r.pick(pool);
        cand = mk('insert_time_point', { id, label: r.next() < 0.8 ? id : `${id}日`, after: anchor() }, k, dev, 2);
      } else if (roll < 0.54) {
        const id = anyId();
        cand = mk('move_time_point', { id, after: anchor(), fromNode: r.next() < 0.95 ? nodeOf(id) : `op-${dev}0001-0001:0` }, k, dev, 2);
      } else if (roll < 0.66) {
        cand = mk('remove_time_point', { id: anyId() }, k, dev, 2);
      } else if (roll < 0.73) {
        cand = mk('update_time_point', { id: anyId(), label: r.pick(['甲日', '乙日', '丙日', '丁日']) }, k, dev, 2);
      } else if (roll < 0.81 && ids.length) {
        const i1 = r.int(ids.length);
        const data = { factId: `f${++fid}`, subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: ids[i1], audience: 'public' };
        if (r.next() < 0.6) data.validTo = ids[i1 + r.int(ids.length - i1)];
        cand = mk('remember', data, k, dev);
      } else if (roll < 0.84 && ids.length) {
        cand = mk('log_episode', { episodeId: `ep${++fid}`, at: r.pick(ids), source: '示範', audience: 'public', body: '甲出門' }, k, dev);
      } else if (roll < 0.92) {
        let chapters;
        if (r.next() < 0.65) { // 現有清單加幾個新點
          chapters = ids.slice();
          for (const id of r.shuffle(pool).slice(0, r.int(3))) if (!chapters.includes(id)) chapters.splice(r.int(chapters.length + 1), 0, id);
        } else { // 亂排、少幾個
          chapters = r.shuffle([...new Set([...ids, ...r.shuffle(pool).slice(0, r.int(2))])]).slice(r.int(2));
        }
        const withLabel = r.next() < 0.25 && chapters.length;
        if (withLabel) { const j = r.int(chapters.length); chapters[j] = { id: chapters[j], label: r.pick(['甲日', '乙日']) }; }
        cand = mk('set_chapters', { chapters }, k, dev, withLabel ? 2 : undefined);
      } else if (roll < 0.94) {
        cand = mk('create_space', { name: `改名${i}`, kind: 'story', timeAxis: 'chapter', ...(r.next() < 0.5 ? { chapters: r.shuffle(ids).slice(r.int(2)) } : {}) }, k, dev);
      } else {
        const pending = [...st.conflicts.entries()].filter(([, c]) => c.status === 'pending').map(([id]) => id).sort();
        if (!pending.length) continue;
        cand = mk('resolve_conflict', { conflictId: r.pick(pending), choice: r.pick(['keep_first', 'take_second', 'take_second', 'keep_both']) }, k, dev, 2);
      }
      // 在這台自己的視圖裡先試一次：大多數時候只留當下合法（會生效）的操作，少數留著當成寫錯或過時的操作
      const res = M.apply(st, cand).result;
      if (res === 'applied' || r.next() < 0.12) op = cand; else stats.discarded++;
    }
    if (!op) continue;
    if (all.some((o) => o.hlc === op.hlc && o.dev !== op.dev)) stats.ties++;
    if (all.some((o) => o.hlc === op.hlc && o.dev === op.dev)) stats.selfTies++;
    all.push(op);
    known[dev].add(op);
  }
  return { ops: all, stats };
}

// 從實作的資料庫讀出要跟模型比的樣子
function implView(db) {
  const sp = db.prepare('SELECT chapters_json, tp_incremental FROM spaces WHERE id = ?').get(SP);
  return {
    raw: sp ? (sp.chapters_json == null ? null : JSON.parse(sp.chapters_json)) : undefined,
    inc: sp ? sp.tp_incremental : undefined,
    order: orderedIds(db, SP),
    nodes: db.prepare('SELECT id, node, label, after_id AS after FROM time_points WHERE space = ? AND vacated = 0 ORDER BY id').all(SP).map((n) => ({ ...n })),
    conflicts: db.prepare('SELECT id, kind, status, against FROM conflicts ORDER BY id').all().map((c) => ({ ...c })),
  };
}
const J = JSON.stringify;

// 檢查一組操作；回傳 { cat, msg }（cat 是失敗種類），都成立回 null。tamper(db, op) 給負控制用：在某筆操作之後把資料弄壞。
function check(ops, seed, { tamper } = {}) {
  const r = rng(seed ^ 0x9e3779b9);
  const sorted = M.sortOps(ops);
  const db = openDb(':memory:');
  const st = M.newState();
  const fail = (cat, msg) => ({ cat, msg });
  try {
    for (const op of sorted) {
      const tag = `${op.id}（${op.type} ${J(op.data)}）之後`;
      const before = M.view(st, SP);
      const predicted = M.apply(st, op); // 先由模型預測，再看實作
      let skipped = false;
      try { applyOp(db, op); } catch {
        skipped = true; // 同 replayOp：資料有誤的操作略過並記成已處理
        db.prepare('INSERT OR IGNORE INTO applied(op_id, hlc) VALUES (?,?)').run(op.id, op.hlc);
      }
      tamper?.(db, op);
      const want = M.view(st, SP);
      const got = implView(db);
      if (skipped !== (predicted.result === 'skipped')) return fail('SKIP', `${tag}模型預測「${predicted.result}」，實作${skipped ? '當成資料有誤略過' : '沒有略過'}`);
      if (J(got.conflicts) !== J(want.conflicts)) return fail('CONFLICTS', `${tag}擱置的結果不同（模型預測 ${predicted.result}${predicted.kind ? ` ${predicted.kind}` : ''}）：應為 ${J(want.conflicts)}，得到 ${J(got.conflicts)}`);
      if (got.inc !== want.inc) return fail('FLAG', `${tag}增量標記不同：應為 ${want.inc}，得到 ${got.inc}`);
      if (J(got.order) !== J(want.order)) return fail('ORDER', `${tag}節點樹走訪的順序不同：應為 ${J(want.order)}，得到 ${J(got.order)}`);
      if (J(got.raw) !== J(want.raw)) return fail('CACHE', `${tag}chapters_json 不同：應為 ${J(want.raw)}，得到 ${J(got.raw)}`);
      if (J(got.nodes) !== J(want.nodes)) return fail('NODES', `${tag}節點（id、節點識別、label、錨點）不同：應為 ${J(want.nodes)}，得到 ${J(got.nodes)}`);
      // 不靠模型也該成立的不變量
      if (got.inc) {
        if (J(got.raw) !== J(got.order)) return fail('CACHE', `${tag}chapters_json 與節點樹走訪不同：${J(got.raw)} vs ${J(got.order)}`);
        if (new Set(got.order).size !== got.order.length || got.order.some((c) => typeof c !== 'string' || c === '')) return fail('DUP', `${tag}清單有重複或空的 id：${J(got.order)}`);
        const sp = { time_axis: 'chapter', chapters: got.raw };
        for (let i = 0; i < got.order.length; i++) {
          for (let j = 0; j < got.order.length; j++) {
            if (cmpTime(sp, got.order[i], got.order[j]) !== Math.sign(i - j)) return fail('TOTAL', `${tag}${got.order[i]} 與 ${got.order[j]} 的先後不對`);
          }
        }
      }
      if (M.isTimePointOp(op.type) && before.inc) {
        // 插入、移動、移除、改名都不改變其他點之間的相對順序；被引用的點不會被移除
        const id = op.data?.id;
        const rest = (xs) => xs.filter((x) => x !== id);
        if (J(rest(got.order)) !== J(rest(before.order))) return fail('RELATIVE', `${tag}其他點的相對順序變了：${J(before.order)} → ${J(got.order)}`);
        if (op.type === 'remove_time_point' && before.order.includes(id) && !got.order.includes(id)
          && db.prepare('SELECT 1 AS x FROM facts WHERE space = ? AND (valid_from = ? OR valid_to = ?)').get(SP, id, id)) return fail('REFS', `${tag}被引用的點被移除了`);
      }
    }
    const want = dumpDb(db);
    const mem = openDb(':memory:');
    rebuildAll(mem, ops.slice());
    const rebuilt = dumpDb(mem);
    mem.close();
    try { assert.deepEqual(rebuilt, want); } catch (e) { return fail('REBUILD', `逐筆套用與整份重建不同：${e.message.slice(0, 600)}`); }
    // 任意到達順序：打亂後分幾批到達，每批到達後補套（較早的操作晚到會觸發整份重建）
    for (let round = 0; round < 2; round++) {
      const arrive = r.shuffle(ops);
      const cuts = Array.from({ length: 1 + r.int(4) }, () => r.int(arrive.length + 1)).sort((a, b) => a - b);
      const d2 = openDb(':memory:');
      const hlc = new Hlc('T');
      for (const end of [...cuts, arrive.length]) catchUp({ db: d2, oplog: { readAll: () => arrive.slice(0, end) }, hlc });
      const got = dumpDb(d2);
      d2.close();
      try { assert.deepEqual(got, want); } catch (e) {
        return fail('ARRIVAL', `到達順序 ${J(arrive.map((o) => o.id))}（分批 ${J(cuts)}）的結果與排序重播不同：${e.message.slice(0, 600)}`);
      }
    }
    return null;
  } finally {
    db.close();
  }
}

// 把失敗的序列縮小：一次拿掉一筆，還是「同一種失敗」就留著這個較短的，直到拿不掉為止。
// 只刪整筆操作、不改操作內容，所以不保證是最短的重現序列。
function shrink(ops, seed, cat) {
  let cur = ops;
  for (let changed = true; changed;) {
    changed = false;
    for (let i = cur.length - 1; i >= 1; i--) { // 第 0 筆是建立空間，留著
      const trial = cur.filter((_, j) => j !== i);
      if (check(trial, seed)?.cat === cat) { cur = trial; changed = true; }
    }
  }
  return cur;
}

test(`性質測試：${SEQUENCES} 組亂數操作序列（種子 ${SEED}），逐筆與對照模型相同、任意到達順序結果相同`, (t) => {
  t.mock.method(console, 'warn', () => {}); // 產生器故意留了少數資料有誤的操作，略過時的警告不印
  const total = { ops: 0, ties: 0, selfTies: 0, held: 0, resolved: 0, legacyHeld: 0, byKind: {} };
  for (let i = 0; i < SEQUENCES; i++) {
    const seed = SEED + i;
    const { ops, stats } = generate(seed);
    const bad = check(ops, seed);
    if (bad) {
      const small = shrink(ops, seed, bad.cat);
      assert.fail(`種子 ${seed} 失敗（${bad.cat}）：${check(small, seed).msg}\n縮小後的重現序列（${small.length} 筆，不保證最短）：\n${small.map((o) => J(o)).join('\n')}`);
    }
    // 統計用：模型逐筆重播，數「還沒用過增量操作時」被擱置的整份清單
    const st = M.newState();
    for (const op of M.sortOps(ops)) {
      const inc = st.spaces.get(SP)?.inc;
      if (M.apply(st, op).result === 'held' && !inc) total.legacyHeld++;
    }
    total.ops += ops.length;
    total.ties += stats.ties;
    total.selfTies += stats.selfTies;
    for (const c of st.conflicts.values()) {
      total.held++;
      if (c.status === 'resolved') total.resolved++;
      total.byKind[c.kind] = (total.byKind[c.kind] ?? 0) + 1;
    }
    if (i % 15 === 0) {
      // 每十五組挑一組走真正的操作檔與 Store（晚到、重開、整份重建）
      const r = rng(seed);
      assertThreeWay(ops, { late: ops.filter(() => r.next() < 0.3).map((o) => o.id) });
    }
  }
  // 產生器要真的產生得出這些情境，否則上面的檢查是空的
  assert.ok(total.ties > 200, `完整 hlc 相同、dev 不同的操作太少：${total.ties}`);
  assert.ok(total.selfTies > 20, `同一台同一個 hlc 的操作太少：${total.selfTies}`);
  for (const kind of ['time_point_clash', 'time_point_moved', 'time_point_violation', 'time_list_overwrite']) {
    assert.ok((total.byKind[kind] ?? 0) > 20, `${kind} 的衝突太少：${total.byKind[kind]}`);
  }
  assert.ok(total.legacyHeld > 20, `還沒用過增量操作時被擱置的整份清單太少：${total.legacyHeld}`);
  assert.ok(total.resolved > 20, `被解決的衝突太少：${total.resolved}`);
  console.log(`# 性質測試：${SEQUENCES} 組、共 ${total.ops} 筆操作；完整 hlc 相同而 dev 不同 ${total.ties} 筆、同一台同 hlc ${total.selfTies} 筆；`
    + `模型預測的衝突 ${total.held} 筆（已解決 ${total.resolved} 筆，還沒用過增量操作時的 ${total.legacyHeld} 筆）：${J(total.byKind)}`);
});

// 檢查器自己的負控制：把實作的資料弄壞，check 要回報對應的失敗種類；沒弄壞時同一組要通過。
test('性質測試的檢查器抓得到錯：弄壞清單快取、刪掉衝突、改掉節點的鍵、改 label，各回報對應的失敗', (t) => {
  t.mock.method(console, 'warn', () => {});
  // 找一組結尾時清單至少三個點、用過增量操作、而且有待決定衝突的序列
  let picked = null;
  for (let i = 0; i < SEQUENCES && !picked; i++) {
    const { ops } = generate(SEED + i);
    const v = M.view(M.replay(ops), SP);
    if (v.inc && v.order.length >= 3 && v.conflicts.length >= 1) picked = { ops, seed: SEED + i };
  }
  assert.ok(picked, '找不到合用的序列');
  const { ops, seed } = picked;
  assert.equal(check(ops, seed), null);
  const last = M.sortOps(ops).at(-1).id;
  const at = (fn) => ({ tamper: (db, op) => { if (op.id === last) fn(db); } });
  const cases = {
    CACHE: (db) => {
      const ids = JSON.parse(db.prepare('SELECT chapters_json FROM spaces WHERE id = ?').get(SP).chapters_json);
      [ids[0], ids[1]] = [ids[1], ids[0]];
      db.prepare('UPDATE spaces SET chapters_json = ? WHERE id = ?').run(J(ids), SP);
    },
    CONFLICTS: (db) => db.exec('DELETE FROM conflicts WHERE rowid = (SELECT MIN(rowid) FROM conflicts)'),
    FLAG: (db) => db.prepare('UPDATE spaces SET tp_incremental = 0 WHERE id = ?').run(SP),
    NODES: (db) => db.prepare(`UPDATE time_points SET label = '弄壞' WHERE node = (SELECT MIN(node) FROM time_points WHERE space = ? AND vacated = 0)`).run(SP),
  };
  for (const [cat, fn] of Object.entries(cases)) assert.equal(check(ops, seed, at(fn))?.cat, cat, `弄壞 ${cat} 沒被抓到`);
  // 把所有節點的鍵順序反過來（等於拿掉平手規則）：走訪順序要跟模型不同
  const flipped = check(ops, seed, at((db) => db.exec(`UPDATE time_points SET c_hlc = printf('%013d', 9999999999999 - CAST(substr(c_hlc, 1, 13) AS INTEGER)) || substr(c_hlc, 14)`)));
  assert.ok(['ORDER', 'CACHE'].includes(flipped?.cat), `反轉節點鍵沒被抓到：${J(flipped)}`);
});
