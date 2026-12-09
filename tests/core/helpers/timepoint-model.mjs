// 時間點的對照模型：照設計 5.1、5.9、計畫 Task 4 的規則表與歷次裁定另外寫一份，不讀實作的資料庫、不呼叫實作的函式。
// 性質測試拿它預測每筆操作「生效、擱置（哪一種）、還是資料有誤被略過」，以及套用後的清單、節點、標記與衝突。
//
// 這份模型是「實作一致性」測試，不是規格判定：它跟實作採用同一套保守做法（用 fromNode 認擺放、整份清單一律重擺），
// 兩邊可能有同一個誤解。「沒看過別人的擺放就不該靜默生效」這條規格，由 timepoints.property.test.mjs 的 specCheck
// 另外檢查，那邊不看 fromNode、不看節點。
//
// 跟實作刻意不同的地方：
//  - 清單順序不用堆疊走訪，改成替每個節點算出「從根到它的鍵路徑」再整批排序
//    （路徑逐段比，鍵較大的在前；一條是另一條的開頭時，短的在前）。
//  - 沒有「新節點最晚就直接接在錨點後」的捷徑，每次都重排。
//  - 引用、衝突、被蓋掉的 label 都記在模型自己的陣列與 Map 裡。
//
// 「兩台各自移動同一點，後到者擱置」怎麼判：
//  每個點記著「目前這個位置算是哪些操作擺的」（names，元素是「操作 id:清單內序號」）。
//   - 插入建立一個點：只有那筆插入。
//   - 另一台插入同一個 id、label 與 after 都相同：視為同一筆（5.1），那筆插入也算進來；
//     但只有目前的位置也是一筆插入擺的才算；移動擺的、整份清單擺的都不算。
//   - 移動（含作者選了改採後到者而重跑的插入）：只剩那筆移動。
//   - 整份清單覆寫：id 順序跟目前完全相同就什麼都不變；否則每個點都只剩這份清單。
//   - 用過增量操作之後生效的整份清單：現有的點不變，多出來的點只有這份清單。
//   - 移除後再插入是新的一個點，從頭算。
//  移動與移除操作都帶著寫入當下那個點是哪筆操作擺的（fromNode）；它不在目前的 names 裡就擱置。
const CHOICES = ['keep_first', 'take_second', 'keep_both'];
const TP = ['insert_time_point', 'update_time_point', 'move_time_point', 'remove_time_point'];

class Skip extends Error {}
const skip = (why) => { throw new Skip(why); };

export const sortOps = (ops) => ops.slice().sort((a, b) => {
  for (const k of ['hlc', 'dev', 'id']) {
    const x = String(a[k] ?? '');
    const y = String(b[k] ?? '');
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
});

// declined：作者決定不採用的操作 id（見 declined()）。
export function newState(declinedIds = new Set()) {
  return { spaces: new Map(), conflicts: new Map(), facts: new Map(), episodes: new Map(), overwrites: [], declined: declinedIds };
}

// 保留先到者是永久的決議：有一筆 keep_first 指著它、同一個空間、排在它之後的操作，一律不採用。
// 模型自己從操作紀錄算，不借用實作的函式。
export function declined(ops) {
  const byId = new Map(ops.map((o) => [o.id, o]));
  const out = new Set();
  for (const r of ops) {
    if (r.type !== 'resolve_conflict' || r.data?.choice !== 'keep_first') continue;
    const x = byId.get(r.data.conflictId);
    if (!x || x.type === 'resolve_conflict') continue; // 第四輪 I2 起 create_space 也能不採用（只撤清單）
    if ((x.space ?? null) === (r.space ?? null) && sortOps([r, x])[0] === x && x !== r) out.add(x.id);
  }
  return out;
}

const PARTS = ['spaces', 'conflicts', 'facts', 'episodes', 'overwrites'];
const snapshot = (st) => structuredClone(Object.fromEntries(PARTS.map((k) => [k, st[k]])));
const restore = (st, saved) => { for (const k of PARTS) st[k] = saved[k]; };

const keyOf = (op, idx) => [String(op.hlc ?? ''), String(op.dev ?? ''), String(op.id), idx];
// 鍵較大的排前面
function laterFirst(a, b) {
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] > b[i] ? -1 : 1;
  return 0;
}

// 清單順序：每個節點的路徑是從根到它一路上的鍵。
export function order(sp) {
  if (!sp) return [];
  const paths = new Map();
  const pathOf = (n) => {
    if (!paths.has(n.node)) paths.set(n.node, n.parent == null ? [n.key] : [...pathOf(sp.nodes.get(n.parent)), n.key]);
    return paths.get(n.node);
  };
  const all = [...sp.nodes.values()];
  all.sort((x, y) => {
    const a = pathOf(x);
    const b = pathOf(y);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = laterFirst(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  });
  return all.filter((n) => !n.vacated).map((n) => n.id);
}

const live = (sp, id) => [...sp.nodes.values()].find((n) => !n.vacated && n.id === id) ?? null;

function refs(st, space, id) {
  let n = 0;
  for (const f of st.facts.values()) if (f.space === space && (f.from === id || f.to === id)) n++;
  for (const e of st.episodes.values()) if (e.space === space && e.at === id) n++;
  return n;
}

// 引用 pid 的事實裡，有沒有開始晚於結束的
function invertedBy(st, space, ids, pid) {
  const rank = new Map(ids.map((id, i) => [id, i]));
  for (const f of st.facts.values()) {
    if (f.space !== space || (f.from !== pid && f.to !== pid)) continue;
    if (f.from == null || f.from === '' || f.to == null || f.to === '') continue;
    if (rank.has(f.from) && rank.has(f.to) && rank.get(f.from) > rank.get(f.to)) return true;
  }
  return false;
}

function hold(st, op, kind, against = null) {
  if (!st.conflicts.has(op.id)) {
    // 第五輪 I1、第六輪（Task 11）：被擱置的整份清單登記清單裡現在不存在、相鄰點任一邊變了、或先後跟現在相反的點
    const points = ['create_space', 'set_chapters'].includes(op.type) ? listHeldPoints(st, op) : [];
    st.conflicts.set(op.id, { kind, status: 'pending', against, op, space: op.space ?? null, points });
  }
  return 'held';
}
function listHeldPoints(st, op) {
  const items = op.data?.chapters;
  if (!Array.isArray(items)) return [];
  let points;
  try { ({ points } = normalize(items, op.v >= 2)); } catch { return []; }
  const sp = st.spaces.get(op.space ?? null);
  const cur = sp?.axis === 'chapter' ? order(sp) : [];
  const ids = [...new Set(points.map((p) => p.id).filter((id) => typeof id === 'string' && id !== ''))];
  // 第六輪：不存在；或前一個、後一個點任一邊跟現在不同；或跟清單裡任何一點的先後跟現在相反（直白的兩兩比較）
  return ids.filter((id, i) => {
    const j = cur.indexOf(id);
    if (j < 0) return true;
    if ((cur[j - 1] ?? null) !== (ids[i - 1] ?? null) || (cur[j + 1] ?? null) !== (ids[i + 1] ?? null)) return true;
    return ids.some((o, k) => { const m = cur.indexOf(o); return m >= 0 && k !== i && (k < i) !== (m < j); });
  });
}

function addNode(sp, op, idx, { id, label, labelHlc, parent, afterId }, via = 'list') {
  const node = `${op.id}:${idx}`;
  sp.nodes.set(node, { node, id, label, labelHlc, parent, afterId, key: keyOf(op, idx), vacated: false, names: new Set([node]), via });
  for (const r of sp.removed?.get(id) ?? []) if (!r.re) r.re = { op: op.id, hlc: op.hlc, dev: op.dev, src: op.v >= 2 ? 'v2' : 'v1' }; // 第四輪 I3：重插（第五輪 I1 記來源）
  return node;
}

// 事實 id 有一筆建立（remember）被擱置（待決定或保留先到者）：回那筆衝突 id（取最小，跟實作的 ORDER BY id 一致）或 null
const heldFact = (st, space, id) => (id == null ? null : [...st.conflicts.entries()].filter(([, c]) => c.space === space && c.op.type === 'remember'
  && c.op.data?.factId === id && (c.status === 'pending' || c.resolution === 'keep_first')).map(([k]) => k).sort()[0] ?? null);

// 第四輪 I3：移除紀錄與「沒帶世代的引用碰到重插過的點」
function recordRemoval(sp, op, id) {
  if (!sp.removed) sp.removed = new Map();
  if (!sp.removed.has(id)) sp.removed.set(id, []);
  if (!sp.removed.get(id).some((r) => r.op === op.id)) sp.removed.get(id).push({ op: op.id, re: null, src: op.v >= 2 ? 'v2' : 'v1' });
}
function reinsertHeld(st, op, retry, pointId) {
  const sp = st.spaces.get(op.space ?? null);
  if (retry || pointId == null || pointId === '' || sp?.axis !== 'chapter') return null;
  // 第五輪 I1：版本 1 的引用不理會「版本 1 移除、版本 1 加回」的紀錄
  const rs = (sp.removed?.get(pointId) ?? []).filter((r) => r.re && !(!(op.v >= 2) && r.src === 'v1' && r.re.src === 'v1')).map((r) => r.re)
    .sort((a, b) => (a.hlc !== b.hlc ? (a.hlc < b.hlc ? 1 : -1) : a.op < b.op ? 1 : -1));
  if (!rs.length) return null;
  if (String(op.dev ?? '') === rs[0].dev && String(op.hlc ?? '') > rs[0].hlc) return null;
  return hold(st, op, 'time_point_reinserted', rs[0].op);
}

// 5.9：label 較晚者勝，同 hlc 比字串；兩個不同的值相爭時，輸的那個（被蓋掉的值）記進 overwrites。
function setLabel(st, n, op, label) {
  const first = n.labelHlc == null;
  let wins;
  if (first) wins = true;
  else if (op.hlc !== n.labelHlc) wins = op.hlc > n.labelHlc;
  else wins = String(label ?? '') > String(n.label ?? '');
  if (!first && n.label !== label) {
    st.overwrites.push({ point: n.id, lost: wins ? n.label : label, kept: wins ? label : n.label, hlc: op.hlc ?? null });
  }
  if (wins) { n.label = label; n.labelHlc = op.hlc; }
}

// 清單項目：字串；版本 2 的操作另外接受 { id, label }。
function normalize(items, objects) {
  if (!Array.isArray(items)) skip('清單不是陣列');
  const points = [];
  const seen = new Set();
  let regular = true;
  for (const c of items) {
    let p;
    if (typeof c === 'string') p = { id: c, label: c, explicit: false };
    else if (objects && c !== null && typeof c === 'object' && !Array.isArray(c)) {
      if (typeof c.id !== 'string' || c.id === '') skip('id 不合法');
      if (c.label != null && typeof c.label !== 'string') skip('label 不合法');
      p = { id: c.id, label: c.label ?? c.id, explicit: c.label != null };
    } else { regular = false; continue; }
    if (p.id === '' || seen.has(p.id)) { regular = false; continue; }
    seen.add(p.id);
    points.push(p);
  }
  if (!regular && objects) skip('版本 2 的清單不規則');
  return { points, regular };
}

// 整份清單（set_chapters、帶 chapters 的 create_space）
function applyList(st, op, items) {
  const space = op.space ?? null;
  let sp = st.spaces.get(space);
  const { points, regular } = normalize(items, op.v >= 2);
  if (!sp?.inc) {
    if (sp?.axis === 'chapter') {
      const keep = new Set(points.map((p) => p.id));
      if (order(sp).some((id) => !keep.has(id) && refs(st, space, id) > 0)) return hold(st, op, 'time_list_overwrite');
      // 版本 2 的整份覆寫：換序讓事實從不倒置變成倒置就擱置（版本 1 照舊語意）。這個模型沒有敘事單位。
      if (op.v >= 2) {
        const was = new Map(order(sp).map((id, i) => [id, i]));
        const now = new Map(points.map((p, i) => [p.id, i]));
        const blank = (v) => v == null || v === '';
        for (const f of st.facts.values()) {
          if (f.space !== space || blank(f.from) || blank(f.to)) continue;
          const inv = (m) => m.has(f.from) && m.has(f.to) && m.get(f.from) > m.get(f.to);
          if (inv(now) && !inv(was)) return hold(st, op, 'time_list_overwrite');
        }
      }
    }
    if (!sp) { sp = { name: null, kind: null, axis: null, inc: false, raw: null, nodes: new Map() }; st.spaces.set(space, sp); }
    const cur = order(sp);
    if (cur.length === points.length && cur.every((id, i) => id === points[i].id)) {
      // 順序完全相同：沒有人動位置，只換 label
      for (const p of points) { const n = live(sp, p.id); n.label = p.label; n.labelHlc = op.hlc; }
    } else {
      { const keep = new Set(points.map((p) => p.id)); for (const id of cur) if (!keep.has(id)) recordRemoval(sp, op, id); } // 第五輪 I1：版本 1 也記
      sp.nodes = new Map();
      let prev = null;
      points.forEach((p, i) => {
        const node = addNode(sp, op, i, { id: p.id, label: p.label, labelHlc: op.hlc, parent: prev?.node ?? null, afterId: prev?.id ?? null });
        prev = { node, id: p.id };
      });
    }
    sp.raw = regular ? points.map((p) => p.id) : items;
    return 'applied';
  }
  if (!regular) skip('用過增量操作後清單不規則');
  const cur = order(sp);
  const pos = new Map(points.map((p, i) => [p.id, i]));
  if (cur.some((id) => !pos.has(id))) return hold(st, op, 'time_list_overwrite');
  for (let i = 1; i < cur.length; i++) if (pos.get(cur[i]) < pos.get(cur[i - 1])) return hold(st, op, 'time_list_overwrite');
  const have = new Set(cur);
  const addNew = (s) => points.forEach((p, i) => {
    if (have.has(p.id)) return;
    const prev = i > 0 ? points[i - 1].id : null;
    addNode(s, op, i, { id: p.id, label: p.label, labelHlc: op.hlc, parent: prev == null ? null : live(s, prev).node, afterId: prev });
  });
  // 版本 2：先在複本上加點，用實際的新順序檢查有沒有新的倒置（第三輪 2）
  if (op.v >= 2) {
    const copy = { ...sp, removed: new Map(), nodes: new Map([...sp.nodes].map(([k, n]) => [k, { ...n, names: new Set(n.names ?? []) }])) };
    addNew(copy);
    const was = new Map(cur.map((id, i) => [id, i]));
    const now = new Map(order(copy).map((id, i) => [id, i]));
    const blank = (v) => v == null || v === '';
    for (const f of st.facts.values()) {
      if (f.space !== space || blank(f.from) || blank(f.to)) continue;
      const inv = (m) => m.has(f.from) && m.has(f.to) && m.get(f.from) > m.get(f.to);
      if (inv(now) && !inv(was)) return hold(st, op, 'time_list_overwrite');
    }
  }
  for (const p of points) if (have.has(p.id) && p.explicit) setLabel(st, live(sp, p.id), op, p.label);
  addNew(sp);
  sp.raw = order(sp);
  return 'applied';
}

function chapterSpace(st, op) {
  const sp = st.spaces.get(op.space ?? null);
  if (!sp || sp.axis !== 'chapter') skip('不是章節軸的空間');
  return sp;
}
const pid = (d) => (typeof d?.id === 'string' && d.id !== '' ? d.id : skip('id 不合法'));
function finish(sp) { sp.raw = order(sp); sp.inc = true; return 'applied'; }

// 錨點 id 有一筆插入被擱置（還在待決定，或作者選了保留先到者）：依賴它的插入、移動跟著擱置（Task 7 前置）。
// 回那筆衝突的 id（有好幾筆時取 id 最小的，跟實作的 ORDER BY id 一致）或 null。
// 第五輪 I1：同 id 的插入沒有時，再看被擱置清單登記的點（實作的 heldWrite 先查衝突列、再查 held_points）。
const liveConflict = (c) => c.status === 'pending' || c.resolution === 'keep_first';
const anchorHeld = (st, space, id) => ([...st.conflicts.entries()].filter(([, c]) => c.space === space && c.op.type === 'insert_time_point'
  && c.op.data?.id === id && liveConflict(c)).map(([k]) => k).sort()[0]
  ?? [...st.conflicts.entries()].filter(([, c]) => c.space === space && c.points?.includes(id) && liveConflict(c)).map(([k]) => k).sort()[0]) ?? null;
// 第五輪 I2：版本 1 的時間引用，每個點先看有沒有擱置寫入，再看移除重插
function v1TimeHeld(st, op, retry, pointIds) {
  const sp = st.spaces.get(op.space ?? null);
  for (const t of pointIds) {
    if (sp?.axis === 'chapter' && !retry && t != null && t !== '') {
      const h = anchorHeld(st, op.space ?? null, t);
      if (h) return hold(st, op, 'time_point_ref_held', h);
    }
    if (reinsertHeld(st, op, retry, t)) return 'held';
  }
  return null;
}

// 把 n 移到 after 之後；回傳 'held' 或 undefined。
function relocate(st, op, sp, n, after, retry = false) {
  let parent = null;
  if (after != null) {
    const a = live(sp, after);
    if (!a) return hold(st, op, 'time_point_violation');
    const ah = retry ? null : anchorHeld(st, op.space ?? null, after); // 第七輪 I1：改採後到者＝確認用目前的點
    if (ah) return hold(st, op, 'time_point_ref_held', ah);
    parent = a.node;
  }
  const { id, label, labelHlc } = n;
  n.vacated = true; n.id = null;
  const node = addNode(sp, op, 0, { id, label, labelHlc, parent, afterId: after });
  sp.nodes.get(node).via = 'move';
  if (invertedBy(st, op.space ?? null, order(sp), id)) {
    sp.nodes.delete(node);
    n.vacated = false; n.id = id;
    return hold(st, op, 'time_point_violation');
  }
  return undefined;
}

function insert(st, op, retry) {
  const d = op.data ?? {};
  const sp = chapterSpace(st, op);
  const id = pid(d);
  const label = d.label ?? id;
  if (typeof label !== 'string') skip('label 不合法');
  const after = d.after ?? null;
  if (after === id) skip('排在自己之後');
  if (after != null) { // 錨點擱置要在「同內容視為同一筆」之前擋（第三輪 1）
    const ah = retry ? null : anchorHeld(st, op.space ?? null, after); // 第七輪 I1：改採後到者＝確認用目前的點
    if (ah) return hold(st, op, 'time_point_ref_held', ah);
  }
  const cur = live(sp, id);
  if (cur) {
    if (cur.label === label && cur.afterId === after) { // 視為同一筆
      if (cur.via === 'insert') cur.names.add(`${op.id}:0`);
      return finish(sp);
    }
    if (!retry) return hold(st, op, 'time_point_clash', cur.key[2]);
    if (cur.afterId !== after && relocate(st, op, sp, cur, after, retry) === 'held') return 'held';
    setLabel(st, live(sp, id), op, label);
    return finish(sp);
  }
  let parent = null;
  if (after != null) {
    const a = live(sp, after);
    if (!a) return hold(st, op, 'time_point_violation');
    parent = a.node;
  }
  addNode(sp, op, 0, { id, label, labelHlc: op.hlc, parent, afterId: after }, 'insert');
  return finish(sp);
}

function update(st, op, retry) {
  const d = op.data ?? {};
  const sp = chapterSpace(st, op);
  const id = pid(d);
  if (typeof d.label !== 'string') skip('label 不合法');
  const ah = retry ? null : anchorHeld(st, op.space ?? null, id); // 同 id 有被擱置的插入：連鎖擱置（第三輪 6）；第七輪 I1 改採後到者放行
  if (ah) return hold(st, op, 'time_point_ref_held', ah);
  const n = live(sp, id);
  if (!n) return hold(st, op, 'time_point_violation');
  if (reinsertHeld(st, op, retry, id)) return 'held';
  setLabel(st, n, op, d.label);
  return finish(sp);
}

function move(st, op, retry) {
  const d = op.data ?? {};
  const sp = chapterSpace(st, op);
  const id = pid(d);
  const after = d.after ?? null;
  if (after === id) skip('排在自己之後');
  const n = live(sp, id);
  if (!n) return hold(st, op, 'time_point_violation');
  // 寫的人看到的那次擺放，不算在目前這個位置的擺放裡：另一台動過它
  if (!retry && !n.names.has(d.fromNode)) return hold(st, op, 'time_point_moved', n.key[2]);
  if (relocate(st, op, sp, n, after, retry) === 'held') return 'held';
  return finish(sp);
}

function remove(st, op, retry) {
  const d = op.data ?? {};
  const sp = chapterSpace(st, op);
  const id = pid(d);
  const n = live(sp, id);
  if (!n) return finish(sp);
  // 先看擺放（跟移動同一條），再看引用
  if (!retry && !n.names.has(d.fromNode)) return hold(st, op, 'time_point_moved', n.key[2]);
  if (refs(st, op.space ?? null, id) > 0) return hold(st, op, 'time_point_violation');
  n.vacated = true; n.id = null;
  recordRemoval(sp, op, id);
  return finish(sp);
}

function createSpace(st, op, retry, declineList = false) {
  const d = op.data ?? {};
  const space = op.space ?? null;
  const before = st.spaces.get(space);
  const saved = before ? { name: before.name, kind: before.kind, axis: before.axis } : null;
  if (!retry) {
    const sp = before ?? { inc: false, raw: null, nodes: new Map() };
    Object.assign(sp, { name: d.name ?? null, kind: d.kind ?? null, axis: d.timeAxis ?? null });
    st.spaces.set(space, sp);
  }
  if (d.chapters == null || declineList) return 'applied';
  try {
    return applyList(st, op, d.chapters);
  } catch (e) {
    // 清單資料有誤：整筆操作略過，名稱也不更新
    if (!retry) { if (saved) Object.assign(before, saved); else st.spaces.delete(space); }
    throw e;
  }
}

function run(st, op, retry = false) {
  const d = op.data ?? {};
  switch (op.type) {
    case 'create_space': return createSpace(st, op, retry);
    case 'set_chapters': return applyList(st, op, d.chapters ?? []);
    case 'insert_time_point': return insert(st, op, retry);
    case 'update_time_point': return update(st, op, retry);
    case 'move_time_point': return move(st, op, retry);
    case 'remove_time_point': return remove(st, op, retry);
    case 'remember':
      if (!(op.v >= 2)) {
        for (const t of [d.objectFact, ...(d.supersedes ?? [])]) { const c = heldFact(st, op.space ?? null, t); if (c) return hold(st, op, 'fact_ref_held', c); }
      }
      if (!(op.v >= 2) && v1TimeHeld(st, op, retry, [d.validFrom, d.validTo])) return 'held';
      if (!st.facts.has(d.factId)) st.facts.set(d.factId, { space: op.space ?? null, from: d.validFrom ?? null, to: d.validTo ?? null });
      // 被取代的舊事實：還沒有失效點的，失效點設成新事實的生效點
      for (const old of d.supersedes ?? []) {
        const f = st.facts.get(old);
        if (f && (f.to == null || f.to === '')) f.to = d.validFrom ?? null;
      }
      return 'applied';
    case 'invalidate': {
      if (!(op.v >= 2)) for (const t of [d.factId, d.by]) { const c = heldFact(st, op.space ?? null, t); if (c) return hold(st, op, 'fact_ref_held', c); }
      // 舊格式的失效：事實不存在就沒事；已有失效點而且不晚於這次的，不動；否則失效點改成這次的。
      // 章節軸比先後要兩個點都在清單裡，不在就是資料有誤（整筆略過）。
      const f = st.facts.get(d.factId);
      if (!f) return 'applied';
      if (!(op.v >= 2) && v1TimeHeld(st, op, retry, [d.at])) return 'held';
      if (f.to != null && f.to !== '') {
        const sp = st.spaces.get(f.space);
        let a = f.to;
        let b = d.at;
        if (sp?.axis === 'chapter') {
          const list = Array.isArray(sp.raw) ? sp.raw : [];
          a = list.indexOf(a);
          b = list.indexOf(b);
          if (a < 0 || b < 0) skip('失效點不在清單裡');
        }
        if (!(a > b)) return 'applied';
      }
      f.to = d.at ?? null;
      f.byInvalidate = true; // 統計用
      return 'applied';
    }
    case 'log_episode':
      if (!(op.v >= 2) && !st.episodes.has(d.episodeId) && v1TimeHeld(st, op, retry, [d.at])) return 'held';
      if (!st.episodes.has(d.episodeId)) st.episodes.set(d.episodeId, { space: op.space ?? null, at: d.at ?? null });
      return 'applied';
    case 'resolve_conflict': {
      if (!CHOICES.includes(d.choice)) skip('未知的選擇');
      const c = st.conflicts.get(d.conflictId);
      if (!c || c.space !== (op.space ?? null) || c.status !== 'pending') return 'applied'; // 找不到：不生效
      let done = false;
      if (d.choice === 'keep_first') done = true;
      else if (d.choice === 'take_second') {
        // 之後被決定不採用的操作：這次改採後到者就算條件符合也不讓它生效，維持待決定
        if (st.declined?.has(d.conflictId)) {
          const saved = snapshot(st);
          if (run(st, c.op, true) !== 'held') restore(st, saved);
        } else done = run(st, c.op, true) !== 'held';
      }
      if (done) { c.status = 'resolved'; c.resolution = d.choice; }
      return 'applied';
    }
    default: return 'applied'; // 其他操作（建立實體等）跟時間點無關
  }
}

// 套用一筆操作，回傳 { result: 'applied' | 'held' | 'skipped', kind }。同一筆操作只生效一次。
export function apply(st, op) {
  st.seen ??= new Set();
  if (st.seen.has(op.id)) return { result: 'applied' };
  st.seen.add(op.id);
  try {
    let r;
    if (st.declined?.has(op.id)) {
      // 被決定不採用：自己會被擱置就照原本的種類擱置；會生效就退回，改用通用種類擱置
      const saved = snapshot(st);
      r = run(st, op);
      if (r !== 'held') {
        restore(st, saved);
        // 第四輪 I2：create_space 不採用的只有清單，名稱、種類照寫、空間照樣存在（實作 applyDeclined 的 declineList）
        if (op.type === 'create_space') createSpace(st, op, false, true);
        r = hold(st, op, 'declined');
      }
    } else r = run(st, op);
    if (r === 'held') return { result: 'held', kind: st.conflicts.get(op.id)?.kind };
    return { result: 'applied' };
  } catch (e) {
    if (e instanceof Skip) return { result: 'skipped', why: e.message };
    throw e;
  }
}

export function replay(ops) {
  const st = newState(declined(ops));
  for (const op of sortOps(ops)) apply(st, op);
  return st;
}

// 統計用：這個點目前的節點識別，以及另外還有哪些識別算是同一次擺放
export function placement(st, space, id) {
  const sp = st.spaces.get(space);
  const n = sp ? live(sp, id) : null;
  return n ? { node: n.node, names: n.names } : null;
}

export const isTimePointOp = (type) => TP.includes(type);

// 模型的狀態攤平成可以跟實作逐項比的樣子
export function view(st, space) {
  const sp = st.spaces.get(space);
  return {
    raw: sp ? sp.raw : undefined,
    inc: sp ? (sp.inc ? 1 : 0) : undefined,
    order: order(sp),
    nodes: sp ? [...sp.nodes.values()].filter((n) => !n.vacated)
      .map((n) => ({ id: n.id, node: n.node, label: n.label, after: n.afterId, via: n.via, names: [...n.names].filter((x) => x !== n.node).sort() }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)) : [],
    overwrites: st.overwrites.map((o) => JSON.stringify([o.point, o.lost, o.kept, o.hlc])).sort(),
    conflicts: [...st.conflicts.entries()].map(([id, c]) => ({ id, kind: c.kind, status: c.status, against: c.against }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
}
