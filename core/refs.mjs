// 引用種類（設計 5.10）：事實的主體與客體是「種類＋id」的引用。這裡是種類的登記表，以及版本 2 的 remember 在套用層的檢查。
//
// REF_KINDS：kind → {
//   exists(db, space, id): boolean      這個對象在不在這個空間。
//   label(db, id, space): string | null 顯示名稱（查不到回 null，呈現時退回顯示 id）。
//   asSubject: boolean                  能不能當事實的主體。
//   gen?(db, space, id): string | null  選配。寫入當下這個對象的「身分」（單位、事實是建立它的操作 id；時間點是它所在的節點）。
//                                        Store 寫操作時自動帶上（subjectGen、objectGen）。
//   check?(db, sp, id, gen, what, opts): null | [衝突種類, 對象, 說明]
//                                        選配。套用層用 id 加身分找操作指的那個對象：回 null 是找到了；回陣列要擱置；
//                                        從來不存在、或確實在別的空間就丟錯。沒有 check 的種類只用 exists 查。
// }
// 資料表不對種類設限制（facts.object_kind 沒有 CHECK）。之後加新種類（例如設計 5.13 的素材）往這張表登記一筆，
// 不必改資料表與 remember。Store、套用層、呈現都只查這張表。'text' 不是引用（沒有 id），不在表裡。
//
// 版本 2 的 remember（操作帶 v: 2；Store 在用到非實體的主體或 object 欄位時寫出）：
//   { factId, subjectId, subjectKind?, subjectGen?, predicate, object?, objectGen?, validFrom?, validTo?, audience, … }
//   object：{ kind, id }，或 { kind: 'text', text }。subjectKind 省略是 entity。
//   supersedes 帶 supersedesGen（等長的陣列，每條要取代的舊事實的建立身分）。
//   舊的三個客體欄（objectEntity、objectFact、objectText）跟 object 擇一；只帶舊欄時依 entity、fact、text 的順序取第一個非空的，
//   跟帶 object 走同一套檢查。
//
// 為什麼要帶身分：只憑 id 認不出寫的人指的是哪一個。同一個單位 id 可能被兩台各自建立成不同內容（後到者擱置成 unit_clash）；
//   時間點移除後可以再插入同名的另一個。寫入當下看到的身分跟套用時的對不上、或沒帶，一律擱置，不套到別人的對象上，也不略過。
//
// 並行時的結局（原則：寧可多一筆待決定衝突，不可讓沒看過別人改動的操作靜默生效，也不可讓合法的操作無紀錄消失）：
//   fact_ref_held：引用的單位或事實不是寫的人看到的那一個（同一個 id 被建立過不只一次、建立它的那筆操作被擱置過、沒帶身分）。
//     改採後到者時重查，還是對不上就維持待決定。上面那筆衝突解決之後，這些要一筆一筆選（不會自動重試）。
//   fact_time_moved：客體是時間點，它已經被另一筆操作重新擺放過。改採後到者時只要這個點還在清單裡就生效。
//   fact_time_missing：引用的時間點（客體、validFrom、validTo）不在清單裡。主控 2026-12-08 裁定，偏離設計 5.9 的「整筆略過」，
//     待作者確認：這個點可能是被另一台並行移除的，略過就是合法的事實無紀錄消失。改採後到者時點還是不在就維持待決定。
//   fact_time_inverted：validFrom 晚於 validTo（另一台移動了時間點）；或取代之後舊事實會變成開始晚於結束
//     （對象欄是被取代的那條事實的 id）。設計 5.9 沒有規定，先擱置，待作者確認。
//   fact_clash：同一個事實 id 已經有另一筆建立。事實 id 由 Store 產生，正常不會撞；撞了只能保留先到者（重試也不套用）。
//     不做「內容相同就合併」：兩筆內容相同也擱置（保守）。
//   其餘「引用的對象不存在」（從來沒被建立過的實體、單位、事實，或確實在別的空間）照設計 5.9 整筆略過（丟一般的 Error）。
//   fact_kind_unknown：引用種類不在登記表裡（較新版的程式寫的，或打錯字）。整筆擱置、完整的操作留在衝突紀錄裡，
//     Store 照常開啟、其他操作不受影響；引用這條事實的後續操作照連鎖擱置（fact_ref_held）。
//     庫檔記著建它時登記的種類清單（sqlite.mjs 的 refKindsTag）；程式之後登記了這個種類，開啟時清單不同就重播，這筆照常生效。
//     打錯字的永遠留在待決定清單，作者選保留先到者結案。改採後到者時種類還是不認得就維持待決定。
//     跟操作格式版本檢查的分工：v 高於程式支援、或操作類型不認得，照舊拒絕開啟（UnsupportedOpError）；
//     引用種類是同一個格式版本裡可以往上加的值，不認得只擱置那一筆。
//     Store 寫入端在寫入前就拒絕不認得的種類，所以只有較新版寫的、或繞過 Store 的操作會走到這裡。
//
// 被引用的對象之後怎麼辦：
//   - 時間點：已登記進 timepoints.mjs 的 REF_COUNTERS，被事實當客體引用的點不能移除（另一台並行移除會被擱置）。
//     單純的引用沒有先後條件，不必登記 ORDER_CHECKS；移動被引用的點照常生效（事實認的是 id）。
//   - 敘事單位：現在沒有刪除單位的操作，不需要登記。之後若加刪除，要查 facts 的 subject_kind／object_kind = 'unit'。
//   - 事實：現在沒有刪除事實的操作。被引用的事實之後失效或被取代，引用照樣成立（呈現時怎麼標註是 Task 7 之後的事）；
//     Task 7 的 supersede、correct 要引用事實時用 refFact（帶 facts.created_op 當身分）。
//
// 處理函式不讀系統時間、亂數、檔案系統。
import { nul, V2_FIELDS, TIME_REF_OPS, DECLINED } from './registry.mjs';
import { refUnit } from './units.mjs';
import { refPoint, pointNode } from './timepoints.mjs';

// 建立身分欄位也算：帶了就一定是版本 2（版本 1 的套用層不看這些欄位，寫成版本 1 等於沒有保護）
V2_FIELDS.remember = ['subjectKind', 'object', 'subjectGen', 'objectGen', 'supersedesGen'];
TIME_REF_OPS.add('remember'); // 版本 2 的 remember：validFrom、validTo、客體是時間點

const get = (db, sql, ...p) => db.prepare(sql).get(...p);
const all = (db, sql, ...p) => db.prepare(sql).all(...p);

// 被擱置的 remember 會用到的衝突種類。
export const FACT_CONFLICTS = ['fact_ref_held', 'fact_time_moved', 'fact_time_missing', 'fact_time_inverted', 'fact_clash', 'fact_kind_unknown', DECLINED];

function isRememberOf(conflict, factId) {
  const held = JSON.parse(conflict.held_json);
  return held.type === 'remember' && held.data?.factId === factId;
}

// 這個 id 的事實有沒有一筆寫入正被擱置（還在待決定），或已經被決定不採用（保留先到者）。有就回那筆衝突的 id，沒有回 null。
// 給不帶建立身分的引用用（版本 1 的 objectFact、supersedes）：只認 id 分不出指的是哪一筆寫入，
// 只要這個 id 有寫入沒生效就跟著擱置，不讓引用懸空或接到別台同 id 的事實上。改採後到者而生效的不算。
export function heldFactWrite(db, space, factId) {
  const placeholders = FACT_CONFLICTS.map(() => '?').join(',');
  const rows = all(db, `SELECT id, held_json FROM conflicts WHERE space IS ? AND kind IN (${placeholders})
    AND (status = 'pending' OR resolution = 'keep_first') ORDER BY id`, nul(space), ...FACT_CONFLICTS);
  for (const c of rows) if (isRememberOf(c, factId)) return c.id;
  return null;
}

// 用 id 與建立身分（facts.created_op）找操作指的那條事實。回 { f }，或 { why: [種類, 對象, 說明] }（要擱置）；
// 從來沒有這條事實、或它確實在別的空間，丟錯（引用的對象不存在，整筆略過）。
// 給所有會引用事實的版本 2 操作共用（Task 7 的 supersede、correct 也用它）。
export function refFact(db, sp, factId, gen, what) {
  const f = get(db, 'SELECT * FROM facts WHERE id = ?', factId);
  if (f && typeof gen === 'string' && gen === f.created_op) {
    if (f.space !== sp.id) throw new Error(`${what}不在這個空間：${factId}`);
    return { f };
  }
  // 寫的人看到的是一筆被擱置的建立（還在待決定，或已經決定不建立）
  if (typeof gen === 'string') {
    const c = get(db, 'SELECT id, held_json FROM conflicts WHERE id = ?', gen);
    if (c && isRememberOf(c, factId)) {
      return { why: ['fact_ref_held', c.id, `${what} ${factId} 指的是被擱置的那筆事實（還在待決定，或已經決定不寫入），這筆跟著擱置`] };
    }
  }
  if (f) {
    return { why: ['fact_ref_held', f.created_op, typeof gen === 'string'
      ? `${what} ${factId}：這筆操作寫入時看到的不是目前生效的那條事實（同一個 id 被寫入過不只一次）`
      : `${what} ${factId}：這筆操作沒帶建立身分，認不出指的是哪一次寫入的事實`] };
  }
  const placeholders = FACT_CONFLICTS.map(() => '?').join(',');
  for (const c of all(db, `SELECT id, held_json FROM conflicts WHERE space IS ? AND kind IN (${placeholders}) ORDER BY id`, nul(sp.id), ...FACT_CONFLICTS)) {
    if (isRememberOf(c, factId)) return { why: ['fact_ref_held', c.id, `${what} ${factId} 的寫入被擱置（還在待決定，或已經決定不寫入），這筆跟著擱置`] };
  }
  throw new Error(`找不到事實：${factId}（${what}）`);
}

export const REF_KINDS = {
  entity: {
    exists: (db, space, id) => !!get(db, 'SELECT 1 AS x FROM entities WHERE id = ? AND space IS ?', nul(id), nul(space)),
    // 合併過的實體用合併後那個人的名稱
    label: (db, id) => {
      const seen = new Set();
      let cur = id;
      let row = null;
      while (cur != null && !seen.has(cur)) {
        seen.add(cur);
        row = get(db, 'SELECT name, merged_into FROM entities WHERE id = ?', cur);
        if (!row || !row.merged_into) break;
        cur = row.merged_into;
      }
      return row?.name ?? null;
    },
    asSubject: true,
    // 實體沒有建立身分：同一個 id 的重複建立本來就併成同一個實體（逐欄位較晚者勝），也沒有刪除操作。
  },
  unit: {
    exists: (db, space, id) => !!get(db, 'SELECT 1 AS x FROM units WHERE id = ? AND space IS ?', nul(id), nul(space)),
    label: (db, id) => get(db, 'SELECT title FROM units WHERE id = ?', nul(id))?.title ?? null,
    asSubject: true,
    gen: (db, space, id) => get(db, 'SELECT created_op FROM units WHERE id = ? AND space IS ?', nul(id), nul(space))?.created_op ?? null,
    check: (db, sp, id, gen, what) => {
      const r = refUnit(db, sp, id, gen, `${what}（敘事單位）`);
      return r.why ? ['fact_ref_held', r.why[1], r.why[2]] : null;
    },
  },
  time_point: {
    exists: (db, space, id) => pointNode(db, space, id) != null,
    label: (db, id, space) => get(db, 'SELECT label FROM time_points WHERE space IS ? AND id = ? AND vacated = 0', nul(space), nul(id))?.label ?? null,
    asSubject: false,
    gen: (db, space, id) => pointNode(db, space, id),
    check: (db, sp, id, gen, what, opts) => {
      const bad = refPoint(db, sp, id, gen, opts);
      return bad ? [bad.problem === 'missing' ? 'fact_time_missing' : 'fact_time_moved', bad.against, `${what}：${bad.detail}`] : null;
    },
  },
  fact: {
    exists: (db, space, id) => !!get(db, 'SELECT 1 AS x FROM facts WHERE id = ? AND space IS ?', nul(id), nul(space)),
    // 事實的句子要先過可見範圍才能呈現，由 query.mjs 的 renderObject 處理；這裡不給名稱，免得繞過濾網。
    label: () => null,
    asSubject: false,
    gen: (db, space, id) => get(db, 'SELECT created_op FROM facts WHERE id = ? AND space IS ?', nul(id), nul(space))?.created_op ?? null,
    check: (db, sp, id, gen, what) => refFact(db, sp, id, gen, `${what}（事實）`).why ?? null,
  },
};

export const knownKind = (kind) => typeof kind === 'string' && Object.hasOwn(REF_KINDS, kind);

// 這筆操作用了登記表裡沒有的引用種類：回那個種類的名稱，否則回 null。只看操作本身與登記表，不看資料庫。
// 引用種類是可以往上加的（較新版的程式會多登記幾種）：不認得的種類不可以當成資料有誤略過並記成已處理
// （升級之後這條事實補不回來），套用層把整筆擱置成 fact_kind_unknown。
export function unknownRefKind(op) {
  if (op?.type !== 'remember' || op.v !== 2) return null;
  const d = op.data;
  if (d === null || typeof d !== 'object') return null;
  if (typeof d.subjectKind === 'string' && !knownKind(d.subjectKind)) return d.subjectKind;
  const k = d.object !== null && typeof d.object === 'object' ? d.object.kind : undefined;
  if (typeof k === 'string' && k !== 'text' && !knownKind(k)) return k;
  return null;
}

// 套用層：檢查一個引用。回 null（沒問題）或 [衝突種類, 對象, 說明]（要擱置）；資料有誤就丟錯。
export function checkRef(db, sp, kind, id, gen, what, opts = {}) {
  if (!knownKind(kind)) throw new Error(`未知的引用種類：${kind}`);
  if (typeof id !== 'string' || id === '') throw new Error(`${what}的 id 要是非空字串：${JSON.stringify(id)}`);
  const k = REF_KINDS[kind];
  if (k.check) return k.check(db, sp, id, gen, what, opts);
  if (!k.exists(db, sp.id, id)) throw new Error(`${what}不存在，或不在這個空間：${kind} ${id}`);
  return null;
}

// 舊的三個客體欄推出種類與引用：依 entity、fact、text 的順序取第一個非空的；都空就留空。
const filled = (v) => v != null && v !== '';
export function legacyObject(d) {
  if (filled(d.objectEntity)) return { kind: 'entity', ref: d.objectEntity };
  if (filled(d.objectFact)) return { kind: 'fact', ref: d.objectFact };
  if (filled(d.objectText)) return { kind: 'text', ref: null };
  return { kind: null, ref: null };
}

// 版本 2 的 remember 的客體：整理成 { kind, ref, text }（沒有客體回 null）。格式不對就丟錯。
export function objectOf(d) {
  const legacy = ['objectEntity', 'objectFact', 'objectText'].filter((k) => d[k] != null);
  if (d.object == null) {
    if (!legacy.length) return null;
    const o = legacyObject(d);
    return o.kind == null ? null : { kind: o.kind, ref: o.ref, text: d.objectText ?? null };
  }
  if (legacy.length) throw new Error('object 與 objectEntity、objectFact、objectText 不能同時給');
  const o = d.object;
  if (typeof o !== 'object' || Array.isArray(o) || typeof o.kind !== 'string') {
    throw new Error(`object 要是 { kind, id } 或 { kind: 'text', text }：${JSON.stringify(o)}`);
  }
  if (o.kind === 'text') {
    if (typeof o.text !== 'string') throw new Error(`object 的 text 要是字串：${JSON.stringify(o)}`);
    return { kind: 'text', ref: null, text: o.text };
  }
  if (!knownKind(o.kind)) throw new Error(`未知的引用種類：${o.kind}`);
  if (typeof o.id !== 'string' || o.id === '') throw new Error(`object 的 id 要是非空字串：${JSON.stringify(o)}`);
  return { kind: o.kind, ref: o.id, text: null };
}
