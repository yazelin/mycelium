// 事件表（Task 7b，設計 5.8）：事實的失效（end）、取代（supersede）、更正（correct，Task 8）各記一列在 fact_events。
// facts.valid_to、superseded_by 改當「主線快取」：route 為空、status = active 的 end、supersede 事件裡最早的那筆的 at 與 by_fact，
// 加上事實自帶的結束（own_valid_to，視為不帶 by 的 end）。
//
// 誰寫事件、誰更新快取（計畫 Task 7「7b 設計補充」）：
//   - remember（版本 1、2）的 supersedes、invalidate（版本 1、2）：7a 的判斷、擱置與 UPDATE 全部照舊，事件只在照舊執行到 UPDATE
//     之後加一筆（UPDATE 有改到列是 active，否則 ignored）。被擱置的操作不寫事件。不呼叫 refreshCache：舊程式的取得效果規則
//     （兩筆舊格式取代同一條，先套用的生效；失效取時間較早者；superseded_by 用 COALESCE）照舊，快取跟以前逐筆相同。
//   - 版本 2 的 supersede 與 double_supersede 的決議：改完事件就呼叫 refreshCache。
// 事件的身分不寫在事件裡，由寫它的操作帶、套用時核對（refFact、pointWhy；版本 1 走 7a 的只憑 id 規則）。
//
// 處理函式不讀系統時間、亂數、檔案系統。
import { nul, V2_TYPES, HELD_TARGET, TIME_REF_OPS } from './registry.mjs';

// 版本 2 的 supersede：新操作類型（Store 寫 v: 2；舊程式遇到不認得的類型會停下）。at、新事實的 validTo 引用時間點。
V2_TYPES.add('supersede');
TIME_REF_OPS.add('supersede');
// supersede 被擱置（任何種類）時，衝突表記下它要建立的新事實 id：之後只憑 id 引用它的操作連鎖擱置（7b 設計補充第 4 點）。
HELD_TARGET.supersede = (d) => ['fact', d.fact?.factId];

const get = (db, sql, ...p) => db.prepare(sql).get(...p);
const all = (db, sql, ...p) => db.prepare(sql).all(...p);
const run = (db, sql, ...p) => db.prepare(sql).run(...p);
const blank = (v) => v == null || v === '';

export const srcOf = (op) => (op?.v >= 2 ? 'v2' : 'v1');

// 寫一筆事件。同一個 id 已經有（重試）就整列換成這次的內容。
export function addEvent(db, { id, space, factId, kind, route = null, at = null, byFact = null, work = null, status = 'active', op }) {
  run(db, `INSERT INTO fact_events(id, space, fact_id, kind, route, at, by_fact, work, status, op_id, hlc, src) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET space = excluded.space, fact_id = excluded.fact_id, kind = excluded.kind, route = excluded.route, at = excluded.at,
      by_fact = excluded.by_fact, work = excluded.work, status = excluded.status, op_id = excluded.op_id, hlc = excluded.hlc, src = excluded.src`,
  String(id), nul(space), nul(factId), kind, nul(route), nul(at), nul(byFact), nul(work), status, String(op?.id ?? ''), nul(op?.hlc), srcOf(op));
}

// 空間的時間排名（章節軸；日期軸回 null，比字串）。
export function rankFor(db, space) {
  const sp = get(db, 'SELECT time_axis, chapters_json FROM spaces WHERE id IS ?', nul(space));
  if (sp?.time_axis !== 'chapter') return null;
  const m = new Map();
  (sp.chapters_json ? JSON.parse(sp.chapters_json) : []).forEach((c, i) => { if (typeof c === 'string' && !m.has(c)) m.set(c, i); });
  return m;
}

// 時間點的排序鍵：章節軸用排名，不在清單的排在最後（再比字串）；日期軸比字串。只給快取挑最早者用，結果跟套用順序無關。
export function timeKey(rank, t) {
  if (rank == null) return [0, 0, String(t)];
  const r = rank.get(t);
  return r === undefined ? [1, 0, String(t)] : [0, r, ''];
}
const cmpKey = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
};

// a 跟 b 的先後：-1、0、1；章節軸有一端不在清單裡比不出來，回 null（呼叫端當成擋住，寧可誤報）。
export function cmpAt(rank, a, b) {
  if (rank == null) return a < b ? -1 : a > b ? 1 : 0;
  const x = rank.get(a);
  const y = rank.get(b);
  if (x === undefined || y === undefined) return null;
  return x < y ? -1 : x > y ? 1 : 0;
}

// 這條事實生效中的終止（route 為空、active 的 end／supersede 事件）。
const TERMS = `SELECT * FROM fact_events WHERE fact_id = ? AND status = 'active' AND (route IS NULL OR route = '')
  AND kind IN ('end', 'supersede') AND at IS NOT NULL AND at != '' ORDER BY hlc, id`;
export const activeTerms = (db, factId) => all(db, TERMS, factId);

// 由事件算出這條事實的主線快取：{ at, by }（沒有任何終止是兩個 null）。平手時事件優先（再依 hlc、id），own_valid_to 要更早才用它。
export function cacheOf(db, fact, rank = rankFor(db, fact.space)) {
  const terms = activeTerms(db, fact.id).map((e) => ({ at: e.at, by: e.by_fact ?? null, key: [...timeKey(rank, e.at), 0, e.hlc ?? '', e.id] }));
  if (!blank(fact.own_valid_to)) terms.push({ at: fact.own_valid_to, by: null, key: [...timeKey(rank, fact.own_valid_to), 1, '', ''] });
  terms.sort((a, b) => cmpKey(a.key, b.key));
  return terms[0] ?? { at: null, by: null };
}

// 重算一條事實的主線快取。只有版本 2 的 supersede 與決議會呼叫（版本 1 的路徑照舊程式的 UPDATE）。
export function refreshCache(db, factId) {
  const f = get(db, 'SELECT * FROM facts WHERE id = ?', nul(factId));
  if (!f) return;
  const c = cacheOf(db, f);
  run(db, 'UPDATE facts SET valid_to = ?, superseded_by = ? WHERE id = ?', c.at, c.by, f.id);
}

// 這條事實在 at 時是不是已經不成立：自帶的結束不晚於 at 回 'own'；有 active 的 end 事件不晚於 at 回那筆事件的 id；否則 null。
// 比不出先後（時間點不在清單裡）也算擋住。
export function endedAt(db, fact, at, rank = rankFor(db, fact.space)) {
  if (!blank(fact.own_valid_to)) {
    const c = cmpAt(rank, fact.own_valid_to, at);
    if (c === null || c <= 0) return 'own';
  }
  for (const e of activeTerms(db, fact.id)) {
    if (e.kind !== 'end') continue;
    const c = cmpAt(rank, e.at, at);
    if (c === null || c <= 0) return e.id;
  }
  return null;
}

// 版本 2 的取代能不能套到這條事實上（設計 5.9「同一事實被各自取代」）：回擋住它的事件 id、'own'，或 null（可以取代）。
//   事實不是 active；已有 active、route 為空的 supersede 事件（不論時間）；自帶的結束不晚於 at；有 active 的 end 事件不晚於 at。
// except：重查時不算的事件 id（決議時先到的那筆已經撤下）。
export function supersedeBlocker(db, fact, at, { except = null } = {}) {
  if (fact.status !== 'active') return fact.held_by ?? fact.id;
  const sup = activeTerms(db, fact.id).find((e) => e.kind === 'supersede' && e.id !== except);
  if (sup) return sup.id;
  return endedAt(db, fact, at);
}
