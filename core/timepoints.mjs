// 故事時間點：清單存成節點樹，四種增量操作與整份清單（set_chapters、create_space 帶 chapters）都在這裡套用。
//
// 節點：time_points 的一列是清單裡的一個位置。node = c_op + ':' + c_idx；
//   (c_hlc, c_dev, c_op, c_idx) 是建立它的操作的排序鍵加上清單內序號。
// 清單順序：從 after_node 為空的節點開始前序走訪；同一個 after_node 底下的節點依四欄逐欄比較、由大到小
//   （較晚建立的緊貼錨點）。vacated = 1 的節點照樣走訪（它底下的節點位置不變），但不輸出。
// 整份清單：刪掉該空間所有節點，第 i 項掛在第 i-1 項的節點底下。
// 插入：在錨點目前所在的節點底下建新節點。移除：節點標 vacated、id 清空。
// 移動：舊節點標 vacated，在新錨點底下建新節點（鍵取這筆移動操作），label 帶過去。
//   move_time_point、remove_time_point 都帶 fromNode（寫入當下該點所在的節點）；套用時它指的不是這個點目前的位置，
//   就是另一台動過它，擱置成 time_point_moved。沒帶 fromNode 的也擱置。
//   原則：寧可誤報（多一筆待決定的衝突），不可漏報（沒看過別人的擺放卻靜默生效）。
// 別名表 tp_alias 只記一種：兩台各自插入內容相同的同一個點（設計 5.1 視為同一筆），後到那筆的節點識別指向既有節點。
//   既有節點是移動或整份清單擺的就不記（寫後到那筆插入的人沒看過那次擺放）。
// 整份清單不記任何別名：
//   - 還沒用過增量操作、清單的 id 順序跟目前完全相同：節點不動（沒有人動位置），只照整份覆寫的規則更新 label。
//   - 還沒用過增量操作、其他任何清單：全部節點重建，這個空間原有的別名刪掉。
//   - 用過增量操作之後生效的清單：現有的點節點不動，只替多出來的點建節點。
// 保守誤報（位置其實沒被別人改、移動或移除仍被擱置成 time_point_moved，要作者在待決定清單處理）。
// 連鎖擱置要逐筆處理：同一台對同一點連續寫了幾筆，第一筆被擱置後，後面幾筆帶的是前一筆的節點，也都被擱置；
// 作者解決第一筆之後，後面的待決定不會自動重試，要一筆一筆選。離線累積很多筆時可能要決定很多次。
// 下面五種對移除同樣成立（把「移動」換成「移除」）：5 是我補的
//   1. 任何內容不同的整份覆寫之後，帶覆寫前節點的移動（哪怕那個點的前後都沒變）。
//   2. 只看過自己那份清單的裝置，帶「清單操作 id:序號」移動，而合併後那份清單排在增量操作之後（它沒有重建節點）。
//   3. 三台競爭：一台插入、沒被看到的另一台移除、第三台的相同插入重新建立；看過兩筆插入的裝置帶的是第一筆的節點。
//   4. 同一台連續移動同一點（或移動後移除），前一筆合併後被擱置，後一筆帶的是前一筆的節點。
//   5. 別台用整份清單加進一個點，另一台插入內容相同的同一個點，再移動或移除它。
//   移除再插入會建新節點，舊識別與舊別名都指不到它（不同世代）；移走再移回也是新節點（ABA 照樣擋）。
// 每次變動後把有序的 id 陣列寫回 spaces.chapters_json，現有只讀這一欄的程式照常運作。
//
// 寫入量：插入、移除、移動各只動一到兩列節點，其他點的列不動；另外重寫 spaces 的一列（chapters_json 這份快取）。
// 新節點是錨點底下最晚建立的那個時（依排序重播時一定是），新清單直接由舊清單接上一項算出，不必整棵走訪。
//
// 處理函式不讀系統時間、亂數、檔案系統；結果只由「依 (hlc, dev, id) 排序後的操作序列」決定。
import { nul, holdOp, heldWrite, HELD_POINTS, V2_TYPES, V2_WHEN, V3_FIELDS } from './registry.mjs';

for (const t of ['insert_time_point', 'update_time_point', 'move_time_point', 'remove_time_point']) V2_TYPES.add(t);
// 清單裡出現 { id, label } 物件的 set_chapters、create_space 要寫成版本 2：舊程式會把物件原樣寫進章節清單，之後比不出先後。
const hasObjectItem = (d) => Array.isArray(d?.chapters) && d.chapters.some((c) => c !== null && typeof c === 'object');
V2_WHEN.set_chapters = hasObjectItem;
V2_WHEN.create_space = hasObjectItem;
// before（第四輪 I4）只懂版本 2 的程式會照換算出來的 after 套用、忽略 before：寫成版本 3（第五輪 I2）
for (const t of ['insert_time_point', 'move_time_point']) V3_FIELDS[t] = ['before'];

// 物件形式的清單項目只在版本 2 的操作裡有意義；不帶 v 的舊操作一律照舊語意。
// 版本 3 是版本 2 加上新的引用欄位（第五輪 I2），語意上同屬新格式。
const isV2 = (op) => op?.v >= 2;
const srcOf = (op) => (isV2(op) ? 'v2' : 'v1');

const get = (db, sql, ...p) => db.prepare(sql).get(...p);
const all = (db, sql, ...p) => db.prepare(sql).all(...p);
const run = (db, sql, ...p) => db.prepare(sql).run(...p);

const KEY = ['c_hlc', 'c_dev', 'c_op', 'c_idx'];
function cmpKey(a, b) {
  for (const k of KEY) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  return 0;
}

// ---- 清單順序 ----
// 從節點樹算出有序的 id 陣列。這是定義本身；chapters_json 是它的快取。
export function orderedIds(db, space) {
  const rows = all(db, 'SELECT node, id, after_node, c_hlc, c_dev, c_op, c_idx, vacated FROM time_points WHERE space IS ?', nul(space));
  const kids = new Map();
  for (const r of rows) {
    const list = kids.get(r.after_node);
    if (list) list.push(r); else kids.set(r.after_node, [r]);
  }
  for (const list of kids.values()) list.sort(cmpKey); // 由小到大；堆疊後進先出，取出時就是由大到小
  const out = [];
  const stack = [...(kids.get(null) ?? [])];
  while (stack.length) {
    const n = stack.pop();
    if (!n.vacated) out.push(n.id);
    const sub = kids.get(n.node);
    if (sub) for (const c of sub) stack.push(c);
  }
  return out;
}

function writeCache(db, space, value) {
  run(db, 'UPDATE spaces SET chapters_json = ? WHERE id IS ?', JSON.stringify(value), nul(space));
}

export function refreshChapters(db, space) {
  writeCache(db, space, orderedIds(db, space));
}

// 目前的清單（不重複、都是非空字串）。用過增量操作的空間，chapters_json 就是它；
// 還沒用過的空間，chapters_json 可能是舊程式逐字寫下的不規則清單，這時從節點樹算。
export function currentIds(db, sp) {
  if (!sp) return [];
  const cached = sp.chapters_json ? JSON.parse(sp.chapters_json) : [];
  if (sp.tp_incremental) return cached;
  const seen = new Set();
  if (Array.isArray(cached) && cached.every((c) => typeof c === 'string' && c !== '' && !seen.has(c) && seen.add(c))) return cached;
  return orderedIds(db, sp.id);
}

// ---- 引用與先後檢查的登記表 ----
// 某個時間點被引用幾次。元素是 (db, space, pointId) => number；之後的任務往裡加（敘事單位、事件、客體是時間點的事實）。
export const REF_COUNTERS = [
  (db, space, id) => get(db, 'SELECT COUNT(*) AS n FROM facts WHERE space = ? AND (valid_from = ? OR valid_to = ?)', space, id, id).n,
  (db, space, id) => get(db, 'SELECT COUNT(*) AS n FROM episodes WHERE space = ? AND at = ?', space, id).n,
  // 客體是這個時間點的事實（設計 5.10；例：預計收於）
  (db, space, id) => get(db, "SELECT COUNT(*) AS n FROM facts WHERE space = ? AND object_kind = 'time_point' AND object_ref = ?", space, id).n,
];

export function pointRefs(db, space, pointId) {
  let n = 0;
  for (const count of REF_COUNTERS) n += count(db, nul(space), nul(pointId));
  return n;
}

// 清單順序改變後還要成立的條件。元素是 (db, space, rank: Map<id, 排名>, pointId?) => string | null，回傳違規說明或 null。
// pointId 是這次被移動的點：有給時只需要看引用它的紀錄（其他紀錄的先後沒變）；沒給就全部檢查。
export const ORDER_CHECKS = [
  // 事實的 valid_from 不得晚於 valid_to
  (db, space, rank, pointId) => {
    const rows = pointId == null
      ? all(db, `SELECT id, valid_from, valid_to FROM facts WHERE space = ? AND valid_from != '' AND valid_to != '' ORDER BY id`, space)
      : all(db, `SELECT id, valid_from, valid_to FROM facts WHERE space = ? AND valid_from != '' AND valid_to != ''
          AND (valid_from = ? OR valid_to = ?) ORDER BY id`, space, pointId, pointId);
    for (const f of rows) {
      const a = rank.get(f.valid_from);
      const b = rank.get(f.valid_to);
      if (a !== undefined && b !== undefined && a > b) {
        return `事實 ${f.id} 的生效點（${f.valid_from}）會晚於失效點（${f.valid_to}）`;
      }
    }
    return null;
  },
];

// 給「寫入時間引用」的操作在套用層用（版本 2 的操作，類型列在 registry.mjs 的 TIME_REF_OPS；舊格式的 remember、log_episode、invalidate 不能加，
// 會改變舊操作的重播結果）。章節軸的空間裡檢查引用的時間點，沒問題回 null，有問題回 { problem, detail }：
//   problem 'missing'：引用的時間點不在清單裡。設計 5.9 寫「引用的對象不存在：整筆略過」，但這個點可能是被另一台並行移除的，
//     現有的呼叫端（敘事單位、版本 2 的 remember）都擱置成待決定衝突（主控 2026-12-08 裁定，待作者確認）。
//   problem 'inverted'：區間的開始晚於結束。5.9 沒有規定套用層怎麼處理，現有的呼叫端先擱置（待作者確認）。
// 並行時另一台可能已經移除或移動了這個點，所以寫入前檢查過，套用時還要再查一次。
//   points：這筆操作引用的時間點 id（空值略過）；intervals：[開始, 結束] 的陣列（任一端空值就略過）。
export function timeRefProblem(db, space, { points = [], intervals = [] } = {}) {
  const sp = get(db, 'SELECT * FROM spaces WHERE id = ?', nul(space));
  if (!sp || sp.time_axis !== 'chapter') return null;
  const rank = new Map(currentIds(db, sp).map((id, i) => [id, i]));
  const blank = (v) => v == null || v === '';
  for (const p of [...points, ...intervals.flat()]) {
    if (!blank(p) && !rank.has(p)) return { problem: 'missing', detail: `引用的時間點不在清單裡：${p}` };
  }
  for (const [from, to] of intervals) {
    if (!blank(from) && !blank(to) && rank.get(from) > rank.get(to)) {
      return { problem: 'inverted', detail: `開始的時間點（${from}）晚於結束的時間點（${to}）` };
    }
  }
  return null;
}

// 依新的清單順序跑所有檢查，回傳第一個違規說明或 null。
export function orderViolation(db, space, ids, pointId = null) {
  const rank = new Map(ids.map((id, i) => [id, i]));
  for (const check of ORDER_CHECKS) {
    const bad = check(db, nul(space), rank, pointId);
    if (bad) return bad;
  }
  return null;
}

// ---- 節點 ----
function liveNode(db, space, id) {
  return get(db, 'SELECT * FROM time_points WHERE space = ? AND id = ? AND vacated = 0', nul(space), nul(id));
}

// 這個時間點目前所在的節點識別（不在清單裡回 null）。引用單一時間點的操作寫入時帶上它，當作「我看到的是哪一次擺放」。
export function pointNode(db, space, id) {
  return liveNode(db, space, id)?.node ?? null;
}

// 給「用 id 引用單一時間點」的版本 2 操作在套用層用（客體是時間點的事實）。sp 是空間的資料列。
// 回 null（就是寫的人看到的那個點），或 { problem, against, detail }（呼叫端擱置）：
//   'missing'：這個點不在清單裡（另一台並行移除了它；分不出「從來沒有過」，一律當成可能被移除，不略過）。
//   'moved'：node（寫入當下它所在的節點）指的不是它目前的位置：另一台移動過它，或移除後又插入了同名的另一個點。
//     跟 move_time_point、remove_time_point 的 fromNode 同一套比對；沒帶 node 一樣算對不上。retry（作者選了改採後到者）時跳過。
// 空間不是章節軸：丟錯（資料有誤，整筆略過）。
export function refPoint(db, sp, id, node, { retry = false } = {}) {
  if (sp.time_axis !== 'chapter') throw new Error(`空間 ${sp.id} 不是章節軸，不能引用時間點`);
  const live = liveNode(db, sp.id, id);
  if (!live) return { problem: 'missing', against: null, detail: `引用的時間點不在清單裡：${id}` };
  if (!retry && !samePlacement(db, live, node)) {
    return { problem: 'moved', against: live.c_op,
      detail: `時間點 ${id} 已經被另一筆操作重新擺放過（現在在 ${live.after_id ?? '最前'} 之後），跟這筆操作寫入時看到的不同` };
  }
  return null;
}

// via：這個節點是哪種操作擺的。'list' 整份清單、'insert' 插入、'move' 移動（含改採後到者而重跑的插入）。
function addNode(db, op, { space, id, label, labelHlc, afterNode, afterId, idx, via = 'list' }) {
  const node = `${op.id}:${idx}`;
  run(db, `INSERT INTO time_points(node, space, id, label, label_hlc, after_node, after_id, c_hlc, c_dev, c_op, c_idx, vacated, via)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?)`,
  node, nul(space), id, nul(label), nul(labelHlc), nul(afterNode), nul(afterId),
  String(op.hlc ?? ''), String(op.dev ?? ''), String(op.id), idx, via);
  // 這個 id 被移除過、還沒記重插：這筆就是重插（第四輪 I3）
  run(db, 'UPDATE tp_removed SET reinsert_op = ?, reinsert_hlc = ?, reinsert_dev = ?, reinsert_src = ? WHERE space IS ? AND id = ? AND reinsert_op IS NULL',
    String(op.id), String(op.hlc ?? ''), String(op.dev ?? ''), srcOf(op), nul(space), id);
  return node;
}

// 記一筆移除（第四輪 I3），標上移除那筆的格式（第五輪 I1）
function recordRemoval(db, op, space, id) {
  run(db, 'INSERT OR IGNORE INTO tp_removed(space, id, op, hlc, src) VALUES (?,?,?,?,?)', nul(space), id, String(op.id), String(op.hlc ?? ''), srcOf(op));
}

// 沒帶世代資訊、只用 id 引用時間點的操作（改名、單位的時間欄位、版本 1 的紀錄、事實起訖與失效）：這個 id 被移除後又重插過，
// 寫的人看過重插沒有？操作紀錄沒有因果資訊，只認得一種情況：寫這筆的就是重插那台、而且排在重插之後。其餘一律當成沒看過，
// 擱置成 time_point_reinserted（寧可誤報；作者選改採後到者就照套）。回 null 或 [衝突種類, 對象, 說明]。
// 版本 1 的引用碰到「版本 1 清單移除、又被版本 1 清單加回」的紀錄不算：那是舊程式本來就允許的歷史，重播結果要跟以前一樣（第五輪 I1）。
// 移除或重插任一筆是新格式，或引用本身是新格式，都照上面的規則。
export function reinsertWhy(db, sp, id, op, opts = {}, what = '引用的時間點') {
  if (opts.retry || id == null || id === '' || sp?.time_axis !== 'chapter') return null;
  const r = get(db, `SELECT reinsert_op, reinsert_hlc, reinsert_dev FROM tp_removed WHERE space IS ? AND id = ? AND reinsert_op IS NOT NULL
    AND NOT (? AND src IS 'v1' AND reinsert_src IS 'v1')
    ORDER BY reinsert_hlc DESC, reinsert_op DESC LIMIT 1`, nul(sp.id), id, isV2(op) ? 0 : 1);
  if (!r) return null;
  if (String(op.dev ?? '') === r.reinsert_dev && String(op.hlc ?? '') > r.reinsert_hlc) return null;
  return ['time_point_reinserted', r.reinsert_op,
    `${what} ${id} 被移除後又以同一個 id 重插過，這筆沒帶世代資訊，認不出寫的人指的是舊的點還是重插的點，跟著擱置`];
}

// 別名：alias 這個節點識別指的位置，現在由 node 代表。
function addAlias(db, space, alias, node) {
  if (alias === node) return;
  run(db, 'INSERT OR REPLACE INTO tp_alias(alias, space, node) VALUES (?,?,?)', alias, nul(space), node);
}

// 移動操作寫入時看到的節點（fromNode），指的是不是這個點目前的位置。
function samePlacement(db, node, fromNode) {
  if (typeof fromNode !== 'string') return false;
  return fromNode === node.node || !!get(db, 'SELECT 1 AS x FROM tp_alias WHERE alias = ? AND node = ?', fromNode, node.node);
}

function vacate(db, node) {
  run(db, 'UPDATE time_points SET vacated = 1, id = NULL WHERE node = ?', node.node);
}

const ASCII = /^[\x00-\x7f]*$/;

// 新節點是不是這個錨點底下鍵最大的（最晚建立的）。是的話它緊貼錨點，新清單可以直接由舊清單算出。
// 資料庫比字串用位元組順序，程式比字串用 UTF-16 順序；新鍵全是 ASCII 時兩者對任何字串的比較結果相同，
// 不是 ASCII 就保守地回答「不是」，改走整棵走訪。
function isNewestSibling(db, space, afterNode, op, idx) {
  const key = [String(op.hlc ?? ''), String(op.dev ?? ''), String(op.id), idx];
  if (!key.slice(0, 3).every((s) => ASCII.test(s))) return false;
  const later = afterNode == null
    ? get(db, `SELECT 1 AS x FROM time_points WHERE space = ? AND after_node IS NULL
        AND (c_hlc, c_dev, c_op, c_idx) >= (?,?,?,?) LIMIT 1`, nul(space), ...key)
    : get(db, `SELECT 1 AS x FROM time_points WHERE space = ? AND after_node = ?
        AND (c_hlc, c_dev, c_op, c_idx) >= (?,?,?,?) LIMIT 1`, nul(space), afterNode, ...key);
  return !later;
}

// 在 anchor（節點列，或 null 表示最前）底下建新節點，回傳新的有序 id 陣列。ids 是建之前的清單（不含這個 id）。
function placeNode(db, op, space, { id, label, labelHlc, anchor, afterId, idx, via }, ids) {
  const at = anchor ? ids.indexOf(anchor.id) + 1 : 0;
  const fast = isNewestSibling(db, space, anchor?.node ?? null, op, idx) && (!anchor || at > 0);
  addNode(db, op, { space, id, label, labelHlc, afterNode: anchor?.node ?? null, afterId, idx, via });
  if (!fast) return orderedIds(db, space);
  const out = ids.slice();
  out.splice(at, 0, id);
  return out;
}

// label 較晚者勝；label_hlc 相同時比字串，結果與套用順序無關。被蓋掉的值寫進 overwrites（entity_id 欄放時間點 id）。
function setLabel(db, op, node, label) {
  const curV = node.label;
  const curH = node.label_hlc;
  let wins;
  if (curH == null) wins = true;
  else if (op.hlc !== curH) wins = op.hlc > curH;
  else wins = String(label ?? '') > String(curV ?? '');
  const ow = (oldV, newV) => run(db,
    'INSERT OR IGNORE INTO overwrites(id, entity_id, field, old_value, new_value, hlc) VALUES (?,?,?,?,?,?)',
    `${op.id}:tp_label:${node.id}`, node.id, 'time_point.label', nul(oldV), nul(newV), nul(op.hlc));
  if (wins) {
    if (curH != null && curV !== label) ow(curV, label);
    run(db, 'UPDATE time_points SET label = ?, label_hlc = ? WHERE node = ?', nul(label), nul(op.hlc), node.node);
  } else if (curV !== label) {
    ow(label, curV);
  }
}

// ---- 整份清單 ----
// 清單的每一項：字串 s 視為 { id: s, label: s }；版本 2 的操作另外可以用 { id, label } 物件。
// objects 為 false（不帶 v 的舊操作）：物件不當成時間點。舊程式（只檢查是不是陣列）寫得出重複、空字串、
//   不是字串的項目（含物件）；這種「不規則」清單照舊語意處理：節點只建第一次出現的非空字串，
//   chapters_json 照舊逐字寫下（比較時取第一次出現的位置，結果與舊程式相同）。
// objects 為 true（版本 2 的操作）：清單必須規則，有重複或不合法的項目就丟錯（資料有誤，整筆略過）。
export function normalizeList(items, { objects = false } = {}) {
  if (!Array.isArray(items)) throw new Error('章節清單要是陣列');
  const points = [];
  const seen = new Set();
  let regular = true;
  for (const c of items) {
    let id;
    let label;
    let explicit = false;
    if (typeof c === 'string') {
      id = c;
      label = c;
    } else if (objects && c !== null && typeof c === 'object' && !Array.isArray(c)) {
      if (typeof c.id !== 'string' || c.id === '') throw new Error(`時間點的 id 要是非空字串：${JSON.stringify(c)}`);
      if (c.label != null && typeof c.label !== 'string') throw new Error(`時間點的 label 要是字串：${JSON.stringify(c)}`);
      id = c.id;
      label = c.label ?? c.id;
      explicit = c.label != null;
    } else {
      regular = false;
      continue;
    }
    if (id === '' || seen.has(id)) {
      regular = false;
      continue;
    }
    seen.add(id);
    points.push({ id, label, explicit });
  }
  if (!regular && objects) throw new Error('時間點清單有重複或不合法的項目');
  return { points, regular };
}

// 整份覆寫，寫回 chapters_json。
// 清單的 id 順序跟目前完全相同：沒有人動位置，節點不動，label 照整份覆寫的規則直接換成這份清單的。
// 其他情況：刪掉該空間所有節點與別名，照清單重建。
export function seedList(db, op, items) {
  const { points, regular } = normalizeList(items, { objects: isV2(op) });
  const space = nul(op.space);
  const cur = orderedIds(db, space);
  if (cur.length === points.length && cur.every((id, i) => id === points[i].id)) {
    for (const p of points) {
      run(db, 'UPDATE time_points SET label = ?, label_hlc = ? WHERE space IS ? AND id = ? AND vacated = 0', nul(p.label), nul(op.hlc), space, p.id);
    }
  } else {
    // 整份清單拿掉的點也算移除（第四輪 I3）。版本 1 的也記、標來源 v1（第五輪 I1）：只拿來保護之後的新格式引用與新格式的重插，
    // 純版本 1 的引用碰到純版本 1 的移除重插照舊套用（見 reinsertWhy）
    {
      const keep = new Set(points.map((p) => p.id));
      for (const id of cur) if (!keep.has(id)) recordRemoval(db, op, space, id);
    }
    run(db, 'DELETE FROM time_points WHERE space IS ?', space);
    run(db, 'DELETE FROM tp_alias WHERE space IS ?', space);
    let prev = null;
    points.forEach((p, i) => {
      const node = addNode(db, op, { space, id: p.id, label: p.label, labelHlc: op.hlc,
        afterNode: prev?.node ?? null, afterId: prev?.id ?? null, idx: i });
      prev = { node, id: p.id };
    });
  }
  writeCache(db, space, regular ? points.map((p) => p.id) : items);
}

// 從 oldIds 的順序換成 newIds 的順序之後，有沒有區間從「開始不晚於結束」變成「開始晚於結束」。回說明或 null。
// 區間有兩種：事實的 valid_from／valid_to、敘事單位的 time_from／time_to（跟 ORDER_CHECKS 涵蓋的相同；ORDER_CHECKS 加項時這裡也要加，
// timepoints 的測試會核對兩邊數量）。本來就倒置的不算（較早的程式寫入不檢查時間）。
export const LIST_INTERVALS = [
  ['facts', 'valid_from', 'valid_to', '事實'],
  ['units', 'time_from', 'time_to', '敘事單位'],
];
// 另外登記的整份清單檢查：(db, space, was, now) => 說明或 null（was、now 是舊、新清單的 id → 排名）。7b 的事件先後登記在這裡（events.mjs）。
export const LIST_CHECKS = [];
export function newlyInverted(db, space, oldIds, newIds) {
  const was = new Map(oldIds.map((id, i) => [id, i]));
  const now = new Map(newIds.map((id, i) => [id, i]));
  for (const check of LIST_CHECKS) {
    const bad = check(db, space, was, now);
    if (bad) return bad;
  }
  for (const [table, from, to, noun] of LIST_INTERVALS) {
    const rows = all(db, `SELECT id, ${from} AS a, ${to} AS b FROM ${table} WHERE space = ? AND ${from} != '' AND ${to} != '' ORDER BY id`, space);
    for (const f of rows) {
      const [a, b] = [now.get(f.a), now.get(f.b)];
      if (a === undefined || b === undefined || a <= b) continue;
      const [x, y] = [was.get(f.a), was.get(f.b)];
      if (x !== undefined && y !== undefined && x > y) continue; // 本來就倒置
      return `新清單會讓${noun} ${f.id} 的開始（${f.a}）晚於結束（${f.b}）`;
    }
  }
  return null;
}

// set_chapters 與帶 chapters 的 create_space 共用。回傳 'held' 表示被擱置。
//   沒用過增量操作：照舊整份覆寫；例外是章節軸的空間裡，新清單少了已被引用的點，擱置（設計 5.1）。
//   用過增量操作：新清單要包含現有全部的點而且相對順序不變，多出來的每個點插在清單裡它前一項之後；否則擱置。
// 清單被擱置（或決定不採用）時要登記的時間點（Task 11 第五輪 I1、第六輪 I1）：寫的人用清單把這些點放在他看到的位置；
// 被擱置後，這些 id 可能指向另一台放在別處的同名點，後續引用分不出指的是哪一個，跟著擱置。寧可誤報不可漏報，登記三種點的聯集：
//   1. 清單裡現在不存在的點。
//   2. 前一個點或後一個點跟現在不同的點（任一邊；第六輪改，兩邊都變才算會漏掉整段搬移的兩端）。
//   3. 跟清單裡任何一個點的先後跟現在相反的點（用前綴最大、後綴最小的現在位置判斷，O(n)）：整段搬移時，
//      區塊中間的點兩邊相鄰點都沒變，靠這條登記。
// 代價（主線 2026-12-09 裁定接受的誤報）：另一台在 t0 後插了 y、清單把 y 放在最後，t0 到 t10 全部跟 y 先後相反或相鄰點變了，
// 都會登記，之後對它們的引用擱置到作者決定（保留先到者則一直擱置，要引用就對那筆擱置選改採後到者）。沒有清單或格式不對回空陣列。
function listHeldPoints(db, op) {
  const items = op.data?.chapters;
  if (!Array.isArray(items)) return [];
  let points;
  try { ({ points } = normalizeList(items, { objects: isV2(op) })); } catch { return []; }
  const sp = get(db, 'SELECT * FROM spaces WHERE id IS ?', nul(op.space));
  const cur = sp?.time_axis === 'chapter' ? currentIds(db, sp) : [];
  const ids = [...new Set(points.map((p) => p.id).filter((id) => typeof id === 'string' && id !== ''))];
  const at = new Map(cur.map((id, i) => [id, i]));
  const out = new Set(ids.filter((id) => !at.has(id)));
  ids.forEach((id, i) => {
    if (!at.has(id)) return;
    const j = at.get(id);
    if ((cur[j - 1] ?? null) !== (ids[i - 1] ?? null) || (cur[j + 1] ?? null) !== (ids[i + 1] ?? null)) out.add(id);
  });
  // 先後相反：前面有現在位置比它大的點，或後面有現在位置比它小的點（只比兩邊都有的點）
  const pos = ids.map((id) => (at.has(id) ? at.get(id) : null));
  let max = -1;
  pos.forEach((v, i) => { if (v == null) return; if (v < max) out.add(ids[i]); max = Math.max(max, v); });
  let min = Infinity;
  for (let i = pos.length - 1; i >= 0; i--) { const v = pos[i]; if (v == null) continue; if (v > min) out.add(ids[i]); min = Math.min(min, v); }
  return ids.filter((id) => out.has(id));
}
HELD_POINTS.create_space = listHeldPoints;
HELD_POINTS.set_chapters = listHeldPoints;

export function applyList(db, op, items) {
  const space = nul(op.space);
  const sp = get(db, 'SELECT * FROM spaces WHERE id IS ?', space);
  const { points, regular } = normalizeList(items, { objects: isV2(op) });
  if (!sp?.tp_incremental) {
    if (sp?.time_axis === 'chapter') {
      const keep = new Set(points.map((p) => p.id));
      const gone = currentIds(db, sp).filter((id) => !keep.has(id) && pointRefs(db, space, id) > 0);
      if (gone.length) return holdOp(db, op, 'time_list_overwrite', null, `新清單少了已被引用的時間點：${gone.join('、')}`);
      // 版本 2 的整份覆寫（新版 Store 寫的）：換序會讓任何事實或敘事單位從不倒置變成倒置，整筆擱置（Task 7 前置：另一台並行寫了
      // 區間，這台沒看過就整份覆寫）。版本 1 的覆寫照舊語意（舊程式允許，fixtures/v3-lists 有這種情況）。
      const inv = isV2(op) ? newlyInverted(db, sp.id, currentIds(db, sp), points.map((p) => p.id)) : null;
      if (inv) return holdOp(db, op, 'time_list_overwrite', null, inv);
    }
    if (!sp) run(db, 'INSERT INTO spaces(id) VALUES (?)', space);
    seedList(db, op, items);
    return undefined;
  }
  if (!regular) throw new Error('時間點清單有重複或不是字串的項目');
  const cur = currentIds(db, sp);
  const pos = new Map(points.map((p, i) => [p.id, i]));
  const missing = cur.filter((id) => !pos.has(id));
  if (missing.length) {
    return holdOp(db, op, 'time_list_overwrite', null, `用過增量操作之後，整份清單要包含現有全部的時間點；少了：${missing.join('、')}`);
  }
  let last = -1;
  for (const id of cur) {
    if (pos.get(id) < last) return holdOp(db, op, 'time_list_overwrite', null, `用過增量操作之後，整份清單不能改變現有時間點的順序：${id}`);
    last = pos.get(id);
  }
  const have = new Set(cur);
  const addListed = () => {
    let added = false;
    points.forEach((p, i) => {
      if (have.has(p.id)) {
        if (p.explicit) setLabel(db, op, liveNode(db, space, p.id), p.label);
        return;
      }
      const prev = i > 0 ? points[i - 1].id : null;
      const anchor = prev == null ? null : liveNode(db, space, prev);
      addNode(db, op, { space, id: p.id, label: p.label, labelHlc: op.hlc, afterNode: anchor?.node ?? null, afterId: prev, idx: i });
      added = true;
    });
    if (added) refreshChapters(db, space);
    return added;
  };
  if (!isV2(op)) {
    addListed();
    return undefined;
  }
  // 版本 2 的清單在增量模式下也檢查倒置（第三輪 2）：先照常加點，再用實際的新順序比對；會讓事實或敘事單位
  // 從不倒置變成倒置（含歷史懸空的端點被補回、排在另一端之後）就整筆退回並擱置。版本 1 照舊語意。
  db.exec('SAVEPOINT list_incr');
  let inv = null;
  try {
    if (addListed()) inv = newlyInverted(db, space, cur, currentIds(db, get(db, 'SELECT * FROM spaces WHERE id IS ?', space)));
  } catch (e) {
    db.exec('ROLLBACK TO list_incr');
    db.exec('RELEASE list_incr');
    throw e;
  }
  if (inv) db.exec('ROLLBACK TO list_incr');
  db.exec('RELEASE list_incr');
  if (inv) return holdOp(db, op, 'time_list_overwrite', null, inv);
  return undefined;
}

// ---- 四種增量操作 ----
function chapterSpace(db, op) {
  const sp = get(db, 'SELECT * FROM spaces WHERE id = ?', nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  if (sp.time_axis !== 'chapter') throw new Error(`空間 ${op.space} 不是章節軸，不能用時間點操作`);
  return sp;
}

function pointId(d) {
  if (typeof d?.id !== 'string' || d.id === '') throw new Error(`時間點的 id 要是非空字串：${JSON.stringify(d?.id)}`);
  return d.id;
}

// 增量操作套用成功：寫回清單（ids 為 null 表示清單沒變），並記下這個空間用過增量操作。
// 第一次用增量操作時一律重寫清單，把舊程式留下的不規則清單整理成不重複的。
function finish(db, sp, ids) {
  const next = ids ?? (sp.tp_incremental ? null : currentIds(db, sp));
  if (next) writeCache(db, sp.id, next);
  if (!sp.tp_incremental) run(db, 'UPDATE spaces SET tp_incremental = 1 WHERE id = ?', sp.id);
}

// 把 node 這個點移到 after 之後（after 為 null 表示最前）。回傳新的有序 id 陣列，或 'held'。
function relocate(db, op, sp, node, after, opts = {}) {
  let anchor = null;
  if (after != null) {
    anchor = liveNode(db, sp.id, after);
    if (!anchor) return holdOp(db, op, 'time_point_violation', null, `移動的錨點不存在：${after}`);
    const held = anchorHeld(db, sp.id, after, opts);
    if (held) return holdOp(db, op, 'time_point_ref_held', held, `移動的錨點 ${after} 有一筆插入被擱置，認不出指的是哪一個點，這筆跟著擱置`);
  }
  const ids = currentIds(db, sp).filter((x) => x !== node.id);
  db.exec('SAVEPOINT tp_move');
  let next;
  let bad;
  try {
    vacate(db, node);
    next = placeNode(db, op, sp.id, { id: node.id, label: node.label, labelHlc: node.label_hlc, anchor, afterId: after, idx: 0, via: 'move' }, ids);
    bad = orderViolation(db, sp.id, next, node.id);
    if (bad) db.exec('ROLLBACK TO tp_move');
  } catch (e) {
    db.exec('ROLLBACK TO tp_move');
    db.exec('RELEASE tp_move');
    throw e;
  }
  db.exec('RELEASE tp_move');
  if (bad) return holdOp(db, op, 'time_point_violation', null, bad);
  return next;
}

// 錨點只認 id：這個 id 有一筆插入被擱置（還在待決定，或已決定不採用；例如兩台各插了同 id、位置不同的點），
// 分不出寫的人看到的是哪一個，依賴它的插入、移動跟著擱置（比照 heldFactWrite、pendingCreate）。回那筆衝突的 id 或 null。
// 作者對這筆擱置選了改採後到者（opts.retry）＝確認用目前的點（Task 11 第七輪 I1）：不再查，否則清單保守登記的誤報點
// （例如沒動過的 t3）在上游保留先到者之後永遠解不開。決議是操作，重建時照樣帶 retry，結果可重現。
const anchorHeld = (db, space, id, opts = {}) => (opts.retry ? null : heldWrite(db, space, 'time_point', id));

// before（Store 把它換算成 after，原本的 before 也寫進版本 2 操作）：指的點有一筆插入被擱置、不在清單、或移除後重插過，
// 這筆跟著擱置（第四輪 I4）。回 null 或 [衝突種類, 對象, 說明]。
function beforeWhy(db, sp, d, op, opts) {
  if (d.before == null) return null;
  if (typeof d.before !== 'string' || d.before === '') throw new Error(`before 要是時間點的 id：${JSON.stringify(d.before)}`);
  const held = anchorHeld(db, sp.id, d.before, opts);
  if (held) return ['time_point_ref_held', held, `before 指的時間點 ${d.before} 有一筆插入被擱置，認不出指的是哪一個點，這筆跟著擱置`];
  if (!liveNode(db, sp.id, d.before)) return ['time_point_violation', null, `before 指的時間點不存在：${d.before}`];
  return reinsertWhy(db, sp, d.before, op, opts, 'before 指的時間點');
}

function insertTimePoint(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = chapterSpace(db, op);
  const id = pointId(d);
  const label = d.label ?? id;
  if (typeof label !== 'string') throw new Error(`時間點的 label 要是字串：${JSON.stringify(d.label)}`);
  const after = d.after ?? null;
  if (after === id) throw new Error(`時間點不能排在自己之後：${id}`);
  // 錨點有一筆插入被擱置：這筆認不出接在哪個點後面。要在「同內容視為同一筆」與登記別名之前就擋，
  // 不然 B 接在自己（被擱置的）x 後的 y，會被當成 A 接在 A 的 x 後的 y（第三輪 1）。
  const bw = beforeWhy(db, sp, d, op, opts);
  if (bw) return holdOp(db, op, ...bw);
  if (after != null) {
    const held = anchorHeld(db, sp.id, after, opts);
    if (held) return holdOp(db, op, 'time_point_ref_held', held, `插入的錨點 ${after} 有一筆插入被擱置，認不出指的是哪一個點，這筆跟著擱置`);
  }
  const cur = liveNode(db, sp.id, id);
  if (cur) {
    // 同一個 id 被兩台各自插入：label 與錨點都相同視為同一筆
    if (cur.label === label && cur.after_id === after) {
      // 這台之後的移動會帶自己這筆插入的節點識別：記成既有節點的別名。
      // 只有既有節點也是插入擺的才記：移動擺的、整份清單擺的都不記（寫這筆插入的人沒看過那次擺放）。
      if (cur.via === 'insert') addAlias(db, sp.id, `${op.id}:0`, cur.node);
      return finish(db, sp, null);
    }
    if (!opts.retry) return holdOp(db, op, 'time_point_clash', cur.c_op, `時間點 ${id} 已經存在，label 或位置不同`);
    // 作者選了改採後到者：改成更新 label 並移到新錨點
    let next = null;
    if (cur.after_id !== after) {
      next = relocate(db, op, sp, cur, after, opts);
      if (next === 'held') return next;
    }
    setLabel(db, op, liveNode(db, sp.id, id), label);
    return finish(db, sp, next);
  }
  let anchor = null;
  if (after != null) {
    anchor = liveNode(db, sp.id, after);
    if (!anchor) return holdOp(db, op, 'time_point_violation', null, `插入的錨點不存在：${after}`);
  }
  const next = placeNode(db, op, sp.id, { id, label, labelHlc: op.hlc, anchor, afterId: after, idx: 0, via: 'insert' }, currentIds(db, sp));
  return finish(db, sp, next);
}

function updateTimePoint(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = chapterSpace(db, op);
  const id = pointId(d);
  if (typeof d.label !== 'string') throw new Error(`時間點的 label 要是字串：${JSON.stringify(d.label)}`);
  // 只認 id：同 id 有一筆插入被擱置，認不出改的是哪一個點，比照錨點連鎖擱置（第三輪 6）
  const held = anchorHeld(db, sp.id, id, opts);
  if (held) return holdOp(db, op, 'time_point_ref_held', held, `改名的時間點 ${id} 有一筆插入被擱置，認不出指的是哪一個點，這筆跟著擱置`);
  const node = liveNode(db, sp.id, id);
  if (!node) return holdOp(db, op, 'time_point_violation', null, `要改名的時間點不存在：${id}`);
  const re = reinsertWhy(db, sp, id, op, opts, '要改名的時間點');
  if (re) return holdOp(db, op, ...re);
  setLabel(db, op, node, d.label);
  return finish(db, sp, null);
}

function moveTimePoint(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = chapterSpace(db, op);
  const id = pointId(d);
  const after = d.after ?? null;
  if (after === id) throw new Error(`時間點不能排在自己之後：${id}`);
  const node = liveNode(db, sp.id, id);
  if (!node) return holdOp(db, op, 'time_point_violation', null, `要移動的時間點不存在：${id}`);
  const bw = beforeWhy(db, sp, d, op, opts);
  if (bw) return holdOp(db, op, ...bw);
  // fromNode 是寫入當下這個點所在的節點。每次移動都會換節點，所以它指的不是目前的位置（本身或別名都對不上）
  // 就表示另一台已經動過它（移走又移回原位、原地移動也算，只比錨點 id 分不出來）。作者選了改採後到者時跳過這項檢查。
  if (!opts.retry && !samePlacement(db, node, d.fromNode)) {
    return holdOp(db, op, 'time_point_moved', node.c_op,
      `時間點 ${id} 已經被另一筆操作移動過（現在在 ${node.after_id ?? '最前'} 之後），跟這次移動寫入時看到的位置不同`);
  }
  const next = relocate(db, op, sp, node, after, opts);
  if (next === 'held') return next;
  return finish(db, sp, next);
}

// 判斷的先後：(1) 點已經不在，不算衝突；(2) 擺放：fromNode 指的不是目前的位置，擱置成 time_point_moved；
// (3) 引用：已被引用，擱置成 time_point_violation。作者選了改採後到者時跳過 (2)，(3) 照查。
function removeTimePoint(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = chapterSpace(db, op);
  const id = pointId(d);
  const node = liveNode(db, sp.id, id);
  if (!node) return finish(db, sp, null); // 已經不在（兩台都移除了同一個點）：結果相同，不算衝突
  // 跟移動同一套比對（2026-12-08 裁定，設計 5.1 的擴充）：寫的人看到的那次擺放不是目前這次，
  // 表示另一台移動過它、或移除後又插入了新的一個，這筆移除是對著舊畫面下的。沒帶 fromNode 一樣擱置。
  if (!opts.retry && !samePlacement(db, node, d.fromNode)) {
    return holdOp(db, op, 'time_point_moved', node.c_op,
      `時間點 ${id} 已經被另一筆操作重新擺放過（現在在 ${node.after_id ?? '最前'} 之後），跟這次移除寫入時看到的不同`);
  }
  const refs = pointRefs(db, sp.id, id);
  if (refs > 0) return holdOp(db, op, 'time_point_violation', null, `時間點 ${id} 已被引用（${refs} 處），不能移除`);
  vacate(db, node);
  recordRemoval(db, op, sp.id, id);
  return finish(db, sp, currentIds(db, sp).filter((x) => x !== id));
}

function setChapters(db, op) {
  return applyList(db, op, op.data?.chapters ?? []);
}

export const timePointHandlers = {
  insert_time_point: insertTimePoint,
  update_time_point: updateTimePoint,
  move_time_point: moveTimePoint,
  remove_time_point: removeTimePoint,
  set_chapters: setChapters,
};
