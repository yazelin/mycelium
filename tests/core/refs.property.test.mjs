// 引用種類的性質測試：固定種子的亂數產生三台裝置各自寫、隨機同步的操作序列，主角是版本 2 的 remember。
// 產生器會產：幾台各自用同一個 id 建立內容不同（或相同）的單位，再各自對「自己看到的那個」寫事實（主體、客體）；
//   客體是時間點、或 validFrom／validTo 引用時間點，而另一台並行移除、移動、移除後重新插入那個點；
//   客體是事實，而幾台各自用同一個事實 id 寫了不同內容；跨空間的引用、從來不存在的對象（故意的無效輸入）；偶爾不帶身分。
// 斷言（規格判定全部由測試自己算，不讀實作的衍生欄位 created_op、unit_alias、time_points；只在最後另外核對 created_op）：
//   1. 每筆版本 2 的 remember 套用當下的結局恰好是下面其中一種。「資料列沒變」不算交代。
//        生效：事實是這一筆寫出來的（套用前沒有這個 id、套用後有），內容跟操作寫的一樣，而且每個引用的身分都核對過：
//          - 單位：操作帶的建立身分所指的那筆建立，跟目前生效的那筆建立是同一個身分（測試自己從操作內容算），
//            而且寫的人看過同一個身分的建立；單位在同一個空間。
//          - 時間點：這個點在清單裡，而且它目前這次擺放（最後一筆讓它換位置、消失或出現的操作）是寫的人看過的。
//          - 事實：被引用的那條在同一個空間，操作帶的身分就是寫出它的那筆操作，而且寫的人看過那筆。
//          - validFrom、validTo：都在清單裡，開始不晚於結束。
//        擱置：conflicts 有這一筆，沒有寫出事實。
//        明確拒絕（略過並警告）：只能是產生器故意產的無效輸入（清單由產生器記，不看實作的回應）；反過來，無效輸入一定被拒絕。
//   2. 作者對被擱置的 remember 選了改採後到者而生效：內容一樣要對、單位與事實的身分一樣要核對（作者的選擇不能讓事實掛到別人的單位上）；
//      只有「時間點被重新擺放過」可以由作者放行。
//   3. 每套用一筆之後：事實引用的單位、實體、事實都在同一個空間；引用的時間點（客體、validFrom、validTo）都在清單裡；
//      開始不晚於結束。（被引用的時間點不能被移除、移動不能讓區間倒置。）
//   4. 到達順序：隨機挑一部分操作晚到，換序套用、重開、整份重建三者相同（assertThreeWay，含 facts 的新欄位）。
// 內容全是虛構的甲乙丙丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll, replayOp } from '../../core/store.mjs';
import { compareOps } from '../../core/apply.mjs';
import { assertThreeWay } from './helpers/threeway.mjs';

// 預設固定一組種子；要多跑幾組就設環境變數 PROP_SEED（整數）
const SEED = Number.parseInt(process.env.PROP_SEED ?? '20261208', 10);
// 涵蓋量的門檻是照預設種子調的，只在預設種子檢查；另外指定種子時只驗正確性
const enough = (ok, msg) => { if (process.env.PROP_SEED == null) assert.ok(ok, msg); };
const FULL = 40; // 跑三向比對的組數
const SPEC_ONLY = 260; // 另外只跑逐筆斷言的組數
const DEVS = ['A', 'B', 'C'];
const BASE_POINTS = ['t0', 't1', 't2', 't3', 't4', 't5'];
const SHARED_UNITS = ['d1', 'd2']; // 幾台會各自拿來建立的單位 id
const SHARED_FACTS = ['fx', 'fy']; // 幾台會各自拿來寫入的事實 id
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

function generate(seed) {
  const r = rng(seed);
  let serial = 0;
  const mk = (type, data, k, dev, space = 's1', v = 2) => {
    const op = { id: `op-${dev}-${String(k).padStart(4, '0')}-${String(++serial).padStart(4, '0')}`, dev,
      hlc: `${String(1000 + k).padStart(13, '0')}-0000-${dev}`, type, space, data };
    if (v) op.v = v;
    return op;
  };
  const base = [mk('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: BASE_POINTS }, 1, 'A', 's1', 0),
    mk('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] }, 2, 'A', 's2', 0),
    mk('create_entity', { entityId: 'e1', type: 'person', name: '甲' }, 3, 'A', 's1', 0),
    mk('create_entity', { entityId: 'e2', type: 'person', name: '乙' }, 4, 'A', 's1', 0),
    mk('create_entity', { entityId: 'x1', type: 'person', name: '丁' }, 5, 'A', 's2', 0),
    mk('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '示範作品', ord: 'i' }, 6, 'A', 's1'),
    mk('create_unit', { unitId: 'v', parent: null, kind: 'work', title: '另一部作品', ord: 'i' }, 7, 'A', 's2'),
    mk('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', audience: 'public', objectText: '城裡' }, 8, 'A', 's1', 0)];
  const W = base[5].id;
  const V = base[6].id;
  const all = base.slice();
  const dev = Object.fromEntries(DEVS.map((d) => [d, { known: new Set(base), db: openDb(':memory:'), k: 8 }]));
  for (const d of DEVS) rebuildAll(dev[d].db, base);
  const seen = new Map(); // 操作 id → 寫的那台當時看過的操作 id
  const invalid = new Set(); // 產生器故意產的無效輸入
  let n = 0;
  const steps = 14 + r.int(26);
  for (let i = 0; i < steps; i++) {
    const name = r.pick(DEVS);
    const me = dev[name];
    if (r.next() < 0.2) { // 跟另一台同步（單向或雙向）
      const other = dev[r.pick(DEVS.filter((d) => d !== name))];
      for (const o of other.known) me.known.add(o);
      if (r.next() < 0.5) for (const o of me.known) other.known.add(o);
      const quiet = console.warn; console.warn = () => {};
      try {
        for (const x of [me, other]) { rebuildAll(x.db, [...x.known]); x.k = Math.max(x.k, ...[...x.known].map((o) => Number(o.hlc.slice(0, 13)) - 1000)); }
      } finally { console.warn = quiet; }
      continue;
    }
    const q = (sql, ...p) => me.db.prepare(sql).all(...p);
    const units = q("SELECT * FROM units WHERE space = 's1'");
    const facts = q("SELECT * FROM facts WHERE space = 's1'");
    const points = JSON.parse(q("SELECT chapters_json FROM spaces WHERE id = 's1'")[0].chapters_json);
    const nodeOf = (id) => q("SELECT node FROM time_points WHERE space = 's1' AND id = ? AND vacated = 0", id)[0]?.node;
    const k = ++me.k;
    const fid = () => `f${++n}`;
    const rem = (data, space = 's1') => mk('remember', { subjectId: 'e1', predicate: '相關', audience: 'public', author: name, ...data }, k, name, space);
    const roll = r.next();
    let op;
    const freeUnits = SHARED_UNITS.filter((id) => !q('SELECT 1 AS x FROM units WHERE id = ?', id).length);
    const freeFacts = SHARED_FACTS.filter((id) => !q('SELECT 1 AS x FROM facts WHERE id = ?', id).length);
    const movedFacts = q("SELECT id, space FROM conflicts WHERE status = 'pending' AND kind IN ('fact_time_moved', 'fact_time_inverted') ORDER BY id");
    if (movedFacts.length && r.next() < 0.4) {
      // 這台看得到被擱置的事實（時間點被重新擺放過）：作者選改採後到者
      const c = r.pick(movedFacts);
      op = mk('resolve_conflict', { conflictId: c.id, choice: 'take_second' }, k, name, c.space);
    } else if (freeUnits.length && roll < 0.14) {
      // 共用 id 的單位：這台還沒看過別人建的，自己建一個。內容一半固定（各台相同）、一半各寫各的；偶爾建在另一個空間
      const id = r.pick(freeUnits);
      const far = r.next() < 0.15;
      op = mk('create_unit', { unitId: id, parent: far ? 'v' : 'w', parentGen: far ? V : W, kind: '章',
        title: r.next() < 0.5 ? `共用${id}` : `${name}的${id}`, ord: 'k' }, k, name, far ? 's2' : 's1');
    } else if (freeFacts.length && roll < 0.22) {
      // 共用 id 的事實：各台各寫各的內容
      op = rem({ factId: r.pick(freeFacts), object: { kind: 'text', text: r.next() < 0.3 ? '相同的內容' : `${name}寫的` } });
    } else if (roll < 0.34) {
      // 時間點：移除、移動、插入新的點、把被移除的點加回來
      const lost = BASE_POINTS.filter((p) => !points.includes(p));
      const t = r.next();
      if (lost.length && t < 0.25) op = mk('insert_time_point', { id: r.pick(lost), label: '加回來的', after: points.length ? r.pick([null, ...points]) : null }, k, name);
      else if (t < 0.35) op = mk('insert_time_point', { id: `n${k}${name}`, label: `n${k}${name}`, after: points.length ? r.pick([null, ...points]) : null }, k, name);
      else if (points.length >= 2 && t < 0.55) { const id = r.pick(points); op = mk('remove_time_point', { id, fromNode: nodeOf(id) }, k, name); }
      else if (points.length >= 2) { const id = r.pick(points); op = mk('move_time_point', { id, after: r.pick([null, ...points.filter((x) => x !== id)]), fromNode: nodeOf(id) }, k, name); }
      else { me.k--; continue; }
    } else if (roll < 0.46) {
      const pending = q("SELECT id, space FROM conflicts WHERE status = 'pending' ORDER BY id");
      if (!pending.length) { me.k--; continue; }
      const c = r.pick(pending);
      op = mk('resolve_conflict', { conflictId: c.id, choice: r.pick(['take_second', 'take_second', 'keep_first']) }, k, name, c.space);
    } else if (roll < 0.53) {
      // 故意的無效輸入：別的空間的實體、從來不存在的對象、別的空間的單位（帶著對的建立身分）、不能當主體的種類
      const bad = r.pick([
        { object: { kind: 'entity', id: 'x1' } }, { object: { kind: 'entity', id: '沒有這個人' } }, { subjectId: 'x1', object: { kind: 'text', text: '丁' } },
        { object: { kind: 'unit', id: 'v' }, objectGen: V }, { subjectKind: 'unit', subjectId: 'v', subjectGen: V, object: { kind: 'text', text: '丁' } },
        { object: { kind: 'unit', id: '沒有這個單位' }, objectGen: W }, { object: { kind: 'fact', id: '沒有這條' }, objectGen: W },
        { subjectKind: 'time_point', subjectId: 't0', object: { kind: 'text', text: '丁' } }, { object: { kind: 'text' } }]);
      op = rem({ factId: fid(), ...bad });
      invalid.add(op.id);
    } else if (roll < 0.61 && facts.length) {
      // 版本 1 的 remember（較早版本的程式寫的）：用舊欄位引用、或取代這台看到的事實，不帶任何身分。
      // 目標多挑共用 id 與後來才寫的事實（合併後它的寫入可能被擱置、被決定不採用）
      const sharedF = facts.filter((f) => SHARED_FACTS.includes(f.id));
      const f = sharedF.length && r.next() < 0.5 ? r.pick(sharedF) : facts[facts.length - 1 - r.int(Math.min(3, facts.length))];
      const data = { factId: fid(), subjectId: 'e1', predicate: '知道', audience: 'public', author: name };
      if (r.next() < 0.7) data.objectFact = f.id; else { data.objectText = `取代${k}`; data.supersedes = [f.id]; }
      op = mk('remember', data, k, name, 's1', 0);
    } else {
      // 版本 2 的 remember：主體、客體、時間各自隨機
      const data = { factId: fid() };
      const shared = units.filter((u) => SHARED_UNITS.includes(u.id));
      const anyUnit = () => (shared.length && r.next() < 0.75 ? r.pick(shared) : r.pick(units));
      if (r.next() < 0.35) { const u = anyUnit(); Object.assign(data, { subjectKind: 'unit', subjectId: u.id, subjectGen: u.created_op }); }
      const form = r.next();
      if (form < 0.25) { const u = anyUnit(); data.object = { kind: 'unit', id: u.id }; data.objectGen = u.created_op; }
      else if (form < 0.5 && points.length) { const p = r.pick(points); data.object = { kind: 'time_point', id: p }; data.objectGen = nodeOf(p); }
      else if (form < 0.72) {
        const sharedF = facts.filter((f) => SHARED_FACTS.includes(f.id));
        const f = sharedF.length && r.next() < 0.6 ? r.pick(sharedF) : r.pick(facts);
        data.object = { kind: 'fact', id: f.id }; data.objectGen = f.created_op;
      } else if (form < 0.82) data.object = { kind: 'entity', id: r.pick(['e1', 'e2']) };
      else data.object = { kind: 'text', text: `文字${k}` };
      if (r.next() < 0.3 && points.length) {
        const a = r.int(points.length);
        if (r.next() < 0.8) data.validFrom = points[a];
        if (r.next() < 0.8) data.validTo = points[a + r.int(points.length - a)];
      }
      // 其他欄位也隨機，生效時逐欄核對
      if (r.next() < 0.5) data.predicate = r.pick(['住在', '知道', '揭露']);
      if (r.next() < 0.2) data.audience = 'person:e1';
      if (r.next() < 0.3) data.confidence = r.pick([0.25, 0.5]);
      if (r.next() < 0.2) data.sourceEpisode = `紀錄${k}`;
      // 取代舊事實（舊語意：把舊事實的 valid_to 設成這筆的 validFrom）。目標多挑共用 id 的事實（別台可能寫了同 id 的另一條）；
      // validFrom 隨機挑，可能早於舊事實的開始（會讓舊事實倒置）。帶上這台看到的建立身分。
      if (r.next() < 0.3) {
        const sharedF = facts.filter((f) => SHARED_FACTS.includes(f.id));
        const picks = [sharedF.length && r.next() < 0.6 ? r.pick(sharedF) : r.pick(facts)];
        if (r.next() < 0.2) { const more = r.pick(facts); if (more.id !== picks[0].id) picks.push(more); }
        data.supersedes = picks.map((f) => f.id);
        data.supersedesGen = picks.map((f) => f.created_op);
        if (points.length && r.next() < 0.9) { data.validFrom = r.pick(points); delete data.validTo; }
        if (r.next() < 0.05) delete data.supersedesGen;
      }
      if (r.next() < 0.05) { delete data.subjectGen; delete data.objectGen; } // 偶爾不帶身分
      op = rem(data);
    }
    seen.set(op.id, new Set([...me.known].map((o) => o.id)));
    all.push(op);
    me.known.add(op);
    const quiet = console.warn; console.warn = () => {};
    try { replayOp(me.db, op); } finally { console.warn = quiet; }
  }
  for (const d of DEVS) dev[d].db.close();
  return { ops: all, seen, invalid, r };
}

const newStats = () => ({ remembers: 0, applied: 0, held: 0, rejected: 0, unitRefs: 0, unitHeld: 0, pointRefs: 0, pointHeld: 0, pointAfterEvent: 0,
  factRefs: 0, factHeld: 0, clash: 0, supersedes: 0, supersedeEffects: 0, supersedeHeld: 0, v1Refs: 0, v1Held: 0, declinedOps: 0, declinedWouldApply: 0, timeChecks: 0, timeHeld: 0, viaResolve: 0, noGenHeld: 0, byKind: {} });

function stepCheck({ ops, seen, invalid }) {
  const db = openDb(':memory:');
  const stats = newStats();
  const byId = new Map(ops.map((o) => [o.id, o]));
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const listOf = (space) => { const sp = one('SELECT chapters_json FROM spaces WHERE id = ?', space); return sp ? JSON.parse(sp.chapters_json) : []; };
  // 測試自己記的帳（不讀 created_op 等衍生欄位）：
  const unitMaker = new Map(); // 單位 id → 第一次把它建出來的那筆 create_unit
  const factMaker = new Map(); // 事實 id → 把它寫出來的那筆 remember
  const events = new Map(); // 時間點 id → [{ needs: [要看過的操作 id], insert?: 插入的內容 }]，依發生順序
  const event = (point, e) => { if (!events.has(point)) events.set(point, []); events.get(point).push(e); };
  // 單位的建立身分：只看操作內容（空間、id、kind、title、上層與上層帶的建立身分）。這個產生器的單位都直接建在基底的作品底下。
  const identU = (o) => J([o.space, o.data.unitId, o.data.kind, o.data.title, o.data.parent, o.data.parentGen]);
  const insertSig = (o) => J([o.data.id, o.data.label ?? o.data.id, o.data.after ?? null]);

  const checkUnit = (op, id, gen, what, saw) => {
    stats.unitRefs++;
    const eff = unitMaker.get(id);
    assert.ok(eff && eff.space === op.space, `${op.id}：${what}（單位 ${id}）不在這個空間，事實卻生效了`);
    const g = typeof gen === 'string' ? byId.get(gen) : undefined;
    assert.ok(g && g.type === 'create_unit' && g.data.unitId === id, `${op.id} 生效了，但${what}沒帶單位 ${id} 的建立身分，或帶的不是建立它的操作`);
    assert.equal(identU(g), identU(eff), `${op.id} 生效了，但${what}指的那筆建立（${g.id}）跟單位 ${id} 目前生效的建立（${eff.id}）不是同一個身分`);
    if (saw) {
      assert.ok([...saw].some((x) => { const o = byId.get(x); return o.type === 'create_unit' && o.data.unitId === id && identU(o) === identU(eff); }),
        `${op.id} 生效了，但寫它的裝置看到的單位 ${id} 不是目前生效的那一個`);
    }
  };
  const checkFactRef = (op, id, gen, saw) => {
    stats.factRefs++;
    const eff = factMaker.get(id);
    assert.ok(eff && eff.space === op.space, `${op.id}：客體（事實 ${id}）不在這個空間，事實卻生效了`);
    assert.equal(gen, eff.id, `${op.id} 生效了，但它帶的身分不是寫出事實 ${id} 的那筆操作（${eff.id}）`);
    if (saw) assert.ok(saw.has(eff.id) || !seen.has(eff.id), `${op.id} 生效了，但寫它的裝置沒看過寫出事實 ${id} 的那筆操作`);
  };
  const checkPoint = (op, id, saw, before) => {
    stats.pointRefs++;
    assert.ok(before.includes(id), `${op.id} 生效了，但它引用的時間點 ${id} 不在清單裡`);
    if (!saw) return; // 作者選了改採後到者：重新擺放過可以放行
    const mine = events.get(id) ?? [];
    if (!mine.length) return;
    stats.pointAfterEvent++;
    const last = mine.at(-1);
    const known = last.needs.every((x) => saw.has(x))
      || (last.insert && [...saw].some((x) => { const o = byId.get(x); return o.type === 'insert_time_point' && insertSig(o) === last.insert; }));
    assert.ok(known, `${op.id} 生效了，但寫它的裝置沒看過時間點 ${id} 目前這次擺放（${last.needs.join('、')}）`);
  };
  // 這筆 remember 寫出了事實：內容與每個引用的身分。saw 為 null 表示是作者選了改採後到者才生效的。
  const checkApplied = (op, saw, before, olds) => {
    const d = op.data;
    const row = one('SELECT * FROM facts WHERE id = ?', d.factId);
    assert.deepEqual([row.predicate, row.audience, row.author, row.confidence, row.source_episode, row.superseded_by],
      [d.predicate, d.audience, d.author ?? null, d.confidence ?? 1, d.sourceEpisode ?? null, null], `${op.id} 生效了，謂語、可見範圍、作者、信心或來源紀錄卻不是它寫的`);
    // 取代：被取代的那條要是寫的人看過的那一條（建立身分對得上），效果照舊語意（還沒失效的才改）
    (d.supersedes ?? []).forEach((oldId, i) => {
      stats.supersedes++;
      const eff = factMaker.get(oldId);
      assert.ok(eff && eff.space === op.space, `${op.id}：要取代的事實 ${oldId} 不在這個空間，這筆卻生效了`);
      assert.equal(d.supersedesGen?.[i], eff.id, `${op.id} 生效了，但它要取代的 ${oldId} 帶的身分不是寫出那條事實的操作（${eff.id}）：取代到別人的事實上`);
      if (saw) assert.ok(saw.has(eff.id) || !seen.has(eff.id), `${op.id} 生效了，但寫它的裝置沒看過寫出事實 ${oldId} 的那筆操作`);
      const was = olds.get(oldId);
      const now = one('SELECT valid_to, superseded_by FROM facts WHERE id = ?', oldId);
      if (was.valid_to == null || was.valid_to === '') {
        stats.supersedeEffects++;
        assert.deepEqual([now.valid_to, now.superseded_by], [d.validFrom ?? null, d.factId], `${op.id} 生效了，被取代的 ${oldId} 卻沒有照它寫的結束`);
      } else {
        assert.deepEqual([now.valid_to, now.superseded_by], [was.valid_to, was.superseded_by], `${op.id}：已經失效的 ${oldId} 不該再被改`);
      }
    });
    const o = d.object;
    assert.deepEqual([row.space, row.subject_kind, row.subject_id, row.object_kind, row.object_ref, row.object_text, row.valid_from, row.valid_to, row.hlc],
      [op.space, d.subjectKind ?? 'entity', d.subjectId, o.kind, o.kind === 'text' ? null : o.id, o.kind === 'text' ? o.text : null,
        d.validFrom ?? null, d.validTo ?? null, op.hlc], `${op.id} 生效了，資料列卻不是它寫的內容`);
    assert.deepEqual([row.object_entity, row.object_fact], [o.kind === 'entity' ? o.id : null, o.kind === 'fact' ? o.id : null], `${op.id}：舊欄位沒有照種類回填`);
    assert.equal(row.created_op, op.id, `${op.id} 寫出的事實，created_op 不是它`);
    if ((d.subjectKind ?? 'entity') === 'unit') checkUnit(op, d.subjectId, d.subjectGen, '主體', saw);
    else assert.ok(one('SELECT 1 AS x FROM entities WHERE id = ? AND space = ?', d.subjectId, op.space), `${op.id}：主體實體不在這個空間`);
    if (o.kind === 'unit') checkUnit(op, o.id, d.objectGen, '客體', saw);
    if (o.kind === 'fact') checkFactRef(op, o.id, d.objectGen, saw);
    if (o.kind === 'time_point') checkPoint(op, o.id, saw, before);
    if (o.kind === 'entity') assert.ok(one('SELECT 1 AS x FROM entities WHERE id = ? AND space = ?', o.id, op.space), `${op.id}：客體實體不在這個空間`);
    for (const t of [d.validFrom, d.validTo]) if (t != null) assert.ok(before.includes(t), `${op.id} 生效了，但它的時間 ${t} 不在清單裡`);
    if (d.validFrom != null && d.validTo != null) {
      stats.timeChecks++;
      assert.ok(before.indexOf(d.validFrom) <= before.indexOf(d.validTo), `${op.id} 生效了，但開始晚於結束`);
    }
    factMaker.set(d.factId, op);
  };
  // 每套用一筆之後都要成立
  const invariants = (where) => {
    for (const f of db.prepare('SELECT * FROM facts').all()) {
      const list = listOf(f.space);
      const inSpace = (table, id) => !!one(`SELECT 1 AS x FROM ${table} WHERE id = ? AND space = ?`, id, f.space);
      if (f.subject_kind === 'unit') assert.ok(inSpace('units', f.subject_id), `${where}：事實 ${f.id} 的主體單位不在同一個空間`);
      else assert.ok(inSpace('entities', f.subject_id), `${where}：事實 ${f.id} 的主體實體不在同一個空間`);
      if (f.object_kind === 'unit') assert.ok(inSpace('units', f.object_ref), `${where}：事實 ${f.id} 的客體單位不在同一個空間`);
      if (f.object_kind === 'entity') assert.ok(inSpace('entities', f.object_ref), `${where}：事實 ${f.id} 的客體實體不在同一個空間`);
      if (f.object_kind === 'fact') assert.ok(inSpace('facts', f.object_ref), `${where}：事實 ${f.id} 的客體事實 ${f.object_ref} 不存在或不在同一個空間（懸空）`);
      if (f.object_fact != null) assert.ok(inSpace('facts', f.object_fact), `${where}：事實 ${f.id} 的 object_fact ${f.object_fact} 不存在（懸空）`);
      if (f.superseded_by != null) assert.ok(inSpace('facts', f.superseded_by), `${where}：事實 ${f.id} 的 superseded_by ${f.superseded_by} 不存在（懸空）`);
      if (f.object_kind === 'time_point') assert.ok(list.includes(f.object_ref), `${where}：事實 ${f.id} 引用的時間點 ${f.object_ref} 不在清單裡`);
      for (const t of [f.valid_from, f.valid_to]) if (t != null) assert.ok(list.includes(t), `${where}：事實 ${f.id} 的時間 ${t} 不在清單裡`);
      if (f.valid_from != null && f.valid_to != null) assert.ok(list.indexOf(f.valid_from) <= list.indexOf(f.valid_to), `${where}：事實 ${f.id} 的開始晚於結束`);
      assert.equal(factMaker.get(f.id)?.id, f.created_op, `${where}：事實 ${f.id} 的 created_op 不是測試記下寫出它的那筆操作`);
    }
  };

  // 被決定不採用的操作：測試自己從操作紀錄算（有一筆保留先到者指著它、同一個空間、排在它之後）
  const declined = new Set();
  for (const r of ops) {
    if (r.type !== 'resolve_conflict' || r.data.choice !== 'keep_first') continue;
    const x = byId.get(r.data.conflictId);
    if (x && !['create_space', 'resolve_conflict'].includes(x.type) && x.space === r.space && compareOps(x, r) < 0) declined.add(x.id);
  }
  let warned = [];
  const quiet = console.warn; console.warn = (m) => { warned.push(String(m)); };
  try {
    for (const op of ops.slice().sort(compareOps)) {
      warned = [];
      const d = op.data;
      const before = listOf('s1');
      const isRem = op.type === 'remember';
      const existed = isRem ? !!one('SELECT 1 AS x FROM facts WHERE id = ?', d.factId) : false;
      const unitExisted = op.type === 'create_unit' ? !!one('SELECT 1 AS x FROM units WHERE id = ?', d.unitId) : false;
      const pendingBefore = op.type === 'resolve_conflict' ? one("SELECT held_json FROM conflicts WHERE id = ? AND status = 'pending'", d.conflictId) : undefined;
      const held = pendingBefore ? JSON.parse(pendingBefore.held_json) : null;
      const heldFactExisted = held?.type === 'remember' ? !!one('SELECT 1 AS x FROM facts WHERE id = ?', held.data.factId) : false;
      // 套用前的事實（被取代的那幾條改之前的樣子；被擱置或被拒絕的操作不得改到任何事實）
      const factsBefore = new Map(db.prepare('SELECT id, valid_to, superseded_by FROM facts').all().map((f) => [f.id, f]));
      const factsDump = isRem ? J(db.prepare('SELECT * FROM facts ORDER BY id').all()) : null;
      const heldUnitExisted = held?.type === 'create_unit' ? !!one('SELECT 1 AS x FROM units WHERE id = ?', held.data.unitId) : false;
      replayOp(db, op, { declined });
      const after = listOf('s1');
      const conflict = one('SELECT kind, status FROM conflicts WHERE id = ?', op.id);
      const rejected = warned.some((m) => m.includes(`略過無法套用的操作 ${op.id}（`));
      // 測試自己的帳：單位與時間點
      if (op.type === 'create_unit' && !unitExisted && one('SELECT 1 AS x FROM units WHERE id = ?', d.unitId)) unitMaker.set(d.unitId, op);
      if (held?.type === 'create_unit' && !heldUnitExisted && one('SELECT 1 AS x FROM units WHERE id = ?', held.data.unitId)) unitMaker.set(held.data.unitId, byId.get(held.id));
      if (op.space === 's1' && ['move_time_point', 'remove_time_point', 'insert_time_point'].includes(op.type) && !conflict && !rejected) {
        const was = before.includes(d.id);
        const is = after.includes(d.id);
        if (op.type === 'move_time_point' || was !== is) event(d.id, { needs: [op.id], insert: op.type === 'insert_time_point' ? insertSig(op) : undefined });
      }
      if (held && ['move_time_point', 'remove_time_point', 'insert_time_point'].includes(held.type) && held.space === 's1'
        && one("SELECT 1 AS x FROM conflicts WHERE id = ? AND status = 'resolved' AND resolution != 'keep_first'", held.id)) {
        // 作者選了改採後到者：點照被擱置那筆寫的擺。看過被擱置的那筆（包括寫它的那台自己）就算看過這次擺放，
        // 不必看過解決操作（跟時間點性質測試的規格一致；實作比的是節點，被擱置那筆重試生效時節點就是它自己的）
        event(held.data.id, { needs: [held.id] });
      }
      if (isRem && op.v !== 2 && !existed && one('SELECT 1 AS x FROM facts WHERE id = ?', d.factId)) factMaker.set(d.factId, op);
      // 作者選了改採後到者，被擱置的 remember 生效
      if (held?.type === 'remember' && !heldFactExisted && one('SELECT 1 AS x FROM facts WHERE id = ?', held.data.factId)) {
        assert.ok(!declined.has(held.id), `${held.id} 被決定不採用，卻因為較早的改採後到者而生效`);
        if (held.v === 2) { stats.viaResolve++; checkApplied(byId.get(held.id), null, before, factsBefore); }
        else factMaker.set(held.data.factId, byId.get(held.id));
      }
      // 被決定不採用的操作：不得生效，而且留著衝突紀錄
      if (declined.has(op.id) && !rejected) {
        stats.declinedOps++;
        assert.ok(conflict, `${op.id} 被決定不採用，卻沒有衝突紀錄`);
        if (conflict.kind === 'declined') stats.declinedWouldApply++;
        if (isRem) assert.equal(one('SELECT 1 AS x FROM facts WHERE created_op = ?', op.id), undefined, `${op.id} 被決定不採用，卻寫出了事實`);
        if (isRem) assert.equal(J(db.prepare('SELECT * FROM facts ORDER BY id').all()), factsDump, `${op.id} 被決定不採用，卻改了事實`);
      }
      // 版本 1 的引用（不帶身分）：結局只能是生效或擱置；生效的話它指的事實要在（下面 invariants 逐列查，不得懸空）
      if (isRem && op.v !== 2 && seen.has(op.id) && (d.objectFact || d.supersedes)) {
        stats.v1Refs++;
        if (conflict) {
          stats.v1Held++;
          assert.equal(J(db.prepare('SELECT * FROM facts ORDER BY id').all()), factsDump, `${op.id}（版本 1）被擱置卻改了事實`);
        } else assert.ok(!existed && one('SELECT 1 AS x FROM facts WHERE created_op = ?', op.id), `${op.id}（版本 1 的引用）沒生效也沒擱置`);
      }
      if (isRem && op.v === 2 && seen.has(op.id)) {
        stats.remembers++;
        const mine = !existed && !!one('SELECT 1 AS x FROM facts WHERE id = ?', d.factId);
        assert.equal((mine ? 1 : 0) + (conflict ? 1 : 0) + (rejected ? 1 : 0), 1,
          `${op.id}（${J(d)}）的結局要恰好是生效、擱置、明確拒絕其中一種：生效 ${mine}、擱置 ${J(conflict ?? null)}、拒絕 ${rejected}`);
        assert.equal(rejected, invalid.has(op.id), `${op.id}（${J(d)}）${rejected ? '被當成無效輸入略過，但它不是產生器故意產的無效輸入' : '是故意的無效輸入，卻沒有被拒絕'}`);
        if (mine) {
          stats.applied++;
          checkApplied(op, seen.get(op.id), before, factsBefore);
        } else if (conflict) {
          stats.held++;
          stats.byKind[conflict.kind] = (stats.byKind[conflict.kind] ?? 0) + 1;
          const o = d.object ?? {};
          if (conflict.kind === 'fact_clash') stats.clash++;
          if (conflict.kind === 'fact_ref_held' && ((d.subjectKind === 'unit') || o.kind === 'unit')) stats.unitHeld++;
          if (conflict.kind === 'fact_ref_held' && o.kind === 'fact') stats.factHeld++;
          if (conflict.kind === 'fact_time_moved' || (conflict.kind === 'fact_time_missing' && o.kind === 'time_point')) stats.pointHeld++;
          if (conflict.kind === 'fact_time_missing' || conflict.kind === 'fact_time_inverted') stats.timeHeld++;
          if ((d.subjectKind === 'unit' && d.subjectGen === undefined) || (['unit', 'fact', 'time_point'].includes(o.kind) && d.objectGen === undefined)) stats.noGenHeld++;
          if (d.supersedes) stats.supersedeHeld++;
          assert.equal(J(db.prepare('SELECT * FROM facts ORDER BY id').all()), factsDump, `${op.id} 被擱置卻改了事實（寫出新的，或取代了舊的）`);
        } else {
          stats.rejected++;
          assert.equal(J(db.prepare('SELECT * FROM facts ORDER BY id').all()), factsDump, `${op.id} 被拒絕卻改了事實`);
        }
      }
      invariants(op.id);
    }
  } finally { console.warn = quiet; db.close(); }
  return stats;
}

test(`引用種類性質測試：${FULL} 組到達順序＋${FULL + SPEC_ONLY} 組逐筆結局與規格斷言（種子 ${SEED}）`, (t) => {
  t.mock.method(console, 'warn', () => {});
  const total = newStats();
  for (let i = 0; i < FULL + SPEC_ONLY; i++) {
    const g = generate(SEED + i);
    let stats;
    try {
      stats = stepCheck(g);
      if (i < FULL) {
        const late = g.ops.slice(8).filter(() => g.r.next() < 0.3).map((o) => o.id);
        assertThreeWay(g.ops, { late });
      }
    } catch (e) {
      e.message = `種子 ${SEED + i}：${e.message}\n操作：\n${g.ops.slice().sort(compareOps).map((o) => J(o)).join('\n')}`;
      throw e;
    }
    for (const k of Object.keys(total)) {
      if (k === 'byKind') for (const [kind, c] of Object.entries(stats.byKind)) total.byKind[kind] = (total.byKind[kind] ?? 0) + c;
      else total[k] += stats[k];
    }
  }
  if (process.env.REFS_PROP_STATS) console.log(J(total));
  // 產生器要真的走到這幾條路，不然上面的斷言是空的
  enough(total.applied > 800 && total.held > 250 && total.rejected > 150, `結局有的太少：${J(total)}`);
  enough(total.unitRefs > 300 && total.unitHeld > 40, `單位引用的斷言或擱置太少：${J(total)}`);
  enough(total.pointRefs > 100 && total.pointHeld > 30 && total.pointAfterEvent > 15, `時間點引用的斷言或擱置太少：${J(total)}`);
  enough(total.factRefs > 150 && total.factHeld > 15 && total.clash > 30, `事實引用的斷言、擱置或撞 id 太少：${J(total)}`);
  enough(total.timeChecks > 60 && total.timeHeld > 15, `時間範圍的斷言或擱置太少：${J(total)}`);
  enough(total.viaResolve > 20 && total.noGenHeld > 20, `改採後到者而生效、沒帶身分而擱置的太少：${J(total)}`);
  enough(total.supersedes > 150 && total.supersedeEffects > 80 && total.supersedeHeld > 60, `取代的斷言或擱置太少：${J(total)}`);
  // 「被決定不採用、但自己已經不會被擱置」（declinedWouldApply）產生器幾乎產不出來，由 refs.test 的定向測試負責
  enough(total.v1Refs > 150 && total.v1Held > 15 && total.declinedOps > 30, `版本 1 的引用、被決定不採用的操作太少：${J(total)}`);
  for (const kind of ['fact_ref_held', 'fact_time_moved', 'fact_time_missing', 'fact_time_inverted', 'fact_clash']) {
    enough((total.byKind[kind] ?? 0) > 0, `沒有產出 ${kind}：${J(total)}`);
  }
});
