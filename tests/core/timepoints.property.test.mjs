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

// 被決定不採用的操作（保留先到者是永久的決議）：逐筆套用時要帶著，跟重播、重建一樣。用模型自己算的那份。
const declCache = new WeakMap();
const DECL = (ops) => { if (!declCache.has(ops)) declCache.set(ops, M.declined(ops)); return declCache.get(ops); };

// 預設固定一組種子；要多跑幾組就設環境變數 PROP_SEED（整數）
const SEED = Number.parseInt(process.env.PROP_SEED ?? '20261208', 10);
// 涵蓋量的門檻是照預設種子調的，只在預設種子檢查；另外指定種子時只驗正確性
const enough = (ok, msg) => { if (process.env.PROP_SEED == null) assert.ok(ok, msg); };
const SEQUENCES = 300;
const SPEC_ONLY = 1500; // 另外只跑規格斷言的組數（不比模型、不比到達順序，便宜）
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
  const stats = { ties: 0, selfTies: 0, discarded: 0, staleViews: 0 };
  const seen = new Map(); // 操作 id → 寫它的那個程序當時看過的操作 id（規格斷言用）
  let fid = 0;
  const steps = 14 + r.int(26);
  // 三成的序列前面一段（或整組）只用舊操作：整份清單、事實、紀錄、重送 create_space，測「還沒用過增量操作」的規則
  const legacyUntil = r.next() < 0.3 ? 5 + r.int(steps) : 0;
  // 另外三成的序列裡，有一台比別台晚開始用增量操作：別台已經在移動，它還在送整份清單，之後才帶著清單的節點移動
  const lateDev = r.next() < 0.3 ? r.pick(DEVS) : null;
  const lateUntil = legacyUntil + 4 + r.int(steps);
  for (let i = 0; i < steps; i++) {
    if (r.next() < 0.22) { // 同步：一台收到另一台看得到的全部操作
      const [x, y] = r.shuffle(DEVS);
      for (const op of known[y]) known[x].add(op);
      continue;
    }
    const dev = r.pick(DEVS);
    const mine = [...known[dev]];
    const maxK = Math.max(...mine.map(kOf));
    // 同一台兩個程序撞號。真的 hlc 一定排在看過的操作之後，所以看過別台排序更後面的同號操作時不撞
    const sameK = r.next() < 0.1 && mine.some((o) => o.dev === dev && kOf(o) === maxK)
      && !mine.some((o) => kOf(o) === maxK && o.dev > dev);
    const k = sameK ? maxK : maxK + 1;
    let op = null;
    let sawIds = null;
    for (let attempt = 0; attempt < 6 && !op; attempt++) {
      // 少數時候這台的另一個程序拿著舊畫面寫：只看得到這台較早收到的一部分操作
      const stale = r.next() < 0.05;
      const view = stale ? mine.slice(0, 2 + r.int(mine.length - 1)) : mine;
      const st = M.replay(view);
      const sp = st.spaces.get(SP);
      const ids = M.order(sp);
      const nodeOf = (id) => [...sp.nodes.values()].find((n) => !n.vacated && n.id === id)?.node;
      const anyId = () => (ids.length && r.next() < 0.92 ? r.pick(ids) : r.pick(pool));
      const anchor = () => (r.next() < 0.15 ? null : anyId());
      // 舊操作階段：把擲出來的數字對到整份清單（0.84–0.92）、事實（0.73–0.81）、紀錄（0.81–0.84）、重送（0.92–0.94）
      const roll = i < (dev === lateDev ? lateUntil : legacyUntil) ? r.pick([0.86, 0.86, 0.86, 0.75, 0.75, 0.75, 0.82, 0.93]) : r.next();
      let cand;
      if (roll < 0.34) {
        const fresh = pool.filter((p) => !ids.includes(p));
        const id = fresh.length && r.next() < 0.9 ? r.pick(fresh) : r.pick(pool);
        // 兩成的插入用固定的挑法（第一個還沒用的 id、接在清單第一個點之後）：沒同步的兩台容易插入內容相同的同一個點
        cand = fresh.length && r.next() < 0.3
          ? mk('insert_time_point', { id: fresh[0], label: fresh[0], after: ids[0] ?? null }, k, dev, 2)
          : mk('insert_time_point', { id, label: r.next() < 0.8 ? id : `${id}日`, after: anchor() }, k, dev, 2);
      } else if (roll < 0.54) {
        // 三成的移動挑這台自己插入過、現在還在的點（跟別台的相同插入合併之後，帶的是自己那筆的節點）
        const own = view.filter((o) => o.dev === dev && o.type === 'insert_time_point' && ids.includes(o.data.id)).map((o) => o.data.id);
        const id = own.length && r.next() < 0.3 ? r.pick(own) : anyId();
        // 一成五的移動是原地移動（目的地就是現在的前一項）：清單看起來沒變，但位置被重擺過一次
        const inPlace = ids.includes(id) && r.next() < 0.15;
        cand = mk('move_time_point', { id, after: inPlace ? (ids[ids.indexOf(id) - 1] ?? null) : anchor(), fromNode: r.next() < 0.97 ? nodeOf(id) : `op-${dev}0001-0001:0` }, k, dev, 2);
      } else if (roll < 0.66) {
        const id = anyId(); // 移除跟移動一樣帶寫入當下的節點
        cand = mk('remove_time_point', { id, fromNode: r.next() < 0.97 ? nodeOf(id) : `op-${dev}0001-0001:0` }, k, dev, 2);
      } else if (roll < 0.73) {
        cand = mk('update_time_point', { id: anyId(), label: r.pick(['甲日', '乙日', '丙日', '丁日']) }, k, dev, 2);
      } else if (roll < 0.81 && st.facts.size && r.next() < 0.45) {
        // 舊格式的失效：失效點大多在清單裡，偶爾不在
        cand = mk('invalidate', { factId: r.pick([...st.facts.keys()]), at: anyId() }, k, dev);
      } else if (roll < 0.81 && ids.length) {
        const i1 = r.int(ids.length);
        const data = { factId: `f${++fid}`, subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: ids[i1], audience: 'public' };
        if (r.next() < 0.6) data.validTo = ids[i1 + r.int(ids.length - i1)];
        if (st.facts.size && r.next() < 0.25) data.supersedes = [r.pick([...st.facts.keys()])];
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
      if (res === 'applied' || r.next() < 0.12) { op = cand; sawIds = new Set(view.map((o) => o.id)); if (stale) stats.staleViews++; } else stats.discarded++;
    }
    if (!op) continue;
    if (all.some((o) => o.hlc === op.hlc && o.dev !== op.dev)) stats.ties++;
    if (all.some((o) => o.hlc === op.hlc && o.dev === op.dev)) stats.selfTies++;
    all.push(op);
    seen.set(op.id, sawIds);
    known[dev].add(op);
  }
  return { ops: all, stats, seen };
}

const J = JSON.stringify;
// 從實作的資料庫讀出要跟模型比的樣子
function implView(db) {
  const sp = db.prepare('SELECT chapters_json, tp_incremental FROM spaces WHERE id = ?').get(SP);
  return {
    raw: sp ? (sp.chapters_json == null ? null : JSON.parse(sp.chapters_json)) : undefined,
    inc: sp ? sp.tp_incremental : undefined,
    order: orderedIds(db, SP),
    nodes: db.prepare('SELECT id, node, label, after_id AS after, via FROM time_points WHERE space = ? AND vacated = 0 ORDER BY id').all(SP)
      .map((n) => ({ ...n, names: db.prepare('SELECT alias FROM tp_alias WHERE node = ? ORDER BY alias').all(n.node).map((a) => a.alias).sort() })),
    overwrites: db.prepare("SELECT entity_id, old_value, new_value, hlc FROM overwrites WHERE field = 'time_point.label'").all()
      .map((o) => J([o.entity_id, o.old_value, o.new_value, o.hlc])).sort(),
    conflicts: db.prepare('SELECT id, kind, status, against FROM conflicts ORDER BY id').all().map((c) => ({ ...c })),
  };
}
// ---- 規格斷言（不靠對照模型、不讀 fromNode、不讀實作的節點與別名）----
// 設計 5.1「兩台各自移動同一點：後到者擱置」的單向檢查，只擋漏報、允許誤報：
//   一筆移動或移除沒被擱置就生效了，那麼在它排序之前、寫它的人沒看過的操作裡，不得有改變同一個點擺放的操作。
// 「看過」用產生器記下的集合（寫入當下那個程序的畫面）。「改變擺放」只從看得到的結果判斷（清單前後、有沒有進衝突表）：
//   - 生效的 move（沒被擱置、沒被略過）、生效的 remove（清單裡原本有、之後沒有）
//   - 讓這個點出現的 insert（清單裡原本沒有、之後有）。例外：寫的人看過另一筆內容相同的 insert（5.1 視為同一筆）
//   - 生效的整份清單：跟當時的清單完全相同不算。還沒用過增量操作時，其他清單都算全部的點被重擺一次；
//     用過之後（現有的點順序不變、只多了點），只算那幾個新點的建立
//   - 選了改採後到者而生效的 resolve_conflict：算被擱置那筆操作的擺放（作者同意照它擺），看過被擱置的那筆就算看過。
//     寫那筆操作的裝置自己之後的移動或移除，對的正是這次擺放
// 只看「寫的人最後看過的那次擺放」之後的操作：更早的已經被那次擺放蓋過。
// 回傳 { violations: [說明], checked: 檢查了幾筆生效的移動, guarded: 有沒看過的擺放而被擱置的移動幾筆,
//        removes: 檢查了幾筆生效的移除, guardedRemoves: 有沒看過的擺放而被擱置的移除幾筆 }
function specCheck(ops, seen) {
  const sorted = M.sortOps(ops);
  const byId = new Map(ops.map((o) => [o.id, o]));
  const db = openDb(':memory:');
  const out = { violations: [], checked: 0, guarded: 0, removes: 0, guardedRemoves: 0, viaList: 0, leakTypes: [] };
  let inc = false; // 這個空間用過增量操作了沒：斷言自己記（有任何一筆時間點操作生效過），不讀實作的標記
  const events = []; // { point（'*' 表示全部）, needs: [要看過的操作 id], insert?: 內容 }
  const listOf = () => { const sp = db.prepare('SELECT 1 AS x FROM spaces WHERE id = ?').get(SP); return sp ? orderedIds(db, SP) : []; };
  const conflictOf = (id) => db.prepare('SELECT status, resolution FROM conflicts WHERE id = ?').get(id);
  const effectOf = (op, needs, before, after) => {
    const d = op.data ?? {};
    if (op.type === 'move_time_point') events.push({ point: d.id, needs });
    else if (op.type === 'remove_time_point') { if (before.includes(d.id) && !after.includes(d.id)) events.push({ point: d.id, needs }); }
    else if (op.type === 'insert_time_point') {
      if (!before.includes(d.id) && after.includes(d.id)) events.push({ point: d.id, needs, insert: J([d.id, d.label ?? d.id, d.after ?? null]) });
      else if (J(before) !== J(after)) events.push({ point: d.id, needs }); // 改採後到者的插入把既有的點移走
    } else if (op.type === 'set_chapters' || (op.type === 'create_space' && d.chapters != null)) {
      if (J(before) === J(after)) return;
      const kept = after.filter((id) => before.includes(id));
      // 「只算新點的建立」限於用過增量操作之後；之前的整份覆寫只要清單有變，就是把每個點都重擺一次
      if (inc && J(kept) === J(before)) for (const id of after) { if (!before.includes(id)) events.push({ point: id, needs }); }
      else events.push({ point: '*', needs });
    }
  };
  try {
    for (const op of sorted) {
      const before = listOf();
      const pending = new Set(db.prepare("SELECT id FROM conflicts WHERE status = 'pending'").all().map((c) => c.id));
      let skipped = false;
      try { applyOp(db, op, { declined: DECL(ops) }); } catch { skipped = true; db.prepare('INSERT OR IGNORE INTO applied(op_id, hlc) VALUES (?,?)').run(op.id, op.hlc); }
      if (skipped) continue;
      const after = listOf();
      const held = !!conflictOf(op.id);
      const saw = seen.get(op.id);
      const d = op.data ?? {};
      if ((op.type === 'move_time_point' || op.type === 'remove_time_point') && saw && before.includes(d.id)) {
        const mine = events.filter((e) => e.point === d.id || e.point === '*');
        const known = (e) => e.needs.every((id) => saw.has(id));
        const sawSameInsert = (e) => e.insert && [...saw].some((id) => { const o = byId.get(id); return o?.type === 'insert_time_point' && J([o.data.id, o.data.label ?? o.data.id, o.data.after ?? null]) === e.insert; });
        // 寫的人最後看過的那次擺放（看過內容相同的插入也算看過那次建立）；更早的操作已經被它蓋過
        let last = -1;
        mine.forEach((e, i) => { if (known(e) || sawSameInsert(e)) last = i; });
        const unseen = mine.slice(last + 1).filter((e) => !known(e) && !sawSameInsert(e));
        const isRemove = op.type === 'remove_time_point';
        if (!held) {
          if (isRemove) { if (after.includes(d.id)) continue; out.removes++; } else out.checked++;
          if (unseen.length) out.leakTypes.push(`${isRemove ? '移除：' : ''}帶${byId.get(String(d.fromNode).split(':')[0])?.type}的節點，沒看過 ${unseen.map((e) => byId.get(e.needs.at(-1))?.type).join('+')}`);
          if (unseen.length) out.violations.push(`${op.id}（${isRemove ? 'remove' : 'move'} ${J(d)}）沒被擱置就生效，但寫它的人沒看過這些改變 ${d.id} 擺放的操作：${unseen.map((e) => e.needs.join('+')).join('、')}`);
        } else if (unseen.length && conflictOf(op.id).status === 'pending') {
          if (isRemove) { out.guardedRemoves++; continue; }
          out.guarded++;
          // 審查找到的型態：寫的人自己送過整份清單，帶的是那份清單的節點
          if (['set_chapters', 'create_space'].includes(byId.get(String(d.fromNode).split(':')[0])?.type) && !String(d.fromNode).startsWith(sorted[0].id)) out.viaList++;
        }
      }
      if (op.type === 'resolve_conflict') {
        const c = conflictOf(d.conflictId);
        if (pending.has(d.conflictId) && c?.status === 'resolved' && c.resolution === 'take_second' && byId.has(d.conflictId)) {
          effectOf(byId.get(d.conflictId), [d.conflictId], before, after);
          if (M.isTimePointOp(byId.get(d.conflictId).type)) inc = true;
        }
      } else if (!held) {
        effectOf(op, [op.id], before, after);
        if (M.isTimePointOp(op.type)) inc = true;
      }
    }
  } finally { db.close(); }
  return out;
}

// 檢查一組操作；回傳 { cat, msg }（cat 是失敗種類），都成立回 null。tamper(db, op) 給負控制用：在某筆操作之後把資料弄壞。
function check(ops, seed, { tamper, seen } = {}) {
  const r = rng(seed ^ 0x9e3779b9);
  const sorted = M.sortOps(ops);
  const db = openDb(':memory:');
  const st = M.newState(DECL(ops));
  const fail = (cat, msg) => ({ cat, msg });
  try {
    for (const op of sorted) {
      const tag = `${op.id}（${op.type} ${J(op.data)}）之後`;
      const before = M.view(st, SP);
      const predicted = M.apply(st, op); // 先由模型預測，再看實作
      let skipped = false;
      try { applyOp(db, op, { declined: DECL(ops) }); } catch {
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
      if (J(got.nodes) !== J(want.nodes)) return fail('NODES', `${tag}節點（id、節點識別、label、錨點、是否移動過、位置算是誰擺的）不同：應為 ${J(want.nodes)}，得到 ${J(got.nodes)}`);
      if (J(got.overwrites) !== J(want.overwrites)) return fail('OVERWRITES', `${tag}被蓋掉的 label 紀錄不同：應為 ${J(want.overwrites)}，得到 ${J(got.overwrites)}`);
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
    if (seen) {
      const spec = specCheck(ops, seen);
      if (spec.violations.length) return fail('SPEC', `規格斷言：${spec.violations[0]}`);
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
function shrink(ops, seed, cat, seen) {
  let cur = ops;
  for (let changed = true; changed;) {
    changed = false;
    for (let i = cur.length - 1; i >= 1; i--) { // 第 0 筆是建立空間，留著
      const trial = cur.filter((_, j) => j !== i);
      if (check(trial, seed, { seen })?.cat === cat) { cur = trial; changed = true; }
    }
  }
  return cur;
}

test(`性質測試：${SEQUENCES} 組亂數操作序列（種子 ${SEED}），逐筆與對照模型相同、任意到達順序結果相同`, (t) => {
  t.mock.method(console, 'warn', () => {}); // 產生器故意留了少數資料有誤的操作，略過時的警告不印
  const total = { ops: 0, ties: 0, selfTies: 0, held: 0, resolved: 0, legacyHeld: 0, byKind: {},
    aliasMoves: 0, staleViews: 0, invalidates: 0, invalidateSkipped: 0, refBlocked: 0, overwrites: 0,
    spec: { checked: 0, guarded: 0, removes: 0, guardedRemoves: 0, viaList: 0, violations: 0, seeds: [], types: [] } };
  for (let i = 0; i < SEQUENCES; i++) {
    const seed = SEED + i;
    const { ops, stats, seen } = generate(seed);
    const spec = specCheck(ops, seen);
    for (const k of ['checked', 'guarded', 'removes', 'guardedRemoves', 'viaList']) total.spec[k] += spec[k];
    total.spec.violations += spec.violations.length;
    if (spec.violations.length) total.spec.seeds.push(seed);
    total.spec.types.push(...spec.leakTypes);
    if (process.env.SPEC_COUNT_ONLY) continue; // 只數規格斷言的違反數（修實作前確認紅燈用）
    const bad = check(ops, seed, { seen });
    if (bad) {
      const small = shrink(ops, seed, bad.cat, seen);
      assert.fail(`種子 ${seed} 失敗（${bad.cat}）：${check(small, seed, { seen }).msg}\n縮小後的重現序列（${small.length} 筆，不保證最短）：\n${small.map((o) => `${J(o)}  // 看過 ${J([...(seen.get(o.id) ?? [])].filter((id) => small.some((x) => x.id === id)))}`).join('\n')}`);
    }
    // 統計用：模型逐筆重播，數「還沒用過增量操作時」被擱置的整份清單
    const st = M.newState(DECL(ops));
    for (const op of M.sortOps(ops)) {
      const inc = st.spaces.get(SP)?.inc;
      const at = op.type === 'move_time_point' ? M.placement(st, SP, op.data.id) : null;
      const touched = [...st.facts.values()].some((f) => f.byInvalidate && (f.to === op.data?.id));
      const res = M.apply(st, op);
      if (res.result === 'held' && !inc) total.legacyHeld++;
      // 帶的節點識別不是目前那個節點、卻算同一次擺放而生效的移動（相同的插入、沒動到它的整份清單）
      if (at && res.result === 'applied' && at.node !== op.data.fromNode && at.names.has(op.data.fromNode)) total.aliasMoves++;
      if (op.type === 'invalidate') { total.invalidates++; if (res.result === 'skipped') total.invalidateSkipped++; }
      // 因為舊格式的失效寫下的引用而被擋的移動或移除
      if (touched && res.result === 'held' && res.kind === 'time_point_violation') total.refBlocked++;
    }
    total.overwrites += st.overwrites.length;
    total.staleViews += stats.staleViews;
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
  // 規格斷言便宜，多跑一批只過它的序列
  for (let i = SEQUENCES; i < SEQUENCES + SPEC_ONLY; i++) {
    const { ops, seen } = generate(SEED + i);
    const spec = specCheck(ops, seen);
    for (const k of ['checked', 'guarded', 'removes', 'guardedRemoves', 'viaList']) total.spec[k] += spec[k];
    total.spec.violations += spec.violations.length;
    total.spec.types.push(...spec.leakTypes);
    if (spec.violations.length) total.spec.seeds.push(SEED + i);
    if (spec.violations.length && !process.env.SPEC_COUNT_ONLY) {
      const small = shrink(ops, SEED + i, 'SPEC', seen);
      assert.fail(`種子 ${SEED + i} 失敗（SPEC）：${check(small, SEED + i, { seen }).msg}\n縮小後的重現序列（${small.length} 筆）：\n${small.map((o) => J(o)).join('\n')}`);
    }
  }
  console.log(`# 規格斷言（${SEQUENCES + SPEC_ONLY} 組）：檢查了 ${total.spec.checked} 筆沒被擱置的移動，違反 ${total.spec.violations} 筆（${total.spec.seeds.length} 組）；`
    + `寫的人沒看過別人的擺放而被擱置的移動 ${total.spec.guarded} 筆（其中帶自己那份清單節點的 ${total.spec.viaList} 筆）；檢查了 ${total.spec.removes} 筆沒被擱置而生效的移除，寫的人沒看過別人的擺放而被擱置的移除 ${total.spec.guardedRemoves} 筆`);
  if (process.env.SPEC_COUNT_ONLY) {
    const byType = {};
    for (const x of total.spec.types) byType[x] = (byType[x] ?? 0) + 1;
    console.log(`# 違反的型態：${J(byType)}`);
    return;
  }
  // 產生器要真的產生得出這些情境，否則上面的檢查是空的
  enough(total.spec.checked > 1500, `規格斷言檢查到的移動太少：${total.spec.checked}`);
  enough(total.spec.guarded >= 300, `寫的人沒看過別人的擺放而被擱置的移動太少：${total.spec.guarded}`);
  enough(total.spec.removes > 500, `規格斷言檢查到的移除太少：${total.spec.removes}`);
  enough(total.spec.guardedRemoves >= 100, `寫的人沒看過別人的擺放而被擱置的移除太少：${total.spec.guardedRemoves}`);
  enough(total.spec.viaList >= 50, `帶自己那份清單節點、其實沒看過別人擺放的移動太少：${total.spec.viaList}`);
  enough(total.ties > 200, `完整 hlc 相同、dev 不同的操作太少：${total.ties}`);
  enough(total.selfTies > 20, `同一台同一個 hlc 的操作太少：${total.selfTies}`);
  for (const kind of ['time_point_clash', 'time_point_moved', 'time_point_violation', 'time_list_overwrite']) {
    enough((total.byKind[kind] ?? 0) > 20, `${kind} 的衝突太少：${total.byKind[kind]}`);
  }
  enough(total.legacyHeld > 20, `還沒用過增量操作時被擱置的整份清單太少：${total.legacyHeld}`);
  enough(total.resolved > 20, `被解決的衝突太少：${total.resolved}`);
  enough(total.aliasMoves >= 5, `節點識別不同卻算同一次擺放的移動太少：${total.aliasMoves}`);
  enough(total.staleViews >= 20, `拿舊畫面寫的操作太少：${total.staleViews}`);
  enough(total.invalidates > 50 && total.invalidateSkipped >= 3, `舊格式的失效太少：${total.invalidates}（略過 ${total.invalidateSkipped}）`);
  enough(total.refBlocked >= 5, `被失效寫下的引用擋住的移動或移除太少：${total.refBlocked}`);
  enough(total.overwrites > 50, `被蓋掉的 label 紀錄太少：${total.overwrites}`);
  console.log(`# 性質測試：${SEQUENCES} 組、共 ${total.ops} 筆操作；完整 hlc 相同而 dev 不同 ${total.ties} 筆、同一台同 hlc ${total.selfTies} 筆；`
    + `節點識別不同卻算同一次擺放的移動 ${total.aliasMoves} 筆、拿舊畫面寫的 ${total.staleViews} 筆、舊格式的失效 ${total.invalidates} 筆（略過 ${total.invalidateSkipped}）、`
    + `被失效的引用擋住 ${total.refBlocked} 筆、被蓋掉的 label ${total.overwrites} 筆；`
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
    if (v.inc && v.order.length >= 3 && v.conflicts.length >= 1 && v.overwrites.length >= 1 && v.nodes.some((n) => n.names.length)) picked = { ops, seed: SEED + i };
    // 註：names 只有「相同的插入合併」會產生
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
    // 審查的攔截實驗：被蓋掉的值寫錯。所有重播路徑都會寫出同樣的錯，只有模型自己記的覆寫紀錄比得出來
    OVERWRITES: (db) => db.exec(`UPDATE overwrites SET old_value = 'BROKEN' WHERE field = 'time_point.label'`),
  };
  // 別名表被清掉（等於不記「同一次擺放」）：節點比對要抓到
  assert.equal(check(ops, seed, at((db) => db.exec('DELETE FROM tp_alias')))?.cat, 'NODES');
  // 每一筆之後都弄壞覆寫紀錄，也要抓到
  assert.equal(check(ops, seed, { tamper: (db) => db.exec(`UPDATE overwrites SET old_value = 'BROKEN' WHERE field = 'time_point.label'`) })?.cat, 'OVERWRITES');
  for (const [cat, fn] of Object.entries(cases)) assert.equal(check(ops, seed, at(fn))?.cat, cat, `弄壞 ${cat} 沒被抓到`);
  // 把所有節點的鍵順序反過來（等於拿掉平手規則）：走訪順序要跟模型不同
  const flipped = check(ops, seed, at((db) => db.exec(`UPDATE time_points SET c_hlc = printf('%013d', 9999999999999 - CAST(substr(c_hlc, 1, 13) AS INTEGER)) || substr(c_hlc, 14)`)));
  assert.ok(['ORDER', 'CACHE'].includes(flipped?.cat), `反轉節點鍵沒被抓到：${J(flipped)}`);
});

// 同一點的位置沒被別人改過，移動就不該被擱置：兩組審查找到的誤報序列，加上各自的反向情境（真的被改過，仍要擱置）。
// 模型照設計 5.1 的文字判定；check 逐筆比對模型與實作，再比整份重建與任意到達順序。
const directed = (rows) => { serial = 0; return rows.map(([type, data, k, dev, v]) => mk(type, data, k, dev, v)); };
const space = (chapters) => ['create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters }, 1, 'A'];
const finalView = (ops) => M.view(M.replay(ops), SP);
function permutations(xs) {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}
// 四筆操作的 24 種到達排列，每筆到達後補套一次，結果都要跟排序重播相同
function allArrivals(ops) {
  const mem = openDb(':memory:');
  rebuildAll(mem, ops.slice());
  const want = dumpDb(mem);
  mem.close();
  for (const arrive of permutations(ops)) {
    const db = openDb(':memory:');
    const hlc = new Hlc('T');
    for (let end = 1; end <= arrive.length; end++) catchUp({ db, oplog: { readAll: () => arrive.slice(0, end) }, hlc });
    assert.deepEqual(dumpDb(db), want, `到達順序 ${J(arrive.map((o) => o.id))}`);
    db.close();
  }
  return permutations(ops).length;
}

test('兩台各自插入內容相同的同一個點（視為同一筆）之後，後到那台移動它：生效，不算被別人移動過', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'b', 'c']),
    ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 10, 'A', 2],
    ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 10, 'B', 2], // 完整 hlc 與 A 那筆相同，只差 dev
    ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-B0010-0003:0' }, 11, 'B', 2]]); // B 自己那筆插入的節點
  assert.equal(ops[1].hlc, ops[2].hlc);
  assert.equal(`${ops[2].id}:0`, ops[3].data.fromNode);
  const v = finalView(ops);
  assert.deepEqual([v.order, v.conflicts], [['a', 'b', 'c', 'x'], []]); // 模型（設計）的判定
  assert.equal(check(ops, 1), null);
  assert.equal(allArrivals(ops), 24);
});

test('反向：相同的插入合併之前那個點已被另一台移動過，後到那台的移動仍被擱置', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'b', 'c']),
    ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 10, 'A', 2],
    ['move_time_point', { id: 'x', after: 'b', fromNode: 'op-A0010-0002:0' }, 11, 'A', 2],
    ['move_time_point', { id: 'x', after: 'a', fromNode: 'op-A0011-0003:0' }, 12, 'A', 2], // 移走又移回原位
    ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 13, 'B', 2], // 內容跟現況相同：視為同一筆
    ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-B0013-0005:0' }, 14, 'B', 2]]);
  const v = finalView(ops);
  assert.deepEqual(v.order, ['a', 'x', 'b', 'c']);
  assert.deepEqual(v.conflicts.map((c) => [c.id, c.kind, c.status]), [[ops[5].id, 'time_point_moved', 'pending']]);
  assert.equal(check(ops, 2), null);
});

test('反向：相同的插入合併之後，那個點被移除再插入（另一個世代），帶舊節點的移動仍被擱置', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'b', 'c']),
    ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 10, 'A', 2],
    ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 10, 'B', 2],
    ['remove_time_point', { id: 'x', fromNode: 'op-A0010-0002:0' }, 11, 'A', 2],
    ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 12, 'A', 2],
    ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-B0010-0003:0' }, 13, 'B', 2]]);
  const v = finalView(ops);
  assert.deepEqual(v.order, ['a', 'x', 'b', 'c']);
  assert.deepEqual(v.conflicts.map((c) => [c.id, c.kind]), [[ops[5].id, 'time_point_moved']]);
  assert.equal(check(ops, 3), null);
});

test('內容完全相同的整份清單（還沒用過增量操作）之後，帶舊節點的移動：生效', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'x', 'b', 'c']),
    ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 10, 'A'],
    ['create_entity', { entityId: 'e1', type: 'person', name: '甲' }, 10, 'B'],
    ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-A0001-0001:1' }, 11, 'B', 2]]);
  const v = finalView(ops);
  assert.deepEqual([v.order, v.conflicts], [['a', 'b', 'c', 'x'], []]);
  assert.equal(check(ops, 4), null);
  assert.equal(allArrivals(ops), 24);
});

test('內容完全相同的整份清單（用過增量操作之後）之後，帶舊節點的移動：生效', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'x', 'b', 'c']),
    ['update_time_point', { id: 'a', label: '甲日' }, 5, 'A', 2],
    ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 10, 'A'],
    ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-A0001-0001:1' }, 11, 'B', 2]]);
  const v = finalView(ops);
  assert.deepEqual([v.order, v.conflicts], [['a', 'b', 'c', 'x'], []]);
  assert.equal(check(ops, 4), null);
  assert.equal(allArrivals(ops), 24);
});

// ---- 保守誤報（位置其實沒被別人改，仍擱置；寧可多一筆待決定，不可靜默生效）----
test('保守誤報：內容不同的整份覆寫之後，帶覆寫前節點的移動一律擱置（哪怕那個點前後都沒變）', (t) => {
  t.mock.method(console, 'warn', () => {});
  const list = ['set_chapters', { chapters: ['a', 'x', 'b', 'c', 'd'] }, 10, 'A']; // 只在最後多一個點
  const ops = directed([space(['a', 'x', 'b', 'c']), list, ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-A0001-0001:1' }, 11, 'B', 2]]);
  assert.deepEqual(finalView(ops).order, ['a', 'x', 'b', 'c', 'd']);
  assert.deepEqual(finalView(ops).conflicts.map((c) => c.kind), ['time_point_moved']);
  assert.equal(check(ops, 5), null);
  assert.equal(allArrivals(ops), 6);
});

test('保守誤報：只看過自己那份清單的裝置帶清單節點移動，合併後那份清單排在增量操作之後（沒有重建節點）：擱置', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'x', 'b']),
    ['update_time_point', { id: 'a', label: '甲日' }, 10, 'A', 2], // B 沒看到；合併後這個空間已經用過增量操作
    ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 11, 'B'],
    ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-B0011-0003:1' }, 12, 'B', 2]]);
  const v = finalView(ops);
  assert.deepEqual(v.order, ['a', 'x', 'b', 'c']);
  assert.deepEqual(v.conflicts.map((c) => c.kind), ['time_point_moved']);
  assert.equal(check(ops, 9), null);
  assert.equal(allArrivals(ops), 24);
});

// ---- 第三次複審的五組漏報序列：整份清單不能替作者沒看過的擺放背書 ----
// 每組最後一筆是 B 的移動，B 沒看過 A 的操作；預期都是擱置成 time_point_moved、清單不動。跑完整到達排列，並過規格斷言。
const leak = (name, rows, order, sawOfLast) => test(`漏報回歸：${name}`, (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed(rows);
  const last = ops.at(-1);
  const v = finalView(ops);
  assert.deepEqual(v.order, order);
  assert.deepEqual(v.conflicts.map((c) => [c.id, c.kind, c.status]), [[last.id, 'time_point_moved', 'pending']]);
  // 每筆操作看過的集合：A 的看過所有排在前面的 A 與起點；B 的只看過 sawOfLast 指定的
  const seen = new Map(ops.map((o, i) => [o.id, new Set(o.dev === 'B' ? [ops[0].id, ...ops.filter((x, j) => j < i && x.dev === 'B').map((x) => x.id)] : ops.slice(0, i).filter((x) => x.dev !== 'B').map((x) => x.id))]));
  assert.equal(check(ops, 11, { seen }), null);
  const spec = specCheck(ops, seen);
  assert.deepEqual([spec.violations, spec.guarded + spec.guardedRemoves], [[], 1]);
  const n = allArrivals(ops);
  assert.equal(n, [1, 1, 2, 6, 24, 120][ops.length]);
});
leak('別台把 x 移到最前，沒看到的那台送了順序剛好相同的整份清單再移動 x', [space(['a', 'x', 'b', 'c']),
  ['move_time_point', { id: 'x', after: null, fromNode: 'op-A0001-0001:1' }, 10, 'A', 2],
  ['set_chapters', { chapters: ['x', 'a', 'b', 'c'] }, 11, 'B'],
  ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-B0011-0003:0' }, 12, 'B', 2]], ['x', 'a', 'b', 'c']);
leak('別台移除 x 再插入，沒看到的那台送整份清單再移動 x（不同世代）', [space(['a', 'x', 'b', 'c']),
  ['remove_time_point', { id: 'x', fromNode: 'op-A0001-0001:1' }, 9, 'A', 2],
  ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 10, 'A', 2],
  ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 11, 'B'],
  ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-B0011-0004:1' }, 12, 'B', 2]], ['a', 'x', 'b', 'c']);
leak('別台把 x 移走又移回（ABA），沒看到的那台送整份清單再移動 x', [space(['a', 'x', 'b', 'c']),
  ['move_time_point', { id: 'x', after: 'b', fromNode: 'op-A0001-0001:1' }, 10, 'A', 2],
  ['move_time_point', { id: 'x', after: 'a', fromNode: 'op-A0010-0002:0' }, 11, 'A', 2],
  ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 12, 'B'],
  ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-B0012-0004:1' }, 13, 'B', 2]], ['a', 'x', 'b', 'c']);
leak('別台的整份清單加進 x，沒看到的那台插入內容相同的 x 再移動它（清單擺的點不跟插入合併成別名）', [space(['a', 'b', 'c']),
  ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 10, 'A'],
  ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 11, 'B', 2],
  ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-B0011-0003:0' }, 12, 'B', 2]], ['a', 'x', 'b', 'c']);
// 移除也比對擺放（2026-12-08 裁定）
leak('別台移動了 x，沒看到的那台帶舊節點移除 x', [space(['a', 'x', 'b', 'c']),
  ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-A0001-0001:1' }, 10, 'A', 2],
  ['create_entity', { entityId: 'e1', type: 'person', name: '甲' }, 10, 'B'],
  ['remove_time_point', { id: 'x', fromNode: 'op-A0001-0001:1' }, 11, 'B', 2]], ['a', 'b', 'c', 'x']);
leak('別台移除 x 再插入，沒看到的那台帶舊節點移除 x（不同世代）', [space(['a', 'x', 'b', 'c']),
  ['remove_time_point', { id: 'x', fromNode: 'op-A0001-0001:1' }, 9, 'A', 2],
  ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 10, 'A', 2],
  ['remove_time_point', { id: 'x', fromNode: 'op-A0001-0001:1' }, 11, 'B', 2]], ['a', 'x', 'b', 'c']);
leak('別台移除 x 再插入，沒看到的那台送整份清單再移除 x', [space(['a', 'x', 'b', 'c']),
  ['remove_time_point', { id: 'x', fromNode: 'op-A0001-0001:1' }, 9, 'A', 2],
  ['insert_time_point', { id: 'x', label: 'x', after: 'a' }, 10, 'A', 2],
  ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 11, 'B'],
  ['remove_time_point', { id: 'x', fromNode: 'op-B0011-0004:1' }, 12, 'B', 2]], ['a', 'x', 'b', 'c']);
leak('別台的整份清單把整段搬走（x 的前一項沒變），帶舊節點移動 x', [space(['a', 'x', 'b', 'c']),
  ['set_chapters', { chapters: ['c', 'b', 'a', 'x'] }, 10, 'A'],
  ['move_time_point', { id: 'x', after: null, fromNode: 'op-A0001-0001:1' }, 11, 'B', 2]], ['c', 'b', 'a', 'x']);
leak('別台的整份清單把整段搬走又搬回（清單的 ABA），帶舊節點移動 x', [space(['a', 'x', 'b', 'c']),
  ['set_chapters', { chapters: ['c', 'b', 'a', 'x'] }, 10, 'A'],
  ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 11, 'A'],
  ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-A0001-0001:1' }, 12, 'B', 2]], ['a', 'x', 'b', 'c']);

test('反向：整份清單把點移走、另一份又移回原位（位置被改過兩次），帶最早節點的移動仍被擱置', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'x', 'b', 'c']),
    ['set_chapters', { chapters: ['x', 'a', 'b', 'c'] }, 10, 'A'],
    ['set_chapters', { chapters: ['a', 'x', 'b', 'c'] }, 11, 'A'],
    ['move_time_point', { id: 'x', after: 'c', fromNode: 'op-A0001-0001:1' }, 12, 'B', 2]]);
  const v = finalView(ops);
  assert.deepEqual(v.order, ['a', 'x', 'b', 'c']);
  assert.deepEqual(v.conflicts.map((c) => c.kind), ['time_point_moved']);
  assert.equal(check(ops, 7), null);
  assert.equal(allArrivals(ops), 24);
});

test('舊格式的失效讓事實的失效點指到某個點：把那個點移到生效點之前會倒置，擱置', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'x', 'b', 'c']),
    ['create_entity', { entityId: 'e1', type: 'person', name: '甲' }, 2, 'A'],
    ['remember', { factId: 'f1', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 'a', audience: 'public' }, 3, 'A'],
    ['invalidate', { factId: 'f1', at: 'x' }, 4, 'A'],
    ['move_time_point', { id: 'x', after: null, fromNode: 'op-A0001-0001:1' }, 5, 'A', 2],
    ['remove_time_point', { id: 'x', fromNode: 'op-A0001-0001:1' }, 6, 'A', 2]]);
  const v = finalView(ops);
  assert.deepEqual(v.order, ['a', 'x', 'b', 'c']);
  assert.deepEqual(v.conflicts.map((c) => [c.id, c.kind]), [[ops[4].id, 'time_point_violation'], [ops[5].id, 'time_point_violation']]);
  assert.equal(check(ops, 8), null);
});

// 規格斷言自己的回歸（第四次複審）：還沒用過增量操作時的整份覆寫會重新擺放每個點，寫的人看過那份清單就算看過那些點的擺放。
// 原本只記多出來的點，把下面這些合法序列誤判成違反。
test('規格斷言：增量之前的整份覆寫算重新擺放所有的點，看過它之後的移動不算違反', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ops = directed([space(['a', 'b', 'c']),
    ['set_chapters', { chapters: ['b', 'c'] }, 10, 'A'],
    ['set_chapters', { chapters: ['a', 'b', 'p', 'c'] }, 11, 'B'], // B 沒看過 A 那份
    ['move_time_point', { id: 'b', after: 'c', fromNode: 'op-B0011-0003:1' }, 12, 'B', 2]]);
  const seen = new Map([[ops[1].id, new Set([ops[0].id])], [ops[2].id, new Set([ops[0].id])], [ops[3].id, new Set([ops[0].id, ops[2].id])]]);
  const v = finalView(ops);
  assert.deepEqual([v.order, v.conflicts], [['a', 'p', 'c', 'b'], []]);
  assert.deepEqual(specCheck(ops, seen).violations, []);
  assert.equal(check(ops, 12, { seen }), null);
  for (const seed of [20270311, 20270566, 20271320]) {
    const g = generate(seed);
    assert.deepEqual(specCheck(g.ops, g.seen).violations, [], `種子 ${seed}`);
  }
});
