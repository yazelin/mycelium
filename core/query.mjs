// 查詢與想起：所有讀取都先過「可見範圍」濾網，沒有被允許的紀錄一律不回傳。
// 內部介面：公開入口是 openStore 回傳的 Store（會在每次查詢前檢查庫的格式版本）；
// 這裡匯出的函式被直接呼叫時不做版本檢查。
// 這一層不呼叫任何模型；以名字比對、事實圖走訪、全文搜尋組出給模型看的中文段落。
import { nameKey } from './names.mjs';
import { cmpTime, activeAt, rankOf } from './time.mjs';
import { REF_KINDS } from './refs.mjs';
import { toUnit, workOf, workChain, workIdOf } from './units.mjs';
import { checkAudience } from './apply.mjs';
import { framed, isBelief } from './beliefs.mjs';
import { whoKnows, knowledgeOf, casebook } from './casebook.mjs';
import { sceneBrief, openThreads } from './brief.mjs';
import { caseCheck } from './casecheck.mjs';
import { findRoute, hasRoutes } from './routes.mjs';

// 引用種類的登記表（定義與說明在 refs.mjs）。呈現時依事實的 object_kind 到這張表取顯示名稱。
export { REF_KINDS };

const get = (store, sql, ...p) => store.db.prepare(sql).get(...p);
const all = (store, sql, ...p) => store.db.prepare(sql).all(...p);

export function spaceRow(store, space) {
  const row = get(store, 'SELECT * FROM spaces WHERE id = ?', space);
  if (!row) throw new Error(`找不到空間：${space}`);
  if (typeof row.chapters_json === 'string') row.chapters = JSON.parse(row.chapters_json);
  else row.chapters = row.chapters ?? [];
  return row;
}

// 可見範圍標籤一律字串完全相同才算數：person: 的對象不經 resolve，
// 合併後原帳號的私下紀錄不會擴散給合併後的整個人物。
export function visibility(store, audiences, who) {
  if (!Array.isArray(audiences) || audiences.length === 0) {
    throw new Error(`${who} 要指定能看哪些可見範圍`);
  }
  const allowed = new Set(audiences);
  return (row) => allowed.has(row.audience);
}

// 舊資料可能帶著章節清單裡沒有的章節：這種紀錄的時間無法判定，查詢時略過並 warn 一次（不讓整個查詢丟錯）。
function timeKnown(store, sp, row, keys) {
  if (sp.time_axis !== 'chapter') return true;
  const rank = rankOf(sp);
  for (const k of keys) {
    const v = row[k];
    if (v == null || v === '' || rank.has(v)) continue;
    store._warnedChapters ??= new Set();
    const tag = `${sp.id}:${v}`;
    if (!store._warnedChapters.has(tag)) {
      store._warnedChapters.add(tag);
      console.warn(`略過章節不在清單裡的紀錄（未知的章節：${v}，空間 ${sp.id}）`);
    }
    return false;
  }
  return true;
}

const quoteFts = (q) => `"${String(q).normalize('NFKC').replace(/"/g, '""')}"`;
const chars = (s) => [...s];

// 7b：只有 status = active 的事實會被查到（supersede 被擱置的新事實、決議時被撤下的先到者是 held）。
// 所有查詢共用：visibleFacts、search 的事實分支、renderObject（客體）、cleanFact（superseded_by）、getUnit。舊資料沒有 status 欄的值視為 active。
const live = (f) => f != null && (f.status == null || f.status === 'active');

// Task 8：作品範圍與更正濾網（計畫 Task 8「7b 之後的更新」第 6 點）。查詢給了 work = W：chain 是 W 與它的 based_on 鏈。
//   範圍外：事實的 work 非空而且不在 chain 裡，不回傳（客體是範圍外的事實時跟看不到一樣，整條不呈現）。
//   已被更正：corrected_by 非空（不分作品的生效更正），或給了 W 而有 work 在 chain 裡的生效更正，不回傳。
//   第三輪：給了 W 時，更正的新事實若被鏈上範圍較具體的另一筆更正蓋過（最具體範圍勝出），也不回傳。
// work 可以給作品的 id 或標題（units.mjs 的 workIdOf）。沒給 work 不做作品過濾。範圍掛在 isVisible 函式上（isVisible.scope），跟可見範圍一起傳到每一道濾網。
export function scopeOf(store, space, work) {
  if (work == null) return { chain: null };
  const id = workIdOf(store.db, space, work);
  const u = typeof id === 'string' ? get(store, 'SELECT kind FROM units WHERE id = ? AND space = ?', id, space) : null;
  if (!u || u.kind !== 'work') throw new Error(`作品範圍（work）要是這個空間的作品：${JSON.stringify(work)}`);
  return { chain: new Set(workChain(store.db, id)) };
}
export function scoped(isVisible, sc) {
  isVisible.scope = sc;
  return isVisible;
}
export function outOfScope(f, sc) {
  return sc?.chain != null && f.work != null && f.work !== '' && !sc.chain.has(f.work);
}
// 整批過濾前先記下有更正、取代連結的事實：不在裡面的一定沒被作品範圍的更正影響，不必逐條查。
// 只在一次查詢內有效（sc 每次查詢新建）；單筆檢查不建這份名單。
function markTouched(store, sc) {
  if (sc?.chain == null || sc.touched) return;
  sc.touched = new Set(all(store, `SELECT fact_id AS id FROM fact_events WHERE kind = 'correct' AND status = 'active'
    UNION SELECT by_fact FROM fact_events WHERE kind IN ('correct', 'supersede') AND status = 'active' AND by_fact IS NOT NULL`).map((r) => r.id));
}
export function corrected(db, f, sc) {
  if (f.corrected_by != null && f.corrected_by !== '') return true;
  if (sc?.chain == null) return false;
  if (sc.touched && !sc.touched.has(f.id)) return false;
  if (db.prepare("SELECT work FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND work IS NOT NULL")
    .all(f.id).some((e) => sc.chain.has(e.work))) return true;
  return overridden(db, f, sc);
}
// 第三輪（主控 12-09 裁定「最具體範圍勝出」，待亞澤確認）：f 是某筆生效更正的新事實，而被更正的那條事實在作品鏈上
// 另有範圍較具體的生效更正（鏈上越前面越具體，不分作品最寬）：在這個範圍裡 f 被蓋過，跟已被更正一樣不呈現。
// 第四輪 K1：沿著更正鏈一路往上（f → 它更正的事實 → 那條更正的事實 …），鏈上每一層都比：任何一層走的那筆更正
// 在那一層有更具體的兄弟更正，整支都被蓋過。舊事實本身已經被那筆較具體的更正濾掉。不帶 work 的查詢不做這一步。
function overridden(db, f, sc) {
  return overrideOf(db, sc, f.id, null) !== null;
}
// 沿更正、取代兩種連結往上找蓋過 cur 的那條：回 { by }（蓋過它的那筆更正的新事實，只撤回時是 null）或 null。
// edge：cur 還沒寫入時，它跟上一層的更正連結 { fact_id, work }（第五輪 I-1：Store 寫入前判斷）。
function overrideOf(db, sc, cur, edge) {
  const order = [...sc.chain];
  const rank = (w) => (w == null ? order.length : order.indexOf(w));
  const seen = new Set();
  const scopedCors = (id) => db.prepare("SELECT work, by_fact FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND work IS NOT NULL")
    .all(id).map((o) => ({ ...o, r: order.indexOf(o.work) })).filter((o) => o.r >= 0);
  while (cur != null && !seen.has(cur)) {
    seen.add(cur);
    const e = edge ?? db.prepare("SELECT fact_id, work FROM fact_events WHERE by_fact = ? AND kind = 'correct' AND status = 'active' ORDER BY hlc, id LIMIT 1").get(cur);
    edge = null;
    if (e) {
      const mine = rank(e.work ?? null);
      const narrower = mine >= 0 ? scopedCors(e.fact_id).filter((o) => o.r < mine).sort((x, y) => x.r - y.r)[0] : undefined;
      if (narrower) return { by: narrower.by_fact ?? null };
      cur = e.fact_id;
      continue;
    }
    // 第四輪 I-a：cur 是取代來的新事實。前一條 p 在這個範圍最具體的作品範圍更正，它的新事實自己有取代（這部作品有自己的時間線，
    // 不沿用 p 的終止，events.mjs 的 inheritedTerm）：p 往下的取代在這個範圍整支不呈現。
    const s = db.prepare(`SELECT fact_id FROM fact_events WHERE by_fact = ? AND kind = 'supersede' AND status = 'active' AND (route IS NULL OR route = '')
      ORDER BY hlc, id LIMIT 1`).get(cur);
    if (!s) return null;
    // R4-M2 性質測試找到：p 的更正鏈往下（範圍在鏈上最具體的優先，再來是不分作品的）任何一層是作品範圍的更正、新事實自己有取代，
    // 都是這部作品自己的時間線（那條新事實不沿用上一層的終止）。
    const hid = ownTimelineBelow(db, order, s.fact_id);
    if (hid != null) return { by: hid };
    cur = s.fact_id;
  }
  return null;
}
// 從 p 沿更正往下走到查詢 order（作品鏈）呈現的那一版：每層挑範圍在鏈上最具體的更正，沒有就挑不分作品的。
// 走到某層是作品範圍的更正、新事實自己有取代，回那條新事實；沒有回 null。
function ownTimelineBelow(db, order, p) {
  const seen = new Set([p]);
  let cur = p;
  for (;;) {
    const cors = db.prepare("SELECT work, by_fact FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' ORDER BY hlc, id").all(cur);
    const scoped = cors.filter((c) => c.work != null && order.includes(c.work)).sort((a, b) => order.indexOf(a.work) - order.indexOf(b.work))[0];
    const next = scoped ?? cors.find((c) => c.work == null);
    if (!next || next.by_fact == null || seen.has(next.by_fact)) return null;
    if (scoped && db.prepare(`SELECT 1 FROM fact_events WHERE fact_id = ? AND kind = 'supersede' AND status = 'active'
      AND (route IS NULL OR route = '') LIMIT 1`).get(next.by_fact)) return next.by_fact;
    cur = next.by_fact;
    seen.add(cur);
  }
}
// 第五輪 I-1：對 oldFactId 做範圍 scopeWork 的更正，新事實（作品 newWork）在 newWork 的查詢裡會不會被蓋過。
// 回 { by } 或 null；新事實不分作品（到處都看得到）時不判斷，回 null。
export function correctionOverride(db, oldFactId, scopeWork, newWork) {
  if (newWork == null || newWork === '') return null;
  const chain = workChain(db, newWork);
  const ov = overrideOf(db, { chain: new Set(chain) }, `(新事實)`, { fact_id: oldFactId, work: scopeWork ?? null });
  if (!ov || ov.by == null) return ov;
  // 複審四 R4-M1：蓋過它的那條自己又被更正時，往下追到那部作品現行的新事實（範圍在鏈上最具體的優先，再來是不分作品的）。
  // path 是一路經過的新事實（給 Store 逐一核對可見範圍）；途中是撤回就沒有現行的新事實，by 改成 null。
  const path = [ov.by];
  const seen = new Set(path);
  let cur = ov.by;
  for (;;) {
    const cors = db.prepare("SELECT work, by_fact FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' ORDER BY hlc, id").all(cur);
    const scoped = cors.filter((c) => c.work != null && chain.includes(c.work)).sort((a, b) => chain.indexOf(a.work) - chain.indexOf(b.work))[0];
    const next = scoped ?? cors.find((c) => c.work == null);
    if (!next) break;
    if (next.by_fact == null || seen.has(next.by_fact)) return { by: null, path };
    cur = next.by_fact;
    seen.add(cur);
    path.push(cur);
  }
  return { by: cur, path };
}
// 這條事實本身能不能出現在查詢結果：生效、看得到、在作品範圍內、沒被更正
export function shown(store, f, isVisible) {
  return !framed(f) && live(f) && isVisible(f, 'fact') && !outOfScope(f, isVisible.scope) && !corrected(store.db, f, isVisible.scope);
}
// 第三輪 C2：輸出裡指向別條事實的欄位，目標要整筆看得到才帶 id：生效、可見範圍、客體引用鏈逐層看得到（同 renderObject）。
export function wholeSeen(store, g, isVisible) {
  return live(g) && isVisible(g, 'fact') && (!g.object_fact || renderObject(store, g, isVisible).ok);
}
// 待審閱的標記只追三層客體鏈（計畫 Task 8「7b 之後的更新」第 6 點）
const REVIEW_DEPTH = 3;

// 主體是不是實體（舊資料沒有 subject_kind，一律是實體）。主體是敘事單位的事實不進「以人物為主體」的查詢。
const entitySubject = (f) => f.subject_kind == null || f.subject_kind === 'entity';

// 主體的顯示名稱：實體用（合併後的）名稱，其他種類到登記表取（敘事單位是標題）。
export function subjectLabel(store, f) {
  if (entitySubject(f)) return get(store, 'SELECT name FROM entities WHERE id = ?', store.resolve(f.subject_id))?.name ?? f.subject_id;
  return REF_KINDS[f.subject_kind]?.label(store.db, f.subject_id, f.space) ?? f.subject_id;
}

// 事實的賓語：實體名、文字、另一條事實（被引用的事實不可見就整條不呈現），或登記表裡其他種類的顯示名稱
// （敘事單位是標題、時間點是 label）。前兩個分支看舊欄位（實體、事實仍會回填），其餘依 object_kind 查登記表。
// Task 8：被引用的事實在作品範圍外，跟看不到一樣整條不呈現；被引用的事實已被更正，照樣呈現（用更正前的句子），
// 回 needsReview: true（三層客體鏈之內）。
export function renderObject(store, f, isVisible, depth = 1) {
  if (f.object_entity) {
    const e = get(store, 'SELECT name FROM entities WHERE id = ?', store.resolve(f.object_entity));
    return { ok: true, text: e?.name ?? f.object_entity };
  }
  if (f.object_fact) {
    const g = get(store, 'SELECT * FROM facts WHERE id = ?', f.object_fact);
    if (!g || !live(g) || !isVisible(g, 'fact') || outOfScope(g, isVisible.scope)) return { ok: false };
    const inner = renderObject(store, g, isVisible, depth + 1);
    if (!inner.ok) return { ok: false };
    const needsReview = (depth <= REVIEW_DEPTH && corrected(store.db, g, isVisible.scope)) || !!inner.needsReview;
    return { ok: true, text: `「${subjectLabel(store, g)}${g.predicate}${inner.text ?? ''}」`, ...(needsReview ? { needsReview } : {}) };
  }
  if (f.object_ref != null && Object.hasOwn(REF_KINDS, f.object_kind ?? '')) {
    return { ok: true, text: REF_KINDS[f.object_kind].label(store.db, f.object_ref, f.space) ?? f.object_ref };
  }
  return { ok: true, text: f.object_text ?? '' };
}

// 最終審查 I2：寫入端（remember 回傳的同類候選）共用查詢的客體鏈檢查。audiences 是這次看得到的可見範圍，
// sc 是作品範圍（{ chain }）。客體鏈任一層看不到、不生效（退回、擱置）、在作品範圍外，就回 false，呼叫者整條排除。
export function objectChainSeen(store, f, audiences, sc = { chain: null }) {
  if (!f.object_fact) return true;
  const allowed = new Set(audiences);
  return renderObject(store, f, scoped((row) => allowed.has(row.audience), sc)).ok;
}

// 輸出前把指向看不到的紀錄的欄位清成 null（只改輸出的副本，不動資料庫）。
function cleanFact(store, f, isVisible) {
  // 說詞與信念的欄位只在用到時才出現，一般事實的輸出跟以前相同
  if (f.stance === 'fact' && !f.content_only && f.contradicts == null) {
    const { stance, content_only, contradicts, ...plain } = f;
    return cleanRefs(store, f, plain, isVisible);
  }
  const out = { ...f };
  if (out.stance === 'fact') delete out.stance;
  if (!out.content_only) delete out.content_only;
  if (out.contradicts == null || !wholeSeen(store, get(store, 'SELECT * FROM facts WHERE id = ?', out.contradicts) ?? {}, isVisible)) delete out.contradicts;
  return cleanRefs(store, f, out, isVisible);
}
function cleanRefs(store, f, out, isVisible) {
  if (out.superseded_by) {
    const g = get(store, 'SELECT * FROM facts WHERE id = ?', out.superseded_by);
    if (!g || !shown(store, g, isVisible) || !wholeSeen(store, g, isVisible)) out.superseded_by = null;
  }
  if (out.source_episode) {
    const ep = get(store, 'SELECT id, audience, body FROM episodes WHERE id = ?', out.source_episode);
    if (!ep || !isVisible(ep, 'episode')) out.source_episode = null;
  }
  if (out.object_fact) {
    const g = get(store, 'SELECT * FROM facts WHERE id = ?', out.object_fact);
    if (!g || !wholeSeen(store, g, isVisible)) {
      out.object_fact = null;
      if (out.object_ref === f.object_fact) out.object_ref = null;
    }
  }
  // Task 8：客體鏈（三層內）有被更正的事實：標待審閱（只在成立時加這個欄位）
  if (f.object_fact && renderObject(store, f, isVisible).needsReview) out.needs_review = true;
  return out;
}

// 取出某空間所有可見的事實（並丟掉內容引用了不可見事實的那些）。
// subjects：只要這些實體當主體的事實（走主體索引，不掃整個空間）。
export function visibleFacts(store, space, isVisible, subjects) {
  const sp = spaceRow(store, space);
  if (!subjects) markTouched(store, isVisible.scope);
  const rows = subjects
    ? all(store, `SELECT * FROM facts WHERE space = ? AND subject_kind = 'entity'
        AND subject_id IN (${subjects.map(() => '?').join(',')})`, space, ...subjects)
    : all(store, 'SELECT * FROM facts WHERE space = ?', space);
  return rows.filter((f) => {
    if (!shown(store, f, isVisible)) return false;
    if (!timeKnown(store, sp, f, ['valid_from', 'valid_to'])) return false;
    if (f.object_fact && !renderObject(store, f, isVisible).ok) return false;
    return true;
  }).map((f) => cleanFact(store, f, isVisible));
}

// 合併後是同一人的所有 id（自己加上一路併進來的）。
function idsResolvingTo(store, space, rid) {
  const ids = [rid];
  for (const r of all(store, 'SELECT id FROM entities WHERE space = ? AND merged_into IS NOT NULL', space)) {
    if (r.id !== rid && store.resolve(r.id) === rid) ids.push(r.id);
  }
  return ids;
}

// 一次查詢內記住 resolve 的結果：查詢不寫資料庫，合併狀態在這段時間內不變。
function memoized(store) {
  const cache = new Map();
  const view = Object.create(store);
  view.resolve = (id) => {
    if (!cache.has(id)) cache.set(id, store.resolve(id));
    return cache.get(id);
  };
  return view;
}

function entityRow(store, id) {
  return get(store, 'SELECT id, space, type, name, summary FROM entities WHERE id = ?', id);
}

export function getEntity(store, space, id, { at, audiences, work } = {}) {
  const sp = spaceRow(store, space);
  const isVisible = scoped(visibility(store, audiences, 'getEntity'), scopeOf(store, space, work));
  const rid = store.resolve(id);
  const entity = entityRow(store, rid);
  if (!entity || entity.space !== space) return null;
  const aliases = all(store, 'SELECT * FROM aliases WHERE space = ?', space)
    .filter((a) => store.resolve(a.entity_id) === rid && isVisible(a))
    .map((a) => ({ id: a.id, alias: a.alias, platform: a.platform, isHandle: !!a.is_handle }));
  const mine = visibleFacts(store, space, isVisible, idsResolvingTo(store, space, rid));
  const activeFacts = [];
  const pastFacts = [];
  for (const f of mine) {
    if (activeAt(sp, f, at ?? null)) activeFacts.push(f);
    else if (f.valid_to && (f.valid_from == null || f.valid_from === '' || at == null
      || cmpTime(sp, f.valid_from, at) <= 0)) pastFacts.push(f);
  }
  return { entity, aliases, activeFacts, pastFacts };
}

function sortByTime(sp, facts) {
  return [...facts].sort((a, b) => {
    const x = a.valid_from || null;
    const y = b.valid_from || null;
    if (x == null || y == null) return x == null && y == null ? 0 : x == null ? -1 : 1;
    return cmpTime(sp, x, y);
  });
}

export function timeline(store, space, { entityId, audiences, work } = {}) {
  const sp = spaceRow(store, space);
  const isVisible = scoped(visibility(store, audiences, 'timeline'), scopeOf(store, space, work));
  let facts = visibleFacts(store, space, isVisible);
  if (entityId) {
    const rid = store.resolve(entityId);
    if (entityRow(store, rid)?.space !== space) return [];
    facts = facts.filter((f) => (entitySubject(f) && store.resolve(f.subject_id) === rid)
      || (f.object_entity && store.resolve(f.object_entity) === rid));
  }
  return sortByTime(sp, facts);
}

// 從 seeds 沿事實走 hops 層；回傳碰到的實體集合與走過的（可見、當下成立的）事實。
function walk(store, sp, space, seeds, { hops, at, isVisible }) {
  const facts = visibleFacts(store, space, isVisible).filter((f) => activeAt(sp, f, at ?? null));
  const spaceOf = new Map();
  const inSpace = (id) => {
    if (!spaceOf.has(id)) spaceOf.set(id, get(store, 'SELECT space FROM entities WHERE id = ?', id)?.space ?? null);
    return spaceOf.get(id) === space;
  };
  const reached = new Map(); // id -> 層數
  for (const s of seeds) reached.set(s, 0);
  const used = new Map();
  let frontier = [...seeds];
  // hops = 0：只取種子本身當主詞的事實
  const layers = Math.max(hops, 0);
  for (let layer = 1; layer <= Math.max(layers, 1); layer++) {
    const next = [];
    for (const f of facts) {
      const sub = entitySubject(f) ? store.resolve(f.subject_id) : null; // 主體是敘事單位的事實不當成人物之間的關係
      const obj = f.object_entity ? store.resolve(f.object_entity) : null;
      const subIn = sub != null && frontier.includes(sub);
      const objIn = obj != null && frontier.includes(obj);
      if (layers === 0 ? !subIn : !(subIn || objIn)) continue;
      used.set(f.id, f);
      if (layers === 0) continue;
      for (const other of [sub, obj]) {
        // Task 13：只有這個空間的實體才算走到（別的空間的實體不進 reached、不當下一層的出發點）
        if (other != null && !reached.has(other) && inSpace(other)) { reached.set(other, layer); next.push(other); }
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return { reached, facts: [...used.values()] };
}

export function neighbors(store, space, entityId, { hops = 1, at, audiences, work } = {}) {
  const sp = spaceRow(store, space);
  const isVisible = scoped(visibility(store, audiences, 'neighbors'), scopeOf(store, space, work));
  const rid = store.resolve(entityId);
  if (entityRow(store, rid)?.space !== space) return { entities: [], facts: [] };
  const { reached, facts } = walk(store, sp, space, [rid], { hops, at, isVisible });
  const entities = [...reached.entries()].filter(([id]) => id !== rid)
    .map(([id, distance]) => ({ ...entityRow(store, id), distance })).filter((e) => e.id);
  return { entities, facts };
}

// ---- 精簡輸出（brief）：給 AI 和人讀的一行一筆（主詞、內容、時間、id），不帶內部欄位 ----
// maxChars 是整段字數上限，放不下的寫明還有幾筆。
const GRADE = { proposed: '（未定案）', decided: '（定案）' };
export function factLine(store, sp, f, isVisible, { subject = true, time = true } = {}) {
  const f0 = get(store, 'SELECT * FROM facts WHERE id = ?', f.id); // 顯示要用原始列：回傳用的那份已經清掉看不到的引用
  const when = !time ? '' : f0.valid_from ? `（自 ${timeText(store, sp, f0.valid_from)}${f0.valid_to ? `，到 ${timeText(store, sp, f0.valid_to)} 為止` : ''}）`
    : f0.valid_to ? `（到 ${timeText(store, sp, f0.valid_to)} 為止）` : '';
  return `- ${subject ? `${subjectLabel(store, f0)}　` : ''}${f0.predicate}：${renderObject(store, f0, isVisible).text}${when}${GRADE[f0.canon] ?? ''}${f.needs_review ? '（待審閱）' : ''} [${f.id}]`;
}
function fit(lines, maxChars, empty = '沒有找到') {
  const out = [];
  let used = 0;
  for (const l of lines) {
    const n = chars(l).length + 1;
    if (out.length && used + n > maxChars) break;
    out.push(l);
    used += n;
  }
  const left = lines.length - out.length;
  return { count: lines.length, shown: out.length,
    text: [...(lines.length ? out : [empty]), ...(left ? [`（還有 ${left} 筆放不下，調大 maxChars，或用 at、更精確的詞縮小範圍）`] : [])].join('\n') };
}
const BRIEF_CHARS = 6000;
const slim = (e) => ({ id: e.id, type: e.type, name: e.name, ...(e.summary ? { summary: e.summary } : {}) });
const lineView = (store, space, name, { audiences, work }) => [spaceRow(store, space), scoped(visibility(store, audiences, name), scopeOf(store, space, work))];

export function search(store, space, query, { brief = false, maxChars = BRIEF_CHARS, ...opts } = {}) {
  const hits = searchHits(store, space, query, opts);
  if (!brief) return hits;
  const [sp, isVisible] = lineView(store, space, 'search', opts);
  return fit(hits.map((h) => (h.kind === 'entity' ? `- 〔人事物〕${h.name}${h.text === h.name ? '' : `：${h.text}`} [${h.id}]`
    : h.kind === 'episode' ? `- 〔片段〕${h.text} [${h.id}]` : factLine(store, sp, h.fact, isVisible))), maxChars);
}
// 人物：現在（或 at）成立的在前，已經結束的在後
export function entityBrief(store, space, id, { maxChars = BRIEF_CHARS, ...opts } = {}) {
  const r = getEntity(store, space, id, opts);
  if (!r) return null;
  const [sp, isVisible] = lineView(store, space, 'getEntity', opts);
  const line = (f) => factLine(store, sp, f, isVisible, { subject: !(entitySubject(f) && store.resolve(f.subject_id) === r.entity.id) });
  return { entity: slim(r.entity), aliases: r.aliases.map((a) => a.alias), active: r.activeFacts.length, past: r.pastFacts.length,
    ...fit([...r.activeFacts.map(line), ...r.pastFacts.map((f) => line(f).replace(/^- /u, '- 〔已結束〕'))], maxChars, '沒有紀錄') };
}
export function timelineBrief(store, space, { maxChars = BRIEF_CHARS, ...opts } = {}) {
  const [sp, isVisible] = lineView(store, space, 'timeline', opts);
  return fit(timeline(store, space, opts).map((f) => `- ${f.valid_from ? timeText(store, sp, f.valid_from) : '一直'}　${factLine(store, sp, f, isVisible).slice(2)}`), maxChars, '沒有紀錄');
}
export function neighborsBrief(store, space, id, { maxChars = BRIEF_CHARS, ...opts } = {}) {
  const [sp, isVisible] = lineView(store, space, 'neighbors', opts);
  const r = neighbors(store, space, id, opts);
  return { entities: r.entities.map((e) => ({ ...slim(e), distance: e.distance })), ...fit(r.facts.map((f) => factLine(store, sp, f, isVisible)), maxChars, '沒有紀錄') };
}
function searchHits(store, space, query, { audiences, limit = 20, work } = {}) {
  spaceRow(store, space);
  const isVisible = scoped(visibility(store, audiences, 'search'), scopeOf(store, space, work));
  const key = nameKey(query);
  if (!key) return [];
  // Task 13：不先用 SQL 的 LIMIT 截斷再過濾（排名在前的全是看不到的紀錄時，後面可見的會被截掉）。
  // 依排名逐列讀，每列先過可見範圍、狀態、更正濾網，湊滿 limit 筆就停。
  let rows;
  if (chars(key).length >= 3) {
    rows = store.db.prepare(`SELECT kind, ref_id, text FROM fts WHERE space = ? AND fts MATCH ? ORDER BY rank`)
      .iterate(space, quoteFts(query));
  } else {
    const like = `%${String(query).normalize('NFKC').replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    rows = store.db.prepare(`SELECT kind, ref_id, text FROM fts WHERE space = ? AND text LIKE ? ESCAPE '\\'`)
      .iterate(space, like);
  }
  const hits = [];
  const seen = new Set();
  const push = (h) => {
    const k = `${h.kind}:${h.id}`;
    if (!seen.has(k) && hits.length < limit) { seen.add(k); hits.push(h); }
  };
  for (const r of rows) {
    if (hits.length >= limit) break;
    if (r.kind === 'entity' || r.kind === 'alias') {
      let src = r.ref_id;
      if (r.kind === 'alias') {
        const al = get(store, 'SELECT entity_id, audience FROM aliases WHERE id = ?', r.ref_id);
        if (!al || !isVisible(al)) continue;
        src = al.entity_id;
      }
      const eid = store.resolve(src);
      const e = eid && entityRow(store, eid);
      if (e) push({ kind: 'entity', id: e.id, entityId: e.id, name: e.name, text: r.text });
    } else if (r.kind === 'fact') {
      const f = get(store, 'SELECT * FROM facts WHERE id = ?', r.ref_id);
      // 命中未證實的說法或別人心裡的內容：改回引用它的那些紀錄（某人以為、某人說），原句不單獨出現
      if (f && framed(f)) {
        for (const c of carriers(store, f)) {
          const o = shown(store, c, isVisible) ? renderObject(store, c, isVisible) : { ok: false };
          if (o.ok) push({ kind: 'fact', id: c.id, entityId: entitySubject(c) ? store.resolve(c.subject_id) : null,
            text: `${subjectLabel(store, c)}${c.predicate}${o.text}`, fact: cleanFact(store, c, isVisible) });
        }
      } else if (f && shown(store, f, isVisible) && (!f.object_fact || renderObject(store, f, isVisible).ok)) {
        push({ kind: 'fact', id: f.id, entityId: entitySubject(f) ? store.resolve(f.subject_id) : null, text: r.text, fact: cleanFact(store, f, isVisible) });
      }
    } else if (r.kind === 'episode') {
      const ep = get(store, 'SELECT * FROM episodes WHERE id = ?', r.ref_id);
      if (ep && isVisible(ep)) push({ kind: 'episode', id: ep.id, text: ep.body, episode: ep });
    }
  }
  return hits;
}

// 引用這條紀錄的紀錄，一路往外找到不是 framed 的為止（最多跟信念的層數一樣深，再加一層說詞或證據）。
export function carriers(store, f) {
  const out = [];
  let layer = [f.id];
  for (let i = 0; i < 5 && layer.length; i++) {
    const next = [];
    for (const id of layer) {
      for (const c of all(store, 'SELECT * FROM facts WHERE object_fact = ? ORDER BY id', id)) (framed(c) ? next : out).push(framed(c) ? c.id : c);
    }
    layer = next;
  }
  return out;
}

// 引用別條紀錄的那一句要加的註記：只看查詢當下，不提之後才發生的事。
export function quoteNote(store, sp, f, isVisible, at) {
  if (!f.object_fact) return '';
  const g = get(store, 'SELECT * FROM facts WHERE id = ?', f.object_fact);
  if (!g) return '';
  if (g.stance === 'claim' && g.contradicts) {
    const x = get(store, 'SELECT * FROM facts WHERE id = ?', g.contradicts);
    const begun = x && (at == null || !x.valid_from || cmpTime(sp, x.valid_from, at) <= 0);
    return begun && wholeSeen(store, x, isVisible) ? '（與設定不符）' : '';
  }
  if (!isBelief(f.stance) || framed(g) || !g.valid_to) return '';
  return at == null || cmpTime(sp, g.valid_to, at) <= 0 ? '（此事在這個時間點已經結束）' : '';
}

// 以 nameKey 掃文字，找出所有（長度 ≥2 的）別名與正式名稱命中的實體。
// 單字的名稱、別名只在小說空間、而且呼叫者用 names 指名時比對：拿一個字去掃文字會誤中別的詞。
export function scanNames(store, space, textKey, exactKeys, isVisible) {
  const cands = [];
  const story = get(store, 'SELECT kind FROM spaces WHERE id = ?', space)?.kind === 'story';
  for (const e of all(store, 'SELECT id, name FROM entities WHERE space = ? AND name IS NOT NULL', space)) {
    cands.push([nameKey(e.name), e.id]);
  }
  for (const a of all(store, 'SELECT entity_id, alias_key, audience FROM aliases WHERE space = ?', space)) {
    if (!isVisible(a)) continue;
    cands.push([a.alias_key || '', a.entity_id]);
  }
  const found = new Set();
  for (const [k, id] of cands) {
    if (chars(k).length < 2) {
      if (story && k !== '' && exactKeys.has(k)) found.add(store.resolve(id));
      continue;
    }
    if ((textKey && textKey.includes(k)) || exactKeys.has(k)) found.add(store.resolve(id));
  }
  return found;
}

// 摘要裡的故事時間：時間點有另取的標籤就寫「標籤［id］」（id 留著，之後查詢的 at 要用）；日期、沒取標籤的照舊只寫原值。
export function timeText(store, sp, t) {
  if (sp.time_axis !== 'chapter') return t;
  const label = get(store, 'SELECT label FROM time_points WHERE space = ? AND id = ? AND vacated = 0', sp.id, t)?.label;
  return label == null || label === '' || label === t ? t : `${label}［${t}］`;
}

function recallText(store, sp, entities, facts, episodes, isVisible, maxChars, at) {
  const lines = [];
  const byId = new Map(entities.map((e) => [e.id, e]));
  const bySubject = new Map();
  for (const f of facts) {
    if (!entitySubject(f)) continue;
    const sid = store.resolve(f.subject_id);
    if (!bySubject.has(sid)) bySubject.set(sid, []);
    bySubject.get(sid).push(f);
  }
  for (const e of entities) {
    const fs = bySubject.get(e.id) ?? [];
    lines.push(`【${e.name}】${e.summary ? `（${e.summary}）` : ''}`);
    for (const f of fs) {
      const o = renderObject(store, f, isVisible);
      const since = f.valid_from ? `（自 ${timeText(store, sp, f.valid_from)}）` : '';
      // 第四輪 M-c：帶作品的事實標作品名（不帶 work 查詢時會列出各作品的說法，讀的人要分得出來）
      const wt = f.work == null || f.work === '' ? null : (get(store, 'SELECT title FROM units WHERE id = ?', f.work)?.title ?? f.work);
      lines.push(`- ${f.predicate}：${o.text}${quoteNote(store, sp, f, isVisible, at)}${since}${wt != null ? `（${wt}）` : ''}${o.needsReview ? '（引用的設定已被更正，待審閱）' : ''}`);
    }
  }
  if (episodes.length) {
    lines.push('【相關紀錄】');
    for (const ep of episodes) lines.push(`- ${ep.at ? `${timeText(store, sp, ep.at)}：` : ''}${ep.body}`);
  }
  void byId;
  const out = [];
  let len = 0;
  for (const l of lines) {
    const add = (out.length ? 1 : 0) + l.length;
    if (len + add > maxChars) break;
    out.push(l);
    len += add;
  }
  return out.join('\n');
}

export function isNoProactive(store, space, kind, refId) {
  return !!get(store, 'SELECT 1 FROM no_proactive WHERE space = ? AND kind = ? AND ref_id = ? AND active = 1',
    space, kind, refId);
}

export function listNoProactive(store, space, { kind, audiences } = {}) {
  spaceRow(store, space);
  const isVisible = visibility(store, audiences, 'listNoProactive');
  if (kind !== undefined && kind !== 'fact' && kind !== 'episode') throw new Error('kind 要是 fact 或 episode');
  const rows = all(store, `SELECT n.kind, n.ref_id AS refId, n.reason, n.audience, n.hlc,
      COALESCE(f.audience, e.audience) AS targetAudience
    FROM no_proactive n
    LEFT JOIN facts f ON n.kind = 'fact' AND f.id = n.ref_id AND f.space = n.space
    LEFT JOIN episodes e ON n.kind = 'episode' AND e.id = n.ref_id AND e.space = n.space
    WHERE n.space = ? AND n.active = 1 ${kind === undefined ? '' : 'AND n.kind = ?'}
    ORDER BY n.kind, n.ref_id`, space, ...(kind === undefined ? [] : [kind]));
  return rows.filter((r) => isVisible(r) && isVisible({ audience: r.targetAudience }))
    .map(({ targetAudience, ...mark }) => mark);
}

function mentionsFact(store, textKey, fact) {
  const object = fact.object_entity ? entityRow(store, store.resolve(fact.object_entity))?.name : fact.object_text;
  const key = nameKey(object);
  return chars(key).length >= 2 && textKey.includes(key);
}

function trigrams(key) {
  const grams = new Set();
  const cs = chars(key);
  for (let i = 0; i + 3 <= cs.length; i++) grams.add(cs.slice(i, i + 3).join(''));
  return [...grams];
}

function validateDecay(halfLifeDays, floor) {
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) throw new Error('halfLifeDays 要是正數');
  if (!Number.isFinite(floor) || floor < 0 || floor > 1) throw new Error('floor 要在 0 到 1 之間');
}

function decayForAge(ageDays, halfLifeDays, floor) {
  if (!Number.isFinite(ageDays) || ageDays <= 0) return 1;
  return floor + (1 - floor) * Math.pow(0.5, ageDays / halfLifeDays);
}

export function recencyDecay(ageDays, { halfLifeDays = 30, floor = 0.2 } = {}) {
  validateDecay(halfLifeDays, floor);
  return decayForAge(ageDays, halfLifeDays, floor);
}

function parseTimeMs(value) {
  if (Number.isFinite(value)) return value;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value !== 'string') return null;
  const hlc = /^(\d{13})-\d{4}-/.exec(value);
  if (hlc) return Number(hlc[1]);
  if (!/^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function ageInDays(value, hlc, nowMs) {
  if (!Number.isFinite(nowMs)) return 0;
  const ts = parseTimeMs(value) ?? parseTimeMs(hlc);
  return ts == null ? 0 : Math.max(0, (nowMs - ts) / 86400000);
}

export function scoreFact(fact, {
  nowMs = Date.now(), halfLifeDays = 30, floor = 0.2, mentioned = false, importantPredicates, baseImportance,
} = {}) {
  validateDecay(halfLifeDays, floor);
  let base = baseImportance;
  if (!Number.isFinite(base)) {
    base = 1;
    if (fact?.canon === 'decided' || fact?.canon === 'source') base += 0.4;
    const predicate = fact?.predicate;
    const important = importantPredicates instanceof Set ? importantPredicates.has(predicate)
      : Array.isArray(importantPredicates) && importantPredicates.includes(predicate);
    if (important) base += 0.5;
  }
  const decay = decayForAge(ageInDays(fact?.valid_from, fact?.hlc, nowMs), halfLifeDays, floor);
  return base * decay + (mentioned ? 2 : 0);
}

export function scoreEpisode(ep, {
  nowMs = Date.now(), halfLifeDays = 30, floor = 0.2, mentioned = false, important = false, baseImportance,
} = {}) {
  const base = Number.isFinite(baseImportance) ? baseImportance : (important ? 1.5 : 1);
  const decay = recencyDecay(ageInDays(ep?.at, ep?.hlc, nowMs), { halfLifeDays, floor });
  return base * decay + (mentioned ? 2 : 0);
}

function rankByScore(rows, score) {
  return rows.map((row) => ({ row, score: score(row) }))
    .sort((a, b) => b.score - a.score)
    .map(({ row }) => row);
}

export function recall(store, space, {
  text, names, at, audiences, hops = 1, maxChars = 1500, work, noProactive = 'exclude',
  decayHalfLifeDays, decayFloor = 0.2, now, importantPredicates,
} = {}) {
  const sp = spaceRow(store, space);
  if (!['exclude', 'include', 'mentioned'].includes(noProactive)) {
    throw new Error('noProactive 要是 exclude、include 或 mentioned');
  }
  let ranking;
  if (decayHalfLifeDays != null) {
    validateDecay(decayHalfLifeDays, decayFloor);
    const nowMs = now == null ? Date.now() : parseTimeMs(now);
    if (!Number.isFinite(nowMs)) throw new Error('now 要是合法時間');
    // 章節軸只看重要性和提及程度，連 HLC 都不計入衰減。
    ranking = { nowMs: sp.time_axis === 'chapter' ? null : nowMs, halfLifeDays: decayHalfLifeDays, floor: decayFloor };
  }
  const textKey = nameKey(text);
  const textGrams = trigrams(textKey);
  const exactKeys = new Set((names ?? []).map(nameKey));
  const grams = textKey ? textGrams : trigrams([...exactKeys].filter(Boolean).join(' '));
  const ftsQuery = grams.slice(0, 60).map(quoteFts).join(' OR ');
  const canSee = visibility(store, audiences, 'recall');
  const marks = new Map([['fact', new Set()], ['episode', new Set()]]);
  for (const row of all(store, 'SELECT kind, ref_id FROM no_proactive WHERE space = ? AND active = 1', space)) {
    marks.get(row.kind).add(row.ref_id);
  }
  const episodeMatches = new Map();
  const mentionsEpisode = (ep) => {
    if (!episodeMatches.has(ep.id)) {
      const key = nameKey(ep.body);
      const matches = textGrams.some((gram) => key.includes(gram)) || (textGrams.length > 0
        && !!get(store, `SELECT 1 FROM fts WHERE fts MATCH ? AND rowid =
          (SELECT rowid FROM fts_rows WHERE kind = 'episode' AND ref_id = ?)`, ftsQuery, ep.id));
      episodeMatches.set(ep.id, matches);
    }
    return episodeMatches.get(ep.id);
  };
  // 走訪與引用共用同一道濾網，避免從其他事實的客體或來源帶出標記的內容。
  const isVisible = scoped((row, kind) => {
    if (!canSee(row)) return false;
    if (!marks.get(kind)?.has(row.id) || noProactive === 'include') return true;
    if (noProactive === 'exclude') return false;
    return kind === 'fact' ? mentionsFact(store, textKey, row) : mentionsEpisode(row);
  }, scopeOf(store, space, work));
  const seeds = [...scanNames(store, space, textKey, exactKeys, isVisible)];
  const { reached, facts: walkedFacts } = walk(store, sp, space, seeds, { hops, at, isVisible });
  const entities = [...reached.keys()].map((id) => entityRow(store, id)).filter((e) => e);
  const facts = ranking ? rankByScore(walkedFacts, (f) => scoreFact(f, {
    ...ranking, mentioned: mentionsFact(store, textKey, f), importantPredicates,
  })) : walkedFacts;

  // 全文搜尋以三字片段比對。啟用排序時多收候選，兩種模式都只回傳 5 筆。
  let episodes = [];
  const candidateLimit = ranking ? 25 : 5;
  const ftsHitIds = new Set();
  const epInTime = (ep) => at == null || !ep.at || cmpTime(sp, ep.at, at) <= 0;
  if (ftsQuery) {
    // 同 search，依排名逐列讀，先過可見範圍與時間，再計入候選上限。
    const rows = store.db.prepare(`SELECT ref_id FROM fts WHERE space = ? AND kind = 'episode' AND fts MATCH ?
      ORDER BY rank`).iterate(space, ftsQuery);
    for (const r of rows) {
      const ep = get(store, 'SELECT * FROM episodes WHERE id = ?', r.ref_id);
      if (ep && isVisible(ep, 'episode') && timeKnown(store, sp, ep, ['at']) && epInTime(ep)) {
        episodes.push(ep);
        if (ranking) ftsHitIds.add(ep.id);
      }
      if (episodes.length >= candidateLimit) break;
    }
  }
  // 正規化後的片段可能未命中全文索引，例如內文原本有空白。也補上提到這些人物的最近紀錄。
  const markedEpisodes = marks.get('episode');
  const matchMarked = noProactive === 'mentioned' && textGrams.length > 0 && markedEpisodes.size > 0;
  if (episodes.length < candidateLimit && (reached.size || matchMarked)) {
    const have = new Set(episodes.map((e) => e.id));
    const rows = all(store, `SELECT * FROM episodes WHERE space = ? AND (entity_ids_json IS NOT NULL
      ${matchMarked ? "OR id IN (SELECT ref_id FROM no_proactive WHERE space = ? AND kind = 'episode' AND active = 1)" : ''})`,
      space, ...(matchMarked ? [space] : []))
      .filter((ep) => timeKnown(store, sp, ep, ['at']))
      .sort((x, y) => (x.at && y.at ? cmpTime(sp, y.at, x.at) : 0) || (y.id < x.id ? -1 : 1));
    for (const ep of rows) {
      if (episodes.length >= candidateLimit) break;
      if (have.has(ep.id) || !isVisible(ep, 'episode') || !epInTime(ep)) continue;
      const ids = JSON.parse(ep.entity_ids_json ?? '[]');
      if ((matchMarked && markedEpisodes.has(ep.id)) || ids.some((x) => reached.has(store.resolve(x)))) episodes.push(ep);
    }
  }
  episodes.sort((x, y) => (x.at && y.at ? cmpTime(sp, y.at, x.at) : 0));
  if (ranking) {
    episodes = rankByScore(episodes, (ep) => scoreEpisode(ep, {
      ...ranking, mentioned: ftsHitIds.has(ep.id) || (textGrams.length > 0 && mentionsEpisode(ep)),
    })).slice(0, 5);
  }
  for (const f of facts) if (marks.get('fact').has(f.id)) f.noProactive = true;
  for (const ep of episodes) if (markedEpisodes.has(ep.id)) ep.noProactive = true;
  return { entities, facts, episodes, text: recallText(store, sp, entities, facts, episodes, isVisible, maxChars, at) };
}

// 單一敘事單位：它的欄位、在場者（附名稱）、掛在它上面的事實（主體或客體是這個單位；例：揭露、埋於、收於）。
// facts 只含可見、在 at 成立的（at 省略表示「現在」：還沒失效的），依寫入先後。客體是看不到的事實的那幾條整條不回傳。
// work：給了就只在這個單位屬於那部作品時回傳（不屬於回 null）。找不到單位、或它在別的空間，回 null。
// Task 8：work 要是這個空間的作品（不是就丟錯）；事實也過作品範圍與更正濾網。
export function getUnit(store, space, unitId, { at, audiences, work } = {}) {
  const sp = spaceRow(store, space);
  const isVisible = scoped(visibility(store, audiences, 'getUnit'), scopeOf(store, space, work));
  const row = typeof unitId === 'string' ? get(store, 'SELECT * FROM units WHERE id = ? AND space = ?', unitId, space) : null;
  if (!row) return null;
  if (work != null && workOf(store.db, row.id) !== workIdOf(store.db, space, work)) return null;
  const unit = toUnit(row);
  const present = unit.present.map((id) => ({ id, name: entityRow(store, store.resolve(id))?.name ?? null }));
  const facts = all(store, `SELECT * FROM facts WHERE space = ?
      AND ((subject_kind = 'unit' AND subject_id = ?) OR (object_kind = 'unit' AND object_ref = ?)) ORDER BY hlc, id`,
  space, row.id, row.id)
    .filter((f) => shown(store, f, isVisible) && timeKnown(store, sp, f, ['valid_from', 'valid_to'])
      && renderObject(store, f, isVisible).ok && activeAt(sp, f, at ?? null))
    .map((f) => cleanFact(store, f, isVisible));
  return { unit, present, facts };
}

// Task 8：目前帶待審閱標記的事實（客體鏈三層內有被更正的事實），只回看得到、在作品範圍內的 id（排序）。
// audiences 必填（新的列表入口預設拒絕）。
export function affectedFacts(store, space, { work, audiences } = {}) {
  const isVisible = scoped(visibility(store, audiences, 'affectedFacts'), scopeOf(store, space, work));
  spaceRow(store, space);
  return visibleFacts(store, space, isVisible).filter((f) => f.needs_review).map((f) => f.id).sort();
}

// 一條事實的失效與取代事件（依寫入先後）。第二輪 I3：跟查事實同一套可見範圍規則——
//   audiences 必填；對象事實不存在、不生效或看不到，整串不列（回空陣列）；
//   事件的 byFact 指向看不到、不生效或不存在的事實時，那一欄清成 null 並標 hidden: true（不回那個 id）。
//   事件本身沒有自己的可見範圍標籤，跟著對象事實。
export function listEvents(store, space, factId, { audiences } = {}) {
  spaceRow(store, space);
  const isVisible = visibility(store, audiences, 'listEvents');
  const f = typeof factId === 'string' ? get(store, 'SELECT * FROM facts WHERE id = ? AND space = ?', factId, space) : null;
  if (!f || !wholeSeen(store, f, isVisible)) return [];
  return all(store, 'SELECT * FROM fact_events WHERE space = ? AND fact_id = ? ORDER BY hlc, id', space, f.id).map((e) => {
    const out = { eventId: e.id, kind: e.kind, at: e.at, byFact: e.by_fact, work: e.work, status: e.status, opId: e.op_id };
    if (e.by_fact != null) {
      const g = get(store, 'SELECT * FROM facts WHERE id = ? AND space = ?', e.by_fact, space);
      if (!g || !wholeSeen(store, g, isVisible)) { out.byFact = null; out.hidden = true; }
    }
    return out;
  });
}

// 一個相關事實看不看得到（第四輪 1：預設拒絕）：有資料列看它的 audience；沒有資料列、但有被擱置的操作要建立它
// （任何空間、任何狀態的衝突），每一筆那種操作寫的 audience 都要看得到；判定不了（從來不存在的 id、操作沒寫 audience）算看不到。
// Task 10 第四輪：客體引用鏈也要看得到（同 wholeSeen 的引用鏈規則）。有資料列時用 renderObject 逐層核對；
// 被擱置的寫入，客體引用的事實要整筆看得到（wholeSeen）。衝突的對象本來就常是被擱置的事實，這條事實自己的 status 不看。
function factSeen(store, isVisible, id) {
  const f = get(store, 'SELECT * FROM facts WHERE id = ?', id);
  if (f) return isVisible(f) && (!f.object_fact || renderObject(store, f, isVisible).ok);
  const creators = all(store, "SELECT held_json FROM conflicts WHERE ref_kind = 'fact' AND ref_id = ?", id);
  if (!creators.length) return false;
  return creators.every((c) => {
    let o = {};
    try { o = JSON.parse(c.held_json ?? '{}'); } catch { return false; }
    const d = o.type === 'supersede' || o.type === 'correct' ? o.data?.fact : o.data; // supersede、correct 的新事實
    if (typeof d?.audience !== 'string' || !isVisible({ audience: d.audience })) return false;
    const obj = d.object?.kind === 'fact' ? d.object.id : d.objectFact;
    if (obj == null) return true;
    const g = typeof obj === 'string' ? get(store, 'SELECT * FROM facts WHERE id = ?', obj) : null;
    return !!g && wholeSeen(store, g, isVisible);
  });
}
// 呼叫者是不是作者本人（全部可見範圍）：資料庫裡出現過的每一個 audience 都在 audiences 裡（第四輪 2、第五輪 1）。
//   資料表：列舉 schema 裡每一張有 audience 欄位的表（facts、episodes、aliases……，之後新增的表自動涵蓋）；
//   被擱置的操作：held_json 裡任何一層、名為 audience 的字串（判定不了的 held_json 算不是作者本人）。
function audienceTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    .filter((t) => db.prepare(`PRAGMA table_info("${t.replaceAll('"', '""')}")`).all().some((c) => c.name === 'audience'));
}
function heldAudiences(o, out) {
  if (Array.isArray(o)) for (const x of o) heldAudiences(x, out);
  else if (o && typeof o === 'object') {
    for (const [k, v] of Object.entries(o)) {
      if (k === 'audience' && typeof v === 'string') out.add(v);
      else heldAudiences(v, out);
    }
  }
  return out;
}
export function fullScope(store, audiences) {
  const allowed = new Set(audiences);
  for (const t of audienceTables(store.db)) {
    for (const r of all(store, `SELECT DISTINCT audience FROM "${t.replaceAll('"', '""')}"`)) if (r.audience != null && !allowed.has(r.audience)) return false;
  }
  for (const r of all(store, 'SELECT held_json FROM conflicts')) {
    let o;
    try { o = JSON.parse(r.held_json ?? '{}'); } catch { return false; }
    for (const a of heldAudiences(o, new Set())) if (!allowed.has(a)) return false;
  }
  return true;
}

// 衝突清單（7b 第三輪 5、第四輪 2）：audiences 必填。
//   作者本人（fullScope）：照舊回全部欄位（含說明自由文字、against、操作 id），facts 是全部相關事實、hiddenFacts 是 0。
//   其他呼叫者：不回說明自由文字、against、衝突／操作／事件 id、hlc；只回種類、狀態、決議、看得到的相關事實、看不到的數量，
//   以及由這些結構化欄位產生的固定樣板說明。至少一個相關事實看得到才列；沒有相關事實（例如時間點類）或全部看不到的不列。
const KIND_LABEL = { double_supersede: '取代競爭', route_double_supersede: '同一條路線的取代競爭', correct_review: '待作者確認的更正', corrected_target: '對已被更正的事實的改動',
  decide_on_corrected: '定案的對象已被更正', decide_reject: '定案與退回互斥', batch_dependent: '同批依賴' };
const REVIEW_KINDS = new Set(['double_correct', 'canon_downgrade']);
export function listConflicts(store, space, { status, audiences } = {}) {
  if (status != null && !['pending', 'resolved'].includes(status)) throw new Error(`未知的衝突狀態：${status}`);
  const isVisible = visibility(store, audiences, 'listConflicts');
  const full = fullScope(store, audiences);
  const rows = all(store, `SELECT * FROM conflicts WHERE space = ? ${status ? 'AND status = ?' : ''} ORDER BY hlc, id`,
    ...(status ? [space ?? null, status] : [space ?? null]));
  const out = [];
  for (const r of rows) {
    let related = [];
    try { related = JSON.parse(r.facts_json ?? '[]'); } catch { related = []; }
    if (full) {
      out.push({ conflictId: r.id, kind: r.kind, heldOp: r.held_op, against: r.against, detail: r.detail, status: r.status,
        resolution: r.resolution, hlc: r.hlc, facts: related, hiddenFacts: 0 });
      continue;
    }
    const visible = related.filter((id) => factSeen(store, isVisible, id));
    if (!visible.length) continue;
    const hidden = related.length - visible.length;
    // Task 8 第二輪 I2：更正的兩種衝突給非作者本人時寫成同一種，不透露等級高低
    const kind = REVIEW_KINDS.has(r.kind) ? 'correct_review' : r.kind;
    const detail = `這筆${KIND_LABEL[kind] ?? '寫入'}衝突（${kind}）${r.status === 'pending' ? '還在待決定' : '已經決定'}；`
      + `看得到的相關事實：${visible.join('、')}${hidden ? `；另有 ${hidden} 筆看不到的相關事實` : ''}。完整說明只有作者本人看得到`;
    out.push({ kind, status: r.status, resolution: r.resolution, facts: visible, hiddenFacts: hidden, detail });
  }
  return out;
}

// ---- 待修復紀錄與出處查詢（Task 9；第二輪 C1：沿用查詢的引用可見範圍）----
// 事實本身生效、看得到；客體鏈逐層核對（renderObject，引用看不到的事實就整筆不列）。不看作品範圍、
// 不排除被更正的事實（文件還寫著舊句子，照樣要修）。輸出照 cleanFact 清掉看不到的引用欄位；
// corrected_by（更正事件 id）指向的新事實看不到、不生效或不存在時也清成 null，只撤回的更正跟著對象事實（同 listEvents）。
function docFacts(store, isVisible, rows) {
  return rows.filter((f) => live(f) && isVisible(f) && (!f.object_fact || renderObject(store, f, isVisible).ok)).map((f) => {
    const out = cleanFact(store, f, isVisible);
    if (out.corrected_by != null && out.corrected_by !== '') {
      const e = get(store, "SELECT by_fact FROM fact_events WHERE op_id = ? AND kind = 'correct' AND fact_id = ?", out.corrected_by, f.id);
      const g = e?.by_fact != null ? get(store, 'SELECT * FROM facts WHERE id = ?', e.by_fact) : null;
      if (!e || (e.by_fact != null && (!g || !wholeSeen(store, g, isVisible)))) out.corrected_by = null;
    }
    return out;
  });
}

// 第二輪 I2：待修復紀錄與出處的三個讀取介面驗 audiences：非空陣列、每個都是合法的可見範圍標籤（字串），
// 以集合完全相等比對。字串、空陣列、類陣列物件一律拒絕（不會被當成子字串比對）。
function strictVisibility(store, audiences, who) {
  if (!Array.isArray(audiences) || audiences.length === 0) throw new Error(`${who} 的 audiences 要是非空的可見範圍陣列`);
  for (const a of audiences) checkAudience(a);
  return visibility(store, audiences, who);
}

// 待修復的事實（doc_state = 'pending'），依 id 排序。audiences 必填。
export function listRepairs(store, space, { audiences } = {}) {
  spaceRow(store, space);
  const isVisible = strictVisibility(store, audiences, 'listRepairs');
  return docFacts(store, isVisible, all(store, "SELECT * FROM facts WHERE space = ? AND doc_state = 'pending' ORDER BY id", space));
}

// 出處的檔案與引用雜湊相同的事實（Task 12 匯入判重複用），依 id 排序。audiences 必填。
export function findBySource(store, space, file, quoteHash, { audiences } = {}) {
  spaceRow(store, space);
  const isVisible = strictVisibility(store, audiences, 'findBySource');
  return docFacts(store, isVisible, all(store, `SELECT * FROM facts WHERE space = ? AND source_ref_json IS NOT NULL
    AND json_extract(source_ref_json, '$.path') = ? AND json_extract(source_ref_json, '$.quote_hash') = ? ORDER BY id`, space, file ?? null, quoteHash ?? null));
}

// 帶出處的事實（check_sources 用），依 id 排序，回 [{ id, sourceRef }]。audiences 必填，規則同 listRepairs。
export function sourceFacts(store, space, { audiences } = {}) {
  spaceRow(store, space);
  const isVisible = strictVisibility(store, audiences, 'checkSources');
  return docFacts(store, isVisible, all(store, 'SELECT * FROM facts WHERE space = ? AND source_ref_json IS NOT NULL ORDER BY id', space))
    .map((f) => ({ id: f.id, sourceRef: JSON.parse(f.source_ref_json) }));
}
// 作者本機的全量檢查（命令列 check-sources）：不過可見範圍濾網，只看生效。只給作者自己的入口用，不接 MCP。
export function authorSourceFacts(store, space) {
  spaceRow(store, space);
  return all(store, 'SELECT * FROM facts WHERE space = ? AND source_ref_json IS NOT NULL ORDER BY id', space)
    .filter(live).map((f) => ({ id: f.id, sourceRef: JSON.parse(f.source_ref_json) }));
}

// 等級低的改動結束了較高等級的事實（listReview 的 proposedEndsHigher；scene_brief 只要這一欄，不必算整份審閱清單）。
function lowerEndsHigher(store, space, isVisible) {
  const seen = new Map();
  const ok = (id) => {
    if (!seen.has(id)) seen.set(id, docFacts(store, isVisible, all(store, 'SELECT * FROM facts WHERE id = ?', id)).length === 1);
    return seen.get(id);
  };
  return all(store, `SELECT e.id, e.fact_id, e.by_fact FROM fact_events e JOIN facts o ON o.id = e.fact_id LEFT JOIN facts n ON n.id = e.by_fact
    WHERE e.space = ? AND e.status = 'active' AND e.kind IN ('end', 'supersede') AND o.canon IN ('decided', 'source')
      AND ((e.kind = 'end' AND e.by_fact IS NULL) OR n.canon = 'proposed') ORDER BY e.hlc, e.id`, space)
    .filter((e) => ok(e.fact_id) && (e.by_fact == null || ok(e.by_fact)))
    .map((e) => ({ eventId: e.id, oldFactId: e.fact_id, newFactId: e.by_fact ?? null }));
}
export function proposedEnds(store, space, audiences) {
  return lowerEndsHigher(store, space, strictVisibility(store, audiences, 'proposedEnds'));
}

// 審閱清單（Task 10，設計 5.5）。audiences 必填（第二輪 I2 的規則：非空、每個都是合法標籤；預設拒絕）。待主線確認：計畫寫 listReview(space)。
//   relayed：對話轉述的定案（canon = decided、relayed = 1），供作者事後覆核。
//   proposedEndsHigher：生效的失效、取代事件，新事實是 proposed（或失效沒有 by），舊事實是 decided 或 source；依事件 hlc。
//     舊事實、新事實（有的話）都要看得到才列（規則同 docFacts）。回 { eventId, oldFactId, newFactId }。
//   unrated：等級是 proposed 的生效事實（依 id）。不分作品已被更正的不列（查詢已經查不到，沒有要審的），
//     但更正它的新事實這次看不到時照列：拿掉等於透露有一筆看不到的更正。
//   pendingConflicts：看得到的待決衝突數（同 listConflicts）。repairs：待修復紀錄數（同 listRepairs）。
//   被退回（rejected）的事實不生效，不會出現在任何一欄。
export function listReview(store, space, { audiences } = {}) {
  spaceRow(store, space);
  const isVisible = strictVisibility(store, audiences, 'listReview');
  const relayed = docFacts(store, isVisible, all(store, "SELECT * FROM facts WHERE space = ? AND canon = 'decided' AND relayed = 1 ORDER BY id", space));
  const proposedEndsHigher = lowerEndsHigher(store, space, isVisible);
  const unrated = docFacts(store, isVisible, all(store, "SELECT * FROM facts WHERE space = ? AND canon = 'proposed' ORDER BY id", space))
    .filter((f) => f.corrected_by == null || f.corrected_by === ''); // docFacts 已把看不到的更正清成 null
  return { relayed, proposedEndsHigher, unrated, pendingConflicts: listConflicts(store, space, { status: 'pending', audiences }).length,
    repairs: listRepairs(store, space, { audiences }).length };
}

// 作者本機看退回、定案被擋的細節（第三輪 C1；命令列 review --blocked，不接 MCP）：不過可見範圍濾網。
//   fact：目前的等級與狀態；ends：這條事實帶來的生效取代、結束（擋住退回），corrections：對它生效的更正（擋住定案）。依事件寫入先後。
export function authorBlockers(store, space, factId) {
  spaceRow(store, space);
  const f = get(store, 'SELECT canon, status FROM facts WHERE id = ? AND space = ?', factId ?? null, space);
  if (!f) throw new Error(`找不到事實：${factId}`);
  const ends = all(store, `SELECT id, kind, fact_id, at FROM fact_events WHERE by_fact = ? AND status = 'active' AND kind IN ('end', 'supersede')
    ORDER BY hlc, id`, factId).map((e) => ({ eventId: e.id, kind: e.kind, oldFactId: e.fact_id, at: e.at }));
  const corrections = all(store, `SELECT id, by_fact, work FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' ORDER BY hlc, id`, factId)
    .map((e) => ({ eventId: e.id, newFactId: e.by_fact ?? null, work: e.work ?? null }));
  // 第五輪：這條事實目前的等級與狀態（已定案、已退回、被擱置時 Store 只回固定文字）
  return { fact: { canon: f.canon ?? null, status: f.status ?? 'active' }, ends, corrections };
}

// 查詢用的 Store 檢視：這個空間有支線時，換成那條路線的投影（routes.mjs）；沒有支線就是原本的資料庫。
// 路線依序取 route 參數、敘事單位（unitId）所在的路線、主線。給了 route 就查那條路線，單位在那條路線上看不到時查詢自己會報錯。
function onRoute(store, space, { route, unitId = null, beforeUnitId = null } = {}) {
  const at = unitId ?? beforeUnitId;
  if (!hasRoutes(store.db, space)) {
    findRoute(store.db, space, route); // 找不到要報錯，不能當成主線
    return { view: memoized(store), name: null };
  }
  let r = findRoute(store.db, space, route);
  if (route == null && at != null) {
    const u = all(store, 'SELECT id, route FROM units WHERE space = ? AND (id = ? OR title = ?)', space, at, at);
    const hit = u.find((x) => x.id === at) ?? (u.length === 1 ? u[0] : null);
    if (hit?.route) r = findRoute(store.db, space, hit.route);
  }
  const base = Object.create(store);
  base.db = store._routeViews.open(space, r?.id ?? null);
  return { view: memoized(base), name: r?.name ?? null };
}
// 回傳有整理好的文字時，第一行寫明是哪條路線
const routed = (store, space, opts, fn) => {
  const { view, name } = onRoute(store, space, opts ?? {});
  if (name == null) return fn(view, opts ?? {});
  const head = `〔路線：${name}〕\n`;
  const max = opts?.maxChars;
  const out = fn(view, typeof max === 'number' && max > head.length ? { ...opts, maxChars: max - head.length } : opts);
  return typeof out?.text === 'string' ? { ...out, route: name, text: head + out.text } : out;
};

export function attachQueries(store) {
  store._warnedChapters ??= new Set();
  store.sceneBrief = (space, opts) => routed(store, space, opts, (v, o) => sceneBrief(v, space, o));
  store.openThreads = (space, opts) => routed(store, space, opts, (v, o) => openThreads(v, space, o));
  store.caseCheck = (space, opts) => routed(store, space, opts, (v, o) => caseCheck(v, space, o));
  store.whoKnows = (space, opts) => routed(store, space, opts, (v, o) => whoKnows(v, space, o));
  store.knowledgeOf = (space, opts) => routed(store, space, opts, (v, o) => knowledgeOf(v, space, o));
  store.casebook = (space, opts) => routed(store, space, opts, (v, o) => casebook(v, space, o));
  store.recall = (space, opts) => routed(store, space, opts, (v, { brief, ...o }) => {
    const r = recall(v, space, o);
    return brief ? { entities: r.entities.map(slim), text: r.text } : r;
  });
  store.isNoProactive = (space, kind, refId) => isNoProactive(store, space, kind, refId);
  store.listNoProactive = (space, opts) => listNoProactive(store, space, opts);
  store.getEntity = (space, id, opts) => routed(store, space, opts, (v, { brief, ...o }) => (brief ? entityBrief : getEntity)(v, space, id, o));
  store.search = (space, q, opts) => routed(store, space, opts, (v, o) => search(v, space, q, o));
  store.timeline = (space, opts) => routed(store, space, opts, (v, { brief, ...o }) => (brief ? timelineBrief : timeline)(v, space, o));
  store.neighbors = (space, id, opts) => routed(store, space, opts, (v, { brief, ...o }) => (brief ? neighborsBrief : neighbors)(v, space, id, o));
  store.getUnit = (space, id, opts) => routed(store, space, { route: opts?.route, unitId: id }, (v) => getUnit(v, space, id, opts));
  store.listEvents = (space, id, opts) => listEvents(memoized(store), space, id, opts);
  store.listConflicts = (space, opts) => listConflicts(memoized(store), space, opts);
  store.affectedFacts = (space, opts) => affectedFacts(memoized(store), space, opts);
  store.listRepairs = (space, opts) => listRepairs(memoized(store), space, opts);
  store.findBySource = (space, file, quoteHash, opts) => findBySource(memoized(store), space, file, quoteHash, opts);
  store.sourceFacts = (space, opts) => sourceFacts(memoized(store), space, opts);
  store.authorSourceFacts = (space) => authorSourceFacts(memoized(store), space);
  store.listReview = (space, opts) => listReview(memoized(store), space, opts);
  store.authorBlockers = (space, factId) => authorBlockers(memoized(store), space, factId);
  return store;
}
