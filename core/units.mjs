// 敘事單位與作品（設計 5.2）：units 是一棵樹，最上層固定是作品（kind = 'work'），底下是卷、章、幕、場（自由文字）。
// 書裡的先後：對樹做前序走訪，同層依 ord（可插入的排序鍵，見 ordkey.mjs）、再依 id。跟故事時間無關。
//
// 三種操作（都是版本 2）：
//   create_unit { unitId, parent, parentGen, kind, title, ord, timeFrom, timeTo, route, status, source, present, basedOn, basedOnGen }
//   update_unit { unitId, unitGen, field, value }：field 是 title、kind、status、source、present、time_from、time_to。
//     不接受 ord（主控 2026-12-08 裁定，偏離設計 5.2、5.9 的「order 逐欄位較晚者勝」，待作者確認）：排序鍵只在某個上層裡有意義，
//     不帶上層的 ord 更新遇到另一台並行換上層，會在新的上層裡靜默生效。調順序一律用 move_unit（它帶寫入時看到的擺放）。
//     逐欄位較晚者勝（unit_fields.hlc；還沒被改過的欄位用建立時的 hlc），平手比 JSON.stringify(value)。
//     被蓋掉的值寫進 overwrites（entity_id 欄放單位 id，field 欄是 'unit.<欄位>'）。
//   move_unit { unitId, unitGen, parent, parentGen, fromParent, fromPlaced, ord }：換上層，或在同一個上層裡調順序。
//     作品只能在最上層調順序（parent 維持空值）。
//
// 建立身分（gen）：單位的 created_op 欄，是讓它生效的那筆 create_unit 的操作 id。
//   同一個 id 可能被兩台各自建立成不同內容（後到者擱置成 unit_clash），所以只憑 id 認不出寫的人指的是哪一個。
//   凡是用 id 指向既有單位的操作都要帶它寫入當下看到的建立身分：unitGen（要改、要移的單位）、
//   parentGen（上層）、basedOnGen（為本的作品）。Store 自動帶，呼叫端不用填。
//   套用時對不上、或沒帶：擱置成 unit_ref_held，不套到別人的單位上，也不略過。改採後到者也不套（只能保留先到者）。
//   兩台各自建立同一個單位（建立當時寫的內容相同，見 createSig；不看單位後來被改成什麼樣）視為同一筆：
//   後到那筆的操作 id 記進 unit_alias，當成同一個建立身分（只有這一種別名）。
//   重複的建立一樣先核對 parentGen、basedOnGen，對不上就擱置，不會成為別名。
//   指紋不含排序鍵：兩筆建立只差在 ord 也是同一筆，位置採先到者的（依操作排序在前的那筆），
//   後到者想要的位置寫進 overwrites 留底，不進待決定衝突、不擋操作：
//     id = '<後到那筆的操作 id>:unit:create_ord'、entity_id = 單位 id、field = 'unit.create_ord'、
//     old_value = 沒採用的 {"op": 後到那筆的操作 id, "ord": 它寫的排序鍵}、
//     new_value = 採用的 {"op": 先到那筆的操作 id, "ord": 它寫的排序鍵}（都是 JSON 字串）、hlc = 後到那筆的 hlc。
//   ord 相同不記。比的是先到那筆建立寫的排序鍵（units.created_ord），單位之後被移動過也一樣。
//
// 不變的性質（靠套用層的檢查維持，所以跟操作到達的順序無關）：
//   - 最上層的單位一定是 work，非最上層的一定不是 work。「是不是最上層」建立後不會變：
//     move_unit 不能把作品移到別人底下（只能在最上層調順序），也不能把別的單位移到最上層；update_unit 改 kind 不能跨過這條線。
//   - 上層一定存在、在同一個空間；樹沒有環。沒有刪除操作（不要的單位把 status 標成棄用）。
//   - based_on 只出現在作品上，指向建立當時已經存在的另一部作品；沒有操作能改它，所以不會成環。
//
// 並行時誰贏（原則：寧可多一筆待決定衝突，不可讓沒看過別人改動的操作靜默生效）：
//   unit_moved：move_unit 帶 fromParent（寫入當下的上層）與 fromPlaced（寫入當下這個單位是誰擺的：
//     還沒被移動過是建立它的操作 id，否則是上一筆生效的移動操作的 id；就是 units.placed_op）。
//     套用時任一個對不上，表示另一台已經移動過它，擱置。還沒被移動過的單位，fromPlaced 是建立身分的別名也算對上。
//     只比上層不夠：另一台把它移走又移回原來的上層，上層相同但寫的人沒看過那兩次移動。沒帶 fromPlaced 的也擱置。
//     作者選改採後到者時跳過這項比對。
//   unit_cycle：移動後沿 parent 會走回自己，擱置（改採後到者時照查，環還在就維持待決定）。
//   unit_clash：同一個 id 被建立兩次而且建立內容的指紋不同，後到者擱置；只能保留先到者（要後到者的內容，用 update_unit、move_unit 改）。
//     比的是兩筆建立的原始內容（units.created_sig），相同就是同一筆。
//   unit_time_inverted：time_from 晚於 time_to（另一台改了另一端、或移動了時間點）。設計 5.9 沒有規定，先擱置。
//   unit_time_missing：引用的時間點不在清單裡（另一台移除了它）。主控 2026-12-08 裁定，偏離設計 5.9 的「整筆略過」，
//     待作者確認：單位一略過，底下整章的子單位會跟著消失而沒有待決定紀錄。版本 2 的 remember 也一樣擱置（fact_time_missing，見 refs.mjs）。
//     作者的選擇：保留先到者＝這個單位不建立（這次更新不套用）。
//     改採後到者：create_unit 照樣建立，還是不在清單裡的那一端留空；update_unit 要等那個點回到清單才生效，否則維持待決定
//     （把現有的值清掉不是作者要的）。
//   unit_ref_held：引用的單位（上層、based_on、要改或要移的對象）不是寫的人看到的那一個：
//     建立它的那筆操作被擱置過（還在待決定，或作者已經決定不建立），或同一個 id 現在是另一筆建立的單位
//     （含別的空間的），或操作沒帶建立身分。跟著擱置，不讓它無紀錄消失、也不套到別人的單位上。
//     作者解決上面那筆之後，這些要一筆一筆選（不會自動重試）。
//   被擱置的操作重試時若換了一個理由被擋，衝突紀錄的種類與說明跟著換成新的理由。
//   其餘「引用的對象不存在」（從沒被建立過的單位、在場的實體）照設計 5.9 整筆略過（丟一般的 Error，重播時略過並警告）。
//
// 已知的保守誤報與缺口：
//   - 同一台連續移動同一個單位，前一筆合併後被擱置，後一筆帶的是前一筆的識別，也被擱置。
//   - unit_clash 比的是目前的狀態：先到的建立之後被改過，再到一筆跟原始建立相同的重複建立會被擱置。
//
// 處理函式不讀系統時間、亂數、檔案系統；結果只由「依 (hlc, dev, id) 排序後的操作序列」決定。
import { nameKey } from './names.mjs';
import { createHash } from 'node:crypto';
import { nul, holdOp, heldWrite, V2_TYPES, V3_FIELDS, TIME_REF_OPS } from './registry.mjs';
import { REF_COUNTERS, ORDER_CHECKS, timeRefProblem, reinsertWhy } from './timepoints.mjs';
import { isOrdKey } from './ordkey.mjs';
import { refRoute, unitRouteOk } from './routes.mjs';

for (const t of ['create_unit', 'update_unit', 'move_unit']) V2_TYPES.add(t);
// afterUnit、afterUnitGen（第四輪 I4）只懂版本 2 的程式會忽略：寫成版本 3（第五輪 I2）
for (const t of ['create_unit', 'move_unit']) V3_FIELDS[t] = ['afterUnit', 'afterUnitGen'];
for (const t of ['create_unit', 'update_unit']) TIME_REF_OPS.add(t); // timeFrom、timeTo

const get = (db, sql, ...p) => db.prepare(sql).get(...p);
const all = (db, sql, ...p) => db.prepare(sql).all(...p);
const run = (db, sql, ...p) => db.prepare(sql).run(...p);
const blank = (v) => v == null || v === '';

export const ROUTE_CLOSED = '更正不能指定路線：新事實沿用舊事實的路線';
// update_unit 的欄位 → units 的欄
export const UNIT_FIELDS = { title: 'title', kind: 'kind', status: 'status', source: 'source', present: 'present_json',
  time_from: 'time_from', time_to: 'time_to' };

// ---- 時間點的引用與先後（登記到 timepoints.mjs）----
// 被單位的 time_from、time_to 引用的時間點不能移除。
REF_COUNTERS.push((db, space, id) => get(db,
  'SELECT COUNT(*) AS n FROM units WHERE space = ? AND (time_from = ? OR time_to = ?)', space, id, id).n);
// 單位的 time_from 不得晚於 time_to（移動時間點之後也要成立）。
ORDER_CHECKS.push((db, space, rank, pointId) => {
  const rows = pointId == null
    ? all(db, 'SELECT id, time_from, time_to FROM units WHERE space = ? AND time_from IS NOT NULL AND time_to IS NOT NULL ORDER BY id', space)
    : all(db, `SELECT id, time_from, time_to FROM units WHERE space = ? AND time_from IS NOT NULL AND time_to IS NOT NULL
        AND (time_from = ? OR time_to = ?) ORDER BY id`, space, pointId, pointId);
  for (const u of rows) {
    const a = rank.get(u.time_from);
    const b = rank.get(u.time_to);
    if (a !== undefined && b !== undefined && a > b) {
      return `敘事單位 ${u.id} 的開始（${u.time_from}）會晚於結束（${u.time_to}）`;
    }
  }
  return null;
});

// 單位的時間範圍有沒有問題：回 null 或 { problem: 'missing' | 'inverted', detail }。
// 章節軸查時間點清單（timeRefProblem）；日期軸只比字串先後（格式由 Store 寫入前檢查）。
// 章節軸的空間裡，時間點 id 有一筆插入被擱置（還在待決定，或作者選了保留先到者）：回那筆衝突的 id，否則 null
// 作者選了改採後到者（opts.retry）＝確認用目前的點，不再查（Task 11 第七輪 I1，比照 timepoints.mjs 的 anchorHeld）
function timeHeld(db, sp, t, opts = {}) {
  if (opts.retry || sp.time_axis !== 'chapter' || blank(t)) return null;
  return heldWrite(db, sp.id, 'time_point', t);
}

export function unitTimeProblem(db, sp, from, to) {
  if (sp.time_axis === 'chapter') return timeRefProblem(db, sp.id, { intervals: [[from, to]], points: [from, to] });
  if (!blank(from) && !blank(to) && from > to) return { problem: 'inverted', detail: `開始的時間（${from}）晚於結束的時間（${to}）` };
  return null;
}

// ---- 讀取 ----
const byOrd = (a, b) => (a.ord !== b.ord ? (a.ord < b.ord ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// 同一個上層底下的單位，依書裡的先後。parent 為 null 表示最上層（作品）。
export function siblings(db, space, parent) {
  const rows = parent == null
    ? all(db, 'SELECT * FROM units WHERE space IS ? AND parent IS NULL', nul(space))
    : all(db, 'SELECT * FROM units WHERE space IS ? AND parent = ?', nul(space), parent);
  return rows.sort(byOrd);
}

// 整個空間的單位列，依書裡的先後（前序走訪，同層依 ord、再依 id）。
export function orderedUnits(db, space) {
  const rows = all(db, 'SELECT * FROM units WHERE space IS ?', nul(space));
  const kids = new Map();
  for (const r of rows) {
    const list = kids.get(r.parent);
    if (list) list.push(r); else kids.set(r.parent, [r]);
  }
  for (const list of kids.values()) list.sort(byOrd).reverse(); // 堆疊後進先出
  const out = [];
  const stack = [...(kids.get(null) ?? [])];
  while (stack.length) {
    const u = stack.pop();
    out.push(u);
    const sub = kids.get(u.id);
    if (sub) for (const c of sub) stack.push(c);
  }
  return out;
}

// 書裡的先後：單位 id 的陣列。
export function unitOrder(db, space) {
  return orderedUnits(db, space).map((u) => u.id);
}

// 這個單位屬於哪一部作品：沿 parent 走到最上層。單位不存在、或資料壞到走不到最上層，回 null。
export function workOf(db, unitId) {
  const seen = new Set();
  let cur = unitId;
  while (cur != null && !seen.has(cur)) {
    seen.add(cur);
    const u = get(db, 'SELECT parent FROM units WHERE id = ?', nul(cur));
    if (!u) return null;
    if (u.parent == null) return cur;
    cur = u.parent;
  }
  return null;
}

// [workId, 它的 based_on, 再上一部, …]；遇到重複或不存在的就停。workId 不存在回空陣列。
export function workChain(db, workId) {
  const out = [];
  const seen = new Set();
  let cur = workId;
  while (cur != null && !seen.has(cur)) {
    const u = get(db, 'SELECT based_on FROM units WHERE id = ?', nul(cur));
    if (!u) break;
    seen.add(cur);
    out.push(cur);
    cur = u.based_on;
  }
  return out;
}

// 作品的 id 或標題換成 id。標題用 nameKey 比對（忽略空白、全形半形、大小寫）；id 優先。
// 找不到就原樣回傳，由呼叫端照原本的規則報錯；同名的作品不只一部時丟錯，不猜。
export function workIdOf(db, space, work) {
  if (typeof work !== 'string' || work === '') return work;
  if (get(db, 'SELECT id FROM units WHERE id = ? AND space = ?', work, nul(space))) return work;
  const key = nameKey(work);
  const hits = key === '' ? [] : db.prepare("SELECT id, title FROM units WHERE space = ? AND kind = 'work' ORDER BY id").all(nul(space))
    .filter((u) => nameKey(u.title) === key);
  if (hits.length > 1) throw new Error(`有 ${hits.length} 部作品的標題都是「${work}」，請改給作品的 id：${hits.map((u) => u.id).join('、')}`);
  return hits[0]?.id ?? work;
}

// 把 unitId 掛到 parent 底下會不會成環：從 parent 沿上層往上走，碰到 unitId 就是。
export function wouldCycle(db, unitId, parent) {
  const seen = new Set();
  let cur = parent;
  while (cur != null && !seen.has(cur)) {
    if (cur === unitId) return true;
    seen.add(cur);
    cur = get(db, 'SELECT parent FROM units WHERE id = ?', cur)?.parent ?? null;
  }
  return false;
}

// 資料列 → 對外的單位物件（present 一律是陣列）。
export function toUnit(r) {
  return { id: r.id, parent: r.parent, kind: r.kind, title: r.title, ord: r.ord, timeFrom: r.time_from, timeTo: r.time_to,
    route: r.route, status: r.status, source: r.source, present: r.present_json ? JSON.parse(r.present_json) : [], basedOn: r.based_on };
}

// ---- 欄位值的檢查與整理（Store 寫入前與套用層共用；不合法就丟錯）----
function text(v, what) {
  if (v == null) return null;
  if (typeof v !== 'string') throw new Error(`${what} 要是字串：${JSON.stringify(v)}`);
  return v;
}

function presentList(v) {
  if (v == null) return null;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x === '') || new Set(v).size !== v.length) {
    throw new Error(`present 要是實體 id 的陣列（不重複）：${JSON.stringify(v)}`);
  }
  return v;
}

// 回傳整理過的值：time_from、time_to 的空字串當成沒有；present 是陣列或 null；其餘是字串或 null。
export function unitFieldValue(field, value) {
  switch (field) {
    case 'title': case 'status': case 'source': return text(value, field);
    case 'kind':
      if (typeof value !== 'string' || value === '') throw new Error(`kind 要是非空字串：${JSON.stringify(value)}`);
      return value;
    case 'present': return presentList(value);
    case 'time_from': case 'time_to': return blank(value) ? null : text(value, field);
    case 'ord':
      if (!isOrdKey(value)) throw new Error(`排序鍵只能含 0-9a-z，而且結尾不能是 0：${JSON.stringify(value)}`);
      return value;
    default: throw new Error(`未知的敘事單位欄位：${field}`);
  }
}

// 最上層只能是作品，作品只能在最上層。
export function checkKindLevel(kind, top) {
  if (top && kind !== 'work') throw new Error(`最上層的單位只能是作品（kind 要是 work）：${JSON.stringify(kind)}`);
  if (!top && kind === 'work') throw new Error('作品（work）只能在最上層，不能有上層單位');
}

// present 裡的實體都要在這個空間。
export function checkPresent(db, space, present) {
  for (const id of present ?? []) {
    if (!get(db, 'SELECT 1 AS x FROM entities WHERE id = ? AND space IS ?', id, nul(space))) {
      throw new Error(`在場者不在這個空間：${id}`);
    }
  }
}

// ---- 套用層 ----
function storySpace(db, op) {
  const sp = get(db, 'SELECT * FROM spaces WHERE id = ?', nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  if (sp.kind !== 'story') throw new Error(`敘事單位只能建在小說空間（${op.space} 是 ${sp.kind}）`);
  return sp;
}

const unitRow = (db, id) => get(db, 'SELECT * FROM units WHERE id = ?', id);

// 擱置，並讓衝突紀錄反映目前擋住它的理由：被擱置的操作重試時換了一個理由被擋（例如上層建好了、但時間點不在清單），
// 種類、對象、說明都換成新的；不然作者看到的是已經不成立的舊理由。
export function hold(db, op, kind, against = null, detail = null) {
  holdOp(db, op, kind, against, detail);
  run(db, `UPDATE conflicts SET kind = ?, against = ?, detail = ? WHERE id = ? AND status = 'pending' AND kind != ?`,
    kind, nul(against), nul(detail), op.id, kind);
  return 'held';
}

// 沒帶建立身分的操作、單位又不存在時：建立它的那筆操作被擱置過（還在待決定，或作者已經決定不建立），回那筆衝突的 id（呼叫端跟著擱置）；
// 否則回 null（呼叫端丟錯）。走 conflicts 的 ref_kind、ref_id 索引。
const pendingCreate = (db, space, unitId) => heldWrite(db, space, 'unit', unitId, { any: true });

const conflictKind = (db, op) => get(db, "SELECT kind FROM conflicts WHERE id = ? AND status = 'pending'", op.id)?.kind ?? null;

// gen 是不是這個單位的建立身分（或它的別名：內容相同的重複建立）。
export function sameUnitGen(db, u, gen) {
  return typeof gen === 'string' && (gen === u.created_op
    || !!get(db, 'SELECT 1 AS x FROM unit_alias WHERE alias = ? AND unit_id = ?', gen, u.id));
}

// 用 id 與建立身分找操作指的那個單位。回 { u }（就是它），或 { why: [種類, 對象, 說明] }（要擱置）；
// 從來沒有這個單位、或它確實在別的空間，丟錯（引用的對象不存在，整筆略過）。
// 給之後會引用敘事單位的操作共用（事實的主體、客體是單位時也要帶建立身分）。
export function refUnit(db, sp, unitId, gen, what) {
  const u = unitRow(db, unitId);
  if (u && sameUnitGen(db, u, gen)) {
    if (u.space !== sp.id) throw new Error(`${what}不在這個空間：${unitId}`);
    return { u };
  }
  // 寫的人看到的是一筆被擱置的建立（還在待決定，或已經決定不建立）
  if (typeof gen === 'string') {
    const c = get(db, "SELECT id FROM conflicts WHERE id = ? AND ref_kind = 'unit' AND ref_id = ?", gen, unitId);
    if (c) {
      return { why: ['unit_ref_held', c.id, `${what} ${unitId} 指的是被擱置的那筆建立（還在待決定，或已經決定不建立），這筆跟著擱置`] };
    }
  }
  // 這個 id 現在是另一筆建立的單位（可能在別的空間），或這筆操作沒帶建立身分
  if (u) {
    return { why: ['unit_ref_held', u.created_op, typeof gen === 'string'
      ? `${what} ${unitId}：這筆操作寫入時看到的不是目前生效的那個單位（同一個 id 被建立過不只一次）`
      : `${what} ${unitId}：這筆操作沒帶建立身分，認不出指的是哪一次建立的單位`] };
  }
  const against = pendingCreate(db, sp.id, unitId);
  if (against == null) throw new Error(`找不到敘事單位：${unitId}（${what}）`);
  return { why: ['unit_ref_held', against, `${what} ${unitId} 的建立被擱置（還在待決定，或已經決定不建立），這筆跟著擱置`] };
}

// 建立內容的指紋：兩筆 create_unit 指紋相同，才算建立同一個單位（後到的記成別名）。
// 涵蓋建立寫的每個語意欄位：空間、id、上層與上層的建立身分、kind、title、source、status、basedOn 與它的建立身分、
// present（照寫的順序）、timeFrom、timeTo。上層與 basedOn 用解析後的建立身分（別名都歸到同一筆），所以帶別名的也算相同。
// 不含 ord：兩台各自建同一個單位時，排序鍵是各自照當時看到的同層算的，常常不同；算同一筆，位置以先到者為準
// （後到那台想要別的位置，之後的 move_unit 會帶著它的建立身分照常生效）。路線不同就不是同一個單位；沒有路線的指紋跟以前相同。
function createSig(c) {
  return createHash('sha256').update(JSON.stringify([c.space, c.id, c.parent, c.parentGen, c.kind, c.title, c.source, c.status,
    c.basedOn, c.basedGen, c.present ?? null, c.timeFrom, c.timeTo, ...(c.route ? [c.route] : [])])).digest('hex');
}

// afterUnit、afterUnitGen（Store 把 after 換算成排序鍵，原本指的單位與建立身分也寫進操作）：那個單位的建立被擱置、
// 或同 id 另一次建立，這筆跟著擱置（第四輪 I4）。回 why 或 null。
function afterUnitWhy(db, sp, d) {
  if (d.afterUnit == null) return null;
  return refUnit(db, sp, d.afterUnit, d.afterUnitGen, 'after 指的單位').why ?? null;
}

function createUnit(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = storySpace(db, op);
  if (typeof d.unitId !== 'string' || d.unitId === '') throw new Error(`敘事單位的 id 要是非空字串：${JSON.stringify(d.unitId)}`);
  const id = d.unitId;
  const parent = d.parent ?? null;
  if (parent !== null && (typeof parent !== 'string' || parent === '')) throw new Error(`上層單位的 id 要是非空字串：${JSON.stringify(parent)}`);
  if (parent === id) throw new Error(`敘事單位不能當自己的上層：${id}`);
  const n = { parent, kind: unitFieldValue('kind', d.kind), title: unitFieldValue('title', d.title), ord: unitFieldValue('ord', d.ord),
    time_from: unitFieldValue('time_from', d.timeFrom), time_to: unitFieldValue('time_to', d.timeTo),
    status: unitFieldValue('status', d.status), source: unitFieldValue('source', d.source),
    present: unitFieldValue('present', d.present), based_on: d.basedOn ?? null };
  checkKindLevel(n.kind, parent === null);
  if (n.based_on !== null) {
    if (typeof n.based_on !== 'string' || n.based_on === '') throw new Error(`basedOn 要是作品的 id：${JSON.stringify(n.based_on)}`);
    if (n.kind !== 'work') throw new Error('basedOn 只能用在作品（work）上');
    if (n.based_on === id) throw new Error(`作品不能以自己為本：${id}`);
  }
  const presentJson = n.present ? JSON.stringify(n.present) : null;

  // 先核對引用的建立身分（上層、basedOn），再看是不是重複的建立：重複的建立也不能跳過這一步，
  // 不然「上層是另一次建立的單位」的子單位會因為自己的內容相同，被併進別人的子單位。
  // 會丟錯的檢查都排在擱置之前：被擱置的操作之後重試時不該才發現資料有誤。
  let why = null;
  let parentGen = null;
  let basedGen = null;
  if (parent !== null) {
    const p = refUnit(db, sp, parent, d.parentGen, '上層單位');
    why ??= p.why ?? null;
    parentGen = p.u?.created_op ?? null;
  }
  if (n.based_on !== null) {
    const b = refUnit(db, sp, n.based_on, d.basedOnGen, 'basedOn 指的作品');
    if (b.u && b.u.kind !== 'work') throw new Error(`basedOn 要指向同一個空間的另一部作品：${n.based_on}`);
    why ??= b.why ?? null;
    basedGen = b.u?.created_op ?? null;
  }
  // 時間欄位只認 id：同 id 有一筆插入被擱置，認不出指的是哪一個點，比照錨點連鎖擱置（第三輪 6）。
  // 要在下面「同內容視為同一筆」與登記別名之前算（第四輪 I1）。
  for (const t of [n.time_from, n.time_to]) {
    const h = timeHeld(db, sp, t, opts);
    if (h) why ??= ['time_point_ref_held', h, `敘事單位 ${id} 的時間點 ${t} 有一筆插入被擱置，認不出指的是哪一個點，這筆跟著擱置`];
    why ??= reinsertWhy(db, sp, t, op, opts, `敘事單位 ${id} 的時間點`); // 第四輪 I3
  }
  // 路線：上層單位的路線要在這條路線的鏈上（支線的場次可以放在主線的卷、章底下，反過來不行）
  if (!blank(d.route)) {
    const x = refRoute(db, sp, d.route, d.routeGen, '路線');
    if (parent === null) throw new Error('作品不分路線');
    why ??= x.why ?? null;
  }
  if (parent !== null && !why && !unitRouteOk(db, d.route ?? null, unitRow(db, parent)?.route)) throw new Error('上層單位屬於另一條路線，這個單位要給同一條路線（或它的支線）');
  why ??= afterUnitWhy(db, sp, d);
  const cur = unitRow(db, id);
  if (cur && why) return hold(db, op, ...why);
  // 這筆建立的內容指紋：操作寫的原樣（時間點缺了而留空之前的值），上層與 basedOn 換成它們的建立身分。
  const sig = createSig({ space: sp.id, id, parent, parentGen, kind: n.kind, title: n.title, source: n.source, status: n.status,
    basedOn: n.based_on, basedGen, present: n.present, timeFrom: n.time_from, timeTo: n.time_to, ...(blank(d.route) ? {} : { route: d.route }) });
  if (cur) {
    // 同一個 id 被建立兩次：比的是兩筆建立的原始內容，不看單位後來被改成什麼樣。
    // 指紋相同是同一筆（位置以先到者為準）；不同就擱置，而且重試也不套用（只能保留先到者）。
    if (sig === cur.created_sig) {
      // 這筆操作的 id 也是這個單位的建立身分（寫它的那台之後帶的是這個 id）
      if (op.id !== cur.created_op) {
        run(db, 'INSERT OR REPLACE INTO unit_alias(alias, unit_id) VALUES (?,?)', String(op.id), id);
        // 兩筆建立只差在排序鍵：位置採先到者的，後到者想要的位置記一筆（不擋操作、不進待決定衝突）。
        // 比的是先到那筆建立寫的排序鍵（created_ord），不是單位現在的位置（可能已經被移動過）。
        if (n.ord !== cur.created_ord) {
          run(db, 'INSERT OR IGNORE INTO overwrites(id, entity_id, field, old_value, new_value, hlc) VALUES (?,?,?,?,?,?)',
            `${op.id}:unit:create_ord`, id, 'unit.create_ord', JSON.stringify({ op: String(op.id), ord: n.ord }),
            JSON.stringify({ op: cur.created_op, ord: cur.created_ord }), nul(op.hlc));
        }
      }
      return undefined;
    }
    return hold(db, op, 'unit_clash', cur.created_op,
      `敘事單位 ${id} 已經存在，跟這筆建立的內容不同；只能保留先到者，要改內容請用 update_unit、move_unit`);
  }

  checkPresent(db, sp.id, n.present);
  let tp = unitTimeProblem(db, sp, n.time_from, n.time_to);
  if (tp?.problem === 'missing') {
    // 作者對「時間點不在清單」那筆衝突選了改採後到者：照樣建立，還是不在清單裡的那一端留空
    if (opts.retry && !why && conflictKind(db, op) === 'unit_time_missing') {
      if (unitTimeProblem(db, sp, n.time_from, null)) n.time_from = null;
      if (unitTimeProblem(db, sp, null, n.time_to)) n.time_to = null;
      tp = unitTimeProblem(db, sp, n.time_from, n.time_to);
    } else {
      why ??= ['unit_time_missing', null, `敘事單位 ${id}：${tp.detail}`];
    }
  }
  if (tp?.problem === 'inverted') why ??= ['unit_time_inverted', null, `敘事單位 ${id}：${tp.detail}`];
  if (why) return hold(db, op, ...why);

  run(db, `INSERT INTO units(id, space, parent, kind, title, ord, time_from, time_to, route, status, source, present_json, based_on,
    created_hlc, created_op, placed_op, created_sig, created_ord) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, sp.id, n.parent, n.kind, n.title, n.ord, n.time_from, n.time_to, blank(d.route) ? null : d.route, n.status, n.source, presentJson, n.based_on,
  nul(op.hlc), String(op.id), String(op.id), sig, n.ord);
  return undefined;
}

// overwrites 裡的值：字串照原樣，陣列存 JSON，沒有值存空值。
const owText = (v) => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v));

function updateUnit(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = storySpace(db, op);
  if (typeof d.unitId !== 'string' || d.unitId === '') throw new Error(`敘事單位的 id 要是非空字串：${JSON.stringify(d.unitId)}`);
  if (!Object.hasOwn(UNIT_FIELDS, d.field)) throw new Error(`未知的敘事單位欄位：${d.field}`);
  const field = d.field;
  const col = UNIT_FIELDS[field];
  const value = unitFieldValue(field, d.value);
  const ref = refUnit(db, sp, d.unitId, d.unitGen, '要改的單位');
  if (ref.why) return hold(db, op, ...ref.why);
  const { u } = ref;
  if (field === 'kind') checkKindLevel(value, u.parent == null);
  if (field === 'present') checkPresent(db, sp.id, value);
  const isTime = field === 'time_from' || field === 'time_to';
  let tp = null;
  if (isTime) {
    const h = timeHeld(db, sp, value, opts);
    if (h) return hold(db, op, 'time_point_ref_held', h, `敘事單位 ${d.unitId} 的時間點 ${value} 有一筆插入被擱置，認不出指的是哪一個點，這筆跟著擱置`);
    const re = reinsertWhy(db, sp, value, op, opts, `敘事單位 ${d.unitId} 的時間點`); // 第四輪 I3
    if (re) return hold(db, op, ...re);
    tp = field === 'time_from' ? unitTimeProblem(db, sp, value, u.time_to) : unitTimeProblem(db, sp, u.time_from, value);
    // 只管這筆操作自己引用的點；另一端是先前寫入的，缺了也不是這筆的錯
    if (tp?.problem === 'missing') tp = unitTimeProblem(db, sp, value, null);
  }

  // 較晚者勝；時間戳相同比 JSON 字串，結果與套用順序無關
  const curValue = field === 'present' ? (u.present_json ? JSON.parse(u.present_json) : null) : u[col];
  const curJ = JSON.stringify(curValue);
  const newJ = JSON.stringify(value);
  const fieldH = get(db, 'SELECT hlc FROM unit_fields WHERE unit_id = ? AND field = ?', u.id, field)?.hlc ?? null;
  const curH = fieldH ?? u.created_hlc;
  const wins = curH == null ? true : op.hlc !== curH ? op.hlc > curH : newJ > curJ;
  // 建立時沒給、之後也沒人寫過的欄位，第一次填值不算蓋掉別人的值（比照實體的摘要）
  const ow = (oldV, newV) => (fieldH == null && curValue == null) || run(db,
    'INSERT OR IGNORE INTO overwrites(id, entity_id, field, old_value, new_value, hlc) VALUES (?,?,?,?,?,?)',
    `${op.id}:unit:${field}`, u.id, `unit.${field}`, owText(oldV), owText(newV), nul(op.hlc));
  if (!wins) {
    if (curJ !== newJ) ow(value, curValue);
    return undefined;
  }
  // 另一台移除了這個時間點：擱置（重試時點還是不在就維持待決定）。
  // 另一台改了另一端、或移動了時間點，這一筆會讓開始晚於結束：擱置（設計 5.9 沒有規定，先擱置）。
  if (tp) return hold(db, op, tp.problem === 'missing' ? 'unit_time_missing' : 'unit_time_inverted', null, `敘事單位 ${u.id}：${tp.detail}`);
  if (curJ !== newJ) ow(curValue, value);
  run(db, `UPDATE units SET ${col} = ? WHERE id = ?`, field === 'present' ? (value ? newJ : null) : value, u.id);
  run(db, `INSERT INTO unit_fields(unit_id, field, hlc) VALUES (?,?,?)
    ON CONFLICT(unit_id, field) DO UPDATE SET hlc = excluded.hlc`, u.id, field, nul(op.hlc));
  return undefined;
}

function moveUnit(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = storySpace(db, op);
  if (typeof d.unitId !== 'string' || d.unitId === '') throw new Error(`敘事單位的 id 要是非空字串：${JSON.stringify(d.unitId)}`);
  const parent = d.parent ?? null;
  if (parent !== null && (typeof parent !== 'string' || parent === '')) throw new Error(`上層單位的 id 要是非空字串：${JSON.stringify(parent)}`);
  if (parent === d.unitId) throw new Error(`敘事單位不能移到自己底下：${d.unitId}`);
  const ord = unitFieldValue('ord', d.ord);
  const ref = refUnit(db, sp, d.unitId, d.unitGen, '要移動的單位');
  if (ref.why) return hold(db, op, ...ref.why);
  const { u } = ref;
  // 「是不是最上層」不會變：作品只能在最上層調順序（parent 維持空值），其他單位不能移到最上層
  if (u.parent == null && parent !== null) throw new Error(`作品不能移到別的單位底下：${d.unitId}`);
  if (u.parent != null && parent === null) throw new Error('最上層只能是作品，不能把單位移到最上層');
  let p = null;
  if (parent !== null) {
    const pref = refUnit(db, sp, parent, d.parentGen, '新的上層單位');
    if (pref.why) return hold(db, op, ...pref.why);
    p = pref.u;
  }
  if (p && !unitRouteOk(db, u.route, p.route)) throw new Error('新的上層單位屬於另一條路線，不能移過去');
  const aw = afterUnitWhy(db, sp, d);
  if (aw) return hold(db, op, ...aw);
  // 寫入當下看到的擺放（上層，以及是哪一筆操作擺的）跟現在不同：另一台已經移動過它。
  // 移走又移回原來的上層也算（上層相同、擺它的操作不同）；沒帶 fromPlaced 的一律算對不上。
  // 還沒被移動過的單位（擺它的就是建立它的那筆），fromPlaced 是建立身分或它的別名都算對上。
  const samePlaced = typeof d.fromPlaced === 'string'
    && (d.fromPlaced === u.placed_op || (u.placed_op === u.created_op && sameUnitGen(db, u, d.fromPlaced)));
  if (!opts.retry && !((d.fromParent ?? null) === u.parent && samePlaced)) {
    return hold(db, op, 'unit_moved', u.placed_op,
      `敘事單位 ${u.id} 已經被另一筆操作移動過（現在在 ${u.parent ?? '最上層'} 底下），跟這次移動寫入時看到的不同`);
  }
  if (parent !== null && wouldCycle(db, u.id, parent)) {
    return hold(db, op, 'unit_cycle', p.placed_op, `把 ${u.id} 移到 ${parent} 底下會成環（${parent} 已經在 ${u.id} 底下）`);
  }
  run(db, 'UPDATE units SET parent = ?, ord = ?, placed_op = ? WHERE id = ?', parent, ord, String(op.id), u.id);
  return undefined;
}

export const unitHandlers = { create_unit: createUnit, update_unit: updateUnit, move_unit: moveUnit };
