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
import { nul, V2_TYPES, HELD_TARGET, TIME_REF_OPS, RESOLVERS, addRelatedFacts } from './registry.mjs';
import { REF_COUNTERS, ORDER_CHECKS, LIST_CHECKS } from './timepoints.mjs';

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
// 這條事實生效中的取代事件，不論有沒有時間（第二輪 I1：舊格式的 remember 不給 validFrom 時，取代事件的 at 是空的，
// 舊程式的 UPDATE 照樣把 superseded_by 指過去；「已有生效的取代」要算到它）。依寫入先後。
const SUPS = `SELECT * FROM fact_events WHERE fact_id = ? AND status = 'active' AND (route IS NULL OR route = '')
  AND kind = 'supersede' ORDER BY hlc, id`;
export const activeSupersedes = (db, factId) => all(db, SUPS, factId);

// Task 8 第二輪 C1：更正的新事實沿用舊事實的終止。新事實是某條事實 X 一筆生效的更正事件的 by_fact 時，
// X 目前的主線快取（valid_to、superseded_by）也算新事實的一個終止（跟新事實自己的事件、自帶的結束一起取最早的；平手時沿用的優先）。
// 用 X 存下的快取（版本 1 的 X 照舊程式的 UPDATE），X 的快取一變就往下重算（refreshHeirs）。回 { at, by, via } 或 null，via 是那筆更正事件。
// 第四輪 I-a：作品範圍的更正，新事實自己有生效的取代（這部作品有自己的時間線）時不沿用（查詢時 X 往下的取代在這個範圍
// 也不呈現，query.mjs 的 overridden）；scoped 標出這是作品範圍的沿用，取代的阻擋不算它（新事實可以自己往下走）。
export function inheritedTerm(db, fact) {
  const e = get(db, "SELECT id, fact_id, work FROM fact_events WHERE by_fact = ? AND kind = 'correct' AND status = 'active' ORDER BY hlc, id LIMIT 1", nul(fact.id));
  if (!e) return null;
  const scoped = e.work != null && e.work !== '';
  if (scoped && activeSupersedes(db, fact.id).length) return null;
  const x = get(db, 'SELECT valid_to, superseded_by FROM facts WHERE id = ?', e.fact_id);
  if (!x || (blank(x.valid_to) && x.superseded_by == null)) return null;
  return { at: blank(x.valid_to) ? null : x.valid_to, by: x.superseded_by ?? null, via: e.id, scoped };
}
export const INHERITED_KEY = 0; // 沿用的終止排序鍵的第三位（跟事件一樣是 0），之後是空字串的 hlc、id，所以平手時排在事件之前

// 由事件算出這條事實的主線快取：{ at, by }（沒有任何終止是兩個 null）。平手時事件優先（再依 hlc、id），own_valid_to 要更早才用它。
// 更正的新事實另外算進沿用的終止（inheritedTerm）。
export function cacheOf(db, fact, rank = rankFor(db, fact.space)) {
  const terms = activeTerms(db, fact.id).map((e) => ({ at: e.at, by: e.by_fact ?? null, key: [...timeKey(rank, e.at), 0, e.hlc ?? '', e.id] }));
  if (!blank(fact.own_valid_to)) terms.push({ at: fact.own_valid_to, by: null, key: [...timeKey(rank, fact.own_valid_to), 1, '', ''] });
  const inh = inheritedTerm(db, fact);
  if (inh && !blank(inh.at)) terms.push({ at: inh.at, by: inh.by, key: [...timeKey(rank, inh.at), INHERITED_KEY, '', ''] });
  terms.sort((a, b) => cmpKey(a.key, b.key));
  if (terms.length) return terms[0];
  // 沒有任何有時間的終止：沒有時間的生效取代（舊格式）讓 superseded_by 指向它的新事實，valid_to 留空
  // 版本 1 允許同一條事實被好幾筆沒有時間的取代各改一次（valid_to 一直是空的），UPDATE 留下的是最後一筆
  const undated = activeSupersedes(db, fact.id).filter((e) => blank(e.at)).at(-1);
  return { at: null, by: undated?.by_fact ?? inh?.by ?? null };
}

// 重算一條事實的主線快取。只有版本 2 的 supersede 與決議會呼叫（版本 1 的路徑照舊程式的 UPDATE）。
// 之後往下重算更正它的新事實（refreshHeirs）。
export function refreshCache(db, factId) {
  const f = get(db, 'SELECT * FROM facts WHERE id = ?', nul(factId));
  if (!f) return;
  const c = cacheOf(db, f);
  run(db, 'UPDATE facts SET valid_to = ?, superseded_by = ? WHERE id = ?', c.at, c.by, f.id);
  refreshHeirs(db, f.id);
}

// 版本 1、2 的 UPDATE（取代、失效）改了這條事實的快取之後呼叫：它自己是更正的新事實（有沿用的終止）就整個重算
// （UPDATE 的 COALESCE 會留下沿用來的 superseded_by），否則只往下重算更正它的新事實。沒有更正事件時什麼都不做。
export function afterUpdate(db, factId) {
  if (inheritedTerm(db, { id: factId })) refreshCache(db, factId);
  else refreshHeirs(db, factId);
}

// 這條事實的快取變了（任何路徑，含版本 1 的 UPDATE）：生效的更正事件的新事實重算（C1）。沒有更正事件的事實什麼都不做，
// 所以沒有 correct 的歷史重播結果不變。
export function refreshHeirs(db, factId) {
  for (const e of all(db, "SELECT by_fact FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND by_fact IS NOT NULL ORDER BY hlc, id", nul(factId))) {
    refreshCache(db, e.by_fact);
  }
}

// 這條事實在 at 時是不是已經不成立：自帶的結束不晚於 at 回 'own'；有 active 的 end 事件不晚於 at 回那筆事件的 id；否則 null。
// 比不出先後（時間點不在清單裡）也算擋住。
export function endedAt(db, fact, at, rank = rankFor(db, fact.space)) {
  const inh = inheritedTerm(db, fact); // 更正的新事實沿用的終止（C1）；作品範圍的沿用不擋取代（第四輪 I-a）
  if (inh && !inh.scoped && !blank(inh.at)) {
    const c = cmpAt(rank, inh.at, at);
    if (c === null || c <= 0) return inh.via;
  }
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
export function supersedeBlocker(db, fact, at, { except = null, exceptOp = null } = {}) {
  if (fact.status !== 'active') return fact.held_by ?? fact.id;
  const sup = activeSupersedes(db, fact.id).find((e) => e.id !== except && (exceptOp == null || e.op_id !== exceptOp));
  if (sup) return sup.id;
  // 更正的新事實沿用了舊事實的取代（C1）：跟自己被取代一樣，不論時間
  const inh = inheritedTerm(db, fact);
  if (inh?.by != null && !inh.scoped) return inh.via;
  return endedAt(db, fact, at);
}

// 這條事實被誰引用（7b 設計補充第 6 點）：status 為 active 或 held 的事實以它為客體；active 或 held 的事件以它為對象或 by_fact。
// except：不算的事件 id（決議時撤下的那筆本身）。回依賴清單 [{ kind: 'fact' | 'event', id }]（第五輪 2：帶種類，事實與事件可能同名），排序固定。
export function factDependents(db, factId, except = null) {
  const facts = all(db, `SELECT id FROM facts WHERE (object_fact = ? OR (object_kind = 'fact' AND object_ref = ?)) AND status IN ('active', 'held') ORDER BY id`,
    factId, factId).map((r) => r.id);
  const events = all(db, `SELECT id FROM fact_events WHERE (fact_id = ? OR by_fact = ?) AND id IS NOT ? AND status IN ('active', 'held') ORDER BY id`,
    factId, factId, except).map((r) => r.id);
  return [...facts.map((id) => ({ kind: 'fact', id })), ...events.map((id) => ({ kind: 'event', id }))];
}

// 後到的取代（事件 second、新事實 nf）現在能不能套到舊事實 old 上：回說明（不能）或 null。重查擋住它的終止、先後、時間點還在清單裡。
// lenient：後到者是版本 2 的 remember（第二輪 I4）：照 remember 的規則，at 可以跟舊事實的開始相同；at 是空的（主詞是敘事單位、
// 不給 validFrom）只查還有沒有生效的取代。
function supersedeRecheck(db, old, second, nf, { lenient = false, exceptOp = null } = {}) {
  if (old.status !== 'active') return `事實 ${old.id} 目前沒有生效（${old.status}）`;
  if (blank(second.at)) {
    const sup = activeSupersedes(db, old.id).find((e) => exceptOp == null || e.op_id !== exceptOp);
    return sup ? `事實 ${old.id} 仍被事件 ${sup.id} 取代` : null;
  }
  const rank = rankFor(db, old.space);
  if (rank != null && !rank.has(second.at)) return `取代的時間點 ${second.at} 不在清單裡`;
  if (!blank(old.valid_from)) {
    const c = cmpAt(rank, old.valid_from, second.at);
    if (c === null || c > 0 || (c === 0 && !lenient)) return `取代的時間點 ${second.at} 不晚於事實 ${old.id} 的開始（${old.valid_from}）`;
  }
  if (nf && !blank(nf.own_valid_to)) {
    const c = cmpAt(rank, second.at, nf.own_valid_to);
    if (c === null || c > 0) return `新事實 ${nf.id} 的開始（${second.at}）晚於結束（${nf.own_valid_to}）`;
  }
  const b = supersedeBlocker(db, old, second.at, { exceptOp });
  return b === null ? null : `事實 ${old.id} 在 ${second.at} 仍被${b === 'own' ? '它自帶的結束' : `事件 ${b}`}擋住`;
}

// double_supersede 的決議。被擱置的操作（held_json）是 supersede（一筆事件），或版本 2 remember、第三輪起也有版本 1 remember
// （supersedes 每一條一筆事件，全部 held）。回 true 表示已解決；false 維持待決並更新說明，資料庫不變（整筆在 SAVEPOINT 裡）。
// 每一筆 held 的事件，擋住它的在決議當下重新認（第三輪 2：每一條都重查時間先後與目標狀態，任一條不過整筆不套）：
//   - 對象有別的操作寫的生效取代（不論有沒有時間）：take_second 先查那筆取代的新事實有沒有被引用（第三輪 3：本次這筆自己的事件也算，
//     有就不撤），撤下之後重查；keep_both 讓後到者改接在那筆取代的新事實之後，重查（第三輪 6：同一筆的另一條已經接上同一個新事實時，
//     這條記 ignored，不被自己擋住、也不留兩筆生效的取代）。
//   - 沒有生效的取代：supersede 的話是被失效或自帶的結束擋住，兩種改採都不適用，只能保留先到者；
//     remember 的話這一條本來就沒被擋：舊事實已經結束的照 UPDATE 規則記 ignored，否則重查先後（時間點可能被移動過）才生效。
//   最後核對每一筆要生效的事件，對象都還生效（撤下的、held 的不行）。
RESOLVERS.double_supersede = (db, row, choice) => {
  if (choice !== 'take_second' && choice !== 'keep_both') return false;
  const held = JSON.parse(row.held_json);
  const opId = String(held.id);
  const lenient = held.type === 'remember';
  const note = (msg) => {
    run(db, 'UPDATE conflicts SET detail = ? WHERE id = ?', msg, row.id);
    return false;
  };
  const seconds = all(db, "SELECT * FROM fact_events WHERE op_id = ? AND status = 'held' ORDER BY id", opId);
  if (!seconds.length) return note('被擱置的取代沒有事件可以改（資料有誤），這次選擇不生效');
  const nfId = seconds[0].by_fact;
  const nf = get(db, 'SELECT * FROM facts WHERE id = ?', nul(nfId));
  db.exec('SAVEPOINT ds_resolve');
  const fail = (msg, related = []) => {
    db.exec('ROLLBACK TO ds_resolve');
    db.exec('RELEASE ds_resolve');
    if (related.length) addRelatedFacts(db, row.id, related);
    return note(msg);
  };
  const touched = new Set();
  for (const second of seconds) {
    const old = get(db, 'SELECT * FROM facts WHERE id = ?', second.fact_id);
    if (!old) return fail(`事實 ${second.fact_id} 不存在，這次選擇不生效（維持待決）`);
    if (old.status !== 'active') return fail(`要取代的事實 ${old.id} 目前沒有生效（${old.status}），這次選擇不生效（維持待決）`);
    const first = activeSupersedes(db, old.id).find((e) => e.op_id !== opId);
    if (!first) {
      if (!lenient) {
        return fail(`擋住它的是失效或事實自帶的結束（${row.against}），不是另一筆取代：改採後到者、兩者都留都不適用，只能保留先到者`);
      }
      if (!blank(old.valid_to)) {
        run(db, "UPDATE fact_events SET status = 'ignored' WHERE id = ?", second.id);
        continue;
      }
      const why = supersedeRecheck(db, old, second, nf, { lenient, exceptOp: opId });
      if (why) return fail(`重查沒被擋住的那條（事實 ${old.id}）：${why}；這次選擇不生效（維持待決）`);
      run(db, "UPDATE fact_events SET status = 'active' WHERE id = ?", second.id);
      touched.add(old.id);
      continue;
    }
    if (choice === 'take_second') {
      // 撤下先到者之前重查依賴：先到的新事實已被引用（含這筆自己的其他事件）就不撤，維持待決並留說明
      const deps = factDependents(db, first.by_fact, first.id);
      if (deps.length) {
        // 依賴寫回衝突的相關事實（事件換成它兩端的事實），列清單時照可見範圍判斷（第四輪 1）
        // 照依賴的種類轉換（第五輪 2：不憑同 id 猜，事實與事件可能同名）
        const depFacts = deps.flatMap((x) => {
          if (x.kind === 'fact') return [x.id];
          const e = get(db, 'SELECT fact_id, by_fact FROM fact_events WHERE id = ?', x.id);
          return e ? [e.fact_id, e.by_fact] : [];
        });
        return fail(`改採後到者要撤下先到的新事實 ${first.by_fact}，但它已經被 ${deps.map((x) => `${x.kind === 'fact' ? '事實' : '事件'} ${x.id}`).join('、')} 引用；撤下會讓這些引用失去依據，這次選擇不生效（維持待決）。`
          + '可以改選 keep_both（後到者改成取代先到者的新事實），或保留先到者', [first.by_fact, ...depFacts]);
      }
      run(db, "UPDATE fact_events SET status = 'ignored' WHERE id = ?", first.id);
      run(db, "UPDATE facts SET status = 'held', held_by = ? WHERE id = ?", row.id, nul(first.by_fact));
      const why = supersedeRecheck(db, get(db, 'SELECT * FROM facts WHERE id = ?', old.id), second, nf, { lenient, exceptOp: opId });
      if (why) return fail(`撤下先到者之後重查：${why}；這次選擇不生效（維持待決）`);
      run(db, "UPDATE fact_events SET status = 'active' WHERE id = ?", second.id);
      touched.add(old.id);
    } else {
      const fa = get(db, 'SELECT * FROM facts WHERE id = ?', nul(first.by_fact));
      if (!fa || fa.status !== 'active') return fail(`先到的新事實 ${first.by_fact} 沒有生效，不能接在它後面`);
      const why = supersedeRecheck(db, fa, second, nf, { lenient, exceptOp: opId });
      if (why) return fail(`兩者都留要讓後到者改成取代 ${fa.id}：${why}；這次選擇不生效（維持待決）`);
      const mine = activeSupersedes(db, fa.id).some((e) => e.op_id === opId);
      run(db, 'UPDATE fact_events SET fact_id = ?, status = ? WHERE id = ?', fa.id, mine ? 'ignored' : 'active', second.id);
      touched.add(old.id);
      touched.add(fa.id);
    }
  }
  // 要生效的事件，對象都還生效（同一筆裡前面撤下的事實、held 的事實都不行）
  for (const e of all(db, "SELECT * FROM fact_events WHERE op_id = ? AND status = 'active' ORDER BY id", opId)) {
    const f = get(db, 'SELECT status FROM facts WHERE id = ?', e.fact_id);
    if (f && f.status !== 'active') return fail(`事件 ${e.id} 的對象 ${e.fact_id} 在這次決議裡被撤下（${f.status}），這次選擇不生效（維持待決）`);
  }
  run(db, "UPDATE facts SET status = 'active', held_by = NULL WHERE id = ?", nul(nfId));
  for (const id of touched) refreshCache(db, id);
  db.exec('RELEASE ds_resolve');
  return true;
};

// ---- 時間點的引用計數與先後檢查（7b 設計補充第 7 點）----
// 版本 2 的事件（active、held）引用的時間點不能移除。版本 1 的事件不算：版本 1 的整份清單拿掉點的結果要跟以前一樣；
// 版本 1 生效中的終止已經在 facts.valid_to 裡被算到。
REF_COUNTERS.push((db, space, id) => get(db,
  "SELECT COUNT(*) AS n FROM fact_events WHERE space = ? AND at = ? AND src = 'v2' AND status IN ('active', 'held')", space, id).n);
// 第二輪 I2：涉及版本 2 事件的事實（任何狀態的版本 2 事件以它為對象），own_valid_to 也算引用：快取被取代蓋過之後，
// 原本的結束點不在 valid_to 裡，沒有這條就能被移除，留下指向不存在時間點的 own_valid_to（決議撤下取代時快取要退回它）。
// 只有版本 1 事件的事實不算：版本 1 重播的結果跟 7a 相同。
// 第三輪 4：版本 2 以上建立的事實（created_v >= 2）不論之後的事件版本，own_valid_to 一律算引用（版本 1 的失效蓋過結束點之後也一樣）。
REF_COUNTERS.push((db, space, id) => get(db,
  `SELECT COUNT(*) AS n FROM facts WHERE space = ? AND own_valid_to = ?
     AND (created_v >= 2 OR EXISTS (SELECT 1 FROM fact_events v WHERE v.fact_id = facts.id AND v.src = 'v2'))`, space, id).n);

// 換成新的排名之後，事件的先後會不會出問題（設計 5.1：所有引用它的事實與事件的先後關係都不變才允許）：
//   生效中的事件（active、route 為空的 end／supersede）排到事實的開始之前；或某條事實「最早的終止」換成另一筆（主線快取會跟事件不一致）。
// 舊排名下本來就早於開始的不算（較早的程式寫的）。pointId：只看跟這個點有關的事實。回說明或 null。
// 只看有版本 2 事件（src = 'v2'，任何狀態）的事實：只有版本 1 事件的事實照 7a 的規則（facts.valid_to 的先後檢查），
// 版本 1 在沒有衝突紀錄時重播結果不變（性質測試的對照模型不認得事件）。
const HAS_V2 = "EXISTS (SELECT 1 FROM fact_events v WHERE v.fact_id = facts.id AND v.src = 'v2')";
export function eventOrderProblem(db, space, was, now, pointId = null) {
  const facts = pointId == null
    ? all(db, `SELECT * FROM facts WHERE space = ? AND ${HAS_V2} AND (id IN (SELECT fact_id FROM fact_events WHERE space = ? AND status = 'active'
        AND kind IN ('end', 'supersede')) OR (own_valid_to IS NOT NULL AND own_valid_to != '')) ORDER BY id`, space, space)
    : all(db, `SELECT * FROM facts WHERE space = ? AND ${HAS_V2} AND (valid_from = ? OR own_valid_to = ? OR id IN (SELECT fact_id FROM fact_events
        WHERE space = ? AND at = ? AND status = 'active' AND kind IN ('end', 'supersede'))) ORDER BY id`, space, pointId, pointId, space, pointId);
  for (const f of facts) {
    const terms = activeTerms(db, f.id);
    if (!terms.length) continue;
    if (!blank(f.valid_from)) {
      for (const e of terms) {
        const [a, b] = [now.get(f.valid_from), now.get(e.at)];
        if (a === undefined || b === undefined || b >= a) continue;
        const [x, y] = [was.get(f.valid_from), was.get(e.at)];
        if (x !== undefined && y !== undefined && y < x) continue;
        return `事件 ${e.id} 的時間點（${e.at}）會早於事實 ${f.id} 的開始（${f.valid_from}）`;
      }
    }
    const pick = (rank) => {
      const c = cacheOfTerms(terms, f, rank);
      return c.id;
    };
    const [before, after] = [pick(was), pick(now)];
    if (before !== after) return `事實 ${f.id} 最早的終止會從 ${before} 換成 ${after}（主線快取會跟事件不一致）`;
  }
  // C1：更正的新事實，沿用的終止跟自己的終止誰最早也不能換
  const heirs = all(db, `SELECT DISTINCT f.* FROM facts f JOIN fact_events e ON e.by_fact = f.id AND e.kind = 'correct' AND e.status = 'active'
    WHERE f.space = ? ORDER BY f.id`, space);
  for (const f of heirs) {
    const inh = inheritedTerm(db, f);
    if (!inh || blank(inh.at)) continue;
    if (pointId != null && ![f.own_valid_to, inh.at].includes(pointId) && !activeTerms(db, f.id).some((e) => e.at === pointId)) continue;
    const terms = [...activeTerms(db, f.id), { id: `沿用 ${inh.via}`, at: inh.at, hlc: '', inherited: true }];
    if (terms.length < 2 && blank(f.own_valid_to)) continue;
    const [before, after] = [cacheOfTerms(terms, f, was).id, cacheOfTerms(terms, f, now).id];
    if (before !== after) return `事實 ${f.id} 最早的終止會從 ${before} 換成 ${after}（主線快取會跟事件不一致）`;
  }
  return null;
}
function cacheOfTerms(terms, fact, rank) {
  const xs = terms.map((e) => ({ id: e.id, key: [...timeKey(rank, e.at), 0, e.hlc ?? '', e.inherited ? '' : e.id] }));
  if (!blank(fact.own_valid_to)) xs.push({ id: `自帶的結束 ${fact.own_valid_to}`, key: [...timeKey(rank, fact.own_valid_to), 1, '', ''] });
  xs.sort((a, b) => cmpKey(a.key, b.key));
  return xs[0];
}
ORDER_CHECKS.push((db, space, rank, pointId) => eventOrderProblem(db, space, rankFor(db, space) ?? new Map(), rank, pointId));
LIST_CHECKS.push((db, space, was, now) => eventOrderProblem(db, space, was, now));
