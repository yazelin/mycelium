// 事件表的性質測試（Task 7b）：亂數產生版本 1、2 的失效、取代、引用、決議、移動時間點，檢查
//   1. 任意到達順序（一筆一筆補套）與整份排序重播相同；部分組另跑三向（晚到、重開、重建）。
//   2. 主線快取跟事件表一致（cacheProblems；時間點被移動過時，只有版本 1 事件的事實不檢查）。
//   3. 生效的事實、事件不指向 held 的事實；held 的事實、事件都有對應的衝突紀錄（不靜默丟資料）；每條事實最多一筆生效的取代。
//   2、3 在前 FULL 組的每一筆補套之後都檢查。
// 內容全是虛構的甲乙丙丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll, catchUp } from '../../core/store.mjs';
import { mkOp, baseOps, dumpDb, assertThreeWay } from './helpers/threeway.mjs';
import { cacheProblems } from './helpers/events-check.mjs';

// 預設固定一組種子；要多跑幾組就設環境變數 PROP_SEED（整數）
const SEED = Number.parseInt(process.env.PROP_SEED ?? '20261208', 10);
const enough = (ok, msg) => { if (process.env.PROP_SEED == null) assert.ok(ok, msg); };
const CASES = 160;
const FULL = 30;
const J = JSON.stringify;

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
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;
const T = Array.from({ length: 11 }, (_, i) => `t${i}`);

function gen(r) {
  const f0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't1', ...(r.int(2) ? { validTo: T[6 + r.int(5)] } : {}),
    audience: 'public' }, 10);
  const g0 = mkOp('remember', { factId: 'g0', subjectId: 'e2', predicate: '持有', object: { kind: 'text', text: '鑰匙' }, audience: 'public',
    validFrom: 't1', validFromGen: seedNode('t1') }, 11, { v: 2 });
  const ops = [...baseOps(), f0, g0];
  const made = new Map([['f0', f0.id], ['g0', g0.id]]); // 事實 id → 建立它的操作
  const sups = [];
  let moved = false;
  const n = 6 + r.int(9);
  for (let i = 0; i < n; i++) {
    const k = 20 + i;
    const dev = r.pick(['A', 'B', 'C']);
    const at = T[2 + r.int(8)];
    const target = r.pick([...made.keys()]);
    const roll = r.int(100);
    let op;
    if (roll < 35) {
      const id = `n${i}`;
      op = mkOp('supersede', { oldFactId: target, oldFactGen: made.get(target), at, atGen: seedNode(at), route: null,
        fact: { factId: id, subjectId: 'e3', predicate: '住在', objectText: `第${i}處`, audience: 'public' } }, k, { dev, v: 2 });
      made.set(id, op.id);
      sups.push(op.id);
    } else if (roll < 50) {
      op = target === 'f0' && r.int(2)
        ? mkOp('invalidate', { factId: 'f0', at }, k, { dev })
        : mkOp('invalidate', { factId: target, factGen: made.get(target), at, atGen: seedNode(at) }, k, { dev, v: 2 });
    } else if (roll < 60) {
      const id = `v${i}`;
      if (r.int(2)) {
        // 第二輪 I4：版本 2 的 remember 取代（已有生效的取代就擱置成 double_supersede）
        op = mkOp('remember', { factId: id, subjectId: 'e4', predicate: '住在', object: { kind: 'text', text: `新處${i}` }, ...(r.int(4) ? { validFrom: at, validFromGen: seedNode(at) } : {}),
          audience: 'public', supersedes: [target], supersedesGen: [made.get(target)] }, k, { dev, v: 2 });
        made.set(id, op.id);
        sups.push(op.id);
        ops.push(op);
        continue;
      }
      // 第二輪 I1：有時不給 validFrom（舊格式允許），取代事件沒有時間
      op = mkOp('remember', { factId: id, subjectId: 'e4', predicate: '住在', objectText: `舊處${i}`, ...(r.int(3) ? { validFrom: at } : {}), audience: 'public',
        supersedes: [r.pick(['f0', ...[...made.keys()].filter((x) => x !== 'g0')])] }, k, { dev });
      made.set(id, op.id);
    } else if (roll < 72) {
      const id = `r${i}`;
      op = mkOp('remember', { factId: id, subjectId: 'e4', predicate: '聽說', object: { kind: 'fact', id: target }, objectGen: made.get(target), audience: 'public' },
        k, { dev, v: 2 });
      made.set(id, op.id);
    } else if (roll < 90 && sups.length) {
      op = mkOp('resolve_conflict', { conflictId: r.pick(sups), choice: r.pick(['take_second', 'keep_both', 'keep_first']) }, k, { dev, v: 2 });
    } else if (r.int(3) === 0) {
      // 第二輪 I2：移除時間點（被引用的要擱置；涉及版本 2 事件的 own_valid_to 也算引用）
      const id = T[1 + r.int(10)];
      op = mkOp('remove_time_point', { id, fromNode: seedNode(id) }, k, { dev, v: 2 });
      moved = true;
    } else {
      const id = T[1 + r.int(10)];
      op = mkOp('move_time_point', { id, after: r.pick([null, ...T.filter((x) => x !== id)]), fromNode: seedNode(id) }, k, { dev, v: 2 });
      moved = true;
    }
    ops.push(op);
  }
  return { ops, moved, base: ops.length - n };
}

function invariants(d, moved, where) {
  assert.deepEqual(cacheProblems(d, { skipV1Only: moved }), [], `${where}主線快取跟事件不一致`);
  const status = new Map(d.facts.map((f) => [f.id, f.status]));
  const conflicts = new Set(d.conflicts.map((c) => c.id));
  for (const f of d.facts) {
    if (f.status === 'active') {
      const ref = f.object_fact ?? (f.object_kind === 'fact' ? f.object_ref : null);
      if (ref != null && status.has(ref)) assert.equal(status.get(ref), 'active', `${where}生效的事實 ${f.id} 指向不生效的 ${ref}`);
    } else {
      assert.ok(conflicts.has(f.held_by), `${where}held 的事實 ${f.id} 沒有對應的衝突（held_by ${f.held_by}）`);
    }
  }
  for (const e of d.fact_events) {
    if (e.status === 'active') {
      assert.equal(status.get(e.fact_id) ?? 'active', 'active', `${where}生效的事件 ${e.id} 的對象 ${e.fact_id} 不生效`);
      if (e.by_fact != null) assert.equal(status.get(e.by_fact) ?? 'active', 'active', `${where}生效的事件 ${e.id} 的新事實 ${e.by_fact} 不生效`);
    }
    if (e.status === 'held') assert.ok(conflicts.has(e.op_id), `${where}held 的事件 ${e.id} 沒有衝突紀錄`);
  }
  // 每條事實最多一筆生效的取代事件
  // （全是版本 1 的事件除外：舊程式允許沒有時間的取代之後再被取代）
  const sups = new Map();
  for (const e of d.fact_events) if (e.status === 'active' && e.kind === 'supersede') sups.set(e.fact_id, [...(sups.get(e.fact_id) ?? []), e]);
  for (const [id, xs] of sups) assert.ok(xs.length <= 1 || xs.every((e) => e.src === 'v1'), `${where}事實 ${id} 有 ${xs.length} 筆生效的取代事件`);
}

test(`性質測試：${CASES} 組亂數事件序列（種子 ${SEED}），任意到達順序相同、快取一致、held 不外漏`, () => {
  const r = rng(SEED);
  const seen = { held: 0, resolved: 0, events: 0, ignored: 0, moved: 0 };
  for (let c = 0; c < CASES; c++) {
    const { ops, moved, base } = gen(r);
    const where = `種子 ${SEED} 第 ${c} 組：`;
    const mem = openDb(':memory:');
    rebuildAll(mem, ops);
    const want = dumpDb(mem);
    mem.close();
    // 一種亂數到達順序
    const tail = ops.slice(base);
    for (let i = tail.length - 1; i > 0; i--) { const j = r.int(i + 1); [tail[i], tail[j]] = [tail[j], tail[i]]; }
    const db = openDb(':memory:');
    const have = ops.slice(0, base);
    rebuildAll(db, have);
    for (const op of tail) {
      have.push(op);
      catchUp({ db, oplog: { readAll: () => have }, hlc: { observe() {} } });
      // 每套用一筆之後（抽樣：前 FULL 組）不變式都成立
      if (c < FULL) invariants(dumpDb(db), moved, `${where}套用 ${op.id} 之後：`);
    }
    const got = dumpDb(db);
    db.close();
    if (J(got) !== J(want)) {
      assert.deepEqual(got, want, `${where}到達順序 ${tail.map((o) => o.id).join('、')} 跟整份重播不同\n${ops.map((o) => J(o)).join('\n')}`);
    }
    invariants(want, moved, where);
    if (c < FULL) assertThreeWay(ops, { late: tail.filter(() => r.int(3) === 0).map((o) => o.id) });
    seen.held += want.facts.filter((f) => f.status === 'held').length;
    seen.resolved += want.conflicts.filter((x) => x.kind === 'double_supersede' && x.status === 'resolved').length;
    seen.events += want.fact_events.filter((e) => e.status === 'active').length;
    seen.ignored += want.fact_events.filter((e) => e.status === 'ignored').length;
    seen.moved += moved ? 1 : 0;
  }
  if (process.env.PROP_SHOW) console.error(J(seen));
  enough(seen.held >= 20 && seen.resolved >= 5 && seen.events >= 100 && seen.ignored >= 10 && seen.moved >= 20, `涵蓋量不足：${J(seen)}`);
});

test('性質測試的檢查器抓得到錯：快取被改、生效事實指向 held、held 沒有衝突紀錄', () => {
  const r = rng(SEED);
  let d;
  for (let i = 0; i < 50; i++) {
    const { ops } = gen(r);
    const mem = openDb(':memory:');
    rebuildAll(mem, ops);
    d = dumpDb(mem);
    mem.close();
    if (d.facts.some((f) => f.status === 'held') && d.fact_events.some((e) => e.status === 'active')) break;
  }
  const clone = () => JSON.parse(J(d));
  invariants(d, false, '');
  let x = clone();
  const ended = x.facts.find((f) => f.valid_to != null);
  ended.valid_to = 't10' === ended.valid_to ? 't9' : 't10';
  assert.throws(() => invariants(x, false, ''), /主線快取/);
  x = clone();
  const held = x.facts.find((f) => f.status === 'held');
  x.facts.push({ ...x.facts[0], id: 'zz', status: 'active', object_kind: 'fact', object_ref: held.id, object_fact: null, valid_to: null, superseded_by: null, own_valid_to: null });
  assert.throws(() => invariants(x, false, ''), /指向不生效/);
  x = clone();
  x.facts.find((f) => f.status === 'held').held_by = 'op-不存在';
  assert.throws(() => invariants(x, false, ''), /沒有對應的衝突/);
});
