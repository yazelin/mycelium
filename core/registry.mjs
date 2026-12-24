// 新操作類型共用的登記處與待決定衝突的工具。不匯入 apply.mjs，避免循環匯入。

import { createHash } from 'node:crypto';

export const nul = (v) => (v === undefined ? null : v);

// 版本 2 的操作類型：Store 寫出時帶 v: 2，OP_VERSION 較低的舊程式遇到會停下。後面的任務往裡加。
export const V2_TYPES = new Set(['resolve_conflict']);

// 版本 1 的操作類型裡，data 出現下列欄位就算版本 2。鍵是操作類型，值是欄位名陣列。
export const V2_FIELDS = {};

// 這筆操作要用哪個格式版本寫出：新類型、版本 1 類型帶了新欄位或新形式的值是 2，其餘是 1（寫出時不帶 v）。
// 版本 1 的操作類型裡，欄位名沒變、但值的形式是新的（例如章節清單裡出現 { id, label } 物件）：
// 鍵是操作類型，值是 (data) => boolean，回傳 true 就算版本 2。舊程式讀到這種值會寫壞資料，所以一樣要讓它停下。
export const V2_WHEN = {};

// 版本 3（第五輪 I2）：版本 2 的語意加上新的引用欄位。這些欄位只是補充資訊（例如 before 另外換算成 after 寫進同一筆），
// 只認得版本 2 的程式會照 after 套用、把它們當沒看見，該連鎖擱置的不擱置。寫成版本 3，讓那些程式遇到就停下。
// 鍵是操作類型，值是欄位名陣列；任一個欄位有值就寫版本 3。
export const V3_FIELDS = {};

// 版本 4（Task 8）：出處等級（canon）、作品範圍（work、workGen）、出處位置（sourceRef）。7b 結束時的程式（OP_VERSION 3）會把
// 版本 2、3 的 remember 照套、把這幾個欄位當沒看見（等於靜默丟掉等級與作品範圍），所以寫成版本 4 讓它停下。
// V4_FIELDS：鍵是操作類型，值是欄位名陣列；V4_WHEN：鍵是操作類型，值是 (data) => boolean（巢狀的欄位，例如 supersede 的新事實）。
export const V4_FIELDS = {};
export const V4_WHEN = {
  // Task 11：批次操作一律版本 4（跟 Task 8 到 10 的新操作同一版發布；只懂到版本 3 的程式遇到整批停下，不會只看懂一半）
  batch: () => true,
  set_no_proactive: () => true,
};

// 版本 5：說詞與信念（beliefs.mjs）。只懂到版本 4 的程式會把未證實的說法當成真事實，所以要讓它停下。鍵是操作類型，值是 (data) => boolean。
// 沒用到這些欄位的操作照舊寫原本的版本。
export const V5_WHEN = {};
// 版本 6：路線（routes.mjs）。只懂到版本 5 的程式會把支線的事當成主線的，所以要讓它停下。沒用到路線的操作照舊寫原本的版本。
export const V6_WHEN = {};

const has = (data, fields) => !!(fields && data && typeof data === 'object' && fields.some((f) => data[f] !== undefined));
export function opVersion(type, data) {
  if (V6_WHEN[type]?.(data)) return 6;
  if (V5_WHEN[type]?.(data)) return 5;
  if (has(data, V4_FIELDS[type]) || V4_WHEN[type]?.(data)) return 4;
  if (has(data, V3_FIELDS[type])) return 3;
  if (V2_TYPES.has(type)) return 2;
  if (V2_WHEN[type]?.(data)) return 2;
  if (has(data, V2_FIELDS[type])) return 2;
  return 1;
}

// 把後到的操作擱置成待決定衝突：兩邊資料都留著，這筆操作的效果不套用。
// id 與 held_op 都是操作的 id，所以同一筆操作重播多次只會有一列。處理函式一律 return holdOp(...)。
// 衝突紀錄另外記下被擱置的操作原本要建立的對象（ref_kind、ref_id），有索引：查「這個 id 有沒有寫入沒生效」不必逐筆解析 held_json。
export function holdOp(db, op, kind, against = null, detail = null) {
  const [refKind, refId] = HELD_TARGET[op.type]?.(op.data ?? {}) ?? [null, null];
  const fresh = !db.prepare('SELECT 1 AS x FROM conflicts WHERE id = ?').get(op.id);
  if (fresh) {
    // 一筆操作會建立多個時間點（create_space、set_chapters 的清單）：每個都登記進 held_points（Task 11 第五輪 I1），
    // 一列只放得下一組 ref_kind/ref_id，不夠涵蓋整份清單。要在寫入衝突前算：算的是被擱置當下的清單。
    for (const id of HELD_POINTS[op.type]?.(db, op) ?? []) {
      db.prepare('INSERT OR IGNORE INTO held_points(space, id, conflict) VALUES (?,?,?)').run(nul(op.space), id, op.id);
    }
  }
  db.prepare(`INSERT OR IGNORE INTO conflicts(id, space, kind, held_op, held_json, against, detail, status, resolution, hlc, ref_kind, ref_id, facts_json)
    VALUES (?,?,?,?,?,?,?,'pending',NULL,?,?,?,?)`)
    .run(op.id, nul(op.space), kind, op.id, JSON.stringify(op), nul(against), nul(detail), nul(op.hlc),
      typeof refId === 'string' ? refKind : null, typeof refId === 'string' ? refId : null, JSON.stringify(relatedFacts(db, op, against)));
  return 'held';
}

// 決議時才知道的相關事實（例如撤下前發現的依賴）寫回衝突的 facts_json（第四輪 1）。
export function addRelatedFacts(db, conflictId, ids) {
  const r = db.prepare('SELECT facts_json FROM conflicts WHERE id = ?').get(conflictId);
  if (!r) return;
  let cur = [];
  try { cur = JSON.parse(r.facts_json ?? '[]'); } catch { cur = []; }
  for (const id of ids) if (typeof id === 'string' && id !== '' && !cur.includes(id)) cur.push(id);
  db.prepare('UPDATE conflicts SET facts_json = ? WHERE id = ?').run(JSON.stringify(cur), conflictId);
}

// 衝突的相關事實（7b 第三輪 5：結構化，列衝突時照可見範圍過濾）：擋住它的那一筆（事實，或事件的對象與新事實），
// 再來是這筆操作引用的事實（要取代、要失效、客體、by），最後是這筆操作要建立的新事實。依序去重。
export function relatedFacts(db, op, against) {
  const d = op.data ?? {};
  const out = [];
  const add = (id) => { if (typeof id === 'string' && id !== '' && !out.includes(id)) out.push(id); };
  if (typeof against === 'string' && against !== '') {
    if (db.prepare('SELECT 1 AS x FROM facts WHERE id = ?').get(against)) add(against);
    const e = db.prepare('SELECT fact_id, by_fact FROM fact_events WHERE id = ?').get(against);
    if (e) { add(e.fact_id); add(e.by_fact); }
    // 擋住它的是另一筆被擱置的操作（連鎖擱置）：那筆要建立的事實也是相關對象（第四輪 1）
    const c = db.prepare("SELECT ref_id FROM conflicts WHERE id = ? AND ref_kind = 'fact'").get(against);
    if (c) add(c.ref_id);
  }
  const objFact = (x) => (x?.object?.kind === 'fact' ? x.object.id : x?.objectFact);
  if (op.type === 'remember') {
    for (const id of Array.isArray(d.supersedes) ? d.supersedes : []) add(id);
    add(objFact(d));
    add(d.factId);
  } else if (op.type === 'supersede') {
    add(d.oldFactId);
    add(objFact(d.fact));
    add(d.fact?.factId);
  } else if (op.type === 'invalidate') {
    add(d.factId);
    add(d.by);
  } else if (op.type === 'set_no_proactive' && d.kind === 'fact') {
    add(d.refId);
  } else if (op.type === 'mark_doc_synced' || op.type === 'decide' || op.type === 'reject' || op.type === 'reopen') {
    add(d.factId);
  } else if (op.type === 'correct') {
    add(d.oldFactId);
    add(objFact(d.fact));
    add(d.fact?.factId);
  }
  return out;
}

// 會建立「之後能被別的操作用 id 引用」的對象的操作類型：type → (data) => [對象種類, id]。
// 這種操作被擱置時，引用那個對象的操作要跟著擱置（連鎖擱置），所以新增這類操作時要往裡加。
export const HELD_TARGET = {
  remember: (d) => ['fact', d.factId],
  create_unit: (d) => ['unit', d.unitId],
  log_episode: (d) => ['episode', d.episodeId],
  insert_time_point: (d) => ['time_point', d.id],
  merge: (d) => ['merge', d.mergeId],
  add_alias: (d) => ['alias', d.aliasId],
};

// 會建立多個時間點的操作類型：type → (db, op) => 時間點 id 的陣列（被擱置時登記進 held_points，heldWrite 查 time_point 時一併查）。
// 由 timepoints.mjs 載入時填入（它要用清單的換算函式，直接 import 會循環）。
export const HELD_POINTS = {};

// 這個 id 的對象有沒有一筆寫入正被擱置（還在待決定），或已經被決定不採用（保留先到者）。有就回那筆衝突的 id，沒有回 null。
// 改採後到者而生效的不算。any：不看狀態，只要有過被擱置的寫入就算（對象不存在時用來分辨「從來沒有」與「被擱置」）。
// 成本：一次索引查找，跟衝突總數、同 id 已累積的衝突數、已解決的紀錄數都無關（tests 有量測腳本，見 7a 報告）。
export function heldWrite(db, space, kind, id, { any = false } = {}) {
  if (typeof id !== 'string' || id === '') return null;
  // 走索引 conflicts_ref／conflicts_ref_live（ref_kind, ref_id, space, id）：等值比對後依 id 取第一筆，不排序、不掃已解決的紀錄。
  // 空間是空值時 = 比不到，分開寫。
  const sp = space == null ? 'space IS NULL' : 'space = ?';
  const live = any ? '' : "AND (status = 'pending' OR resolution = 'keep_first')";
  const sql = `SELECT id FROM conflicts WHERE ref_kind = ? AND ref_id = ? AND ${sp} ${live} ORDER BY id LIMIT 1`;
  const row = (space == null ? db.prepare(sql).get(kind, id) : db.prepare(sql).get(kind, id, space));
  if (row || kind !== 'time_point') return row ? row.id : null;
  // 清單（create_space、set_chapters）裡的時間點：登記在 held_points（第五輪 I1）
  const live2 = any ? '' : "AND (c.status = 'pending' OR c.resolution = 'keep_first')";
  const sp2 = space == null ? 'h.space IS NULL' : 'h.space = ?';
  const sql2 = `SELECT h.conflict AS id FROM held_points h JOIN conflicts c ON c.id = h.conflict WHERE ${sp2} AND h.id = ? ${live2} ORDER BY h.conflict LIMIT 1`;
  const r2 = space == null ? db.prepare(sql2).get(id) : db.prepare(sql2).get(space, id);
  return r2 ? r2.id : null;
}

// 一筆建立操作的內容指紋：空間、格式版本、data（鍵排序後）的雜湊。同一個 id 被寫入兩次時，用來分辨是不是同一筆內容。
// 存雜湊不存原文：這一欄會跟著資料列出現在查詢結果裡，原文會把來源紀錄、被取代事實的 id 帶出可見範圍。
// 最終審查 I1：只取操作檔實際保存的 JSON 形狀（先來回一次 JSON）。寫入端的 data 可能留著值為 undefined 的鍵，
// 操作檔裡沒有這些鍵；不先來回的話寫入端與接收端算出的指紋不同，同步後兩台結果不一致。
export function contentSig(op) {
  const d = JSON.parse(JSON.stringify(op.data ?? {}));
  return createHash('sha256').update(JSON.stringify([nul(op.space), op.v ?? 1, Object.keys(d).sort().map((k) => [k, d[k]])])).digest('hex').slice(0, 32);
}

// 作者對一筆被擱置的操作選了保留先到者（keep_first），就是決定「這筆操作不採用」，之後怎麼重播都有效（見 apply.mjs 的 declinedOps）。
// 重播時那筆操作自己不再被擱置（例如當初擋住它的條件消失了），就用這個通用種類留下紀錄；原本的種類已經無從得知。
export const DECLINED = 'declined';

// 各種衝突自己的解決方式：kind → (db, conflictRow, choice, resolveOp) => boolean（是否已解決）。
// 沒有登記的種類，take_second 預設用 { retry: true } 重新套用被擱置的操作。
export const RESOLVERS = {};

// 會寫「時間引用」的版本 2 操作類型（引用時間點清單裡的點）。每一種都要在套用層檢查引用的點還在不在清單裡
// （另一台可能並行移除了它），不在就擱置。新增這類操作時往裡加；tests/core/refs.test.mjs 核對清單裡每一種都有
// 「引用的點已被另一台移除」的案例。
export const TIME_REF_OPS = new Set();
