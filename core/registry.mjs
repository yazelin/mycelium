// 新操作類型共用的登記處與待決定衝突的工具。不匯入 apply.mjs，避免循環匯入。

export const nul = (v) => (v === undefined ? null : v);

// 版本 2 的操作類型：Store 寫出時帶 v: 2，OP_VERSION 較低的舊程式遇到會停下。後面的任務往裡加。
export const V2_TYPES = new Set(['resolve_conflict']);

// 版本 1 的操作類型裡，data 出現下列欄位就算版本 2。鍵是操作類型，值是欄位名陣列。
export const V2_FIELDS = {};

// 這筆操作要用哪個格式版本寫出：新類型、版本 1 類型帶了新欄位或新形式的值是 2，其餘是 1（寫出時不帶 v）。
// 版本 1 的操作類型裡，欄位名沒變、但值的形式是新的（例如章節清單裡出現 { id, label } 物件）：
// 鍵是操作類型，值是 (data) => boolean，回傳 true 就算版本 2。舊程式讀到這種值會寫壞資料，所以一樣要讓它停下。
export const V2_WHEN = {};

export function opVersion(type, data) {
  if (V2_TYPES.has(type)) return 2;
  if (V2_WHEN[type]?.(data)) return 2;
  const fields = V2_FIELDS[type];
  if (fields && data && typeof data === 'object' && fields.some((f) => data[f] !== undefined)) return 2;
  return 1;
}

// 把後到的操作擱置成待決定衝突：兩邊資料都留著，這筆操作的效果不套用。
// id 與 held_op 都是操作的 id，所以同一筆操作重播多次只會有一列。處理函式一律 return holdOp(...)。
export function holdOp(db, op, kind, against = null, detail = null) {
  db.prepare(`INSERT OR IGNORE INTO conflicts(id, space, kind, held_op, held_json, against, detail, status, resolution, hlc)
    VALUES (?,?,?,?,?,?,?,'pending',NULL,?)`)
    .run(op.id, nul(op.space), kind, op.id, JSON.stringify(op), nul(against), nul(detail), nul(op.hlc));
  return 'held';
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
