// 資料庫：node:sqlite 內建，零依賴。只壓掉 SQLite 的 ExperimentalWarning，其他警告照常印。
const origEmit = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  const type = typeof args[0] === 'string' ? args[0] : args[0]?.type;
  const name = warning?.name ?? type;
  const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
  if (name === 'ExperimentalWarning' && /SQLite/.test(msg)) return;
  return origEmit.call(process, warning, ...args);
};
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { REF_KINDS } from './refs.mjs';
let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} finally {
  process.emitWarning = origEmit;
}

// 共用已載入（且壓掉警告）的 DatabaseSync，讓其他模組（如網路）不必重複這段載入。
export { DatabaseSync };

// 建表文字分兩段：操作衍生的表（清空後可從操作紀錄重播）一段，vectors 一段。兩段各算各的結構指紋。
export const SCHEMA_DERIVED = `
CREATE TABLE IF NOT EXISTS spaces(
  id TEXT PRIMARY KEY, name TEXT, kind TEXT, time_axis TEXT, chapters_json TEXT, tp_incremental INTEGER DEFAULT 0);
-- 故事時間點：一列是清單裡的一個位置（節點）。清單順序由節點樹前序走訪算出，見 timepoints.mjs。
-- via：這個節點是哪種操作擺的（insert、move、list）。
CREATE TABLE IF NOT EXISTS time_points(
  node TEXT PRIMARY KEY, space TEXT, id TEXT, label TEXT, label_hlc TEXT, after_node TEXT, after_id TEXT,
  c_hlc TEXT, c_dev TEXT, c_op TEXT, c_idx INTEGER, vacated INTEGER DEFAULT 0, via TEXT);
-- 節點的別名：alias 這個節點識別指的位置，現在由 node 這個節點代表（只有內容相同的插入合併時記）。見 timepoints.mjs。
CREATE TABLE IF NOT EXISTS tp_alias(alias TEXT PRIMARY KEY, space TEXT, node TEXT);
-- 時間點的移除紀錄（第四輪 I3）：remove_time_point 或整份清單拿掉一個點時記一列（src：移除那筆是 'v1' 舊格式或 'v2' 以上，第五輪 I1）；之後同 id 的點再被加進來（重插），
-- 記下重插那筆操作。沒帶世代資訊的引用碰到重插過的點時，用來判斷寫的人看過重插沒有。見 timepoints.mjs 的 reinsertWhy。
CREATE TABLE IF NOT EXISTS tp_removed(space TEXT, id TEXT, op TEXT, hlc TEXT, src TEXT, reinsert_op TEXT, reinsert_hlc TEXT, reinsert_dev TEXT, reinsert_src TEXT,
  PRIMARY KEY(space, id, op));
CREATE TABLE IF NOT EXISTS entities(
  id TEXT PRIMARY KEY, space TEXT, type TEXT, name TEXT, summary TEXT, merged_into TEXT,
  name_hlc TEXT, summary_hlc TEXT, created_hlc TEXT);
CREATE TABLE IF NOT EXISTS aliases(
  id TEXT PRIMARY KEY, space TEXT, entity_id TEXT, alias TEXT, alias_key TEXT,
  platform TEXT, is_handle INTEGER DEFAULT 0, conflict INTEGER DEFAULT 0,
  audience TEXT NOT NULL DEFAULT 'public');
-- 事實。主體與客體是帶種類的引用（設計 5.10，見 refs.mjs）：
-- subject_kind 是主體的種類（entity、unit），subject_id 是它的 id。
-- object_kind 是客體的種類（entity、unit、time_point、fact、text，或之後登記的種類；不設 CHECK），object_ref 是它的 id（text 沒有）。
-- object_entity、object_text、object_fact 是舊欄位，繼續填值（種類是 entity、fact、text 時）。
-- created_op 是建立身分：讓這條事實生效的那筆 remember 的操作 id。
-- created_sig 是那筆寫入的內容指紋（registry.mjs 的 contentSig）：同一個 id 再被寫入時用來判斷是不是同一筆內容。
-- Task 8：canon 出處等級（空值是未分級）、work 作品範圍（空值是各作品共用）、corrected_by 不帶作品範圍的生效更正（事件 id，主線快取）、
-- source_ref_json 出處位置（Task 9 驗證形狀，見 sources.mjs）。見 canon.mjs。
-- Task 9：doc_state 待修復紀錄：'pending' 是事實改了、文件還沒跟著改（docSync），mark_doc_synced 清空。
-- Task 10：定案（decide.mjs）。decision_json 是定案或退回的確認來源，decision_op 是寫它的那筆操作 id（定案與退回互斥時的對象），
--   prior_canon 是定案前的等級（reopen 回到它），relayed = 1 是對話轉述的定案（審閱頁另列）。status 多一種 'rejected'（退回）。
CREATE TABLE IF NOT EXISTS facts(
  id TEXT PRIMARY KEY, space TEXT, subject_id TEXT, predicate TEXT,
  object_entity TEXT, object_text TEXT, object_fact TEXT,
  valid_from TEXT, valid_to TEXT, audience TEXT, source_episode TEXT,
  confidence REAL, author TEXT, superseded_by TEXT, hlc TEXT,
  subject_kind TEXT DEFAULT 'entity', object_kind TEXT, object_ref TEXT, created_op TEXT, created_sig TEXT,
  status TEXT DEFAULT 'active', route TEXT, own_valid_to TEXT, held_by TEXT, created_v INTEGER,
  canon TEXT, work TEXT, corrected_by TEXT, source_ref_json TEXT, doc_state TEXT,
  decision_json TEXT, decision_op TEXT, prior_canon TEXT, relayed INTEGER DEFAULT 0,
  stance TEXT DEFAULT 'fact', content_only INTEGER DEFAULT 0, contradicts TEXT);
-- 事實的失效、取代、更正（Task 7b，設計 5.8）：一筆一列，facts.valid_to、superseded_by 是由這張表算出的主線快取。
-- status：active 生效、ignored 照舊程式的語意沒有效果、held 被擱置。src：寫這筆事件的操作是 'v1'（舊格式）或 'v2'（版本 2 以上）。見 events.mjs。
CREATE TABLE IF NOT EXISTS fact_events(
  id TEXT PRIMARY KEY, space TEXT, fact_id TEXT, kind TEXT CHECK(kind IN ('end','supersede','correct')), route TEXT, at TEXT,
  by_fact TEXT, work TEXT, status TEXT CHECK(status IN ('active','ignored','held')), op_id TEXT, hlc TEXT, src TEXT);
-- 紀錄。created_op、created_sig 同 facts：建立身分與內容指紋。
CREATE TABLE IF NOT EXISTS episodes(
  id TEXT PRIMARY KEY, space TEXT, at TEXT, source TEXT, audience TEXT,
  body TEXT, entity_ids_json TEXT, hlc TEXT, created_op TEXT, created_sig TEXT);
CREATE TABLE IF NOT EXISTS no_proactive(
  kind TEXT NOT NULL CHECK(kind IN ('fact','episode')),
  ref_id TEXT NOT NULL,
  space TEXT NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0, 1)),
  reason TEXT,
  audience TEXT,
  hlc TEXT,
  PRIMARY KEY(kind, ref_id));
CREATE TABLE IF NOT EXISTS merges(
  id TEXT PRIMARY KEY, space TEXT, from_id TEXT, to_id TEXT, reason TEXT,
  status TEXT CHECK(status IN ('active','undone','pending')), hlc TEXT);
CREATE TABLE IF NOT EXISTS overwrites(
  id TEXT PRIMARY KEY, entity_id TEXT, field TEXT, old_value TEXT, new_value TEXT, hlc TEXT);
-- ref_kind、ref_id：被擱置的操作原本要建立的對象（fact、unit、episode 與它的 id；不建立對象的操作是空值）。
-- 引用那個對象的操作靠它查「上游有沒有生效」（registry.mjs 的 heldWrite）。
CREATE TABLE IF NOT EXISTS conflicts(
  id TEXT PRIMARY KEY, space TEXT, kind TEXT, held_op TEXT, held_json TEXT, against TEXT, detail TEXT,
  status TEXT CHECK(status IN ('pending','resolved')), resolution TEXT, hlc TEXT, ref_kind TEXT, ref_id TEXT, facts_json TEXT);
-- 被擱置的清單操作（create_space、set_chapters）在清單裡新增或改了前一個點的時間點：一筆衝突可對應多個點（Task 11 第五輪 I1）。
-- heldWrite 查時間點時一併查這張表（見 registry.mjs 的 HELD_POINTS）。
CREATE TABLE IF NOT EXISTS held_points(space TEXT, id TEXT NOT NULL, conflict TEXT NOT NULL, PRIMARY KEY(space, id, conflict));
-- 敘事單位與作品（一棵樹，最上層是 kind = 'work'）。ord 是同層內的排序鍵；created_op 是建立身分（讓它生效的那筆建立操作的 id）；
-- placed_op 是目前這個位置是哪一筆操作擺的（建立操作或移動操作的 id）。見 units.mjs。
-- created_ord 是那筆建立寫的排序鍵（ord 之後會被移動改掉）。
-- created_sig 是那筆建立的內容指紋（原始內容，不隨之後的更新變）：同一個 id 再被建立時用它判斷是不是同一筆。
CREATE TABLE IF NOT EXISTS units(
  id TEXT PRIMARY KEY, space TEXT, parent TEXT, kind TEXT, title TEXT, ord TEXT, time_from TEXT, time_to TEXT,
  route TEXT, status TEXT, source TEXT, present_json TEXT, based_on TEXT, created_hlc TEXT, created_op TEXT, placed_op TEXT,
  created_sig TEXT, created_ord TEXT);
-- 建立身分的別名：兩台各自建立同一個單位（建立內容的指紋相同），後到那筆的操作 id 指向既有的單位。
CREATE TABLE IF NOT EXISTS unit_alias(alias TEXT PRIMARY KEY, unit_id TEXT);
-- 單位各欄位最後一次被 update_unit 寫入的時間戳（逐欄位較晚者勝）；沒有列的欄位用 units.created_hlc。
CREATE TABLE IF NOT EXISTS unit_fields(unit_id TEXT, field TEXT, hlc TEXT, PRIMARY KEY(unit_id, field));
-- 路線（routes.mjs）：parent 空值表示直接從主線分出。
CREATE TABLE IF NOT EXISTS routes(
  id TEXT PRIMARY KEY, space TEXT, name TEXT, parent TEXT, fork_at TEXT, fork_unit TEXT, condition TEXT,
  created_op TEXT, created_hlc TEXT, created_sig TEXT, name_hlc TEXT, condition_hlc TEXT);
CREATE TABLE IF NOT EXISTS applied(op_id TEXT PRIMARY KEY, hlc TEXT);
-- 庫檔自己的紀錄（不是操作衍生的內容）：schema、vectors 兩列，記建表當時的結構指紋。
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
  kind UNINDEXED, ref_id UNINDEXED, space UNINDEXED, text, tokenize='trigram');
-- fts 的 kind、ref_id 沒有索引：用這張對照表記每筆紀錄在 fts 的 rowid，改寫時直接用 rowid 刪，不必掃整張全文表。
CREATE TABLE IF NOT EXISTS fts_rows(kind TEXT NOT NULL, ref_id TEXT NOT NULL, PRIMARY KEY(kind, ref_id));
CREATE INDEX IF NOT EXISTS aliases_key ON aliases(space, alias_key);
CREATE INDEX IF NOT EXISTS aliases_entity ON aliases(entity_id);
CREATE INDEX IF NOT EXISTS entities_space ON entities(space);
CREATE INDEX IF NOT EXISTS facts_space_pred ON facts(space, predicate);
CREATE INDEX IF NOT EXISTS facts_subject ON facts(subject_id);
CREATE INDEX IF NOT EXISTS facts_object ON facts(object_kind, object_ref);
CREATE INDEX IF NOT EXISTS facts_stance ON facts(stance) WHERE stance <> 'fact';
CREATE INDEX IF NOT EXISTS facts_object_fact ON facts(object_fact);
CREATE INDEX IF NOT EXISTS fact_events_fact ON fact_events(fact_id);
CREATE INDEX IF NOT EXISTS fact_events_route_at ON fact_events(space, route, at);
CREATE INDEX IF NOT EXISTS fact_events_by ON fact_events(by_fact);
CREATE INDEX IF NOT EXISTS episodes_space ON episodes(space);
CREATE INDEX IF NOT EXISTS no_proactive_space ON no_proactive(space, kind, active);
CREATE INDEX IF NOT EXISTS merges_from ON merges(from_id);
CREATE INDEX IF NOT EXISTS conflicts_space_status ON conflicts(space, status);
CREATE INDEX IF NOT EXISTS conflicts_ref ON conflicts(ref_kind, ref_id, space, id);
-- 只含還沒生效的寫入（待決定、或作者選了保留先到者）：heldWrite 走這個，已解決的紀錄再多也不必掃（條件要跟 registry.mjs 的查詢逐字相同）
CREATE INDEX IF NOT EXISTS conflicts_ref_live ON conflicts(ref_kind, ref_id, space, id) WHERE status = 'pending' OR resolution = 'keep_first';
CREATE INDEX IF NOT EXISTS time_points_space_id ON time_points(space, id);
CREATE INDEX IF NOT EXISTS tp_alias_node ON tp_alias(node);
CREATE INDEX IF NOT EXISTS time_points_tree ON time_points(space, after_node, c_hlc, c_dev, c_op, c_idx);
CREATE INDEX IF NOT EXISTS units_tree ON units(space, parent, ord);
CREATE INDEX IF NOT EXISTS units_route ON units(space, route);
CREATE INDEX IF NOT EXISTS routes_space ON routes(space);
`;

// 向量不是操作衍生的（嵌入流程另外寫入），重播不回來：其他表的結構變了不清它，只有這一段變了才清。
export const SCHEMA_VECTORS = `
CREATE TABLE IF NOT EXISTS vectors(
  ref_id TEXT, kind TEXT, model TEXT, dim INTEGER, vec BLOB);
`;

// 資料表格式改了就把版本加一；舊版的檔會被清空重建，Store 開啟時再從操作紀錄重播。
// 格式 4：新增 conflicts（待決定衝突）、time_points（故事時間點）、tp_alias、spaces.tp_incremental、units、unit_fields、unit_alias（敘事單位）、
// facts 的 subject_kind、object_kind、object_ref、created_op（引用種類）、created_sig，episodes 的 created_op、created_sig，conflicts 的 ref_kind、ref_id。
export const SCHEMA_VERSION = 4;
// 結構指紋：建表文字原文的雜湊（不做任何正規化，改一個字就不同）。同一個格式版本的開發期間還會陸續加表加欄
// （版本號在發布前只升一次），庫檔記下建表當時的指紋；版本相同但指紋不同，表示它是較早的開發中版本建的。
// 兩段各一個指紋：衍生表那段不同，清空衍生表後重播（不動 vectors，代價只有重播的時間）；vectors 那段不同才清 vectors。
// 格式版本升級時照舊全部清掉。
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
export const schemaFingerprints = (derived, vectors) => ({ schema: hash(derived), vectors: hash(vectors) });
export const SCHEMA_FINGERPRINT = schemaFingerprints(SCHEMA_DERIVED, SCHEMA_VECTORS);
// 引用種類的清單（refs.mjs 的 REF_KINDS，可以往上加）也記在庫檔裡（meta 的 ref_kinds）：開啟時跟程式現在登記的不同，
// 就跟結構指紋不同一樣清空衍生表後重播。用途：較舊的程式遇到它不認得的引用種類會把那筆 remember 擱置成 fact_kind_unknown；
// 升級到登記了那個種類的程式之後，重播一次，那筆操作就照常生效。每次開啟時現算（測試會臨時登記種類）。
export const refKindsTag = () => Object.keys(REF_KINDS).sort().join(',');

// 重播語意版本。資料庫是從操作紀錄重播出來的快取：套用層的語意有任何改動（同一份操作紀錄重播出來的結果會不同），
// 這個數字就加一。庫檔記著建它時的數字（meta 的 replay_rev）；開啟時不同、或庫檔沒記過，就清空衍生表重播（向量保留），
// 舊快取裡照舊語意算出來的結果不會留著。只改結構（建表文字）不必動它，結構指紋自己會觸發重建。
// 2：版本 1 同 id 的寫入相撞改留衝突紀錄、全文索引跟著先到者；版本 1 的取代與失效加空間條件；
//    引用被擱置的紀錄或事實（sourceEpisode、invalidate 的目標與 by）連鎖擱置；版本 2 的時間欄位核對擺放。
// 3：版本 1 同 id 內容相同的重送照舊跑取代；版本 2 的整份清單覆寫保護所有事實與敘事單位（版本 1 照舊）；插入、移動的錨點
//    有被擱置的同 id 插入就連鎖擱置；同 id 的合併、別名內容不同留衝突；用 id 指向被擱置合併的撤銷、選定連鎖擱置。
// 4：插入時間點的錨點擱置檢查排在「同內容視為同一筆」之前；版本 2 的整份清單在增量模式下也檢查倒置；
//    版本 1 跨空間的取代、失效擱置成 cross_space_ref；改名、單位的時間欄位指向的時間點 id 有被擱置的插入就連鎖擱置。
// 5：建立單位的時間擱置檢查排在同內容等同之前；cross_space_ref 認得別的空間被擱置的事實；移除後同 id 重插過的點，
//    沒帶世代資訊的引用擱置成 time_point_reinserted；before、afterUnit 指向被擱置的對象就連鎖擱置。
// 6：版本 1 的整份清單拿掉的點也記移除（標來源），新格式的引用、新格式的重插受保護，純版本 1 照舊；
//    本空間已有同 id 事實時，仍認得別的空間被擱置的同 id 建立（cross_space_ref）。
// 7：cross_space_ref 由「別的空間有同 id 的寫入被擱置」造成時，衝突紀錄的 against 指向那筆衝突（以前是 null）。
// 8：事件表（7b）：版本 1、2 的取代與失效加寫事件；版本 2 的 supersede；refFact 與只憑 id 的引用擋 status = held 的事實；
//    時間點的引用計數與先後檢查加入事件。
// 9：7b 第二輪：「已有生效的取代」含沒有時間的取代；涉及版本 2 事件的事實，own_valid_to 也算時間點的引用；
//    版本 2 remember 的 supersedes 遇到已有生效的取代擱置成 double_supersede。
// 10：7b 第三輪：版本 1 的 remember 遇到版本 2 寫的生效取代擱置；決議逐條重查；版本 2 建立的事實 own_valid_to 算引用；衝突的相關事實。
// 11：7b 第四輪：衝突的相關事實加上連鎖擱置那筆要建立的事實、決議時發現的依賴。
// 12：7b 第五輪：決議時的依賴帶種類（事實／事件），寫回的相關事實與說明照種類轉換。
// 13：Task 8：版本 4 的等級、作品範圍、出處；correct 與它的兩種衝突（double_correct、canon_downgrade）。
// 14：Task 8 第二輪：更正的新事實沿用舊事實的終止、corrected_target、更正與取代的可見範圍與作品範圍規則。
// 15：Task 8 第三輪：範圍互相包含的兩筆更正不再擱置成 corrected_target，可以同時生效（查詢時最具體的範圍勝出）。
// 16：Task 8 第四輪 I-a：作品範圍的更正，新事實自己有取代時不沿用舊事實的終止；heirSupersede 只看不分作品的更正。
//     同一輪：更正的範圍要是舊事實的作品或以它為本的作品（不然套用層略過）。
// 17：Task 8 第四輪（主控裁定）：supersede、remember.supersedes 明寫的作品比舊事實的寬時套用層略過。
// 18：Task 8 第五輪 C-1：supersede、remember.supersedes 明寫的作品要等於舊事實的作品（較窄也略過）。
// 19：Task 9：sourceRef 驗證形狀與雜湊格式，source、derived 等級的事實沒有 sourceRef 略過。
// 20：Task 9 第二輪 M1：sourceRef 的 path 有 . 片段（./a.md）就略過（複審 R2-I1：舊庫要照新規則重建）。
// 21：Task 10 第二輪：取代或結束了別條事實的事實不准退回（reject 略過）；第一輪允許，舊庫要照新規則重建（審查 I1）。
// 22：Task 11 第二輪：晚到的 keep_first 指向已生效的子操作時重建（C1）；batch_dependent 要全部批內上游生效才照套（I1）；
//     批內依賴的時間點鍵分空間（I3）。上一版補套會留下跟重建不同的庫，舊庫要照新規則重建。
// 23：Task 11 第三輪 M1：判斷 keep_first 是否排在子操作之後，改用所屬批次的整筆操作順序（同 hlc、靠 id 排在批次之後的決議以前不算數）。
// 24：Task 11 第四輪 I2：create_space 的清單被保留先到者（time_list_overwrite）也算永久不採用（以前 declinedOps 排除 create_space），
//     衝突的理由消失後清單仍不套、名稱照寫；依賴它的子操作維持擱置。
// 25：Task 11 第五輪：被擱置或不採用的清單（create_space、set_chapters）把清單裡新增或改了前一個點的時間點登記進 held_points，
//     跨批、單筆的後續引用跟著擱置（I1）；版本 1 的時間引用（紀錄、事實、失效）指向有擱置或不採用寫入的點時擱置（I2）。
// 26：Task 11 第六輪 I1：清單登記的點改成「不存在、相鄰點任一邊變了、先後跟現在相反」的聯集（整段搬移的點全部登記）。
// 27：Task 11 第七輪 I1：作者對擱置選改採後到者時，錨點（after、before、移動、改名）與敘事單位時間點不再查擱置登記
//     （確認用目前的點）；以前被清單保守登記的誤報點擋住、決議不生效。
// 28：最終審查 I1：內容指紋（created_sig）改取操作檔保存的 JSON 形狀；舊庫寫入端留下的指紋（值為 undefined 的鍵算成 null）要照新規則重建。
// 29：新增不主動提的標記，從 set_no_proactive 操作重建。
// 30：說詞與信念（stance、content_only、contradicts）。
// 31：路線（create_route、update_route，以及帶 route 的寫入）。
export const REPLAY_REV = 31;
// 庫檔裡記的指紋；沒有 meta 表（較早的開發版本建的）都是 null。
function storedFingerprints(db) {
  const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  const rows = has ? db.prepare("SELECT key, value FROM meta WHERE key IN ('schema', 'vectors', 'ref_kinds', 'replay_rev')").all() : [];
  const by = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return { schema: by.schema ?? null, vectors: by.vectors ?? null, refKinds: by.ref_kinds ?? null, replayRev: by.replay_rev ?? null };
}
const sameFingerprints = (f) => f.schema === SCHEMA_FINGERPRINT.schema && f.vectors === SCHEMA_FINGERPRINT.vectors
  && f.refKinds === refKindsTag() && f.replayRev === String(REPLAY_REV);
// 表的實際欄位（名稱、型別、非空、預設值、主鍵）攤成字串，用來核對沒記過指紋的 vectors 表。
const columnsOf = (db, table) => JSON.stringify(db.prepare(`PRAGMA table_info(${table})`).all()
  .map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk]));
let vectorColumns = null;
function expectedVectorColumns() {
  if (vectorColumns === null) {
    const mem = new DatabaseSync(':memory:');
    try { mem.exec(SCHEMA_VECTORS); vectorColumns = columnsOf(mem, 'vectors'); } finally { mem.close(); }
  }
  return vectorColumns;
}
const INDEXES = [...SCHEMA_DERIVED.matchAll(/CREATE INDEX IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
export const DERIVED = ['fts', 'fts_rows', 'spaces', 'entities', 'aliases', 'facts', 'fact_events', 'episodes', 'no_proactive', 'merges', 'overwrites',
  'conflicts', 'held_points', 'time_points', 'tp_alias', 'tp_removed', 'units', 'unit_fields', 'unit_alias', 'routes', 'applied', 'vectors', 'meta'];
// 裝操作衍生資料的表：少任何一張，剩下的表就跟 applied 對不起來，要整個清空重播。
const REPLAYED = DERIVED.filter((t) => t !== 'vectors' && t !== 'meta');

// 庫檔的格式版本比這個程式新（被較新版的 mycelium 升級過）：拒絕開啟，不清空、不降版。
// 保證的範圍是「不修改邏輯資料與格式版本」：資料表內容與 user_version 一律不動。
// 不保證檔案位元組與附屬檔（-wal、-shm）完全不變：SQLite 讀取 WAL 模式的庫時可能建立或整理這些附屬檔。
export class NewerDbError extends Error {
  constructor(dbVersion, supported, path) {
    super(`這個記憶庫已被較新版的 mycelium 升級到格式 ${dbVersion}，這個程式只支援到格式 ${supported}，請升級 mycelium 後再開啟（不要刪除庫檔：${path}）`);
    this.name = 'NewerDbError';
    this.dbVersion = dbVersion;
    this.supported = supported;
    this.path = path;
  }
}

// 開庫前用唯讀連線探測版本：較新的庫連 journal_mode 都不碰。
// 檔案不存在（新庫）或唯讀開啟失敗就略過探測，由下面交易內的檢查把關。
function probeVersion(path) {
  try {
    if (!fs.existsSync(path)) return 0;
    const ro = new DatabaseSync(path, { readOnly: true });
    try {
      ro.exec('PRAGMA busy_timeout = 5000');
      return ro.prepare('PRAGMA user_version').get().user_version;
    } finally { ro.close(); }
  } catch { return 0; }
}

// 測試掛鉤：openDb 讀完版本、準備進入建表／遷移交易之前呼叫（用來在這一刻模擬別的程序升級庫）。
export const _hooks = { beforeMigrate: null };

// 契約：
// - 格式版本與程式相同、結構指紋相同、所需的表與索引都在：快速路徑，不開寫入交易（正常啟動不搶寫鎖，多個程序同時開啟互不等待）。
//   之後庫若被升級，由 Store 在操作鎖內每次讀寫前重讀 user_version 擋下。
// - 需要建表或遷移（舊庫、新庫）：「重讀版本＋（舊庫的）清表重建＋寫版本」在同一個 BEGIN IMMEDIATE 交易內，
//   交易內重讀 user_version，較新就 ROLLBACK 並丟 NewerDbError。所以即使呼叫端沒拿操作鎖，也不會把剛被別的程序
//   升級的庫清空或降版。
// 第二個參數 beforeCommit 只給測試用：升級交易提交前呼叫，丟錯就等於升級中途當機（交易回滾，庫檔回到升級前的樣子）。
export function openDb(path, { beforeCommit } = {}) {
  const early = probeVersion(path);
  if (early > SCHEMA_VERSION) throw new NewerDbError(early, SCHEMA_VERSION, path);
  const db = new DatabaseSync(path);
  let inTx = false;
  try {
    // 多個程序（多個 MCP server、命令列 sync）可能同時開同一個檔：等鎖最多 5 秒，並用 WAL 讓讀寫不互擋。
    db.exec('PRAGMA busy_timeout = 5000');
    const first = db.prepare('PRAGMA user_version').get().user_version;
    if (first > SCHEMA_VERSION) throw new NewerDbError(first, SCHEMA_VERSION, path);
    db.exec('PRAGMA journal_mode = WAL');
    // 資料庫只是可從操作紀錄重建的快取：WAL 下用 NORMAL 不會損壞，只是斷電時可能少最後幾筆，下次開啟由 catchUp 補回。
    // 每次寫入不必等磁碟同步，寫入快好幾倍。
    db.exec('PRAGMA synchronous = NORMAL');
    if (first === SCHEMA_VERSION) {
      const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
      const haveIdx = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
      // 指紋相同才算齊全：表名都在、但欄位是較早的開發中版本，不能走快速路徑
      if (DERIVED.every((t) => have.has(t)) && INDEXES.every((i) => haveIdx.has(i))
        && sameFingerprints(storedFingerprints(db))) return db;
    }
    _hooks.beforeMigrate?.(db);
    db.exec('BEGIN IMMEDIATE');
    inTx = true;
    const ver = db.prepare('PRAGMA user_version').get().user_version;
    if (ver > SCHEMA_VERSION) throw new NewerDbError(ver, SCHEMA_VERSION, path);
    // 版本不同，或版本相同但結構指紋不同（等鎖期間別的程序可能已經重建完，所以在交易裡重讀）：
    // 走同一條路，清空衍生資料表（含 applied）後照現在的結構重建，Store 再從操作紀錄整份重播。
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const hasTables = tables.size > 0;
    const sameVersion = ver === SCHEMA_VERSION;
    const stored = hasTables ? storedFingerprints(db) : { schema: null, vectors: null, refKinds: null, replayRev: null };
    // 缺任何一張裝衍生資料的表也算結構過期：只補一張空表的話，applied 還記著那些操作套用過，內容永遠補不回來。
    // 只缺索引不算，下面的建表文字會補上。
    const missing = REPLAYED.filter((t) => !tables.has(t));
    const kindsChanged = stored.schema === SCHEMA_FINGERPRINT.schema
      && (stored.refKinds !== refKindsTag() || stored.replayRev !== String(REPLAY_REV));
    const staleSchema = !sameVersion || (hasTables && (stored.schema !== SCHEMA_FINGERPRINT.schema || kindsChanged || missing.length > 0));
    // vectors：版本不同照舊清掉。版本相同時只有它自己的定義變了才清：記過指紋就比指紋；
    // 沒記過（較早的開發版本建的）就核對實際欄位，跟現在的定義相同才留著。
    // 界線：這只核對欄位（名稱、型別、非空、預設值、主鍵），用來認出已知的舊版 vectors 表；
    // 不檢查 CHECK 之類的約束，不保證任意來源的表跟現在的定義完全相同。
    let staleVectors = !sameVersion;
    if (sameVersion && tables.has('vectors')) {
      staleVectors = stored.vectors !== null
        ? stored.vectors !== SCHEMA_FINGERPRINT.vectors
        : columnsOf(db, 'vectors') !== expectedVectorColumns();
    }
    const stale = staleSchema || staleVectors;
    if (hasTables && staleSchema) {
      console.warn(!sameVersion
        ? `資料庫格式版本 ${ver} 與程式的 ${SCHEMA_VERSION} 不同，清空重建（資料會從操作紀錄重播）`
        : missing.length && stored.schema === SCHEMA_FINGERPRINT.schema
          ? `資料庫缺少資料表（${missing.join('、')}），清空重建（資料會從操作紀錄重播）`
          : kindsChanged && !missing.length
            ? '程式登記的引用種類或重播語意版本跟建這個資料庫時不同，清空重建（資料會從操作紀錄重播）'
          : `資料庫的資料表結構與程式不同（同一個格式版本 ${ver} 的較早開發版本建的），清空重建（資料會從操作紀錄重播）`);
      for (const t of DERIVED) if (t !== 'vectors') db.exec(`DROP TABLE IF EXISTS ${t}`);
    }
    if (hasTables && staleVectors) {
      if (sameVersion) console.warn('向量表的定義與程式不同，清空向量表（向量要重新產生）');
      db.exec('DROP TABLE IF EXISTS vectors');
    }
    db.exec(SCHEMA_DERIVED);
    db.exec(SCHEMA_VECTORS);
    const put = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    put.run('schema', SCHEMA_FINGERPRINT.schema);
    put.run('vectors', SCHEMA_FINGERPRINT.vectors);
    put.run('ref_kinds', refKindsTag());
    put.run('replay_rev', String(REPLAY_REV));
    if (!sameVersion) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    if (stale) beforeCommit?.(db);
    db.exec('COMMIT');
    inTx = false;
    return db;
  } catch (e) {
    if (inTx) { try { db.exec('ROLLBACK'); } catch { /* 交易已不在 */ } }
    db.close();
    throw e;
  }
}
