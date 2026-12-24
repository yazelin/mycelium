// Store：把 SQLite（applyOp）、操作檔（OpLog）與混合時鐘綁在一起，提供寫入 API。
// 每次寫入：建 op → 在 SAVEPOINT 裡先 applyOp → 成功才 append 到操作檔（含 commit）→ RELEASE。
// 套用或寫檔失敗就回滾並把錯誤往外丟，所以主本裡不會有套用不了的操作。SQLite 只是可重建的快取。
import { openDb, SCHEMA_VERSION, NewerDbError } from './sqlite.mjs';
import { Hlc, ulid } from './ids.mjs';
import { applyOp, compareOps, assertSupported, assertDbNotNewer, UnsupportedOpError, supersedeProblem, declinedOps, HANDLERS,
  expandSub, BATCH_FORBIDDEN, OP_VERSION, checkBatchCount, checkNoProactive, checkNoProactiveTarget } from './apply.mjs';
import { producedIds, referencedIds } from './oprefs.mjs';
import { OpLog, loadDevice, opSource } from './oplog.mjs';
import { nameKey } from './names.mjs';
import { attachQueries, outOfScope, corrected, correctionOverride, objectChainSeen } from './query.mjs';
import { REF_KINDS, knownKind } from './refs.mjs';
import { opVersion, heldWrite } from './registry.mjs';
import { currentIds, pointRefs, orderViolation, pointNode, newlyInverted } from './timepoints.mjs';
import { keyBetween } from './ordkey.mjs';
import { inheritStance, checkSameClass, checkBeliefClash, isBelief, BELIEF_WORD } from './beliefs.mjs';
import { rankFor, cmpAt, activeTerms, activeSupersedes, endedAt, inheritedTerm } from './events.mjs';
import { checkConfirmation, verifyCommit, activeCorrections, endsByFact } from './decide.mjs';
import { checkCanon, checkSourceRef, needSourceRef, checkDocSync, rankOf, globalCorrect, workMismatchWhy, divergeCopy } from './canon.mjs';
import { siblings, orderedUnits, toUnit, wouldCycle, unitFieldValue, checkKindLevel, checkPresent, unitTimeProblem,
  ROUTE_CLOSED, workChain, workIdOf } from './units.mjs';
import { findRoute, listRoutes, routeViews, assertRouteTarget } from './routes.mjs';

const AUDIENCE_RE = /^(public|(person|group|role):.+)$/u;
// 重建時清空的資料表（不含 vectors）。新增衍生資料表時要同時加進這裡與 sqlite.mjs 的 DERIVED。
export const TABLES = ['spaces', 'entities', 'aliases', 'facts', 'fact_events', 'episodes', 'no_proactive', 'merges', 'overwrites', 'conflicts', 'held_points', 'time_points',
  'tp_alias', 'tp_removed', 'routes', 'units', 'unit_fields', 'unit_alias', 'applied', 'fts', 'fts_rows'];

// 操作的最低格式：物件、id 為非空字串、hlc 為「13 位毫秒-4 位計數-裝置」、type 為字串。
// 只看操作本身，每台裝置判斷一致。
export function isValidOp(op) {
  return op !== null && typeof op === 'object' && !Array.isArray(op)
    && typeof op.id === 'string' && op.id !== ''
    && typeof op.hlc === 'string' && /^\d{13}-\d{4}-.+$/.test(op.hlc)
    && typeof op.type === 'string';
}

// 本版的資料限制（第四輪 I1：跟上面的最低外層格式分開）。相容性檢查（assertAllSupported）之後才看：
// 看不懂的操作一律先停下，看得懂但超過本版限制的才當資料不合法略過。回傳理由，沒問題回 null。
export function dataLimitWhy(op) {
  if (op?.type === 'batch' && Array.isArray(op.data?.ops)) {
    try { checkBatchCount(op.data.ops.length); } catch (e) { return e.message; }
  }
  return null;
}

// 濾掉超過本版資料限制的操作並逐筆警告。不記成已處理：程式放寬限制之後，這些操作會被當成缺的補回來。
function withinLimits(ops) {
  return ops.filter((op) => {
    const why = dataLimitWhy(op);
    if (why == null) return true;
    console.warn(`略過超過本版資料限制的操作：${op.id}（${why}）`);
    return false;
  });
}

// 濾掉格式不合的操作並逐筆警告。
function validOps(ops) {
  return ops.filter((op) => {
    if (isValidOp(op)) return true;
    console.warn(`略過格式不合的操作：${typeof op?.id === 'string' && op.id !== '' ? op.id : '(無 id)'}`);
    return false;
  });
}

// 開啟、補套、重建一律先對「這次讀進來的每一筆操作」做相容檢查，不看 applied：
// 舊版略過並記成已處理的、別的程序已套用的，一樣要擋。依 (hlc, dev, id) 排序，三條路徑停在同一筆。
// 檢查在動資料庫之前做，看不懂的操作出現時，資料庫完全不變。
export function assertAllSupported(ops) {
  let first = null;
  for (const op of ops) {
    try {
      assertSupported(op, opSource(op));
    } catch (e) {
      if (!(e instanceof UnsupportedOpError)) throw e;
      if (!first || compareOps(op, first.op) < 0) first = { op, e };
    }
  }
  if (first) throw first.e;
  return ops;
}

// 清空所有由操作衍生的資料表後，依 (hlc, dev, id) 排序重播全部操作。
// vectors 不是操作衍生的（由嵌入流程另外寫入），保留不動。
// 整個清空＋重播包在一個交易（SAVEPOINT，可巢狀在外層交易裡）；失敗就回滾，舊資料保留。
export function rebuildAll(db, ops) {
  const valid = withinLimits(assertAllSupported(ops.filter(isValidOp)));
  valid.sort(compareOps);
  db.exec('SAVEPOINT rebuild_all');
  try {
    // 程序開著期間庫可能被較新版升級：清空前再確認一次格式，較新就拒絕。
    const dbVer = db.prepare('PRAGMA user_version').get().user_version;
    if (dbVer > SCHEMA_VERSION) throw new NewerDbError(dbVer, SCHEMA_VERSION, db.location?.() ?? '(資料庫)');
    for (const t of TABLES) db.exec(`DELETE FROM ${t}`);
    const opts = { declined: declinedOps(valid) };
    for (const op of valid) replayOp(db, op, opts);
    db.exec('RELEASE rebuild_all');
  } catch (e) {
    db.exec('ROLLBACK TO rebuild_all');
    db.exec('RELEASE rebuild_all');
    throw e;
  }
}

// 重播用：套用失敗（別台寫進的壞操作）就略過並 warn，記進 applied 免得每次重開都重試。
// 每台裝置都略過同一筆，結果一致。
// 例外：程式看不懂的操作（格式版本太新、類型不認得）一律停下往外丟，不略過、不記 applied；
// 升級程式後就會補套。
export function replayOp(db, op, opts) {
  try {
    applyOp(db, op, opts);
  } catch (e) {
    if (e instanceof NewerDbError || e.infra) throw e; // 庫比程式新、或基礎設施錯誤：不略過、不記 applied
    if (e instanceof UnsupportedOpError) {
      const where = opSource(op);
      throw where && !e.where ? new UnsupportedOpError(op, e.reason, where) : e;
    }
    console.warn(`略過無法套用的操作 ${op?.id}（${op?.type}）：${e.message}`);
    if (op?.id != null) {
      db.prepare('INSERT OR IGNORE INTO applied(op_id, hlc) VALUES (?,?)').run(String(op.id), op.hlc ?? null);
    }
  }
}

// 補套未套用的操作：缺的操作若都比已套用的最新者新，依序套；否則整個重建。
// 同時讓混合時鐘觀察所有操作的 hlc。回傳 {applied, rebuilt}。
export function catchUp({ db, oplog, hlc }) {
  if (!hlc) throw new Error('catchUp 需要混合時鐘 hlc');
  // 獨立呼叫也要自己檢查：庫比程式新就不補套、不重建
  const dbVer = db.prepare('PRAGMA user_version').get().user_version;
  if (dbVer > SCHEMA_VERSION) throw new NewerDbError(dbVer, SCHEMA_VERSION, db.location?.() ?? '(資料庫)');
  const all = withinLimits(assertAllSupported(validOps(oplog.readAll())));
  for (const op of all) hlc.observe(op.hlc);
  const appliedIds = new Set(db.prepare('SELECT op_id FROM applied').all().map((r) => r.op_id));
  // 資料庫裡有主本沒有的已套用操作（例如搭配了別的 ops 目錄）：資料庫不可信，整個重建
  const known = new Set(all.map((op) => String(op.id)));
  if ([...appliedIds].some((id) => !known.has(id))) {
    console.warn('資料庫裡有操作紀錄沒有的已套用操作，從操作紀錄整個重建');
    rebuildAll(db, all);
    return { applied: all.length, rebuilt: true };
  }
  const missing = all.filter((op) => !appliedIds.has(op.id)).sort(compareOps);
  if (!missing.length) return { applied: 0, rebuilt: false };
  const newest = all.filter((op) => appliedIds.has(op.id)).sort(compareOps).at(-1);
  if (newest && compareOps(missing[0], newest) < 0) {
    rebuildAll(db, all);
    return { applied: missing.length, rebuilt: true };
  }
  // 保留先到者的決議晚到：它指的那筆操作已經套用過、而且不是「還在待決定」（當時沒被擱置而生效了，
  // 或被別的選擇結案了）。已經生效的操作沒辦法單獨撤回，整個重建，重建時那筆操作不採用。
  const declined = declinedOps(all);
  // 子操作沒有自己的 applied 紀錄：所屬的批次套用過，就算它套用過（第二輪 C1）
  const subBatch = new Map();
  for (const op of all) {
    if (op.type === 'batch' && Array.isArray(op.data?.ops)) op.data.ops.forEach((_, i) => subBatch.set(`${op.id}:${i}`, op.id));
  }
  const lateDecision = missing.some((op) => {
    if (op.type !== 'resolve_conflict' || op.data?.choice !== 'keep_first') return false;
    const target = op.data.conflictId;
    if (!declined.has(target) || !(appliedIds.has(target) || appliedIds.has(subBatch.get(target)))) return false;
    const c = db.prepare('SELECT status, resolution FROM conflicts WHERE id = ?').get(target);
    return !c || (c.status !== 'pending' && c.resolution !== 'keep_first');
  });
  if (lateDecision) {
    rebuildAll(db, all);
    return { applied: missing.length, rebuilt: true };
  }
  // 檢查與補套在同一個交易內；每筆 applyOp 還會各自再檢查一次（讀操作檔期間庫被升級也擋得住）。
  db.exec('SAVEPOINT catch_up');
  try {
    assertDbNotNewer(db);
    for (const op of missing) replayOp(db, op, { declined });
    db.exec('RELEASE catch_up');
  } catch (e) {
    db.exec('ROLLBACK TO catch_up');
    db.exec('RELEASE catch_up');
    throw e;
  }
  return { applied: missing.length, rebuilt: false };
}

function checkAudience(a) {
  if (typeof a !== 'string' || !AUDIENCE_RE.test(a)) throw new Error(`未知的可見範圍：${a}`);
}

// 小說空間收單字稱呼（只在指名查詢時比對，不拿來掃文字，見 query.mjs 的 scanNames）；社交空間照舊至少兩個字。
function checkAliasText(db, space, alias) {
  const n = [...nameKey(alias)].length;
  const story = db.prepare('SELECT kind FROM spaces WHERE id = ?').get(space ?? null)?.kind === 'story';
  if (story && n === 0) throw new Error('別名不能是空的');
  if (!story && n < 2) throw new Error('別名至少兩個字');
}

// 根據的資訊範圍不能比要改動的事實更私下（public 一律放行）。訊息帶的是呼叫端自己給的 id。
function checkWidthOf(db, space, writeAud, factId) {
  const f = db.prepare('SELECT audience FROM facts WHERE id = ? AND space = ?').get(factId ?? null, space ?? null);
  if (!f) throw new Error(`找不到事實：${factId}`);
  if (writeAud === 'public' || writeAud === f.audience) return;
  if (writeAud.startsWith('person:') && f.audience.startsWith('person:')) {
    throw new Error(`不能用另一人的私下資訊改動這條事實：${factId}（${f.audience}）`);
  }
  throw new Error(`不能用較私下的資訊改動較公開的事實：${factId}（${f.audience}）`);
}

// Task 11：套用層不做、Store 方法寫入前才做的檢查，批次（emitBatch）試跑每筆子操作時照樣做。
// 各方法用的是同一組函式（checkAudience、checkTime、checkAliasText、checkWidth），不另寫一份。
export const PRECHECKS = {
  add_alias(db, space, d) {
    checkAliasText(db, space, d.alias);
    if (d.audience != null) checkAudience(d.audience);
  },
  log_episode(db, space, d) {
    checkAudience(d.audience);
    checkTime(db, space, d.at);
  },
  remember(db, space, d) {
    checkAudience(d.audience);
    checkTime(db, space, d.validFrom, d.validTo);
    for (const oldId of d.supersedes ?? []) checkWidthOf(db, space, d.audience, oldId);
    checkBeliefClash(db, space, d);
  },
};

// 一筆批次操作在操作檔裡是一行；超過這個大小就拒絕，請作者分卷（設計 5.11、第七節）。
export const MAX_BATCH_BYTES = 50 * 1024 * 1024;

function spaceInfo(db, space) {
  const row = db.prepare('SELECT time_axis, chapters_json FROM spaces WHERE id = ?').get(space ?? null);
  return { axis: row?.time_axis ?? 'date', chapters: row?.chapters_json ? JSON.parse(row.chapters_json) : [] };
}

// 故事時間在寫入前驗證：章節軸必須在章節清單裡；日期軸必須是 ISO 格式（字串比較才等於時間順序）。
const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
function checkTime(db, space, ...values) {
  const sp = spaceInfo(db, space);
  for (const v of values) {
    if (v == null || v === '') continue;
    if (sp.axis === 'chapter') {
      if (!sp.chapters.includes(v)) throw new Error(`未知的章節：${v}`);
    } else if (typeof v !== 'string' || !ISO_RE.test(v)) {
      throw new Error(`日期格式要用 YYYY-MM-DD 或完整 ISO 時間：${v}`);
    }
  }
}

// 章節（時間點）清單：陣列、不重複；每項是非空字串，或 { id, label } 物件（id 是非空字串，label 可省）。
// 回傳 { ids, items }：ids 是依序的 id；items 是要寫進操作的清單（沒有 label 的物件寫成字串，全是字串時操作維持版本 1）。
function checkChapterList(chapters) {
  if (!Array.isArray(chapters)) throw new Error('章節清單要是陣列');
  const seen = new Set();
  const items = [];
  for (const c of chapters) {
    const isObj = c !== null && typeof c === 'object' && !Array.isArray(c);
    const id = isObj ? c.id : c;
    if (typeof id !== 'string' || id.trim() === '') throw new Error(`章節名稱要是非空字串：${JSON.stringify(c)}`);
    if (isObj && c.label != null && typeof c.label !== 'string') throw new Error(`時間點的 label 要是字串：${JSON.stringify(c)}`);
    if (seen.has(id)) throw new Error(`章節重複：${id}`);
    seen.add(id);
    items.push(isObj && c.label != null ? { id, label: c.label } : id);
  }
  return { ids: [...seen], items };
}

function checkPointId(id) {
  if (typeof id !== 'string' || id.trim() === '') throw new Error(`時間點的 id 要是非空字串：${JSON.stringify(id)}`);
}

// after、before 擇一，換算成錨點 id（null 表示排在最前）。before 換成清單裡它前一個點。
function resolveAnchor(ids, { after, before }) {
  if ((after !== undefined) === (before !== undefined)) {
    throw new Error('after 與 before 要擇一指定（after 給 null 表示排在最前）');
  }
  if (after !== undefined) {
    if (after === null) return null;
    if (!ids.includes(after)) throw new Error(`找不到時間點：${after}`);
    return after;
  }
  const i = ids.indexOf(before);
  if (i < 0) throw new Error(`找不到時間點：${before}`);
  return i === 0 ? null : ids[i - 1];
}

// 被事實或紀錄用到的章節不能從清單移除。chapters 是依序的 id 陣列。
function checkChaptersKept(db, space, chapters) {
  const sp = spaceInfo(db, space);
  if (sp.axis !== 'chapter') return;
  const keep = new Set(chapters ?? []);
  const used = new Set();
  for (const f of db.prepare('SELECT valid_from, valid_to FROM facts WHERE space = ?').all(space)) {
    for (const v of [f.valid_from, f.valid_to]) if (v != null && v !== '') used.add(v);
  }
  for (const e of db.prepare('SELECT at FROM episodes WHERE space = ?').all(space)) {
    if (e.at != null && e.at !== '') used.add(e.at);
  }
  // 其他種類的引用（之後的任務登記在 REF_COUNTERS：敘事單位、事件、客體是時間點的事實）
  for (const c of sp.chapters) {
    if (typeof c === 'string' && !keep.has(c) && !used.has(c) && pointRefs(db, space, c) > 0) used.add(c);
  }
  const gone = [...used].filter((c) => !keep.has(c));
  if (gone.length) throw new Error(`這些章節已被事實或紀錄用到，不能移除：${gone.join('、')}`);
}

// Task 10：確認來源只留五個已知欄位（多的欄位不寫進操作紀錄）。
// 第五輪：定案、退回、重開找不到對象（不存在、在別的空間、被擱置）時的固定文字。不存在與看不到用同一句。
const NOT_FOUND_FACT = '找不到這條事實，或你沒有權限';
const CONFIRMATION_KEYS = ['channel', 'ref', 'by', 'at', 'quote'];
const confirmationOf = (c) => Object.fromEntries(CONFIRMATION_KEYS.filter((k) => c[k] !== undefined).map((k) => [k, c[k]]));

export const WRITERS = ['createSpace', 'setChapters', 'insertTimePoint', 'updateTimePoint', 'moveTimePoint', 'removeTimePoint',
  'createUnit', 'updateUnit', 'moveUnit', 'createRoute', 'updateRoute',
  'upsertEntity', 'addAlias', 'logEpisode', 'remember',
  'invalidate', 'supersede', 'diverge', 'correct', 'mergeEntities', 'unmerge', 'resolveMerge', 'resolveConflict', 'markDocSynced',
  'decide', 'reject', 'reopen', 'emitBatch', 'setNoProactive'];
// Store 物件上其餘的方法：只讀查詢（READONLY）與內部工具（INTERNAL）。新增方法一定要歸進 WRITERS、READONLY、INTERNAL 其中一份，
// tests/core/ref-inventory.test.mjs 列舉 Store 上的每個方法核對；會寫操作的方法歸進 WRITERS，盤點表也要補一列。
export const READONLY = ['resolve', 'affectedFacts', 'listRepairs', 'findBySource', 'sourceFacts', 'authorSourceFacts', 'authorBlockers', 'listReview', 'listTimePoints', 'listRoutes', 'listUnits', 'listSpaces', 'findByHandle', 'listMerges', 'listConflicts', 'whoKnows', 'knowledgeOf', 'casebook', 'sceneBrief', 'openThreads', 'caseCheck',
  'recall', 'getEntity', 'search', 'timeline', 'neighbors', 'getUnit', 'listEvents', 'isNoProactive', 'listNoProactive', 'close'];
export const INTERNAL = ['locked', 'markUnsupported', '_emit'];

// Store 入口拒絕時給作者的做法（第五輪 Minor）。鍵是套用層會擱置成的衝突種類。
// 連鎖擱置類（引用的對象有一筆寫入被擱置）的做法要看上游那筆衝突的狀態（第六輪 Minor）：
//   還在待決：先去決定再重寫；已結案（作者選了保留先到者，那筆永久不採用）：再決議做不到，這個 id 之後的引用一律有歧義，
//   要改用別的對象或新的 id；上游不是衝突（同 id 被另一次建立過，引用寫的建立身分對不上）：確認現在的對象再重寫。
const ENTRY_ADVICE = {
  time_point_reinserted: '這個時間點被移除後又以同一個 id 重插過，操作紀錄沒有因果資訊，認不出這台裝置看過重插。'
    + '改在做重插的那台裝置上寫這筆（那台排在重插之後寫的照常套用），或改用另一個 id 的時間點（insert_time_point 插一個新的點再引用它）',
  time_list_overwrite: '新的清單會讓現有事實或敘事單位的時間倒置，或少了已被引用的點。先改那些事實或單位的時間，或改用 insert_time_point、move_time_point 逐項調整',
  time_point_violation: '引用的時間點不在清單裡，或已被移動。先用 list_time_points 確認現在的清單再重新寫入',
  double_supersede: '這條事實已經被取代，或在這個時間點已經不成立。用 list_events 看它的事件；要接著改，取代取代它的那條事實',
  double_correct: '這條事實在這個範圍已經被更正。用 list_events 看它的事件；要再改，更正那筆更正的新事實',
  corrected_target: '要改的事實已經被更正（或它的更正後的新事實已經被取代）。用 list_events 看它的事件；要接著改，對更正後的新事實操作',
  canon_downgrade: '這次更正的等級低於事實目前的等級。要用同等或更高等級的根據（例如原作明文 source）再更正',
  route_before_fork: '分岔之前的事各路線共用：把它記在上層路線或主線（不給 route），或把時間改到分岔點之後',
  route_double_supersede: '用 timeline 或 get_entity（給同一條 route）看這條路線現在成立的是哪一條，改取代那一條',
  default: '先用 list_conflicts 看這個空間的待決衝突，處理相關的那筆之後再重新寫入；或改寫成不引用有問題的對象',
};
// 連鎖擱置類：對象名稱、已結案時的替代做法
export const HELD_ADVICE = {
  time_point_ref_held: { what: '引用的時間點', alt: '改用另一個點當位置或時間（例如 before、after 指向別的點），或插一個新 id 的時間點再引用它' },
  unit_ref_held: { what: '引用的敘事單位', alt: '改引用別的敘事單位，或建一個新 id 的單位再引用它' },
  fact_ref_held: { what: '引用的事實或紀錄', alt: '改引用別的事實，或用新的 id 寫一筆事實再引用它' },
  route_ref_held: { what: '引用的路線', alt: '改用別的路線，或建一個新 id 的路線再引用它' },
  merge_ref_held: { what: '引用的合併', alt: '改用新的合併 id 重新合併' },
  cross_space_ref: { what: '引用的事實', alt: '改引用這個空間裡別的事實，或用新的 id 寫一筆事實再引用它' },
};
function entryAdvice(db, c) {
  const h = HELD_ADVICE[c?.kind];
  if (!h) return ENTRY_ADVICE[c?.kind] ?? ENTRY_ADVICE.default;
  const up = c.against ? db.prepare('SELECT status, resolution FROM conflicts WHERE id = ?').get(c.against) : null;
  if (up?.status === 'pending') {
    return `${h.what}有一筆寫入（衝突 ${c.against}）正等作者決定。先用 list_conflicts 找到那筆、用 resolve_conflict 決定，再重新寫入；`
      + `若決定保留先到者，這個 id 會一直有歧義，到時要${h.alt}`;
  }
  if (up) {
    return `${h.what}那筆寫入（衝突 ${c.against}）已經結案${up.resolution === 'keep_first' ? '：作者選了保留先到者，那筆永久不採用' : ''}，`
      + `沒有可以再決定的項目；同一個 id 之後沒帶身分的引用一律認不出指哪一筆。${h.alt}`;
  }
  if (c.kind === 'cross_space_ref') return `${h.what}在別的空間，不能跨空間引用。${h.alt}`;
  return `${h.what}跟寫的時候看到的不是同一筆（同一個 id 被另一次建立過）。先確認現在的對象再重新寫入，或${h.alt}`;
}

// Task 8 第二輪 I2：更正看不到的事實時的固定提醒（不論這筆有沒有生效都一樣，看不出等級高低）
const HIDDEN_OLD_NOTICE = '要更正的事實不在這次根據的可見範圍裡：這筆更正已經寫入，是否生效（例如等級是否足夠）只有作者本人看得到，由作者確認';

export function openStore({ dbPath, opsDir, autoCommit = true }) {
  const { device, deviceName } = loadDevice(opsDir);
  const oplog = new OpLog({ dir: opsDir, device, deviceName, autoCommit });
  const hlc = new Hlc(device);
  // 開檔與第一次 catchUp 也會寫資料庫，一樣在跨程序鎖內做（資料庫的寫入全部由這把鎖排隊）。
  let sizes;
  const db = oplog.withLock(() => {
    const d = openDb(dbPath);
    try {
      catchUp({ db: d, oplog, hlc });
    } catch (e) {
      d.close();
      throw e;
    }
    sizes = JSON.stringify(oplog.sizes());
    return d;
  });

  // 遇過看不懂的操作後，這個 Store 進入黏著狀態：之後所有讀寫入口都丟同一個錯，直到升級後重新 openStore。
  // 入口只看這個旗標，不重讀操作檔。
  let upgradeError = null;
  // 「需要升級」共用一個黏著狀態：看不懂的操作（UnsupportedOpError）與庫比程式新（NewerDbError）。
  const markUnsupported = (e) => { if (e instanceof UnsupportedOpError || e instanceof NewerDbError) upgradeError ??= e; };
  const guard = () => { if (upgradeError) throw upgradeError; };
  // 讀一次 user_version（微秒級）：庫被別的程序升級到較新格式後，這個 Store 的讀寫一律拒絕並進入黏著狀態。
  // 寫入走 locked（取得操作鎖之後、refresh 之前），查詢與其他讀取走最外層的包裝。
  const verStmt = db.prepare('PRAGMA user_version');
  const checkDb = () => {
    guard();
    const v = verStmt.get().user_version;
    if (v > SCHEMA_VERSION) {
      upgradeError = new NewerDbError(v, SCHEMA_VERSION, dbPath);
      throw upgradeError;
    }
  };

  // 輕量 catchUp：操作檔大小有變（別的程序或 sync 寫過）才整個讀回、補套並讓時鐘觀察新的 hlc。
  const refresh = () => {
    const now = JSON.stringify(oplog.sizes());
    if (now === sizes) return;
    try {
      catchUp({ db, oplog, hlc });
    } catch (e) {
      markUnsupported(e);
      throw e;
    }
    sizes = JSON.stringify(oplog.sizes());
  };
  // 寫入一律在跨程序鎖內：先 refresh，再驗證與寫入。可重入。
  let depth = 0;
  // refresh 也要在會還原 depth 的 try/finally 裡：refresh 丟錯時 depth 不能卡在 1，否則下一次寫入會跳過 refresh。
  const locked = (fn) => oplog.withLock(() => {
    const top = depth === 0;
    if (top) checkDb(); else guard();
    depth++;
    try {
      if (top) refresh();
      return fn();
    } finally { depth--; }
  });

  // 把 fn 裡的好幾次寫入收成一筆批次（全有或全無）。fn 裡的 emit 只在 SAVEPOINT 裡試套、收下內容，後一筆看得到前一筆的結果；
  // 收完一律回滾，再由 emitBatch 用同一個批次 id 正式寫出，子操作的建立身分才對得上。
  let capture = null;
  const asBatch = (space, label, fn) => locked(() => {
    if (capture) throw new Error('內部錯誤：批次裡不能再開批次');
    const probe = { id: ulid(), dev: device, hlc: hlc.now(), space };
    capture = { probe, subs: [] };
    let subs;
    let out;
    db.exec('SAVEPOINT as_batch');
    try {
      out = fn();
      subs = capture.subs;
    } finally {
      capture = null;
      db.exec('ROLLBACK TO as_batch');
      db.exec('RELEASE as_batch');
    }
    store.emitBatch(space, subs, { label, id: probe.id });
    return out;
  });

  // strict：這筆操作若在套用層被擱置成衝突，就當成寫入失敗（回滾、不寫進操作檔、丟錯）。
  // 自己寫出的操作不該一寫就變成待決定衝突；各方法的寫入前檢查會先給好懂的錯誤，這裡是最後一道。
  // keepHeld：被擱置成這些種類時照樣寫進操作紀錄、留成待決衝突（不當成寫入失敗）。Task 8 第二輪 I2：看不到舊事實的更正。
  // id、at：呼叫端先取好的操作 id 與 hlc（emitBatch 試跑時要用同一組，子操作的建立身分才對得上）。
  const emit = (type, space, data, { strict = false, v2 = false, keepHeld = [], id = null, at = null } = {}) => locked(() => {
    if (capture) {
      const v = opVersion(type, data);
      const sub = expandSub(capture.probe, { type, data, ...(v >= 2 ? { v } : {}) }, capture.subs.length);
      if (HANDLERS[type](db, sub, {}) === 'held') throw new Error('這次寫入跟現有資料衝突，沒有寫入');
      capture.subs.push({ type, data });
      return sub;
    }
    const op = { id: id ?? ulid(), dev: device, hlc: at ?? hlc.now(), type, space, data };
    // 版本 2 的新操作才帶 v；版本 1 的操作維持沒有 v 欄，與舊程式寫的逐位元相同。v2：呼叫端要求一律寫版本 2（套用層靠版本分辨新舊語意）。
    // 版本 3（第五輪 I2）：帶了版本 2 程式會忽略的新引用欄位。
    const ver = Math.max(opVersion(type, data), v2 ? 2 : 1);
    if (ver >= 2) op.v = ver;
    // 寫入端的不變條件：建立身分與擺放欄位（名稱以 Gen 結尾，以及 fromNode、fromPlaced）只有版本 2 的套用層會核對，
    // 帶了卻寫成版本 1 等於沒有保護。
    const gens = op.v >= 2 || !data || typeof data !== 'object' ? [] : Object.keys(data).filter((k) => /Gen$|^fromNode$|^fromPlaced$/.test(k) && data[k] !== undefined);
    if (gens.length) throw new Error(`內部錯誤：${type} 帶了建立身分欄位（${gens.join('、')}）卻不是版本 2 的操作，沒有寫入`);
    // 測試用的盤點表核對（tests/core/helpers/op-check-hook.mjs 預載時才有）：每筆實際寫出的操作逐類型、欄位對盤點表。
    globalThis.__myceliumOpCheck?.(op, db);
    db.exec('SAVEPOINT emit_op');
    try {
      const c = applyOp(db, op) === 'held' && strict ? db.prepare('SELECT kind, detail, against FROM conflicts WHERE id = ?').get(op.id) : null;
      if (c && !keepHeld.includes(c.kind)) {
        // 入口拒絕跟同步進來後擱置不同（第五輪 Minor）：這裡什麼都沒寫，待決清單沒有這筆可以「改採後到者」，訊息要講清楚怎麼辦
        throw new Error(`這次寫入跟現有資料衝突，沒有寫入（${c?.kind}）：${c?.detail ?? ''}。`
          + `（同步進來的操作碰到這種情況會擱置成待決衝突；這裡是本機寫入前就擋下）這筆沒有寫入操作紀錄，也沒有留下待決衝突，待決清單裡沒有它可以選。`
          + `做法：${entryAdvice(db, c)}`);
      }
      oplog.append(op);
      db.exec('RELEASE emit_op');
    } catch (e) {
      db.exec('ROLLBACK TO emit_op');
      db.exec('RELEASE emit_op');
      throw e;
    }
    sizes = JSON.stringify(oplog.sizes());
    return op;
  });
  const get = (sql, ...p) => db.prepare(sql).get(...p);
  // Task 10：定案、退回、重開的對象：小說空間裡、生效或已退回的事實。
  const decisionTarget = (space, factId, what) => {
    const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
    if (!sp) throw new Error(`找不到空間：${space}`);
    if (sp.kind !== 'story') throw new Error(`只有小說空間的事實能${what}`);
    const f = get('SELECT * FROM facts WHERE id = ? AND space = ?', factId ?? null, space);
    // 第五輪（審查 rev10b M1）：不存在、在別的空間、被擱置都回同一句固定文字，不帶 id；細節走作者入口 authorBlockers
    if (!f || (f.status != null && f.status !== 'active' && f.status !== 'rejected')) throw new Error(NOT_FOUND_FACT);
    return f;
  };
  const all_ = (sql, ...p) => db.prepare(sql).all(...p);

  const resolve = (entityId) => {
    const seen = new Set();
    let cur = entityId;
    while (!seen.has(cur)) {
      seen.add(cur);
      const row = get('SELECT merged_into FROM entities WHERE id = ?', cur);
      if (!row || !row.merged_into) return cur;
      cur = row.merged_into;
    }
    return cur; // 迴圈（理論上不會發生）：停在重複處
  };

  // 寫入範圍 W 只能取代或讓範圍 T 的事實失效，當 W === T（字串完全相同，不經 resolve）或 W 是 public。
  // 時間點操作只能用在章節軸的空間。
  const tpSpace = (space) => {
    const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
    if (!sp) throw new Error(`找不到空間：${space}`);
    if (sp.time_axis !== 'chapter') throw new Error(`空間 ${space} 不是章節軸，不能用時間點操作`);
    return sp;
  };

  // ---- 敘事單位 ----
  const unitSpace = (space) => {
    const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
    if (!sp) throw new Error(`找不到空間：${space}`);
    if (sp.kind !== 'story') throw new Error(`敘事單位只能建在小說空間（${space} 是 ${sp.kind}）`);
    return sp;
  };
  const unitIn = (space, id) => {
    const u = typeof id === 'string' ? get('SELECT * FROM units WHERE id = ? AND space = ?', id, space) : null;
    if (!u) throw new Error(`找不到敘事單位：${id}`);
    return u;
  };
  // 寫入帶的路線：{ route, routeGen }；主線（空值、'main'）回空物件，操作內容跟沒有路線時相同。
  const routeArg = (space, route) => {
    const r = findRoute(db, space, route);
    return r ? { route: r.id, routeGen: r.created_op } : {};
  };
  // 單位的時間範圍：每個點都要在清單裡（日期軸要是 ISO 格式），而且開始不晚於結束。
  const checkUnitTime = (sp, from, to) => {
    checkTime(db, sp.id, from, to);
    const bad = unitTimeProblem(db, sp, from, to);
    if (bad) throw new Error(`敘事單位的時間範圍不對：${bad.detail}`);
  };
  // 同層的位置換算成排序鍵。sibs 是那一層依序的單位（不含要擺的那一個）。
  // after 省略：排在最後；null：排在最前；單位 id：緊接在它之後（它後面有排序鍵相同的單位時，排到那一組之後）。
  const ordAfter = (sibs, after) => {
    if (after === undefined) return keyBetween(sibs.at(-1)?.ord ?? null, null);
    if (after === null) return keyBetween(null, sibs[0]?.ord ?? null);
    const i = sibs.findIndex((u) => u.id === after);
    if (i < 0) throw new Error(`找不到同層的單位：${after}`);
    const lo = sibs[i].ord;
    return keyBetween(lo, sibs.slice(i + 1).find((u) => u.ord > lo)?.ord ?? null);
  };

  const checkWidth = (space, writeAud, factId) => checkWidthOf(db, space, writeAud, factId);

  // 整份清單寫入（setChapters、帶清單的 createSpace）的前置檢查：套用層也會擱置（strict），這裡先給清楚的說明。
  const checkListWrite = (sp, ids) => {
    const cur = currentIds(db, sp);
    if (sp.tp_incremental) {
      const pos = new Map(ids.map((id, i) => [id, i]));
      const missing = cur.filter((id) => !pos.has(id));
      if (missing.length) {
        throw new Error(`這個空間用過時間點的插入、移動或移除，整份清單要包含現有全部的時間點；少了：${missing.join('、')}（要拿掉請用 remove_time_point）`);
      }
      let last = -1;
      for (const id of cur) {
        if (pos.get(id) < last) throw new Error(`這個空間用過時間點的插入、移動或移除，整份清單不能改變現有時間點的順序：${id}（要調順序請用 move_time_point）`);
        last = pos.get(id);
      }
    } else {
      checkChaptersKept(db, sp.id, ids);
    }
    // 增量模式下新點補在清單裡前一項之後，結果的順序近似 ids；最後以套用層的實際結果為準。
    const inv = newlyInverted(db, sp.id, cur, ids);
    if (inv) throw new Error(`這樣改清單之後時間先後會矛盾：${inv}`);
  };

  // 整理引用並在寫入前檢查：種類要登記過、對象要在這個空間（remember、supersede 共用）
  const refArgIn = (space, r, what) => {
    if (r === null || typeof r !== 'object' || Array.isArray(r) || typeof r.kind !== 'string') {
      throw new Error(`${what} 要是 { kind, id }：${JSON.stringify(r)}`);
    }
    if (what === 'object' && r.kind === 'text') {
      if (typeof r.text !== 'string') throw new Error(`object 的 text 要是字串：${JSON.stringify(r)}`);
      return { kind: 'text', text: r.text };
    }
    if (!knownKind(r.kind)) throw new Error(`未知的引用種類：${r.kind}`);
    if (typeof r.id !== 'string' || r.id === '') throw new Error(`${what} 的 id 要是非空字串：${JSON.stringify(r)}`);
    if (what === 'subject' && !REF_KINDS[r.kind].asSubject) throw new Error(`這種引用不能當主體：${r.kind}`);
    if (!REF_KINDS[r.kind].exists(db, space, r.id)) throw new Error(`找不到引用的對象，或它不在這個空間：${r.kind} ${r.id}`);
    return { kind: r.kind, id: r.id };
  };
  // 7b：引用的事實在、但目前沒有生效（supersede 被擱置的新事實、決議時被撤下的先到者）：寫入前拒絕（套用層也會擱置）
  const assertFactLive = (space, ids, what) => {
    for (const id of ids) {
      if (typeof id !== 'string' || id === '') continue;
      const f = get('SELECT status, held_by FROM facts WHERE id = ? AND space IS ?', id, space ?? null);
      if (f && f.status != null && f.status !== 'active') {
        throw new Error(`${what}的事實 ${id} 目前沒有生效（${f.status}${f.held_by ? `，衝突 ${f.held_by}` : ''}），不能引用；先用 list_conflicts 處理那筆衝突，或改引用別的事實`);
      }
    }
  };

  // Task 8 第二輪 I1、M4，第四輪 I-b：新事實（更正、取代）真正沿用舊事實的主詞、謂詞或受詞（呼叫者沒給、從舊事實帶過來）時，
  // 可見範圍不能比舊事實寬（舊事實公開則不限）。明寫的值即使跟舊事實相同也不算沿用（不然拒絕本身會透露私下事實的內容）。
  // inherited：沿用的欄位名稱清單。checkWidth 只看這次根據的資訊範圍，public 一律放行；這條看的是寫出去的新事實。訊息不提舊事實的可見範圍。
  const checkNotWider = (old, aud, inherited) => {
    if (old.audience === 'public' || aud === old.audience || !inherited.length) return;
    throw new Error(`新事實的可見範圍（${aud}）比要改的事實 ${old.id} 寬：新事實沿用了它的主詞、謂詞或受詞，可見範圍要跟它相同`);
  };
  const inheritedParts = ({ subject, subjectId, predicate, object }) => [
    ...(subject == null && subjectId == null ? ['subject'] : []),
    ...(predicate == null ? ['predicate'] : []),
    ...(object === undefined ? [] : object == null ? ['object'] : []),
  ];

  // 第五輪 C-1：取代的作品跟舊事實不同時的指引
  const WORK_ADVICE = '較寬會讓新事實出現在舊事實看不到的作品，較窄會截斷其他作品的時間線。要在續作另走，請先在續作範圍更正（correct 給 work）舊事實，再取代那條更正後的新事實；diverge 會一次做完這兩步';

  // Task 8 第二輪 C1：不分作品已被更正的事實不能再取代、失效（查不到它，新事實也不會跟著變）；
  // 取代類另外不能在更正它的新事實已被取代之後再取代它（之後的時間點會有兩種說法）。套用層同樣擱置成 corrected_target。
  // 舊事實呼叫者看不到時（較私下）不帶事件與新事實的 id（審查 I2）。
  const assertNotCorrected = (space, ids, audience, { what, ends }) => {
    for (const id of ids) {
      if (typeof id !== 'string' || id === '') continue;
      const f = get('SELECT audience FROM facts WHERE id = ? AND space IS ?', id, space ?? null);
      const seen = f && (f.audience === 'public' || f.audience === audience);
      const g = globalCorrect(db, id);
      if (g) {
        if (!seen) throw new Error(`${what}的事實已經被更正，不能再取代或失效；請改對更正後的新事實操作`);
        throw new Error(g.by_fact ? `${what}的事實 ${id} 已經被更正成 ${g.by_fact}（事件 ${g.id}），它不再呈現；請改對更正後的新事實 ${g.by_fact} 操作`
          : `${what}的事實 ${id} 已經被更正（事件 ${g.id}，只撤回），它不再呈現，沒有可以接著改的事實`);
      }
      // 第四輪 I-a：heirSupersede 只看不分作品的更正，而不分作品已被更正在上面就拒絕了，Store 這裡不必再查
      // （套用層的 corrected_target 改採後到者放行「已被更正」之後仍會查，canon.mjs 的 correctedTargetWhy）。
      void ends;
    }
  };

  // Task 8：更正一條事實會影響的事實：客體鏈（最多三層）指到它、目前生效的事實。只列 public 與 audience 看得到的，
  // 看不到的只回數量（hiddenAffected）。
  // 審查 M1：帶作品範圍的更正，只列在那個範圍查詢時會出現的事實（不分作品的、作品鏈跟範圍互相包含的）。
  // 第三輪：帶作品的更正，會蓋過作品鏈上範圍較寬的生效更正的新事實（最具體範圍勝出），引用那些新事實的也列。
  const affectedOf = (space, factId, audience, work = null) => {
    const scope = work == null ? null : new Set(workChain(db, work));
    const inScope = (w) => scope == null || w == null || w === '' || scope.has(w) || workChain(db, w).includes(work);
    const order = work == null ? [] : workChain(db, work);
    const wider = work == null ? [] : all_(`SELECT work, by_fact FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active'
        AND by_fact IS NOT NULL AND work IS NOT ?`, factId, work)
      .filter((e) => e.work == null || order.indexOf(e.work) > 0).map((e) => e.by_fact);
    // 第四輪 K1：較寬那支往下的更正的更正也一起被蓋過
    for (let i = 0; i < wider.length; i++) {
      for (const e of all_("SELECT by_fact FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND by_fact IS NOT NULL", wider[i])) {
        if (!wider.includes(e.by_fact) && e.by_fact !== factId) wider.push(e.by_fact);
      }
    }
    const seen = new Set([factId, ...wider]);
    let layer = [factId, ...wider];
    const found = [];
    for (let depth = 0; depth < 3 && layer.length; depth++) {
      const next = [];
      for (const id of layer) {
        for (const r of all_(`SELECT id, audience, work FROM facts WHERE space = ? AND status = 'active'
            AND (object_fact = ? OR (object_kind = 'fact' AND object_ref = ?)) ORDER BY id`, space, id, id)) {
          if (seen.has(r.id) || !inScope(r.work)) continue;
          seen.add(r.id);
          next.push(r.id);
          found.push(r);
        }
      }
      layer = next;
    }
    const vis = found.filter((r) => r.audience === 'public' || r.audience === audience);
    return { affected: vis.map((r) => r.id).sort(), hiddenAffected: found.length - vis.length };
  };

  // Task 8：作品範圍要是這個空間的作品（kind = work）。回寫進操作的 { work, workGen }（沒給回空物件）。
  const workArg = (space, work) => {
    if (work == null) return {};
    const u = typeof work === 'string' ? get('SELECT kind, created_op FROM units WHERE id = ? AND space IS ?', work, space ?? null) : null;
    if (!u || u.kind !== 'work') throw new Error(`作品範圍（work）要指向這個空間的作品：${JSON.stringify(work)}`);
    return { work, workGen: u.created_op };
  };
  // 說詞與信念的欄位：只把給了的寫進操作，否定的事實帶建立身分。
  const stanceArgs = (space, { stance, contentOnly, contradicts }) => {
    const out = {};
    if (stance != null) out.stance = stance;
    if (contentOnly != null) out.contentOnly = contentOnly;
    if (contradicts != null) {
      const x = get('SELECT created_op FROM facts WHERE id = ? AND space IS ?', contradicts, space ?? null);
      if (!x) throw new Error(`找不到 contradicts 指的事實，或它不在這個空間：${contradicts}`);
      assertFactLive(space, [contradicts], 'contradicts ');
      out.contradicts = contradicts;
      out.contradictsGen = x.created_op;
    }
    return out;
  };
  // 小說空間：等級缺省 proposed；社交空間給等級、作品範圍、出處都丟錯（canon_rules 關閉）。回要寫進操作的欄位。
  const canonArgs = (sp, { canon, work, sourceRef, docSync }) => {
    const story = sp?.kind === 'story';
    if (!story && work != null) throw new Error(`社交空間沒有作品範圍（work），不能給：${JSON.stringify(work)}`);
    checkCanon(sp, canon);
    checkSourceRef(sp, sourceRef);
    needSourceRef(sp, canon ?? (story ? 'proposed' : null), sourceRef); // Task 9
    checkDocSync(sp, docSync);
    if (!story) return {};
    return { canon: canon ?? 'proposed', ...workArg(sp.id, work), ...(sourceRef != null ? { sourceRef } : {}), ...(docSync != null ? { docSync } : {}) };
  };

  const store = {
    db,
    device,
    oplog,
    hlc,
    resolve,
    locked,
    markUnsupported, // 給 sync.mjs 等外部呼叫 catchUp／重建的地方回報
    _emit: emit, // 測試用

    createSpace({ id, name, kind, timeAxis, chapters }) {
      if (chapters != null) {
        if (timeAxis !== 'chapter') throw new Error('只有章節軸（chapter）的空間能設章節清單');
        const { ids, items } = checkChapterList(chapters);
        const sp = get('SELECT * FROM spaces WHERE id = ?', id ?? null);
        if (sp?.time_axis === 'chapter') checkListWrite(sp, ids);
        else checkChaptersKept(db, id, ids);
        // 帶清單一律寫版本 2（第三輪 2）：空間已存在時這就是一次整份覆寫，跟 setChapters 一樣要讓套用層檢查倒置
        emit('create_space', id, { name, kind, timeAxis, chapters: items }, { strict: true, v2: true });
        return id;
      }
      emit('create_space', id, { name, kind, timeAxis });
      return id;
    },

    // chapters：完整清單，每項是字串或 { id, label }。
    // 還沒用過時間點的增量操作（插入、改名、移動、移除）時整份覆寫；用過之後只能是「現有全部的點、順序不變、再加新的點」。
    setChapters(space, chapters) {
      const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
      if (!sp) throw new Error(`找不到空間：${space}`);
      if (sp.time_axis !== 'chapter') throw new Error(`空間 ${space} 不是章節軸，不能設章節清單`);
      const { ids, items } = checkChapterList(chapters);
      checkListWrite(sp, ids);
      // 一律寫版本 2：套用層對版本 2 的整份覆寫檢查換序會不會讓事實、敘事單位倒置（版本 1 是舊程式寫的，照舊語意）
      emit('set_chapters', space, { chapters: items }, { strict: true, v2: true });
    },

    // 依清單順序列出時間點。
    listTimePoints(space) {
      const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
      if (!sp) throw new Error(`找不到空間：${space}`);
      const label = new Map(all_('SELECT id, label FROM time_points WHERE space = ? AND vacated = 0', space).map((r) => [r.id, r.label]));
      return currentIds(db, sp).map((id) => ({ id, label: label.get(id) ?? id }));
    },

    // 在 after 之後（或 before 之前）插入一個時間點；after 給 null 表示排在最前。label 省略時等於 id。
    insertTimePoint(space, { id, label, after, before } = {}) {
      const sp = tpSpace(space);
      checkPointId(id);
      if (label != null && typeof label !== 'string') throw new Error(`時間點的 label 要是字串：${JSON.stringify(label)}`);
      const ids = currentIds(db, sp);
      if (ids.includes(id)) throw new Error(`這個時間點已經存在：${id}`);
      const anchor = resolveAnchor(ids, { after, before });
      // before 換算成 after 之外，原本的 before 也寫進操作：套用層核對它指的點（第四輪 I4）
      emit('insert_time_point', space, { id, label: label ?? id, after: anchor, ...(before !== undefined ? { before } : {}) }, { strict: true });
    },

    updateTimePoint(space, id, { label } = {}) {
      const sp = tpSpace(space);
      if (!currentIds(db, sp).includes(id)) throw new Error(`找不到時間點：${id}`);
      if (typeof label !== 'string' || label === '') throw new Error(`時間點的 label 要是非空字串：${JSON.stringify(label)}`);
      emit('update_time_point', space, { id, label }, { strict: true });
    },

    // 把時間點移到 after 之後（或 before 之前）。移動後引用它的事實不可以變成生效點晚於失效點。
    moveTimePoint(space, id, { after, before } = {}) {
      const sp = tpSpace(space);
      const ids = currentIds(db, sp);
      if (!ids.includes(id)) throw new Error(`找不到時間點：${id}`);
      if (after === id || before === id) throw new Error(`時間點不能以自己為基準移動：${id}`);
      // 錨點在「拿掉這個點之後」的清單裡找：before 指到緊接在它後面的點時，換算出來的才不會是它自己
      const next = ids.filter((x) => x !== id);
      const anchor = resolveAnchor(next, { after, before });
      next.splice(anchor == null ? 0 : next.indexOf(anchor) + 1, 0, id);
      const bad = orderViolation(db, space, next, id);
      if (bad) throw new Error(`這樣移動之後時間先後會矛盾，不能移動：${bad}`);
      // 目的地就是現在的位置：不做事、不寫操作（寫了只會讓別台並行的移動多一筆衝突）
      if (next.every((x, i) => x === ids[i])) return;
      const fromNode = get('SELECT node FROM time_points WHERE space = ? AND id = ? AND vacated = 0', space, id).node;
      emit('move_time_point', space, { id, after: anchor, fromNode, ...(before !== undefined ? { before } : {}) }, { strict: true });
    },

    removeTimePoint(space, id) {
      const sp = tpSpace(space);
      if (!currentIds(db, sp).includes(id)) throw new Error(`找不到時間點：${id}`);
      if (pointRefs(db, space, id) > 0) throw new Error(`這個時間點已被引用，不能移除：${id}`);
      // 帶上目前的節點：套用時跟移動同一套比對，別台重新擺放過這個點的話，這筆移除會被擱置
      const fromNode = get('SELECT node FROM time_points WHERE space = ? AND id = ? AND vacated = 0', space, id).node;
      emit('remove_time_point', space, { id, fromNode }, { strict: true });
    },

    // 建立敘事單位，回傳它的 id。最上層（parent 省略）只能是作品（kind: 'work'）；其他種類一定要有上層。
    // after：同層的單位 id（緊接在它之後）、null（同層最前）、省略（同層最後）。id 省略時自動產生。
    createUnit(space, { id, parent, kind, title, after, timeFrom, timeTo, route, status, source, present, basedOn } = {}) {
      const sp = unitSpace(space);
      const unitId = id ?? ulid();
      if (typeof unitId !== 'string' || unitId.trim() === '') throw new Error(`敘事單位的 id 要是非空字串：${JSON.stringify(id)}`);
      if (get('SELECT 1 AS x FROM units WHERE id = ?', unitId)) throw new Error(`這個敘事單位已經存在：${unitId}`);
      const up = parent ?? null;
      const data = { unitId, parent: up, kind: unitFieldValue('kind', kind), title: unitFieldValue('title', title) };
      checkKindLevel(data.kind, up === null);
      // 指向既有單位的引用都帶上它的建立身分（created_op），套用層用來確認指的是同一次建立的單位
      if (up !== null) data.parentGen = unitIn(space, up).created_op;
      // 沒給路線時跟著上層單位
      Object.assign(data, routeArg(space, route ?? (up === null ? null : unitIn(space, up).route)));
      let basedOnGen;
      if (basedOn != null) {
        if (data.kind !== 'work') throw new Error('basedOn 只能用在作品（work）上');
        const base = get('SELECT kind, created_op FROM units WHERE id = ? AND space = ?', basedOn, space);
        if (!base || base.kind !== 'work') throw new Error(`basedOn 要指向同一個空間的另一部作品：${basedOn}`);
        basedOnGen = base.created_op;
      }
      const opt = { timeFrom: unitFieldValue('time_from', timeFrom), timeTo: unitFieldValue('time_to', timeTo),
        status: unitFieldValue('status', status), source: unitFieldValue('source', source),
        present: unitFieldValue('present', present), basedOn: basedOn ?? null, basedOnGen };
      checkPresent(db, space, opt.present);
      checkUnitTime(sp, opt.timeFrom, opt.timeTo);
      data.ord = ordAfter(siblings(db, space, up), after);
      // after 換算成排序鍵之外，也寫下它指的單位與建立身分：套用層核對，那個單位的建立被擱置就連鎖擱置（第四輪 I4）
      if (typeof after === 'string') { data.afterUnit = after; data.afterUnitGen = unitIn(space, after).created_op; }
      for (const [k, v] of Object.entries(opt)) if (v != null) data[k] = v;
      emit('create_unit', space, data, { strict: true });
      return unitId;
    },

    // 改單位的屬性：title、kind、status、source、present、timeFrom、timeTo。只寫有變的欄位，一欄一筆操作。
    // 給 null 表示清掉（kind 不能清）。調順序、換上層用 moveUnit。
    updateUnit(space, unitId, patch = {}) {
      const sp = unitSpace(space);
      const u = unitIn(space, unitId);
      const FIELD = { title: 'title', kind: 'kind', status: 'status', source: 'source', present: 'present', timeFrom: 'time_from', timeTo: 'time_to' };
      const next = {};
      for (const [k, v] of Object.entries(patch ?? {})) {
        if (v === undefined) continue;
        if (k === 'route') { if (v != null && v !== '') throw new Error('敘事單位的路線建立後不能改，請在那條路線上另建一個'); continue; }
        if (k === 'ord' || k === 'after') throw new Error('調順序請用 moveUnit（MCP：move_unit）');
        if (!Object.hasOwn(FIELD, k)) throw new Error(`這個欄位不能用 updateUnit 改：${k}`);
        next[FIELD[k]] = unitFieldValue(FIELD[k], v);
      }
      const cur = toUnit(u);
      const now = { title: cur.title, kind: cur.kind, status: cur.status, source: cur.source,
        present: u.present_json ? cur.present : null, time_from: cur.timeFrom, time_to: cur.timeTo };
      const changed = Object.keys(next).filter((f) => JSON.stringify(next[f]) !== JSON.stringify(now[f]));
      if ('kind' in next) checkKindLevel(next.kind, u.parent == null);
      if ('present' in next) checkPresent(db, space, next.present);
      const from = 'time_from' in next ? next.time_from : now.time_from;
      const to = 'time_to' in next ? next.time_to : now.time_to;
      if ('time_from' in next || 'time_to' in next) checkUnitTime(sp, from, to);
      // 兩端一起改時，先寫不會讓中間狀態倒置的那一端（新的開始配舊的結束會倒置，就先改結束）
      if (changed.includes('time_from') && changed.includes('time_to') && unitTimeProblem(db, sp, from, now.time_to)) {
        changed.splice(changed.indexOf('time_to'), 1);
        changed.splice(changed.indexOf('time_from'), 0, 'time_to');
      }
      for (const f of changed) emit('update_unit', space, { unitId, unitGen: u.created_op, field: f, value: next[f] }, { strict: true });
    },

    // 換上層（parent）或在同層調順序（after 的意思同 createUnit；parent 省略表示留在原來的上層）。
    // 作品只能在最上層調順序（不能換到別的單位底下），其他單位不能移到最上層。位置沒變就不寫操作。
    moveUnit(space, unitId, { parent, after } = {}) {
      unitSpace(space);
      const u = unitIn(space, unitId);
      if (u.parent == null && parent != null) throw new Error(`作品不能移到別的單位底下：${unitId}`);
      if (u.parent != null && parent === null) throw new Error('最上層只能是作品，不能把單位移到最上層');
      const up = parent ?? u.parent;
      const upGen = up === null ? undefined : unitIn(space, up).created_op;
      if (after === unitId) throw new Error(`敘事單位不能以自己為基準移動：${unitId}`);
      if (up !== null && wouldCycle(db, unitId, up)) throw new Error(`不能把 ${unitId} 移到自己或自己底下的單位（${up}）底下`);
      const all = siblings(db, space, up);
      const sibs = all.filter((x) => x.id !== unitId);
      const ord = ordAfter(sibs, after);
      // 目的地就是現在的位置：不寫操作（寫了只會讓別台並行的移動多一筆衝突）
      if (up === u.parent) {
        const at = all.findIndex((x) => x.id === unitId);
        const prev = at > 0 ? all[at - 1].id : null;
        if (after === undefined ? at === all.length - 1 : prev === after) return;
      }
      const data = { unitId, unitGen: u.created_op, parent: up, fromParent: u.parent, fromPlaced: u.placed_op, ord };
      if (up !== null) data.parentGen = upGen;
      if (typeof after === 'string') { data.afterUnit = after; data.afterUnitGen = unitIn(space, after).created_op; } // 第四輪 I4
      emit('move_unit', space, data, { strict: true });
    },

    // 依書裡的先後列出單位。parent 省略：整個空間（前序走訪）；null：最上層的作品；單位 id：它的直接下層。
    listUnits(space, { parent } = {}) {
      if (!get('SELECT 1 AS x FROM spaces WHERE id = ?', space ?? null)) throw new Error(`找不到空間：${space}`);
      if (parent === undefined) return orderedUnits(db, space).map(toUnit);
      if (parent !== null) unitIn(space, parent);
      return siblings(db, space, parent).map(toUnit);
    },

    listSpaces() {
      // 欄位固定列出：之後 spaces 加的內部欄位（例如 tp_incremental）不會跑進這個對外的回傳值
      return all_('SELECT id, name, kind, time_axis, chapters_json FROM spaces ORDER BY id');
    },

    // audiences：這次能看哪些可見範圍（預設只有公開）；候選的別名比對只用看得到的別名。
    upsertEntity(space, { type, name, summary, entityId, audiences = ['public'] }) {
      if (entityId) {
        const cur = get('SELECT name, summary FROM entities WHERE id = ?', entityId);
        if (!cur) throw new Error(`找不到人物：${entityId}`);
        if (name != null && name !== cur.name) emit('update_entity', space, { entityId, field: 'name', value: name });
        if (summary != null && summary !== cur.summary) {
          emit('update_entity', space, { entityId, field: 'summary', value: summary });
        }
        return { entityId, created: false, candidates: [] };
      }
      if (type == null || type === '') throw new Error('新建人物時 type 必填');
      if (name == null || name === '') throw new Error('新建人物時 name 必填');
      if (!Array.isArray(audiences) || audiences.length === 0) throw new Error('audiences 要是非空陣列');
      for (const a of audiences) checkAudience(a);
      const allowed = new Set(audiences);
      // 建立前先找可能重複的人物（名稱、看得到的別名、全文）
      const key = nameKey(name);
      const found = new Map();
      // 候選以合併後的人（resolvedId）去重；entityId 保留命中的那一列（別名原本綁定的人物）
      const add = (id, nm, why) => {
        const resolvedId = resolve(id);
        if (!found.has(resolvedId)) found.set(resolvedId, { entityId: id, resolvedId, name: nm, why });
      };
      for (const e of all_('SELECT id, name FROM entities WHERE space = ? AND name IS NOT NULL', space)) {
        if (nameKey(e.name) === key) add(e.id, e.name, 'name');
      }
      for (const a of all_('SELECT entity_id, alias, audience FROM aliases WHERE space = ? AND alias_key = ?', space, key)) {
        if (!allowed.has(a.audience)) continue;
        const e = get('SELECT name FROM entities WHERE id = ?', a.entity_id);
        add(a.entity_id, e?.name ?? a.alias, 'alias');
      }
      if ([...key].length >= 3) {
        try {
          const q = `"${String(name).normalize('NFKC').replace(/"/g, '""')}"`;
          for (const r of all_(`SELECT ref_id FROM fts WHERE kind = 'entity' AND space = ? AND fts MATCH ?`, space, q)) {
            const e = get('SELECT name FROM entities WHERE id = ?', r.ref_id);
            if (e) add(r.ref_id, e.name, 'fts');
          }
        } catch { /* 全文查詢語法失敗就略過這一類候選 */ }
      }
      const newId = ulid();
      const data = { entityId: newId, type, name };
      if (summary != null) data.summary = summary;
      emit('create_entity', space, data);
      return { entityId: newId, created: true, candidates: [...found.values()] };
    },

    addAlias(space, entityId, alias, { platform, isHandle, audience } = {}) {
      checkAliasText(db, space, alias);
      // 實體要在這個空間（第四輪 I5）：不然別名成了孤兒，findByHandle 還會回傳不存在的人物
      if (!get('SELECT 1 AS x FROM entities WHERE id = ? AND space IS ?', entityId ?? null, space ?? null)) throw new Error(`找不到人物：${entityId}（要在空間 ${space} 裡）`);
      const aliasId = ulid();
      const data = { aliasId, entityId, alias };
      if (platform != null) data.platform = platform;
      if (isHandle) data.isHandle = true;
      if (audience != null) { checkAudience(audience); data.audience = audience; }
      emit('add_alias', space, data);
      return aliasId;
    },

    // 回傳 { entityId, resolvedId }：entityId＝這個 handle 原本綁定的人物，resolvedId＝合併後的人。
    // 可見範圍 person: 標籤一律用 entityId（不跟著合併），主體與關係用 resolvedId。找不到回 null。
    findByHandle(space, platform, handle) {
      const row = get(
        `SELECT entity_id FROM aliases WHERE space = ? AND platform IS ? AND is_handle = 1 AND alias_key = ?
         ORDER BY id LIMIT 1`, space, platform ?? null, nameKey(handle));
      return row ? { entityId: row.entity_id, resolvedId: resolve(row.entity_id) } : null;
    },

    logEpisode(space, { at, source, audience, body, entityIds }) {
      PRECHECKS.log_episode(db, space, { audience, at });
      const episodeId = ulid();
      const data = { episodeId, at, source, audience, body };
      if (entityIds != null) data.entityIds = entityIds;
      // 小說空間的章節軸：帶上 at 寫入當下所在的節點（操作寫成版本 2），套用層用來確認這個點沒被另一台移除或重新擺放
      const sp = get('SELECT kind, time_axis FROM spaces WHERE id = ?', space ?? null);
      if (sp?.kind === 'story' && sp.time_axis === 'chapter' && at != null && at !== '') {
        const node = pointNode(db, space, at);
        if (node != null) data.atGen = node;
      }
      emit('log_episode', space, data, { strict: true });
      return episodeId;
    },

    setNoProactive(space, { kind, refId, active = true, reason = '', audience } = {}) {
      if (!get('SELECT id FROM spaces WHERE id = ?', space ?? null)) throw new Error(`找不到空間：${space}`);
      const data = { kind, refId, active, reason, audience };
      checkNoProactive(data);
      const table = kind === 'fact' ? 'facts' : 'episodes';
      const target = get(`SELECT audience, created_op FROM ${table} WHERE space = ? AND id = ?`, space, refId);
      checkNoProactiveTarget(target, audience);
      if (target.created_op != null) data.refGen = target.created_op;
      emit('set_no_proactive', space, data, { strict: true });
      return { ok: true, kind, refId, active };
    },

    // 主體：subjectId（實體）或 subject: { kind, id }（kind 是 entity 或 unit）擇一。
    // 客體：objectEntity、objectText、objectFact（舊欄位）或 object 擇一；
    //   object 是 { kind, id }（kind：entity、unit、time_point、fact，或登記表 REF_KINDS 裡的其他種類），或 { kind: 'text', text }。
    // 只用舊欄位（或 subject 指實體、客體用舊欄位）時寫出的操作跟以前相同（版本 1）。
    // 用到敘事單位當主體、或 object 時寫版本 2：引用的對象要在同一個空間，操作會帶上寫入當下看到的身分（見 refs.mjs）。
    // 社交空間的操作維持版本 1：object 是實體、事實、文字時換成舊欄位寫出，其他種類不接受。
    // Task 8：canon（小說空間缺省 proposed，社交空間不能給）、work（作品範圍：這個空間的作品）、sourceRef（出處位置）。
    // 小說空間的 remember 一律帶 canon，所以一律寫版本 4（舊程式遇到停下，不會丟掉等級與作品範圍）。
    remember(space, { subjectId, subject, predicate, objectEntity, objectText, objectFact, object, validFrom, validTo,
      audience, sourceEpisode, confidence, author, supersedes, canon, work, sourceRef, docSync, stance, contentOnly, contradicts, route }) {
      checkAudience(audience);
      const onRoute = routeArg(space, route);
      if (isBelief(stance)) predicate ??= BELIEF_WORD[stance];
      work = workIdOf(db, space, work);
      if (subject != null && subjectId != null) throw new Error('subject 與 subjectId 擇一，不能同時給');
      if (object != null && [objectEntity, objectText, objectFact].some((v) => v != null)) {
        throw new Error('object 與 objectEntity、objectText、objectFact 擇一，不能同時給');
      }
      const refArg = (r, what) => refArgIn(space, r, what);
      const sub = subject != null ? refArg(subject, 'subject') : null;
      let obj = object != null ? refArg(object, 'object') : null;
      let subjId = sub ? sub.id : subjectId;
      const hasOld = Array.isArray(supersedes) && supersedes.length > 0;
      const filled = (v) => v != null && v !== '';
      const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
      if ((sub || obj) && !sp) throw new Error(`找不到空間：${space}`);
      const story = sp?.kind === 'story';
      // 第五輪 M-3：小說空間的 remember.supersedes 沒給 work 時，要取代的事實都屬於同一部作品就沿用它（跟 supersede 一致）
      if (story && work == null && hasOld) {
        const ws = [...new Set(supersedes.map((id) => get('SELECT work FROM facts WHERE id = ? AND space = ?', id, space)?.work ?? null))];
        if (ws.length === 1 && ws[0] != null && ws[0] !== '') work = ws[0];
      }
      const extra = canonArgs(sp, { canon, work, sourceRef, docSync });
      // 來源紀錄要在這個空間（所有空間都查；以前不查，facts 會留下指向不存在紀錄的值）
      const srcEp = filled(sourceEpisode) ? get('SELECT created_op FROM episodes WHERE id = ? AND space IS ?', sourceEpisode, space ?? null) : null;
      if (filled(sourceEpisode) && !srcEp) throw new Error(`找不到來源紀錄，或它不在這個空間：${sourceEpisode}`);
      // 這次用 id 引用的事實或紀錄，同一個 id 有寫入被擱置過（例如兩台用舊格式寫了同 id、內容不同的事實）：只憑 id 認不出是哪一筆，
      // 不帶建立身分的操作會被套用層擱置，所以不論哪種空間都改寫版本 2、帶上建立身分。Store 自己產生的 id 不會相撞，正常情況走不到。
      const ambiguous = [objectFact, obj?.kind === 'fact' ? obj.id : null, ...(hasOld ? supersedes : [])].some((id) => heldWrite(db, space, 'fact', id) !== null)
        || heldWrite(db, space, 'episode', sourceEpisode) !== null;
      // 寫成新格式（版本 2 以上）的條件：主體不是實體、客體用 object 給；小說空間（Task 8 起一律帶 canon，寫版本 4；以前只有取代舊事實、
      // 引用另一條事實、帶故事時間、帶來源紀錄時才寫新格式）；或上面那種認不出對象的情況。新格式才帶得了建立身分與時間點的擺放，套用層才會核對。
      // 其餘的社交空間寫入維持版本 1，欄位跟以前相同。
      let v2 = (sub != null && sub.kind !== 'entity') || obj != null || story || ambiguous;
      if (v2 && !story) {
        const plain = (!sub || sub.kind === 'entity') && ['entity', 'fact', 'text'].includes(obj?.kind ?? 'text');
        if (!plain) throw new Error(`敘事單位、時間點這類引用只能用在小說空間（${space} 是 ${sp.kind}）`);
        if (!ambiguous) {
          if (obj?.kind === 'entity') objectEntity = obj.id;
          else if (obj?.kind === 'fact') objectFact = obj.id;
          else if (obj) objectText = obj.text;
          obj = null;
          v2 = false;
        }
      }
      checkTime(db, space, validFrom, validTo);
      assertFactLive(space, [objectFact, obj?.kind === 'fact' ? obj.id : null], '客體');
      assertFactLive(space, supersedes ?? [], '要取代');
      for (const oldId of supersedes ?? []) checkWidth(space, audience, oldId);
      assertNotCorrected(space, supersedes ?? [], audience, { what: '要取代', ends: 'supersede' });
      // 第四輪 I-b：remember 的欄位都是明寫的，沒有沿用，不做變寬檢查（恢復 7b 行為）
      // 第四輪、第五輪 C-1（主控裁定）：小說空間裡新事實的作品要等於要取代的事實的作品
      if (story) {
        for (const oldId of supersedes ?? []) {
          const o = get('SELECT work FROM facts WHERE id = ? AND space = ?', oldId, space);
          const ww = o ? workMismatchWhy(o.work, work ?? null) : null;
          if (ww) throw new Error(`${ww}：${WORK_ADVICE}`);
        }
      }
      // 取代不能讓舊事實變成開始晚於結束（單機就能觸發，寫入前擋下；兩種格式都查）
      const oldFacts = (supersedes ?? []).map((oldId) => get('SELECT * FROM facts WHERE id = ? AND space = ?', oldId, space));
      const spRow = oldFacts.length ? get('SELECT * FROM spaces WHERE id = ?', space ?? null) : null;
      for (const old of oldFacts) {
        const bad = supersedeProblem(db, spRow, old, validFrom);
        if (bad) throw new Error(`這樣取代之後時間先後會矛盾：${bad}`);
      }
      const factId = ulid();
      const data = { factId, subjectId: subjId, predicate, validFrom, audience, author };
      const opt = { objectEntity, objectText, objectFact, validTo, sourceEpisode, confidence, supersedes };
      for (const [k, v] of Object.entries(opt)) if (v != null) data[k] = v;
      const subjKind = sub?.kind ?? 'entity';
      if (v2) {
        // 舊的客體欄位在版本 2 的操作裡一律換成 object（主體是單位、客體用舊欄位給的情況）
        if (!obj) {
          const given = [['entity', objectEntity], ['fact', objectFact], ['text', objectText]].filter(([, v]) => v != null);
          if (given.length > 1) throw new Error('這筆事實要寫成版本 2 的操作（主體是敘事單位，或在小說空間取代舊事實），客體只能給一個');
          if (given.length) obj = refArg(given[0][0] === 'text' ? { kind: 'text', text: given[0][1] } : { kind: given[0][0], id: given[0][1] }, 'object');
          for (const k of ['objectEntity', 'objectFact', 'objectText']) delete data[k];
        }
        const bad = unitTimeProblem(db, sp, validFrom == null || validFrom === '' ? null : validFrom, validTo == null || validTo === '' ? null : validTo);
        if (bad) throw new Error(`事實的時間範圍不對：${bad.detail}`);
        // 帶上寫入當下看到的身分（單位、事實是建立它的操作；時間點是它所在的節點），套用層用來確認指的是同一個對象
        if (subjKind !== 'entity') data.subjectKind = subjKind;
        const sg = REF_KINDS[subjKind].gen?.(db, space, subjId);
        if (sg != null) data.subjectGen = sg;
        if (obj) {
          data.object = obj;
          const og = obj.kind === 'text' ? null : REF_KINDS[obj.kind].gen?.(db, space, obj.id);
          if (og != null) data.objectGen = og;
        }
        if (oldFacts.length) data.supersedesGen = oldFacts.map((f) => f.created_op);
        // 起訖時間點寫入當下所在的節點（章節軸）、來源紀錄的建立身分
        if (sp.time_axis === 'chapter') {
          for (const [k, v] of [['validFromGen', validFrom], ['validToGen', validTo]]) {
            const node = filled(v) ? pointNode(db, space, v) : null;
            if (node != null) data[k] = node;
          }
        }
        if (srcEp != null) data.sourceEpisodeGen = srcEp.created_op;
      }
      Object.assign(data, extra, stanceArgs(space, { stance, contentOnly, contradicts }), onRoute);
      for (const f of oldFacts) assertRouteTarget(f, null, '要取代的事實');
      if (data.stance !== undefined && !story) throw new Error('說詞與信念（stance、contentOnly、contradicts）只能用在小說空間');
      checkBeliefClash(db, space, data);
      const cls = (f) => (isBelief(f.stance) ? 'belief' : f.stance === 'claim' ? 'claim' : 'fact');
      for (const f of oldFacts) if (f) checkSameClass(f, data);
      // 先查同類仍成立的事實（不含這一筆本身），寫入後交給呼叫者決定要不要 invalidate。
      // 主體比對用 resolve 後的人；只回傳公開的、或與這次寫入同一可見範圍的事實，避免把私下的事帶進公開場合。
      // 主體範圍：合併後是同一人的所有 id，走主體索引，不必把同謂語的事實全部讀出來逐筆 resolve。
      // 主體是敘事單位時只比同一個單位（不經 resolve；單位與實體的 id 相同也不會混在一起）。
      let subjIds = [subjId];
      if (subjKind === 'entity') {
        const subj = resolve(subjId);
        subjIds = [subj, ...all_('SELECT id FROM entities WHERE space = ? AND merged_into IS NOT NULL', space)
          .map((r) => r.id).filter((id) => id !== subj && resolve(id) === subj)];
      }
      // Task 8：不含已被更正的；帶作品時不含範圍外的（作品鏈之外的事實、在作品鏈內被更正的）
      const sc = work != null ? { chain: new Set(workChain(db, work)) } : { chain: null };
      const sameKindActive = all_(
        `SELECT id, space, subject_id, predicate, object_entity, object_text, object_fact, object_ref, object_kind, audience, work, corrected_by, stance, content_only, route FROM facts
         WHERE space = ? AND predicate = ? AND (valid_to IS NULL OR valid_to = '') AND subject_kind = ? AND status = 'active'
           AND corrected_by IS NULL AND subject_id IN (${subjIds.map(() => '?').join(',')})`,
        space, predicate ?? null, subjKind, ...subjIds)
        .filter((f) => f.audience === 'public' || f.audience === audience)
        .filter((f) => f.route == null || f.route === onRoute.route)
        .filter((f) => !outOfScope(f, sc) && !corrected(db, f, sc))
        // 最終審查 I2：客體鏈逐層檢查（跟一般查詢相同），引用看不到或已退回、擱置的事實的整條不列
        .filter((f) => objectChainSeen(store, f, ['public', audience], sc))
        .filter((f) => !(supersedes ?? []).includes(f.id) && cls(f) === cls(data) && !(f.content_only && !data.contentOnly))
        .map((f) => ({ factId: f.id, predicate: f.predicate,
          object: f.object_entity ?? f.object_text ?? f.object_fact ?? f.object_ref ?? null }));
      emit('remember', space, data, { strict: true });
      return { factId, sameKindActive };
    },

    // audience：這次寫入根據的資訊範圍（預設公開）；較私下的資訊不能讓較公開的事實失效。
    // route：只在這條支線上失效（主線與別條支線不受影響）。
    invalidate(space, factId, at, by, audience = 'public', { route } = {}) {
      checkAudience(audience);
      checkTime(db, space, at);
      checkWidth(space, audience, factId);
      assertFactLive(space, [factId], '要失效');
      assertFactLive(space, [by], '取代它');
      assertNotCorrected(space, [factId], audience, { what: '要失效', ends: 'end' });
      const data = { factId, at };
      // by（取代它的事實）要在這個空間（所有空間都查；以前不查，superseded_by 會指向不存在的事實）
      const byFact = by != null ? get('SELECT created_op FROM facts WHERE id = ? AND space = ?', by, space ?? null) : null;
      if (by != null) {
        if (!byFact) throw new Error(`找不到事實：${by}`);
        data.by = by;
      }
      // 小說空間一律寫版本 2：帶目標與 by 的建立身分、at 寫入當下所在的節點，套用層逐一核對。
      // 社交空間維持版本 1；例外是目標或 by 的 id 有寫入被擱置過（只憑 id 認不出是哪一筆，見 remember）。
      const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
      const f = get('SELECT * FROM facts WHERE id = ? AND space = ?', factId, space ?? null);
      if (sp.kind === 'story' || [factId, by].some((id) => heldWrite(db, space, 'fact', id) !== null)) {
        if (typeof at !== 'string' || at === '') throw new Error('失效要給時間（at）');
        const bad = f.valid_from == null || f.valid_from === '' ? null : unitTimeProblem(db, sp, f.valid_from, at);
        if (bad?.problem === 'inverted') throw new Error(`這樣失效之後時間先後會矛盾：事實 ${factId} 的開始（${f.valid_from}）會晚於結束（${at}）`);
        data.factGen = f.created_op;
        const node = sp.time_axis === 'chapter' ? pointNode(db, space, at) : null;
        if (node != null) data.atGen = node;
        if (byFact) data.byGen = byFact.created_op;
      }
      assertRouteTarget(f, route, '要失效的事實');
      Object.assign(data, routeArg(space, route));
      emit('invalidate', space, data, { strict: true });
    },

    // ---- 待修復紀錄（Task 9）----
    // 文件已經跟著事實改好：清掉 doc_state，有給 sourceRef 就換成新的出處。只用在小說空間；事實要在這個空間。
    markDocSynced(space, factId, { sourceRef } = {}) {
      const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
      const f = get('SELECT * FROM facts WHERE id = ? AND space = ?', factId ?? null, space ?? null);
      if (!f) throw new Error(`找不到事實：${factId}`);
      if (sp?.kind !== 'story') throw new Error('只有小說空間的事實有待修復紀錄（mark_doc_synced）');
      if (sourceRef != null) checkSourceRef(sp, sourceRef);
      emit('mark_doc_synced', space, { factId, factGen: f.created_op, ...(sourceRef != null ? { sourceRef } : {}) }, { strict: true });
    },
    // listRepairs、findBySource 在 query.mjs（跟查詢同一套可見範圍規則，attachQueries 掛上）。

    // ---- 定案、退回、重開（Task 10，decide.mjs）----
    // via：'mcp' 只收對話來源（附原話）；其餘呼叫端（'api'、命令列）收四種來源。commit 來源寫入前核對提交（要給 repoDir）。
    // 寫入前拒絕：不是小說空間、找不到事實、事實沒有生效（被擱置）、確認來源不合格、對象已被更正（定案）、
    // 定案與退回互斥（中間要先 reopen）。操作帶事實的建立身分（套用層核對）。
    decide(space, factId, confirmation, { via = 'api', repoDir } = {}) {
      const f = decisionTarget(space, factId, '定案');
      checkConfirmation(confirmation, { via });
      if (f.status === 'rejected') throw new Error('這條事實已經被退回，要定案請先由作者重開');
      const cor = activeCorrections(db, f.id)[0];
      // 第三輪 C1：不帶更正事件與新事實的 id（呼叫者不一定看得到）；細節用命令列 review --blocked
      if (cor) throw new Error('這條事實已經被更正，不能定案；請由作者在命令列查看細節');
      if (confirmation.channel === 'commit') verifyCommit({ repoDir, ref: confirmation.ref, sourceRefJson: f.source_ref_json });
      emit('decide', space, { factId, factGen: f.created_op, confirmation: confirmationOf(confirmation) }, { strict: true });
    },
    reject(space, factId, confirmation, { via = 'api', repoDir } = {}) {
      const f = decisionTarget(space, factId, '退回');
      checkConfirmation(confirmation, { via });
      if (f.status === 'rejected') throw new Error('這條事實已經被退回');
      if (f.canon === 'decided') throw new Error('這條事實已經定案，要退回請先由作者重開');
      // 第二輪（裁定 4）：取代或結束了別條事實的事實不准退回。第三輪 C1：reject 沒有呼叫者的可見範圍，
      // 訊息一律固定文字、不帶任何 id（不能從目標事實推定權限）；作者看細節用命令列 review --blocked（authorBlockers）。
      const ends = endsByFact(db, f.id);
      if (ends.length) throw new Error(`這條事實取代或結束了 ${ends.length} 筆事實，不能退回；請由作者在命令列查看細節`);
      if (confirmation.channel === 'commit') verifyCommit({ repoDir, ref: confirmation.ref, sourceRefJson: f.source_ref_json });
      emit('reject', space, { factId, factGen: f.created_op, confirmation: confirmationOf(confirmation) }, { strict: true });
    },
    // 重開：只給作者本機用（MCP 不開放）。沒有定案也沒有退回的事實不用重開。
    reopen(space, factId) {
      const f = decisionTarget(space, factId, '重開');
      if (f.canon !== 'decided' && f.status !== 'rejected') throw new Error('這條事實沒有定案也沒有被退回，不用重開');
      emit('reopen', space, { factId, factGen: f.created_op }, { strict: true });
    },

    // 版本 2 的取代（Task 7b）：舊事實從 at 起由新事實取代。新事實沒給的主體、謂語沿用舊事實；其餘欄位同 remember
    // （客體擇一：objectEntity、objectText、objectFact、object；validTo、sourceEpisode、confidence、author）。
    // 寫入前拒絕：可見範圍較私下（同 remember 的 supersedes）、at 跟舊事實的開始相同（請用 correct）、at 不晚於舊事實的開始、
    // 舊事實已被取代（請改取代取代它的那條）、舊事實在 at 已經不成立、route 非空。操作帶舊事實的建立身分與 at 的節點（套用層核對）。
    // Task 8：小說空間的新事實帶 canon（缺省 proposed）與作品範圍（缺省沿用舊事實的作品），寫版本 4；社交空間給這些丟錯。
    supersede(space, oldFactId, { at, audience, predicate, subjectId, subject, objectEntity, objectText, objectFact, object,
      validTo, sourceEpisode, confidence, author, route, canon, work, sourceRef, docSync, stance, contentOnly, contradicts } = {}) {
      checkAudience(audience);
      const onRoute = routeArg(space, route);
      const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
      if (!sp) throw new Error(`找不到空間：${space}`);
      work = workIdOf(db, space, work);
      const old = get('SELECT * FROM facts WHERE id = ? AND space = ?', oldFactId ?? null, space);
      if (!old) throw new Error(`找不到事實：${oldFactId}`);
      assertFactLive(space, [oldFactId], '要取代');
      checkWidth(space, audience, oldFactId);
      assertNotCorrected(space, [oldFactId], audience, { what: '要取代', ends: 'supersede' });
      if (typeof at !== 'string' || at === '') throw new Error('取代要給時間（at）');
      checkTime(db, space, at, validTo);
      if (old.valid_from === at) throw new Error('同一時間點的改寫是更正，請用 correct');
      const rank = rankFor(db, space);
      if (old.valid_from != null && old.valid_from !== '' && !(cmpAt(rank, old.valid_from, at) < 0)) {
        throw new Error(`取代的時間點（${at}）要晚於事實的開始（${old.valid_from}）`);
      }
      assertRouteTarget(old, onRoute.route, '要取代的事實');
      // 支線上取不取代得了由套用層照那條路線算（主線後來的取代、失效不影響支線）
      if (onRoute.route == null) {
      const prev = activeSupersedes(db, old.id)[0]; // 不論有沒有時間（第二輪 I1）
      if (prev) throw new Error(`這條事實已經被 ${prev.by_fact} 取代，請改取代那一條`);
      const inh = inheritedTerm(db, old); // 更正的新事實沿用了舊事實的取代（Task 8 第二輪 C1）
      if (inh?.by != null && !inh.scoped) throw new Error(`這條事實是更正後的新事實，它沿用了被更正那條的取代（已經被 ${inh.by} 取代），請改取代那一條`);
      if (endedAt(db, old, at, rank) !== null) throw new Error(`這條事實在 ${at} 已經不成立`);
      }
      if (subject != null && subjectId != null) throw new Error('subject 與 subjectId 擇一，不能同時給');
      const sub = subject != null ? refArgIn(space, subject, 'subject')
        : subjectId != null ? { kind: 'entity', id: subjectId } : { kind: old.subject_kind ?? 'entity', id: old.subject_id };
      const given = [['entity', objectEntity], ['fact', objectFact], ['text', objectText]].filter(([, v]) => v != null);
      if (object != null && given.length) throw new Error('object 與 objectEntity、objectText、objectFact 擇一，不能同時給');
      if (given.length > 1) throw new Error('客體只能給一個（objectEntity、objectText、objectFact、object 擇一）');
      const obj = object != null ? refArgIn(space, object, 'object')
        : given.length ? refArgIn(space, given[0][0] === 'text' ? { kind: 'text', text: given[0][1] } : { kind: given[0][0], id: given[0][1] }, 'object') : null;
      if (sp.kind !== 'story' && obj && !['entity', 'fact', 'text'].includes(obj.kind)) {
        throw new Error(`敘事單位、時間點這類引用只能用在小說空間（${space} 是 ${sp.kind}）`);
      }
      if (sp.kind !== 'story' && sub.kind !== 'entity') throw new Error(`敘事單位只能用在小說空間（${space} 是 ${sp.kind}）`);
      assertFactLive(space, [obj?.kind === 'fact' ? obj.id : null], '客體');
      checkNotWider(old, audience, inheritedParts({ subject, subjectId, predicate })); // supersede 只沿用主詞與謂詞
      const bad = unitTimeProblem(db, sp, at, validTo == null || validTo === '' ? null : validTo);
      if (bad) throw new Error(`事實的時間範圍不對：${bad.detail}`);
      const srcEp = sourceEpisode != null && sourceEpisode !== '' ? get('SELECT created_op FROM episodes WHERE id = ? AND space IS ?', sourceEpisode, space) : null;
      if (sourceEpisode != null && sourceEpisode !== '' && !srcEp) throw new Error(`找不到來源紀錄，或它不在這個空間：${sourceEpisode}`);
      const factId = ulid();
      const fact = { factId, subjectId: sub.id, predicate: inheritStance({ predicate, stance }, old).predicate ?? old.predicate, audience,
        ...stanceArgs(space, { stance, contentOnly, contradicts }) };
      checkSameClass(old, inheritStance(fact, old));
      if (sub.kind !== 'entity') fact.subjectKind = sub.kind;
      const sg = REF_KINDS[sub.kind].gen?.(db, space, sub.id);
      if (sg != null) fact.subjectGen = sg;
      if (obj) {
        fact.object = obj;
        const og = obj.kind === 'text' ? null : REF_KINDS[obj.kind].gen?.(db, space, obj.id);
        if (og != null) fact.objectGen = og;
      }
      if (validTo != null && validTo !== '') {
        fact.validTo = validTo;
        const node = sp.time_axis === 'chapter' ? pointNode(db, space, validTo) : null;
        if (node != null) fact.validToGen = node;
      }
      if (srcEp) { fact.sourceEpisode = sourceEpisode; fact.sourceEpisodeGen = srcEp.created_op; }
      if (confidence != null) fact.confidence = confidence;
      if (author != null) fact.author = author;
      if (sp.kind === 'story' && work != null) {
        const ww = workMismatchWhy(old.work, work); // 第五輪 C-1（主控裁定）：明寫的作品要等於舊事實的作品
        if (ww) throw new Error(`${ww}：${WORK_ADVICE}`);
      }
      Object.assign(fact, canonArgs(sp, { canon, work: work ?? (sp.kind === 'story' ? old.work ?? undefined : undefined), sourceRef, docSync }));
      const data = { oldFactId, oldFactGen: old.created_op, at, route: null, ...onRoute, fact };
      const node = sp.time_axis === 'chapter' ? pointNode(db, space, at) : null;
      if (node != null) data.atGen = node;
      emit('supersede', space, data, { strict: true });
      return { factId };
    },

    // 續作（work）從 at 起跟舊事實走不同的發展；原作照舊。舊事實不分作品、或屬於這部作品的前作。參數同 supersede，work 必填。
    // supersede 給了不同的作品照樣拒絕（多半是寫錯作品），要另走就明確用這個方法。
    diverge(space, oldFactId, { work, reason, ...rest } = {}) {
      checkAudience(rest.audience);
      const old = get('SELECT * FROM facts WHERE id = ? AND space = ?', oldFactId ?? null, space ?? null);
      if (!old) throw new Error(`找不到事實：${oldFactId}`);
      checkWidth(space, rest.audience, oldFactId);
      const w = workArg(space, workIdOf(db, space, work)).work;
      const copy = divergeCopy(db, old, w);
      return asBatch(space, '續作另走', () => {
        const { factId: copyId } = store.correct(space, oldFactId, { fact: copy.fact, work: w, reason: reason ?? copy.reason, audience: rest.audience });
        const { factId } = store.supersede(space, copyId, { ...rest, work: w });
        return { factId, copyFactId: copyId };
      });
    },

    // Task 8：更正（同一個命題、同一個時間點的另一種說法）。fact 省略是只撤回。新事實沒給的主體、謂詞、客體、可見範圍沿用舊事實；
    // 開始一律沿用舊事實（套用層做，不寫進操作）；舊事實已經結束而沒給 validTo 時，結束沿用舊事實的（寫進操作、帶節點）。
    // work：這次更正的範圍（作品）；新事實的作品依序取 fact.work、work、舊事實的作品。audience：這次根據的資訊範圍（比照 supersede 的 checkWidth）。
    // 寫入前拒絕：同一範圍已經有生效的更正、等級低於舊事實（錯誤帶 existing：看得到是舊事實那一列，看不到只有 { id }）。
    correct(space, oldFactId, { fact, work, reason, canon, audience } = {}) {
      if (audience == null) throw new Error('更正要給 audience（這次根據的資訊來自哪個可見範圍；審查 I1：不再預設 public）');
      checkAudience(audience);
      if (typeof reason !== 'string' || reason.trim() === '') throw new Error('更正要給原因（reason）');
      const sp = get('SELECT * FROM spaces WHERE id = ?', space ?? null);
      if (!sp) throw new Error(`找不到空間：${space}`);
      const old = get('SELECT * FROM facts WHERE id = ? AND space = ?', oldFactId ?? null, space);
      if (!old) throw new Error(`找不到事實：${oldFactId}`);
      assertFactLive(space, [oldFactId], '要更正');
      checkWidth(space, audience, oldFactId);
      const story = sp.kind === 'story';
      if (fact != null && (typeof fact !== 'object' || Array.isArray(fact))) throw new Error(`fact 要是物件：${JSON.stringify(fact)}`);
      work = workIdOf(db, space, work);
      const f = fact == null ? null : fact.work == null ? fact : { ...fact, work: workIdOf(db, space, fact.work) };
      if (f && f.route != null && f.route !== '') throw new Error(ROUTE_CLOSED);
      if (f && f.supersedes !== undefined) throw new Error('更正的新事實不能帶 supersedes（要取代請用 supersede）');
      if (f && canon !== undefined) throw new Error('有新事實時等級寫在新事實上（fact.canon），不另給 canon');
      const scope = workArg(space, work);
      // 第四輪：更正的範圍不能比舊事實的作品寬（範圍的作品鏈要含舊事實的作品）
      if (story && old.work != null && old.work !== '' && work != null && !workChain(db, work).includes(old.work)) {
        throw new Error(`更正的範圍（作品 ${work}）要是舊事實的作品或以它為本的作品：不然新事實會出現在舊事實本來看不到的作品`);
      }
      if (!story && work != null) throw new Error(`社交空間沒有作品範圍（work），不能給：${JSON.stringify(work)}`);
      // 審查 I2：舊事實呼叫者看不到（較私下）時，錯誤不帶 id、等級；等級交給套用層（canon_downgrade 只有作者看得到）
      const seenOld = old.audience === 'public' || old.audience === audience;
      const prev = get(`SELECT id FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND work IS ?`, old.id, work ?? null);
      if (prev) {
        throw new Error(seenOld ? `這條事實在這個範圍已經被更正（事件 ${prev.id}）；要再改請更正那筆更正的新事實`
          : '這條事實在這個範圍已經被更正；要再改請更正那筆更正的新事實');
      }
      // 第三輪：範圍互相包含（不分作品與作品、原作與續作）的更正可以同時生效，查詢時最具體的範圍勝出
      const data = { oldFactId, oldFactGen: old.created_op, reason, audience, ...scope };
      let factId = null;
      if (f) {
        const { subjectId, subject, predicate, objectEntity, objectText, objectFact, object, validFrom, validTo, sourceEpisode, confidence, author,
          audience: fAud, canon: fCanon, work: fWork, sourceRef, docSync, stance, contentOnly, contradicts } = f;
        if (subject != null && subjectId != null) throw new Error('subject 與 subjectId 擇一，不能同時給');
        const sub = subject != null ? refArgIn(space, subject, 'subject')
          : subjectId != null ? { kind: 'entity', id: subjectId } : { kind: old.subject_kind ?? 'entity', id: old.subject_id };
        const given = [['entity', objectEntity], ['fact', objectFact], ['text', objectText]].filter(([, v]) => v != null);
        if (object != null && given.length) throw new Error('object 與 objectEntity、objectText、objectFact 擇一，不能同時給');
        if (given.length > 1) throw new Error('客體只能給一個（objectEntity、objectText、objectFact、object 擇一）');
        const oldObj = old.object_kind == null ? null : old.object_kind === 'text' ? { kind: 'text', text: old.object_text } : { kind: old.object_kind, id: old.object_ref };
        const obj = object != null ? refArgIn(space, object, 'object')
          : given.length ? refArgIn(space, given[0][0] === 'text' ? { kind: 'text', text: given[0][1] } : { kind: given[0][0], id: given[0][1] }, 'object') : oldObj;
        if (!story && obj && !['entity', 'fact', 'text'].includes(obj.kind)) throw new Error(`敘事單位、時間點這類引用只能用在小說空間（${space} 是 ${sp.kind}）`);
        if (!story && sub.kind !== 'entity') throw new Error(`敘事單位只能用在小說空間（${space} 是 ${sp.kind}）`);
        if (obj?.kind === 'fact' && obj.id === old.id) throw new Error('新事實不能以被更正的事實為客體');
        assertFactLive(space, [obj?.kind === 'fact' ? obj.id : null], '客體');
        const aud = fAud ?? old.audience;
        checkAudience(aud);
        checkNotWider(old, aud, inheritedParts({ subject, subjectId, predicate, object: object != null || given.length ? 'given' : null }));
        const from = validFrom ?? old.valid_from;
        const blank = (v) => v == null || v === '';
        // 舊事實的終止不複製（C1）：新事實的主線快取由套用層從舊事實的快取沿用，撤換取代時跟著變
        const to = validTo !== undefined ? validTo : null;
        checkTime(db, space, blank(from) ? null : from, blank(to) ? null : to);
        const bad = unitTimeProblem(db, sp, blank(from) ? null : from, blank(to) ? null : to);
        if (bad) throw new Error(`事實的時間範圍不對：${bad.detail}`);
        const srcEp = !blank(sourceEpisode) ? get('SELECT created_op FROM episodes WHERE id = ? AND space IS ?', sourceEpisode, space) : null;
        if (!blank(sourceEpisode) && !srcEp) throw new Error(`找不到來源紀錄，或它不在這個空間：${sourceEpisode}`);
        factId = ulid();
        const nf = { factId, subjectId: sub.id, predicate: inheritStance({ predicate, stance }, old).predicate ?? old.predicate, audience: aud,
          ...stanceArgs(space, { stance, contentOnly, contradicts }) };
        if (sub.kind !== 'entity') nf.subjectKind = sub.kind;
        const sg = REF_KINDS[sub.kind].gen?.(db, space, sub.id);
        if (sg != null) nf.subjectGen = sg;
        if (obj) {
          nf.object = obj;
          const og = obj.kind === 'text' ? null : REF_KINDS[obj.kind].gen?.(db, space, obj.id);
          if (og != null) nf.objectGen = og;
        }
        for (const [k, v, g] of [['validFrom', validFrom, 'validFromGen'], ['validTo', to, 'validToGen']]) {
          if (blank(v)) continue;
          nf[k] = v;
          const node = sp.time_axis === 'chapter' ? pointNode(db, space, v) : null;
          if (node != null) nf[g] = node;
        }
        if (srcEp) { nf.sourceEpisode = sourceEpisode; nf.sourceEpisodeGen = srcEp.created_op; }
        if (confidence != null) nf.confidence = confidence;
        if (author != null) nf.author = author;
        // 新事實的作品：fact.work、這次的範圍、舊事實的作品；要等於這次的範圍（不分作品時等於舊事實的作品，審查 I3）
        const want = work ?? old.work ?? null;
        if (story && (fWork ?? want) !== want) {
          throw new Error(`新事實的作品（${fWork}）要等於這次更正的範圍（${want ?? '不分作品'}）：不然某部作品會查到兩種說法，或設定整條消失`);
        }
        Object.assign(nf, canonArgs(sp, { canon: fCanon, work: fWork ?? work ?? (story ? old.work ?? undefined : undefined), sourceRef, docSync }));
        // 第五輪 I-1：新事實在它自己的作品查詢裡會被較具體的更正蓋過（任何帶作品的查詢都看不到）：拒絕，指引改更正蓋過它的那條。
        // 套用層並行到達時照現有規則（每個時間點一種說法），不在這裡擋。
        const ov = story ? correctionOverride(db, old.id, work ?? null, nf.work ?? null) : null;
        if (ov) {
          // 複審四 R4-M1：往下追的每一條新事實都要在這次的可見範圍裡才帶 id
          const seenBy = ov.by != null && (ov.path ?? [ov.by]).every((id) => {
            const row = get('SELECT audience FROM facts WHERE id = ?', id);
            return row && (row.audience === 'public' || row.audience === audience);
          });
          throw new Error(`這筆更正的新事實在作品 ${nf.work} 會被較具體的更正蓋過，任何帶作品的查詢都看不到；`
            + (seenBy ? `請改更正蓋過它的那條 ${ov.by}` : '請改更正在那部作品生效的那條（用 list_events 查這條事實的更正）'));
        }
        data.fact = nf;
      } else {
        Object.assign(data, story ? { canon: canon ?? 'proposed' } : {});
        checkCanon(sp, canon);
      }
      // 等級：小說空間這次的等級不能低於舊事實目前的等級（舊事實看得到才在這裡比）
      if (story && seenOld) {
        const mine = f ? data.fact.canon : data.canon;
        if (rankOf(mine) < rankOf(old.canon)) {
          const e = new Error(`這次更正的等級（${mine}）低於事實 ${old.id} 目前的等級（${old.canon}）；要用同等或更高等級的根據（例如原作明文 source）才能更正`);
          e.existing = { ...old };
          throw e;
        }
      }
      // 看不到舊事實：套用層擱置成 canon_downgrade 也照寫（留給作者決定），回傳形狀跟生效時一樣，另附固定提醒
      const op = emit('correct', space, data, { strict: true, keepHeld: seenOld ? [] : ['canon_downgrade'] });
      return { factId, eventId: op.id, ...affectedOf(space, old.id, audience, work ?? null), ...(seenOld ? {} : { notice: HIDDEN_OLD_NOTICE }) };
    },

    // 一條事實的事件（失效、取代；依寫入先後）。只列 id 與時間，不帶事實的內容。
    mergeEntities(space, fromId, toId, reason) {
      if (fromId === toId) throw new Error('不能把人物併到自己');
      for (const id of [fromId, toId]) {
        const e = get('SELECT space FROM entities WHERE id = ?', id ?? null);
        if (!e) throw new Error(`找不到人物：${id}`);
        if (e.space !== space) throw new Error(`合併的兩個人物要在同一個空間（${id} 在 ${e.space}）`);
      }
      if (resolve(toId) === fromId) throw new Error('這個合併會形成迴圈');
      const mergeId = ulid();
      emit('merge', space, { mergeId, fromId, toId, reason });
      return mergeId;
    },

    unmerge(space, mergeId) {
      const m = get('SELECT from_id FROM merges WHERE id = ? AND space = ?', mergeId ?? null, space ?? null);
      if (!m || m.from_id == null) throw new Error(`找不到合併：${mergeId}`);
      emit('unmerge', space, { mergeId });
    },

    // 同一人物被合併到不同對象（待決定）時，選定保留哪一次合併，其餘標成已還原。
    resolveMerge(space, keepMergeId) {
      const m = get('SELECT from_id, status FROM merges WHERE id = ? AND space = ?', keepMergeId ?? null, space ?? null);
      if (!m || m.from_id == null) throw new Error(`找不到合併：${keepMergeId}`);
      emit('resolve_merge', space, { keepMergeId });
    },

    // 列出合併紀錄（可依狀態篩選：active、pending、undone），附兩邊的名稱。合併視為公開資訊。
    listMerges(space, { status } = {}) {
      if (status != null && !['active', 'pending', 'undone'].includes(status)) throw new Error(`未知的合併狀態：${status}`);
      const rows = all_(`SELECT m.id, m.from_id, m.to_id, m.reason, m.status, m.hlc, f.name AS from_name, t.name AS to_name
        FROM merges m LEFT JOIN entities f ON f.id = m.from_id LEFT JOIN entities t ON t.id = m.to_id
        WHERE m.space = ? AND m.from_id IS NOT NULL ${status ? 'AND m.status = ?' : ''} ORDER BY m.hlc, m.id`,
      ...(status ? [space, status] : [space]));
      return rows.map((r) => ({ mergeId: r.id, fromId: r.from_id, fromName: r.from_name, toId: r.to_id,
        toName: r.to_name, reason: r.reason, status: r.status, hlc: r.hlc }));
    },

    // 列出待決定的衝突（可依 status 篩選：pending、resolved）。兩邊的資料都還在，由作者選。
    // choice：keep_first（保留先到者）、take_second（改採後到者）、keep_both（兩者都留，只有部分種類支援）。
    // 選了之後若衝突的條件仍成立（例如錨點還是不存在），衝突會維持 pending。
    resolveConflict(space, conflictId, choice) {
      if (!['keep_first', 'take_second', 'keep_both'].includes(choice)) throw new Error(`未知的衝突選擇：${choice}`);
      const c = get('SELECT status FROM conflicts WHERE id = ? AND space = ?', conflictId ?? null, space ?? null);
      if (!c) throw new Error(`找不到衝突：${conflictId}`);
      if (c.status !== 'pending') throw new Error(`這筆衝突已經解決：${conflictId}`);
      emit('resolve_conflict', space, { conflictId, choice });
    },

    // Task 11：一次寫入一筆批次操作（設計 5.11）。subs：[{ type, data, space?, v? }]；v 沒給就照 opVersion 算。
    // 寫入前在 SAVEPOINT 裡依序試跑每筆子操作（PRECHECKS、先定義後引用、套用層），任何一筆丟錯或會被擱置就整批不寫，
    // 丟「第 N 筆：…」並帶 .index（從 0 起算）；試跑一律回滾，通過後才寫出一行批次操作。
    // id：呼叫端先取好的批次 id（要預先算子操作 id 的匯入器用得到），沒給就新取。
    emitBatch(space, subs, { label = '', id = null } = {}) {
      if (!Array.isArray(subs) || subs.length === 0) throw new Error('批次至少要有一筆子操作');
      checkBatchCount(subs.length);
      if (id != null && (typeof id !== 'string' || id === '' || /[:#]/.test(id))) throw new Error('批次的 id 要是不含「:」「#」的非空字串');
      if (id != null && get('SELECT 1 AS x FROM applied WHERE op_id = ?', id)) throw new Error('這個批次 id 已經用過');
      const fail = (i, msg) => Object.assign(new Error(`第 ${i + 1} 筆：${msg}`), { index: i });
      const ops = subs.map((s, i) => {
        if (s === null || typeof s !== 'object' || Array.isArray(s) || typeof s.type !== 'string') throw fail(i, '子操作要是有 type 的物件');
        if (BATCH_FORBIDDEN.has(s.type)) throw fail(i, `批次裡不能有 ${s.type}`);
        const data = s.data ?? {};
        const out = { type: s.type, data };
        if (s.space != null && s.space !== space) out.space = s.space;
        // 明寫的 v（第二輪 I2）：要是 1 到 OP_VERSION 的整數，不能低於內容需要的版本；版本 1 不能帶建立身分、擺放欄位（跟單筆 emit 一樣）
        const need = Object.hasOwn(HANDLERS, s.type) ? opVersion(s.type, data) : 1;
        if (s.v !== undefined && (!Number.isInteger(s.v) || s.v < 1 || s.v > OP_VERSION)) throw fail(i, `格式版本要是 1 到 ${OP_VERSION} 的整數：${JSON.stringify(s.v)}`);
        const v = s.v ?? need;
        if (v < need) throw fail(i, `格式版本 ${v} 低於這筆內容需要的版本 ${need}`);
        const gens = v >= 2 || typeof data !== 'object' || data === null ? [] : Object.keys(data).filter((k) => /Gen$|^fromNode$|^fromPlaced$/.test(k) && data[k] !== undefined);
        if (gens.length) throw fail(i, `版本 1 的操作不能帶建立身分欄位（${gens.join('、')}）`);
        if (v >= 2) out.v = v;
        return out;
      });
      const data = { label, ops };
      if (Buffer.byteLength(JSON.stringify(data)) > MAX_BATCH_BYTES) throw new Error('批次超過 50 MB，請分卷匯入');
      const probe = { id: id ?? ulid(), dev: device, hlc: hlc.now(), space };
      const expanded = ops.map((s, i) => expandSub(probe, s, i));
      // 每筆紀錄最早由第幾筆建立：引用到序號比自己大的（後面才建立的）就拒絕
      const producer = new Map();
      expanded.forEach((sub, i) => {
        if (!Object.hasOwn(HANDLERS, sub.type)) return; // 看不懂的類型在下面試跑時報錯（帶序號）
        for (const p of producedIds(sub)) if (!producer.has(p)) producer.set(p, i);
      });
      db.exec('SAVEPOINT batch_dry');
      try {
        expanded.forEach((sub, i) => {
          try {
            assertSupported(sub);
            const fwd = referencedIds(sub).find((r) => (producer.get(r) ?? -1) > i);
            if (fwd) throw new Error(`引用了同一批後面第 ${producer.get(fwd) + 1} 筆才建立的紀錄；先建立、後引用，請調換順序`);
            PRECHECKS[sub.type]?.(db, sub.space, sub.data);
            globalThis.__myceliumOpCheck?.(sub, db);
            if (HANDLERS[sub.type](db, sub, {}) === 'held') {
              throw new Error('這筆跟現有資料衝突，寫入後會被擱置成待決衝突（例如同一個 id 已經有內容不同的寫入）');
            }
          } catch (e) {
            if (e.index !== undefined) throw e;
            throw fail(i, e instanceof UnsupportedOpError ? e.reason : e.message);
          }
        });
      } finally {
        db.exec('ROLLBACK TO batch_dry');
        db.exec('RELEASE batch_dry');
      }
      return emit('batch', space, data, { id: probe.id, at: probe.hlc });
    },

    // ---- 路線（routes.mjs）----
    // 建一條支線：從 parent（省略是主線）在 forkAt 分出來。forkUnit：書裡從哪一場起不再共用（讀者看過什麼、伏筆埋了沒照它算）。
    createRoute(space, { id, name, parent, forkAt, forkUnit, condition } = {}) {
      const sp = unitSpace(space);
      const up = findRoute(db, space, parent);
      const routeId = id ?? ulid();
      if (get('SELECT 1 AS x FROM routes WHERE id = ?', routeId)) throw new Error(`這條路線已經存在：${routeId}`);
      if (typeof name === 'string' && get('SELECT 1 AS x FROM routes WHERE space = ? AND name = ?', space, name)) throw new Error(`已經有一條路線叫「${name}」`);
      if (name === 'main' || name === '主線') throw new Error('「主線」是保留的名稱');
      checkTime(db, space, forkAt);
      const data = { routeId, name, forkAt };
      const node = sp.time_axis === 'chapter' ? pointNode(db, space, forkAt) : null;
      if (node != null) data.forkAtGen = node;
      if (up) { data.parent = up.id; data.parentGen = up.created_op; }
      if (forkUnit != null) { data.forkUnit = forkUnit; data.forkUnitGen = unitIn(space, forkUnit).created_op; }
      if (condition != null) data.condition = condition;
      emit('create_route', space, data, { strict: true });
      return routeId;
    },
    updateRoute(space, route, patch = {}) {
      const r = findRoute(db, space, route);
      if (!r) throw new Error('主線不能改');
      for (const k of Object.keys(patch)) if (!['name', 'condition'].includes(k)) throw new Error(`路線只能改 name、condition（分岔點與上層建立後不能改）：${k}`);
      for (const [field, value] of Object.entries(patch)) {
        if (value !== undefined && (value ?? null) !== r[field]) emit('update_route', space, { routeId: r.id, routeGen: r.created_op, field, value }, { strict: true });
      }
    },
    listRoutes: (space) => { unitSpace(space); return listRoutes(db, space); },

    close() {
      store._routeViews.close();
      db.close();
    },
  };
  // 會先讀狀態再寫入的方法整個包在鎖內，驗證與寫入之間不會被別的程序插隊。
  for (const k of WRITERS) {
    const f = store[k];
    store[k] = (...args) => locked(() => f.apply(store, args));
  }
  store._routeViews = routeViews(db);
  attachQueries(store);
  // 所有讀寫入口先看黏著狀態（close、locked、resolve、markUnsupported 例外）。
  for (const [k, f] of Object.entries(store)) {
    if (typeof f !== 'function' || ['close', 'locked', 'markUnsupported'].includes(k)) continue;
    // 寫入方法已在 locked 裡 checkDb，這裡只看黏著狀態；其餘（查詢、listSpaces 等）每次讀版本。
    const check = WRITERS.includes(k) || k === '_emit' ? guard : checkDb;
    store[k] = (...args) => { check(); return f.apply(store, args); };
  }
  return store;
}
