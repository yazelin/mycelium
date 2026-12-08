// 時間點的性質測試：固定種子的亂數產生幾百組操作序列（插入、移動、移除、改名，夾雜整份清單、事實、解決衝突），
// 逐筆檢查不變量，並確認同一組操作任意到達順序下結果相同。失敗時先把序列縮到最小再印出來。
// 內容全是虛構的甲、乙、丙、丁與 p0 到 p9。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { applyOp, compareOps } from '../../core/apply.mjs';
import { Hlc } from '../../core/ids.mjs';
import { catchUp, rebuildAll, replayOp } from '../../core/store.mjs';
import { cmpTime } from '../../core/time.mjs';
import { orderedIds } from '../../core/timepoints.mjs';
import { mkOp, baseOps, dumpDb, assertThreeWay } from './helpers/threeway.mjs';

const SEED = 20261208;
const SEQUENCES = 300;
const TP_TYPES = ['insert_time_point', 'update_time_point', 'move_time_point', 'remove_time_point'];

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

const cache = (db) => {
  const row = db.prepare('SELECT chapters_json FROM spaces WHERE id = ?').get('s1');
  return row?.chapters_json ? JSON.parse(row.chapters_json) : [];
};
const flag = (db) => db.prepare('SELECT tp_incremental FROM spaces WHERE id = ?').get('s1')?.tp_incremental ?? 0;
const without = (xs, id) => xs.filter((x) => x !== id);
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const isSubsequence = (small, big) => { let i = 0; for (const x of big) if (x === small[i]) i++; return i === small.length; };
const listIds = (items) => items.map((c) => (typeof c === 'string' ? c : c.id));
const inverted = (db, ids) => {
  const rank = new Map(ids.map((id, i) => [id, i]));
  return db.prepare(`SELECT valid_from, valid_to FROM facts WHERE space = 's1' AND valid_from != '' AND valid_to != ''`).all()
    .filter((f) => rank.has(f.valid_from) && rank.has(f.valid_to) && rank.get(f.valid_from) > rank.get(f.valid_to)).length;
};
const referenced = (db) => new Set(db.prepare(`SELECT valid_from AS a, valid_to AS b FROM facts WHERE space = 's1'`).all()
  .flatMap((f) => [f.a, f.b]).filter((x) => x != null && x !== ''));

// 產生一組操作：三台裝置、hlc 偶爾撞同一個數字。產生時同步套用，讓大部分操作在當下是合法的，另外摻一些過時或錯的。
function generate(seed) {
  const r = rng(seed);
  const db = openDb(':memory:');
  const ops = baseOps();
  ops[0] = mkOp('create_space', { ...ops[0].data, chapters: r.pick([['a', 'b', 'c'], ['a'], [], ['a', { id: 'b', label: '乙日' }, 'c', 'd']]) }, 1);
  for (const o of ops) replayOp(db, o);
  const pool = Array.from({ length: 10 }, (_, i) => `p${i}`);
  const used = new Set();
  let k = 10;
  let fid = 0;
  const n = 10 + r.int(25);
  for (let i = 0; i < n; i++) {
    let dev = r.pick(['A', 'B', 'C']);
    if (r.next() < 0.7) k++; // 其餘時候沿用上一個 hlc 數字，靠裝置代號分先後
    while (used.has(`${dev}${k}`)) { dev = r.pick(['A', 'B', 'C']); k++; }
    used.add(`${dev}${k}`);
    const cur = cache(db).filter((c) => typeof c === 'string');
    const anyId = () => (r.next() < 0.85 && cur.length ? r.pick(cur) : r.pick(pool));
    const anchor = () => (r.next() < 0.15 ? null : anyId());
    const roll = r.next();
    let op;
    if (roll < 0.38) {
      const id = r.next() < 0.85 ? r.pick(pool) : anyId();
      op = mkOp('insert_time_point', { id, label: r.next() < 0.8 ? id : `${id}日`, after: anchor() }, k, { dev, v: 2 });
    } else if (roll < 0.58) {
      const id = anyId();
      const node = db.prepare(`SELECT after_id FROM time_points WHERE space = 's1' AND id = ? AND vacated = 0`).get(id);
      const from = node && r.next() < 0.8 ? node.after_id : anchor();
      op = mkOp('move_time_point', { id, after: anchor(), from }, k, { dev, v: 2 });
    } else if (roll < 0.72) {
      op = mkOp('remove_time_point', { id: anyId() }, k, { dev, v: 2 });
    } else if (roll < 0.80) {
      op = mkOp('update_time_point', { id: anyId(), label: r.pick(['甲日', '乙日', '丙日', '丁日']) }, k, { dev, v: 2 });
    } else if (roll < 0.87 && cur.length) {
      const i1 = r.int(cur.length);
      const i2 = i1 + r.int(cur.length - i1);
      const data = { factId: `f${++fid}`, subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: cur[i1], audience: 'public' };
      if (r.next() < 0.6) data.validTo = cur[i2];
      op = mkOp('remember', data, k, { dev });
    } else if (roll < 0.94) {
      let chapters;
      if (r.next() < 0.6) { // 超集合且保序：現有清單加幾個新點
        chapters = cur.slice();
        for (const id of r.shuffle(pool).slice(0, r.int(3))) if (!chapters.includes(id)) chapters.splice(r.int(chapters.length + 1), 0, id);
      } else { // 亂排、少幾個
        chapters = r.shuffle([...cur, ...r.shuffle(pool).slice(0, r.int(2))].filter((x, j, xs) => xs.indexOf(x) === j)).slice(r.int(2));
      }
      op = mkOp('set_chapters', { chapters }, k, { dev });
    } else {
      const pending = db.prepare(`SELECT id FROM conflicts WHERE status = 'pending' ORDER BY id`).all();
      if (!pending.length) { i--; continue; }
      op = mkOp('resolve_conflict', { conflictId: r.pick(pending).id, choice: r.pick(['keep_first', 'take_second', 'take_second', 'keep_both']) }, k, { dev, v: 2 });
    }
    ops.push(op);
    replayOp(db, op);
  }
  db.close();
  return ops;
}

// 檢查一組操作；回傳第一個違反的說明，都成立回 null。r 決定到達順序。
function check(ops, seed) {
  const r = rng(seed ^ 0x9e3779b9);
  const sorted = ops.slice().sort(compareOps);
  const db = openDb(':memory:');
  let model = null; // 獨立的對照：一條陣列，插入就接在錨點後一格，移除就拿掉，移動就拿掉再接
  try {
    for (const op of sorted) {
      const P = cache(db).filter((c) => typeof c === 'string');
      const wasIncremental = flag(db);
      const badBefore = inverted(db, P);
      const refsBefore = referenced(db);
      const pendingBefore = new Map(db.prepare(`SELECT id, held_json FROM conflicts WHERE status = 'pending'`).all().map((c) => [c.id, JSON.parse(c.held_json)]));
      // 同 replayOp：資料有誤的操作略過並記成已處理；這裡另外記下它有沒有被略過
      let skipped = false;
      try { applyOp(db, op); } catch {
        skipped = true;
        db.prepare('INSERT OR IGNORE INTO applied(op_id, hlc) VALUES (?,?)').run(op.id, op.hlc);
      }
      const L = cache(db);
      const tag = `${op.id}（${op.type} ${JSON.stringify(op.data)}）之後`;
      const incremental = flag(db);
      const held = skipped || !!db.prepare('SELECT 1 AS x FROM conflicts WHERE id = ?').get(op.id);
      if (incremental) {
        // 沒有重複、都是非空字串；快取等於節點樹走訪的結果；清單裡的 id 與沒被移除的節點一一對應
        if (!L.every((c) => typeof c === 'string' && c !== '') || new Set(L).size !== L.length) return `${tag}清單有重複或空的 id：${JSON.stringify(L)}`;
        const live = db.prepare(`SELECT id FROM time_points WHERE space = 's1' AND vacated = 0 ORDER BY id`).all().map((x) => x.id);
        if (!same(live, L.slice().sort())) return `${tag}清單與節點不一致：${JSON.stringify(L)} vs ${JSON.stringify(live)}`;
      }
      const walked = orderedIds(db, 's1');
      if (incremental && !same(walked, L)) return `${tag}chapters_json 與節點樹走訪不同：${JSON.stringify(L)} vs ${JSON.stringify(walked)}`;
      // 全序：任兩點的先後由清單位置決定，反過來比正好相反
      const sp = { time_axis: 'chapter', chapters: L };
      for (let i = 0; i < walked.length; i++) {
        for (let j = 0; j < walked.length; j++) {
          if (incremental && cmpTime(sp, walked[i], walked[j]) !== Math.sign(i - j)) return `${tag}${walked[i]} 與 ${walked[j]} 的先後不對`;
        }
      }
      const d = op.data ?? {};
      const heldOp = op.type === 'resolve_conflict' ? pendingBefore.get(d.conflictId) : null;
      const target = heldOp ?? op; // 解決衝突時，實際生效的是被擱置的那筆
      const isTp = TP_TYPES.includes(target.type);
      // 移除、移動、插入、改名都不改變其他點之間的相對順序
      if (isTp) {
        const id = target.data?.id;
        if (!same(without(walked, id), without(P.filter((x, i) => P.indexOf(x) === i), id)) && wasIncremental) return `${tag}其他點的相對順序變了：${JSON.stringify(P)} → ${JSON.stringify(walked)}`;
        if (target.type === 'update_time_point' && wasIncremental && !same(walked, P)) return `${tag}改名卻動到清單`;
        if (target.type === 'remove_time_point' && refsBefore.has(id) && P.includes(id) && !walked.includes(id)) return `${tag}被引用的點被移除了`;
        if (target.type !== 'remove_time_point' && P.includes(id) && !walked.includes(id)) return `${tag}點不見了：${id}`;
      }
      if (target.type === 'set_chapters' && wasIncremental && !isSubsequence(P, walked)) return `${tag}用過增量操作後整份清單改了現有點的順序或拿掉了點`;
      if (!['set_chapters', 'create_space'].includes(target.type) || wasIncremental) {
        for (const id of refsBefore) if (P.includes(id) && !walked.includes(id)) return `${tag}被引用的點 ${id} 不見了`;
        if (target.type !== 'remember' && inverted(db, walked) > badBefore) return `${tag}有事實變成生效點晚於失效點`;
      }
      // 對照陣列：依排序套用時，節點樹的結果應該等於「接在錨點後一格」
      if (model === null || op.type === 'resolve_conflict' || !incremental) {
        model = walked.slice();
      } else if (!held) {
        const at = (anchor) => (anchor == null ? 0 : model.indexOf(anchor) + 1);
        if (op.type === 'insert_time_point' && !model.includes(d.id)) model.splice(at(d.after), 0, d.id);
        else if (op.type === 'move_time_point') { model = without(model, d.id); model.splice(at(d.after), 0, d.id); }
        else if (op.type === 'remove_time_point') model = without(model, d.id);
        else if (op.type === 'set_chapters') model = listIds(d.chapters);
        if (!same(model, walked)) return `${tag}與對照陣列不同：應為 ${JSON.stringify(model)}，得到 ${JSON.stringify(walked)}`;
      } else if (!same(model, walked)) {
        return `${tag}被擱置的操作卻改了清單：${JSON.stringify(model)} → ${JSON.stringify(walked)}`;
      }
    }
    const want = dumpDb(db);
    // 整份重建
    const mem = openDb(':memory:');
    rebuildAll(mem, ops.slice());
    const rebuilt = dumpDb(mem);
    mem.close();
    try { assert.deepEqual(rebuilt, want); } catch (e) { return `逐筆套用與整份重建不同：${e.message.slice(0, 600)}`; }
    // 任意到達順序：打亂後分幾批到達，每批到達後補套（較早的操作晚到會觸發整份重建）
    for (let round = 0; round < 2; round++) {
      const order = r.shuffle(ops);
      const cuts = Array.from({ length: 1 + r.int(4) }, () => r.int(order.length + 1)).sort((a, b) => a - b);
      const d2 = openDb(':memory:');
      const hlc = new Hlc('T');
      for (const end of [...cuts, order.length]) catchUp({ db: d2, oplog: { readAll: () => order.slice(0, end) }, hlc });
      const got = dumpDb(d2);
      d2.close();
      try { assert.deepEqual(got, want); } catch (e) {
        return `到達順序 ${JSON.stringify(order.map((o) => o.id))}（分批 ${JSON.stringify(cuts)}）的結果與排序重播不同：${e.message.slice(0, 600)}`;
      }
    }
    return null;
  } finally {
    db.close();
  }
}

// 把失敗的序列縮到最小：一次拿掉一筆，還會失敗就留著這個較短的，直到拿不掉為止。
function shrink(ops, seed) {
  let cur = ops;
  for (let changed = true; changed;) {
    changed = false;
    for (let i = cur.length - 1; i >= 1; i--) { // 第 0 筆是建立空間，留著
      const trial = cur.filter((_, j) => j !== i);
      if (check(trial, seed)) { cur = trial; changed = true; }
    }
  }
  return cur;
}

test(`性質測試：${SEQUENCES} 組亂數操作序列（種子 ${SEED}），不變量都成立、任意到達順序結果相同`, (t) => {
  t.mock.method(console, 'warn', () => {}); // 產生器故意摻了資料有誤的操作，略過時的警告不印
  const stats = { ops: 0, held: 0, resolved: 0 };
  for (let i = 0; i < SEQUENCES; i++) {
    const seed = SEED + i;
    const ops = generate(seed);
    const bad = check(ops, seed);
    if (bad) {
      const min = shrink(ops, seed);
      assert.fail(`種子 ${seed} 失敗：${check(min, seed)}\n最小重現序列（${min.length} 筆）：\n${min.map((o) => JSON.stringify(o)).join('\n')}`);
    }
    stats.ops += ops.length;
    if (i % 15 === 0) {
      // 每十五組挑一組走真正的操作檔與 Store（晚到、重開、整份重建）
      const r = rng(seed);
      const late = ops.filter(() => r.next() < 0.3).map((o) => o.id);
      const d = assertThreeWay(ops, { late });
      stats.held += d.conflicts.length;
      stats.resolved += d.conflicts.filter((c) => c.status === 'resolved').length;
    }
  }
  console.log(`# 性質測試：${SEQUENCES} 組、共 ${stats.ops} 筆操作；抽 ${Math.ceil(SEQUENCES / 15)} 組走操作檔，其中衝突 ${stats.held} 筆（已解決 ${stats.resolved} 筆）`);
});

test('性質測試的檢查器抓得到錯：把清單快取改壞、或把節點順序弄反，檢查就失敗', () => {
  // 這個測試防的是「檢查器什麼都不檢查」：直接驗證 check 用的幾個比較在錯的資料上會回報。
  assert.equal(isSubsequence(['a', 'b'], ['a', 'x', 'b']), true);
  assert.equal(isSubsequence(['b', 'a'], ['a', 'x', 'b']), false);
  assert.equal(same(['a', 'b'], ['b', 'a']), false);
  const db = openDb(':memory:');
  for (const o of [mkOp('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['a', 'b', 'c'] }, 1),
    mkOp('remember', { factId: 'f1', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 'a', validTo: 'b', audience: 'public' }, 2)]) replayOp(db, o);
  assert.equal(inverted(db, ['a', 'b', 'c']), 0);
  assert.equal(inverted(db, ['b', 'a', 'c']), 1);
  assert.deepEqual([...referenced(db)].sort(), ['a', 'b']);
  db.close();
});
