// 更正、等級、作品範圍的性質測試（Task 8）：亂數產生版本 4 的 remember（帶等級、作品）、更正（各種等級、範圍、只撤回、身分對不上）、
// 取代、失效、引用、三種決議（double_correct、canon_downgrade、double_supersede），檢查
//   1. 任意到達順序（一筆一筆補套）與整份排序重播相同；前 FULL 組另跑三向（晚到、重開、重建）。
//   2. 主線快取跟事件表一致（cacheProblems：含 corrected_by 與「同範圍最多一筆生效的更正」）。
//   3. 生效的事實、事件不指向 held 的事實；held 的事實、事件都有對應的衝突紀錄（不靜默丟資料）。
//   4. 小說空間裡生效的更正，等級不低於舊事實（作者用 canon_downgrade 的改採後到者明示接受的除外）。
//   第二輪起另外統計 corrected_target（含改採後到者）與更正的新事實沿用終止的涵蓋量（快取一致由 cacheProblems 檢查）。
//   7. 第五輪：第三部（w3）與旁支（w4）；取代兩成試寫別的作品；下限檢查——查某部作品某時間點原本有一條成立的一族，
//      不會因為作品不在那部作品鏈上的寫入（更正的範圍、取代新事實的作品）變成零條（lower 是檢查過的點數）。
//   6. 第四輪：用更正、取代連成一族，查 w、w2 的每個時間點一族最多一條成立（K1 更正的更正、I-a 續作自己的時間線）；統計更正的更正、範圍內新事實自己有取代的筆數。
//   5. 第三輪：用查詢層的濾網，查 w、w2 時同一條被更正的事實最多一種說法（最具體範圍勝出）；統計範圍互相包含、同時生效的組數。
//   2、3、4 在前 FULL 組的每一筆補套之後都檢查。
// 種子：環境變數 PROP_SEED（整數），預設 20261208。內容全是虛構的甲乙丙丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll, catchUp } from '../../core/store.mjs';
import { rankOf } from '../../core/canon.mjs';
import { corrected, outOfScope } from '../../core/query.mjs';
import { mkOp, baseOps, dumpDb, assertThreeWay } from './helpers/threeway.mjs';
import { cacheProblems } from './helpers/events-check.mjs';
import { REF } from './helpers/ref.mjs';

const SEED = Number.parseInt(process.env.PROP_SEED ?? '20261208', 10);
const enough = (ok, msg) => { if (process.env.PROP_SEED == null) assert.ok(ok, msg); };
const CASES = 200;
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
const CANONS = ['source', 'derived', 'proposed'];

function gen(r) {
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '原作', ord: 'a' }, 6, { v: 2 });
  const w2 = mkOp('create_unit', { unitId: 'w2', parent: null, kind: 'work', title: '續作', ord: 'b', basedOn: 'w', basedOnGen: w.id }, 7, { v: 2 });
  // 第五輪：第三部（以續作為本）與旁支（以原作為本）
  const w3 = mkOp('create_unit', { unitId: 'w3', parent: null, kind: 'work', title: '三部', ord: 'c', basedOn: 'w2', basedOnGen: w2.id }, 8, { v: 2 });
  const w4 = mkOp('create_unit', { unitId: 'w4', parent: null, kind: 'work', title: '外傳', ord: 'd', basedOn: 'w', basedOnGen: w.id }, 9, { v: 2 });
  const works = { w: w.id, w2: w2.id, w3: w3.id, w4: w4.id };
  const f0work = r.int(2) ? 'w' : null;
  const f0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't1', validFromGen: seedNode('t1'),
    audience: 'public', canon: r.pick(CANONS), sourceRef: REF, ...(f0work ? { work: 'w', workGen: w.id } : {}) }, 10, { v: 4 });
  const g0 = mkOp('remember', { factId: 'g0', subjectId: 'e2', predicate: '持有', object: { kind: 'text', text: '鑰匙' }, audience: 'public', canon: r.pick(CANONS), sourceRef: REF,
    validFrom: 't1', validFromGen: seedNode('t1') }, 11, { v: 4 });
  // 版本 1 的事實（未分級）
  const h0 = mkOp('remember', { factId: 'h0', subjectId: 'e3', predicate: '是', objectText: '工匠', audience: 'public' }, 12);
  const ops = [...baseOps(), w, w2, w3, w4, f0, g0, h0];
  const made = new Map([['f0', f0.id], ['g0', g0.id], ['h0', h0.id]]); // 事實 id → 建立它的操作
  const workOf = new Map([['f0', f0work]]); // 事實 id → 作品（沒列的是不分作品）
  const held = []; // 可能被擱置、之後拿來決議的操作 id
  const n = 6 + r.int(9);
  for (let i = 0; i < n; i++) {
    const k = 20 + i;
    const dev = r.pick(['A', 'B', 'C']);
    const roll = r.int(100);
    // 第四輪 K1：更正有三成機會挑已經是更正新事實的（更正的更正，範圍另外亂選，會跨範圍、多層）
    const heirs = [...made.keys()].filter((id) => id.startsWith('c'));
    const target = roll < 40 && heirs.length && r.int(10) < 3 ? r.pick(heirs) : r.pick([...made.keys()]);
    let op;
    if (roll < 40) {
      // 更正：有時只撤回、有時帶作品範圍、偶爾身分對不上
      const scope = r.pick([null, null, null, null, 'w', 'w', 'w2', 'w2', 'w3', 'w4']);
      const gen = r.int(12) === 0 ? 'op-Z-9999' : made.get(target);
      const data = { oldFactId: target, oldFactGen: gen, reason: '寫錯', audience: 'public', ...(scope ? { work: scope, workGen: works[scope] } : {}) };
      // 等級偏向 source（等級較低的更正多半被擱置，double_correct 的改採後到者才有機會通過重查）
      const cn = r.pick(['source', 'source', ...CANONS]);
      if (r.int(4) === 0) data.canon = cn;
      else {
        // 第三輪：新事實的作品等於更正的範圍（不分作品時等於舊事實的作品），偶爾故意給錯（格式錯、略過）
        const fw = r.int(10) === 0 ? r.pick([null, 'w', 'w2', 'w3', 'w4']) : (scope ?? workOf.get(target) ?? null);
        data.fact = { factId: `c${i}`, subjectId: 'e4', predicate: '住在', object: { kind: 'text', text: `第${i}說` }, audience: 'public', canon: cn, sourceRef: REF,
          ...(fw ? { work: fw, workGen: works[fw] } : {}) };
        workOf.set(`c${i}`, fw ?? scope ?? workOf.get(target) ?? null); // 沒給作品時套用層補成範圍或舊事實的作品
      }
      op = mkOp('correct', data, k, { dev, v: 4 });
      if (data.fact) made.set(data.fact.factId, op.id);
      held.push(op.id, op.id); // 決議多半挑更正（double_correct、canon_downgrade 的涵蓋量）
    } else if (roll < 55) {
      const id = `n${i}`;
      const at = T[2 + r.int(8)];
      // 第四輪：新事實作品多半同舊事實（Store 的預設）；第五輪：兩成試寫別的作品（較寬、較窄、旁支），套用層要略過
      // 不寫作品是舊格式（套用層照舊），只在舊事實不分作品時才用
      const sw = r.int(5) === 0 ? r.pick(['w', 'w2', 'w3', 'w4', ...(workOf.get(target) == null ? [null] : [])]) : (workOf.get(target) ?? null);
      op = mkOp('supersede', { oldFactId: target, oldFactGen: made.get(target), at, atGen: seedNode(at), route: null,
        fact: { factId: id, subjectId: 'e3', predicate: '住在', object: { kind: 'text', text: `第${i}處` }, audience: 'public', canon: r.pick(CANONS), sourceRef: REF,
          ...(sw ? { work: sw, workGen: works[sw] } : {}) } }, k, { dev, v: 4 });
      made.set(id, op.id);
      workOf.set(id, sw);
      held.push(op.id);
    } else if (roll < 63) {
      const at = T[2 + r.int(8)];
      op = mkOp('invalidate', { factId: target, factGen: made.get(target), at, atGen: seedNode(at) }, k, { dev, v: 2 });
      held.push(op.id); // 第二輪：對已被更正的事實的失效會擱置成 corrected_target
    } else if (roll < 69) {
      // 複審四 R4-M2：remember.supersedes（一半一次取代兩條）；新事實作品多半同舊事實，兩成試寫別的作品（套用層要略過）
      const id = `m${i}`;
      const olds = [...new Set([target, ...(r.int(2) ? [r.pick([...made.keys()])] : [])])];
      // 不寫作品是舊格式（套用層照舊、不檢查），只在舊事實都不分作品時才用；作品不一致時寫第一條的，套用層要略過
      const same = workOf.get(olds[0]) ?? null;
      const mw = r.int(5) === 0 ? r.pick(['w', 'w2', 'w3', 'w4', ...(olds.every((o) => workOf.get(o) == null) ? [null] : [])]) : same;
      const at = T[2 + r.int(8)];
      op = mkOp('remember', { factId: id, subjectId: 'e3', predicate: '住在', object: { kind: 'text', text: `第${i}處` }, audience: 'public', canon: r.pick(CANONS), sourceRef: REF,
        validFrom: at, validFromGen: seedNode(at), supersedes: olds, supersedesGen: olds.map((o) => made.get(o)), ...(mw ? { work: mw, workGen: works[mw] } : {}) }, k, { dev, v: 4 });
      made.set(id, op.id);
      workOf.set(id, mw);
      held.push(op.id);
    } else if (roll < 75) {
      const id = `r${i}`;
      op = mkOp('remember', { factId: id, subjectId: 'e4', predicate: '聽說', object: { kind: 'fact', id: target }, objectGen: made.get(target), audience: 'public',
        canon: 'proposed', ...(r.int(3) === 0 ? { work: 'w2', workGen: w2.id } : {}) }, k, { dev, v: 4 });
      made.set(id, op.id);
      if (op.data.work) workOf.set(id, 'w2');
    } else if (held.length) {
      op = mkOp('resolve_conflict', { conflictId: r.pick(held), choice: r.pick(['take_second', 'take_second', 'keep_both', 'keep_first']) }, k, { dev, v: 2 });
    } else continue;
    ops.push(op);
  }
  // 收尾：每筆更正、取代、失效有一半機會再收到一個決議（多半是改採後到者），排在所有操作之後；到達順序照樣打亂
  let k = 20 + n;
  for (const id of [...new Set(held)].filter((x) => ['correct', 'supersede', 'invalidate'].includes(ops.find((o) => o.id === x)?.type))) {
    if (r.int(2)) continue;
    ops.push(mkOp('resolve_conflict', { conflictId: id, choice: r.pick(['take_second', 'take_second', 'take_second', 'keep_both', 'keep_first']) }, k++, { dev: r.pick(['A', 'B', 'C']), v: 2 }));
  }
  return { ops };
}

// 第三輪（最具體範圍勝出）：用查詢層同一套濾網，查 w、w2 時同一條被更正的事實，它本身與它直接的更正新事實合計最多呈現一條。
// 回範圍互相包含、同時生效的更正組數（涵蓋量）。
const CHAINS = { w: ['w'], w2: ['w2', 'w'], w3: ['w3', 'w2', 'w'], w4: ['w4', 'w'] };
function oneVersion(db, where) {
  let nested = 0;
  const facts = db.prepare('SELECT * FROM facts').all();
  const byId = new Map(facts.map((f) => [f.id, f]));
  const cors = db.prepare("SELECT * FROM fact_events WHERE kind = 'correct' AND status = 'active'").all();
  for (const x of new Set(cors.map((e) => e.fact_id))) {
    const mine = cors.filter((e) => e.fact_id === x);
    const scopes = mine.map((e) => e.work ?? null);
    if (scopes.includes(null) && scopes.some((w) => w != null)) nested++;
    else if (scopes.includes('w') && scopes.includes('w2')) nested++;
    for (const [q, chain] of Object.entries(CHAINS)) {
      const sc = { chain: new Set(chain) };
      const shown = [x, ...mine.map((e) => e.by_fact).filter((id) => id != null)]
        .map((id) => byId.get(id)).filter((f) => f && f.status === 'active' && !outOfScope(f, sc) && !corrected(db, f, sc));
      assert.ok(shown.length <= 1, `${where}查 ${q} 時事實 ${x} 有兩種以上說法：${shown.map((f) => f.id).join('、')}`);
    }
  }
  return nested;
}

// 第四輪 I-a、K1：每個時間點一種說法。用更正、取代（生效、沒有路線）把事實連成一族，查 w、w2 的每個時間點，
// 一族裡呈現（查詢層同一套濾網）而且在那個時間點成立（valid_from ≤ t < valid_to）的事實最多一條。
const TI = (t) => (t == null || t === '' ? null : T.indexOf(t));
function oneAtATime(db, where) {
  const facts = db.prepare('SELECT * FROM facts').all();
  const parent = new Map(facts.map((f) => [f.id, f.id]));
  const find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
  for (const e of db.prepare(`SELECT fact_id, by_fact FROM fact_events WHERE status = 'active' AND by_fact IS NOT NULL
      AND kind IN ('correct', 'supersede') AND (route IS NULL OR route = '')
      AND NOT (kind = 'supersede' AND (SELECT COUNT(*) FROM fact_events s WHERE s.by_fact = fact_events.by_fact AND s.kind = 'supersede' AND s.status = 'active') > 1)`).all()) {
    // R4-M2：remember.supersedes 一次取代多條，是把不同的事實收成一條，不算同一條的版本，不連族（各自在取代時間點結束）
    if (parent.has(e.fact_id) && parent.has(e.by_fact)) parent.set(find(e.fact_id), find(e.by_fact));
  }
  for (const [q, chain] of Object.entries(CHAINS)) {
    const sc = { chain: new Set(chain) };
    const shown = facts.filter((f) => f.status === 'active' && !outOfScope(f, sc) && !corrected(db, f, sc));
    for (let t = 0; t < T.length; t++) {
      const byRoot = new Map();
      for (const f of shown) {
        const from = TI(f.valid_from);
        const to = TI(f.valid_to);
        if ((from != null && from > t) || (to != null && t >= to)) continue;
        const k = find(f.id);
        byRoot.set(k, [...(byRoot.get(k) ?? []), f.id]);
      }
      for (const ids of byRoot.values()) assert.ok(ids.length <= 1, `${where}查 ${q} 在 ${T[t]} 同一族有兩種以上說法：${ids.join('、')}`);
    }
  }
}

// 第五輪 C-1 下限：查 q 在 t 原本有一條成立的一族，不會因為作品不在 q 鏈上的寫入（更正的範圍、取代新事實的作品）變成零條。
// shownAt 回 { 'q|t': 成立的事實 id 集合 }；family 是寫入之後的連族。
function shownAt(db) {
  const facts = db.prepare('SELECT * FROM facts').all();
  const out = {};
  for (const [q, chain] of Object.entries(CHAINS)) {
    const sc = { chain: new Set(chain) };
    const shown = facts.filter((f) => f.status === 'active' && !outOfScope(f, sc) && !corrected(db, f, sc));
    for (let t = 0; t < T.length; t++) {
      out[`${q}|${t}`] = new Set(shown.filter((f) => { const a = TI(f.valid_from); const b = TI(f.valid_to); return !((a != null && a > t) || (b != null && t >= b)); }).map((f) => f.id));
    }
  }
  return out;
}
const linksOf = (db) => db.prepare(`SELECT fact_id, by_fact FROM fact_events WHERE status = 'active' AND by_fact IS NOT NULL
  AND kind IN ('correct', 'supersede') AND (route IS NULL OR route = '')`).all();
// 連族用寫入前後兩邊的連結（決議被別的寫入擋回待決時，換由同族的另一條呈現，不算消失）
function familyOf(db, extra) {
  const parent = new Map(db.prepare('SELECT id FROM facts').all().map((f) => [f.id, f.id]));
  const find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
  for (const e of [...linksOf(db), ...extra]) {
    if (parent.has(e.fact_id) && parent.has(e.by_fact)) parent.set(find(e.fact_id), find(e.by_fact));
  }
  return find;
}
const opWork = (op) => (op.type === 'correct' ? op.data?.work : op.type === 'supersede' ? op.data?.fact?.work
  : op.type === 'remember' && op.data?.supersedes?.length ? op.data?.work : null) ?? null;
function noVanish(before, db, op, where) {
  const w = opWork(op);
  if (w == null) return 0;
  const after = shownAt(db);
  const find = familyOf(db, before.links);
  const active = new Set(db.prepare("SELECT id FROM facts WHERE status = 'active'").all().map((f) => f.id));
  let checked = 0;
  for (const [q, chain] of Object.entries(CHAINS)) {
    if (chain.includes(w)) continue;
    for (let t = 0; t < T.length; t++) {
      const now = new Set([...after[`${q}|${t}`]].map(find));
      // before 另外帶 links，鍵是 q|t
      for (const id of before[`${q}|${t}`]) {
        // 到達順序造成的擱置（例如同一條被兩筆取代，先到的反而 hlc 較晚、改成待決；引用它的事實連帶擱置）另有檢查，這裡只看仍生效的
        if (!active.has(id)) continue;
        checked++;
        assert.ok(now.has(find(id)), `${where}${op.id}（作品 ${w}）讓查 ${q} 在 ${T[t]} 原本成立的 ${id} 那一族變成零條`);
      }
    }
  }
  return checked;
}

// 作者用 canon_downgrade 的改採後到者明示接受的更正
function accepted(d) {
  return new Set(d.conflicts.filter((c) => c.kind === 'canon_downgrade' && c.status === 'resolved' && c.resolution === 'take_second').map((c) => c.id));
}

function invariants(d, where) {
  assert.deepEqual(cacheProblems(d), [], `${where}主線快取跟事件不一致`);
  const facts = new Map(d.facts.map((f) => [f.id, f]));
  const conflicts = new Set(d.conflicts.map((c) => c.id));
  for (const f of d.facts) {
    if (f.status === 'active') {
      const ref = f.object_fact ?? (f.object_kind === 'fact' ? f.object_ref : null);
      if (ref != null && facts.has(ref)) assert.equal(facts.get(ref).status, 'active', `${where}生效的事實 ${f.id} 指向不生效的 ${ref}`);
    } else {
      assert.ok(conflicts.has(f.held_by), `${where}held 的事實 ${f.id} 沒有對應的衝突（held_by ${f.held_by}）`);
    }
  }
  const ok = accepted(d);
  for (const e of d.fact_events) {
    if (e.status === 'held') assert.ok(conflicts.has(e.op_id), `${where}held 的事件 ${e.id} 沒有衝突紀錄`);
    if (e.status !== 'active' || e.kind !== 'correct') continue;
    // 生效的更正：等級不低於舊事實（作者明示接受的除外）
    const old = facts.get(e.fact_id);
    const nf = e.by_fact != null ? facts.get(e.by_fact) : null;
    const mine = nf ? nf.canon : null;
    if (e.by_fact != null && old && !ok.has(e.id)) {
      assert.ok(rankOf(mine) >= rankOf(old.canon), `${where}生效的更正 ${e.id}（${mine}）低於舊事實 ${old.id}（${old.canon}）`);
    }
  }
}

test(`性質測試（Task 8）：${CASES} 組亂數更正序列（種子 ${SEED}），任意到達順序相同、快取一致、held 不外漏、等級不降`, () => {
  const r = rng(SEED);
  const seen = { dc: 0, cd: 0, dcResolved: 0, cdResolved: 0, corrected: 0, scoped: 0, held: 0, ignored: 0, ct: 0, ctResolved: 0, inherited: 0, nested: 0, chained: 0, ownTimeline: 0, lower: 0, remSup: 0, remSupMulti: 0 };
  const quiet = console.warn;
  console.warn = () => {};
  try {
    for (let c = 0; c < CASES; c++) {
      const { ops } = gen(r);
      const base = baseOps().length + 7;
      const where = `種子 ${SEED} 第 ${c} 組：`;
      const mem = openDb(':memory:');
      rebuildAll(mem, ops);
      const want = dumpDb(mem);
      seen.nested += oneVersion(mem, where);
      oneAtATime(mem, where);
      seen.chained += want.fact_events.filter((e) => e.kind === 'correct' && e.status === 'active'
        && want.fact_events.some((x) => x.kind === 'correct' && x.status === 'active' && x.by_fact === e.fact_id)).length;
      { const rs = want.fact_events.filter((e) => e.kind === 'supersede' && e.status === 'active' && /:s\d+$/.test(e.id));
        seen.remSup += rs.length;
        seen.remSupMulti += new Set(rs.filter((e) => rs.some((x) => x !== e && x.by_fact === e.by_fact)).map((e) => e.by_fact)).size; }
      seen.ownTimeline += want.fact_events.filter((e) => e.kind === 'correct' && e.status === 'active' && e.work != null && e.by_fact != null
        && want.fact_events.some((x) => x.kind === 'supersede' && x.status === 'active' && x.fact_id === e.by_fact)).length;
      mem.close();
      const tail = ops.slice(base);
      for (let i = tail.length - 1; i > 0; i--) { const j = r.int(i + 1); [tail[i], tail[j]] = [tail[j], tail[i]]; }
      const db = openDb(':memory:');
      const have = ops.slice(0, base);
      rebuildAll(db, have);
      for (const op of tail) {
        const before = opWork(op) != null ? { ...shownAt(db), links: linksOf(db) } : null;
        have.push(op);
        catchUp({ db, oplog: { readAll: () => have }, hlc: { observe() {} } });
        if (before) seen.lower += noVanish(before, db, op, `${where}到達順序裡套用 `);
        if (c < FULL) invariants(dumpDb(db), `${where}套用 ${op.id} 之後：`);
      }
      const got = dumpDb(db);
      db.close();
      if (J(got) !== J(want)) {
        assert.deepEqual(got, want, `${where}到達順序 ${tail.map((o) => o.id).join('、')} 跟整份重播不同\n${ops.map((o) => J(o)).join('\n')}`);
      }
      invariants(want, where);
      if (c < FULL) assertThreeWay(ops, { late: tail.filter(() => r.int(3) === 0).map((o) => o.id) });
      seen.dc += want.conflicts.filter((x) => x.kind === 'double_correct').length;
      seen.cd += want.conflicts.filter((x) => x.kind === 'canon_downgrade').length;
      seen.dcResolved += want.conflicts.filter((x) => x.kind === 'double_correct' && x.status === 'resolved' && x.resolution === 'take_second').length;
      seen.cdResolved += want.conflicts.filter((x) => x.kind === 'canon_downgrade' && x.status === 'resolved' && x.resolution === 'take_second').length;
      seen.corrected += want.facts.filter((f) => f.corrected_by != null).length;
      seen.scoped += want.fact_events.filter((e) => e.kind === 'correct' && e.status === 'active' && e.work != null).length;
      seen.held += want.facts.filter((f) => f.status === 'held').length;
      seen.ignored += want.fact_events.filter((e) => e.kind === 'correct' && e.status === 'ignored').length;
      // 第二輪：corrected_target、更正的新事實沿用舊事實的終止
      seen.ct += want.conflicts.filter((x) => x.kind === 'corrected_target').length;
      seen.ctResolved += want.conflicts.filter((x) => x.kind === 'corrected_target' && x.status === 'resolved' && x.resolution === 'take_second').length;
      const heirs = new Set(want.fact_events.filter((e) => e.kind === 'correct' && e.status === 'active' && e.by_fact != null).map((e) => e.by_fact));
      seen.inherited += want.facts.filter((f) => heirs.has(f.id) && f.valid_to != null && f.own_valid_to == null).length;
    }
  } finally { console.warn = quiet; }
  if (process.env.PROP_SHOW) console.error(J(seen));
  enough(seen.dc >= 20 && seen.cd >= 20 && seen.dcResolved >= 3 && seen.cdResolved >= 3 && seen.corrected >= 50 && seen.scoped >= 20
    && seen.held >= 30 && seen.ignored >= 3 && seen.ct >= 10 && seen.ctResolved >= 2 && seen.inherited >= 10 && seen.nested >= 10 && seen.chained >= 10 && seen.ownTimeline >= 5 && seen.lower >= 1000 && seen.remSup >= 30 && seen.remSupMulti >= 5, `涵蓋量不足：${J(seen)}`);
});

// 拿來竄改的更正：生效、有新事實、不分作品、不是作者明示接受的較低等級
const pickable = (d, e) => e.kind === 'correct' && e.status === 'active' && e.by_fact != null && e.work == null && !accepted(d).has(e.id);
test('性質測試（Task 8）的檢查器抓得到錯：生效的更正等級低於舊事實、corrected_by 指錯', (t) => {
  t.mock.method(console, 'warn', () => {});
  const r = rng(SEED);
  let d;
  for (let i = 0; i < 80; i++) {
    const { ops } = gen(r);
    const mem = openDb(':memory:');
    rebuildAll(mem, ops);
    d = dumpDb(mem);
    mem.close();
    if (d.fact_events.some((e) => pickable(d, e))) break;
  }
  invariants(d, '');
  const e = d.fact_events.find((x) => pickable(d, x));
  let x = JSON.parse(J(d));
  x.facts.find((f) => f.id === e.fact_id).canon = 'source';
  x.facts.find((f) => f.id === e.by_fact).canon = 'proposed';
  assert.throws(() => invariants(x, ''), /低於舊事實/);
  x = JSON.parse(J(d));
  x.facts.find((f) => f.id === e.fact_id).corrected_by = null;
  assert.throws(() => invariants(x, ''), /主線快取/);
});
