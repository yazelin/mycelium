// 套用操作：唯一會改資料表的入口。
// 約定：操作必須依 (hlc, dev, id) 由小到大套用（用 compareOps 排序）。
// hlc 不保證全域唯一：同一台裝置的兩個程序（多個 MCP server、命令列 sync）可能產生相同的 hlc。
// 排序最後由 op id（ulid）決定，所以仍是全序；欄位時間戳平手時以值的字串順序決定，結果與套用順序無關。
// Store 在跨程序鎖內寫入、寫入前先觀察別的程序寫下的 hlc，正常情況下不會撞號。
// 保證冪等（applied 已有就返回）；不保證亂序收斂，排序由呼叫端（Store 開啟／重播、同步）負責，
// 同步收到比已套用最新者更舊的操作時，要從頭重建。
// 引用別筆資料的操作（supersedes／invalidate／resolve_merge）hlc 一定晚於被引用者，排序重播時被引用者必已存在。
import { cmpTime } from './time.mjs';
import { SCHEMA_VERSION, NewerDbError } from './sqlite.mjs';

// 最底層防線：進入交易後先讀庫的格式版本，較新就丟 NewerDbError、什麼都不寫（也不記 applied）。
// 不管上層（Store、catchUp、rebuildAll、replayOp 的直接呼叫）怎麼走，舊程式都寫不進較新格式的庫。
// 不快取語句（同一個 db 物件 close 後再 open，舊語句會失效）；每次 prepare 的成本實測可忽略。
// 檢查語句本身出錯（連線已關、資料庫損毀等）是基礎設施錯誤，不是操作內容有問題：標記 infra，
// replayOp 不可把它當成壞操作略過並記進 applied。
export function assertDbNotNewer(db) {
  let v;
  try {
    v = db.prepare('PRAGMA user_version').get().user_version;
  } catch (e) {
    if (e instanceof NewerDbError) throw e;
    const err = new Error(`讀取資料庫格式版本失敗：${e.message}`, { cause: e });
    err.infra = true;
    throw err;
  }
  if (v > SCHEMA_VERSION) throw new NewerDbError(v, SCHEMA_VERSION, db.location?.() ?? '(資料庫)');
}
import { nameKey } from './names.mjs';
import { nul, RESOLVERS, holdOp, heldWrite, DECLINED, contentSig } from './registry.mjs';
import { timePointHandlers, applyList, reinsertWhy } from './timepoints.mjs';
import { unitHandlers, unitTimeProblem, hold, workChain } from './units.mjs';
import { REF_KINDS, checkRef, refFact, refEpisode, heldFactWrite, heldEpisodeWrite, pointWhy, legacyObject, objectOf, unknownRefKind } from './refs.mjs';
import { addEvent, refreshCache, afterUpdate, supersedeBlocker, activeSupersedes, rankFor, cmpAt as cmpAtRank } from './events.mjs';
import { ROUTE_CLOSED } from './units.mjs';
import { routeHandlers, factRouteWhy, routeEndWhy, assertRouteTarget, routeRow } from './routes.mjs';
import { checkCanon, checkSourceRef, needSourceRef, checkDocSync, workWhy, canonRulesOn, rankOf, correctedTargetWhy, workMismatchWhy } from './canon.mjs';
import { pointNode } from './timepoints.mjs';
import { stanceWhy, inheritStance, checkSameClass } from './beliefs.mjs';
import { decideHandlers } from './decide.mjs';
import { producedIds, referencedIds } from './oprefs.mjs';

const AUDIENCE_RE = /^(public|(person|group|role):.+)$/u;

export function checkAudience(a) {
  if (typeof a !== 'string' || !AUDIENCE_RE.test(a)) throw new Error(`未知的可見範圍：${a}`);
  return a;
}

export function compareOps(a, b) {
  for (const k of ['hlc', 'dev', 'id']) {
    const x = String(a[k] ?? '');
    const y = String(b[k] ?? '');
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// 每筆紀錄在 fts 裡只有一列，rowid 取自 fts_rows（kind、ref_id 有主鍵索引），改寫時用 rowid 刪舊列。
function ftsSet(db, kind, refId, space, text) {
  db.prepare('INSERT OR IGNORE INTO fts_rows(kind, ref_id) VALUES (?,?)').run(kind, String(nul(refId)));
  const { rowid } = db.prepare('SELECT rowid FROM fts_rows WHERE kind = ? AND ref_id = ?').get(kind, String(nul(refId)));
  db.prepare('DELETE FROM fts WHERE rowid = ?').run(rowid);
  db.prepare('INSERT INTO fts(rowid, kind, ref_id, space, text) VALUES (?,?,?,?,?)').run(rowid, kind, nul(refId), nul(space), nul(text));
}

function getSpace(db, id) {
  const row = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(id));
  if (!row) return { time_axis: 'date', chapters: [] };
  return { ...row, chapters: row.chapters_json ? JSON.parse(row.chapters_json) : [] };
}

function cmpAt(db, spaceId, a, b) {
  return cmpTime(getSpace(db, spaceId), a, b);
}

// ---- 空間 ----
// 帶 chapters 時，清單照 set_chapters 的規則走（timepoints.mjs 的 applyList）：第一次建立時就是整份寫入；
// 重送時若會覆寫掉被引用的點，清單那部分擱置成衝突，名稱等欄位照樣更新。
// retry（作者對被擱置的那筆選了改採後到者）只重試清單，不重寫名稱，免得蓋掉之後的改名。
function createSpace(db, op, opts = {}) {
  const d = op.data;
  if (!opts.retry) {
    db.prepare(`INSERT INTO spaces(id, name, kind, time_axis) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, kind = excluded.kind, time_axis = excluded.time_axis`)
      .run(nul(op.space), nul(d.name), nul(d.kind), nul(d.timeAxis));
  }
  // declineList：作者對這筆的清單選了保留先到者（不採用），名稱等欄位照寫、清單不套（第四輪 I2）
  if (d.chapters != null && !opts.declineList) return applyList(db, op, d.chapters);
  return undefined;
}

// ---- 實體 ----
const FIELD_COL = { name: ['name', 'name_hlc'], summary: ['summary', 'summary_hlc'] };

function entityText(db, id) {
  const e = db.prepare('SELECT space, name, summary FROM entities WHERE id = ?').get(nul(id));
  if (!e) throw new Error(`操作缺少人物 id`);
  ftsSet(db, 'entity', id, e.space, [e.name, e.summary].filter((x) => x != null && x !== '').join(' '));
}

// 欄位時間戳較晚者勝；平手時以值的字串順序決定，結果與套用順序無關。被蓋掉的值寫 overwrites。
function writeField(db, op, entityId, field, value) {
  const [col, hcol] = FIELD_COL[field];
  const cur = db.prepare(`SELECT ${col} AS v, ${hcol} AS h FROM entities WHERE id = ?`).get(nul(entityId));
  const curV = cur.v;
  const curH = cur.h;
  let wins;
  if (curH == null) wins = true;
  else if (op.hlc !== curH) wins = op.hlc > curH;
  else wins = String(value ?? '') > String(curV ?? '');
  const ow = db.prepare(
    'INSERT OR IGNORE INTO overwrites(id, entity_id, field, old_value, new_value, hlc) VALUES (?,?,?,?,?,?)');
  const owId = `${op.id}:${field}`;
  if (wins) {
    if (curH != null && curV !== value) ow.run(owId, nul(entityId), field, nul(curV), nul(value), nul(op.hlc));
    db.prepare(`UPDATE entities SET ${col} = ?, ${hcol} = ? WHERE id = ?`).run(nul(value), nul(op.hlc), nul(entityId));
  } else if (curV !== value) {
    ow.run(owId, nul(entityId), field, nul(value), nul(curV), nul(op.hlc));
  }
}

// 實體列不存在時先建空殼，讓比建立更早到的更新不會遺失。
function ensureEntity(db, op, entityId) {
  db.prepare('INSERT OR IGNORE INTO entities(id, space, created_hlc) VALUES (?,?,?)')
    .run(nul(entityId), nul(op.space), nul(op.hlc));
}

function createEntity(db, op) {
  const d = op.data;
  ensureEntity(db, op, d.entityId);
  db.prepare(`UPDATE entities SET type = COALESCE(type, ?), space = COALESCE(space, ?),
    created_hlc = CASE WHEN created_hlc IS NULL OR created_hlc > ? THEN ? ELSE created_hlc END WHERE id = ?`)
    .run(nul(d.type), nul(op.space), nul(op.hlc), nul(op.hlc), nul(d.entityId));
  writeField(db, op, d.entityId, 'name', d.name);
  if (d.summary != null) writeField(db, op, d.entityId, 'summary', d.summary);
  entityText(db, d.entityId);
}

function updateEntity(db, op) {
  const d = op.data;
  if (!FIELD_COL[d.field]) throw new Error(`未知的實體欄位：${d.field}`);
  ensureEntity(db, op, d.entityId);
  writeField(db, op, d.entityId, d.field, d.value);
  entityText(db, d.entityId);
}

function addAlias(db, op) {
  const d = op.data;
  const key = nameKey(d.alias);
  const handle = d.isHandle ? 1 : 0;
  const platform = nul(d.platform);
  const audience = d.audience ?? 'public';
  checkAudience(audience);
  // 同一個別名 id 已經有一列：內容（空間、實體、別名、平台、是否帳號、可見範圍）相同就是同一筆（照舊，不做事）；
  // 不同就擱置成 alias_clash（以前後到者被無聲丟掉）。資料表與全文索引都留先到者。
  const cur = db.prepare('SELECT space, entity_id, alias, platform, is_handle, audience FROM aliases WHERE id = ?').get(nul(d.aliasId));
  if (cur && (cur.space !== nul(op.space) || cur.entity_id !== nul(d.entityId) || cur.alias !== nul(d.alias) || cur.platform !== platform
    || cur.is_handle !== handle || cur.audience !== audience)) {
    return holdOp(db, op, 'alias_clash', d.aliasId, `別名 ${d.aliasId} 已經存在（另一筆操作寫入的，內容不同），這筆沒有寫入`);
  }
  // 實體不存在或在別的空間（較早的程式寫入時不檢查）：結果照舊（寫入），留警告讓人知道有孤兒別名（第四輪 I5）
  if (!cur && !db.prepare('SELECT 1 AS x FROM entities WHERE id = ? AND space IS ?').get(nul(d.entityId), nul(op.space))) {
    console.warn(`別名指向的人物不在這個空間，照舊寫入：${d.entityId}（${op.id}）`);
  }
  const fresh = db.prepare(`INSERT OR IGNORE INTO aliases(id, space, entity_id, alias, alias_key, platform, is_handle, conflict, audience)
    VALUES (?,?,?,?,?,?,?,0,?)`).run(nul(d.aliasId), nul(op.space), nul(d.entityId), nul(d.alias), key, platform, handle, audience).changes > 0;
  if (handle) {
    const others = db.prepare(`SELECT id FROM aliases WHERE space = ? AND platform IS ? AND is_handle = 1
      AND alias_key = ? AND entity_id != ?`).all(nul(op.space), platform, key, nul(d.entityId));
    if (others.length) {
      const mark = db.prepare('UPDATE aliases SET conflict = 1 WHERE id = ?');
      mark.run(d.aliasId);
      for (const o of others) mark.run(o.id);
    }
  }
  if (fresh) ftsSet(db, 'alias', d.aliasId, op.space, d.alias);
}

export function checkNoProactive({ kind, refId, refGen, active, reason, audience }) {
  if (kind !== 'fact' && kind !== 'episode') throw new Error('kind 要是 fact 或 episode');
  if (typeof refId !== 'string' || refId.trim() === '') throw new Error('refId 要是非空字串');
  if (refGen !== undefined && typeof refGen !== 'string') throw new Error('refGen 要是字串');
  if (typeof active !== 'boolean') throw new Error('active 要是布林值');
  if (reason !== undefined && typeof reason !== 'string') throw new Error('reason 要是字串');
  checkAudience(audience);
}

export function checkNoProactiveTarget(target, audience) {
  if (!target || (target.audience !== 'public' && target.audience !== audience && audience !== 'role:owner')) {
    throw new Error('找不到要標記的對象，或可見範圍不允許標記');
  }
}

function setNoProactive(db, op) {
  const sp = db.prepare('SELECT id FROM spaces WHERE id = ?').get(nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  const d = op.data ?? {};
  checkNoProactive(d);
  const ref = d.kind === 'fact' ? refFact : refEpisode;
  const { f, why } = ref(db, sp, d.refId, d.refGen, '要標記的對象');
  if (why) return holdOp(db, op, ...why);
  checkNoProactiveTarget(f, d.audience);
  db.prepare(`INSERT INTO no_proactive(kind, ref_id, space, active, reason, audience, hlc) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(kind, ref_id) DO UPDATE SET active = excluded.active, reason = excluded.reason,
      audience = excluded.audience, hlc = excluded.hlc
    WHERE no_proactive.hlc IS NULL OR excluded.hlc >= no_proactive.hlc`)
    .run(d.kind, d.refId, sp.id, Number(d.active), nul(d.reason), d.audience, nul(op.hlc));
}

// ---- 事件與事實 ----
// 同一個 id 已經有一列（事實、紀錄共用）：版本 1 的操作內容指紋相同就是同一筆（不做事）；不同就擱置成 clash，
// 不再靜默忽略（以前後到者無聲消失、全文索引卻換成它的文字，它帶的取代還照樣生效）。回 undefined 表示沒有這個 id。
function sameIdV1(db, op, table, id, kind, noun) {
  const cur = db.prepare(`SELECT created_op, created_sig FROM ${table} WHERE id = ?`).get(nul(id));
  if (!cur) return undefined;
  if (cur.created_sig === contentSig(op)) return 'same';
  return hold(db, op, kind, cur.created_op, `${noun} ${id} 已經存在（另一筆操作寫入的，內容不同），這筆沒有寫入`);
}

// 版本 1（不帶 v）的 log_episode：語意照舊，不檢查時間。同 id 內容不同的第二筆擱置成 episode_clash。
// 版本 2（Store 在小說空間的章節軸寫出）：at 帶寫入當下所在的節點（atGen），套用時比對擺放：
//   點不在清單 → episode_time_missing；被移動過、移除後同 id 重新插入、沒帶節點 → episode_time_moved（改採後到者時放行）。
//   同一個 id 已經有紀錄 → episode_clash（不比內容，只能保留先到者）。
// 紀錄被擱置時，用 sourceEpisode 引用它的事實連鎖擱置（registry.mjs 的 HELD_TARGET、heldWrite）。
// 版本 1 的時間欄位（沒帶世代資訊）指向移除後重插過的時間點：擱置（第四輪 I3，見 timepoints.mjs 的 reinsertWhy）；
// 指向有寫入被擱置或不採用的時間點：也擱置（Task 11 第五輪 I2）
function v1ReinsertWhy(db, op, opts, pairs) {
  const sp = db.prepare('SELECT * FROM spaces WHERE id IS ?').get(nul(op.space));
  if (sp?.time_axis !== 'chapter') return null;
  for (const [t, what] of pairs) {
    // 第五輪 I2：這個點有一筆寫入正被擱置或已決定不採用（例如兩台各插了同 id、位置不同的點，或清單被擱置），
    // 版本 1 不帶世代資訊，認不出寫的人指的是哪一個點，保守擱置。沒有任何擱置寫入時照舊（舊操作的重播結果不變）；改採後到者時放行。
    const held = opts.retry || t == null || t === '' ? null : heldWrite(db, sp.id, 'time_point', t);
    if (held) return ['time_point_ref_held', held, `${what} ${t} 有一筆寫入被擱置，認不出指的是哪一個點，這筆跟著擱置`];
    const why = reinsertWhy(db, sp, t, op, opts, what);
    if (why) return why;
  }
  return null;
}

function logEpisode(db, op, opts = {}) {
  const d = op.data ?? {};
  checkAudience(d.audience);
  if (op.v >= 2) {
    const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(op.space));
    if (!sp) throw new Error(`找不到空間：${op.space}`);
    if (typeof d.episodeId !== 'string' || d.episodeId === '') throw new Error(`紀錄的 id 要是非空字串：${JSON.stringify(d.episodeId)}`);
    if (d.at != null && typeof d.at !== 'string') throw new Error(`紀錄的時間要是字串：${JSON.stringify(d.at)}`);
    const cur = db.prepare('SELECT created_op FROM episodes WHERE id = ?').get(d.episodeId);
    if (cur) return hold(db, op, 'episode_clash', cur.created_op, `紀錄 ${d.episodeId} 已經存在（另一筆操作寫入的），這筆沒有寫入`);
    const why = pointWhy(db, sp, d.at, d.atGen, `紀錄 ${d.episodeId} 的時間`, opts, { missing: 'episode_time_missing', moved: 'episode_time_moved' });
    if (why) return hold(db, op, ...why);
  } else {
    const dup = sameIdV1(db, op, 'episodes', d.episodeId, 'episode_clash', '紀錄');
    if (dup !== undefined) return dup === 'same' ? undefined : dup;
    const re = v1ReinsertWhy(db, op, opts, [[d.at, `紀錄 ${d.episodeId} 的時間點`]]);
    if (re) return hold(db, op, ...re);
  }
  db.prepare(`INSERT OR IGNORE INTO episodes(id, space, at, source, audience, body, entity_ids_json, hlc, created_op, created_sig)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(nul(d.episodeId), nul(op.space), nul(d.at), nul(d.source), d.audience, nul(d.body),
      JSON.stringify(d.entityIds ?? []), nul(op.hlc), String(op.id), contentSig(op));
  ftsSet(db, 'episode', d.episodeId, op.space, d.body);
  return undefined;
}

// 版本 1（不帶 v）的 remember：語意照舊，不檢查引用存不存在、不檢查時間（加了會改變舊操作的重播結果）。例外只有兩種，
// 都要先有衝突紀錄或同 id 相撞才會發生，沒有這些情況的歷史重播結果不變：
//   1. 同一個事實 id 已經有另一筆內容不同的寫入：這筆擱置成 fact_clash（內容相同就是同一筆，不做事）。
//   2. 它引用的事實（objectFact、supersedes 的每個目標）或紀錄（sourceEpisode）有寫入正被擱置、已被決定不採用（含上面那種相撞）：
//      整筆跟著擱置成 fact_ref_held。版本 1 不帶身分，分不出指的是哪一筆，所以目標現在存在也一樣擱置；
//      改採後到者時照樣檢查。要改那條事實，用新版的 Store 重寫（它會帶建立身分）。
// 引用的對象從來不存在的，照舊寫入。取代只改同一個空間的事實。
// 新欄位由舊欄位推出：主體一律是實體；客體的種類依 objectEntity、objectFact、objectText 的順序取第一個非空的。
// 版本 1 的取代、失效指向別的空間的事實（第三輪 5，對 v1 的相容例外）：task6-done 不分空間會改到它，7a 起加了空間條件、
// 不再生效。為了不零衝突又不生效，整筆擱置成 cross_space_ref，作者在待決定清單看得到。
// 回 null，或 { space, conflict }：事實真的在別的空間時 conflict 是 null；別的空間有同 id 的建立被擱置時帶那筆衝突的 id
// （第七輪：擱置紀錄的 against 指向它，Store 入口的指引才分得出待決、已結案）。
function otherSpaceFact(db, space, id) {
  if (typeof id !== 'string' || id === '') return null;
  const f = db.prepare('SELECT space FROM facts WHERE id = ?').get(id);
  if (f && f.space !== nul(space)) return { space: f.space ?? '（沒有空間）', conflict: null };
  // 別的空間裡這個 id 有一筆建立被擱置（還在待決定，或作者選了保留先到者）：也算別的空間的事實，不能當成從來不存在（第四輪 I2）。
  // 本空間已經有同 id 的資料列也要查：引用沒帶身分，認不出指的是本空間那筆還是被擱置那筆，寧可誤報（第五輪 I3）
  const c = db.prepare(`SELECT id, space FROM conflicts WHERE ref_kind = 'fact' AND ref_id = ? AND space IS NOT ?
    AND (status = 'pending' OR resolution = 'keep_first') ORDER BY id LIMIT 1`).get(id, nul(space));
  return c ? { space: c.space ?? '（沒有空間）', conflict: c.id } : null;
}
const crossHold = (db, op, id, where, what) => (where.conflict
  ? hold(db, op, 'cross_space_ref', where.conflict,
    `別的空間（${where.space}）有一筆事實 ${id} 的寫入被擱置（衝突 ${where.conflict}），這筆版本 1 的操作（${what}的事實）沒帶身分，認不出指的是哪一筆；整筆擱置`)
  : hold(db, op, 'cross_space_ref', null,
    `${what}的事實 ${id} 在別的空間（${where.space}），版本 1 的跨空間引用不再生效；這筆整筆擱置`));

// 版本 2 的 remember 走 rememberV2（引用的種類、身分、時間點都在套用層檢查）。
function remember(db, op, opts = {}) {
  if (op.v >= 2) return rememberV2(db, op, opts);
  const d = op.data;
  checkAudience(d.audience);
  const obj = legacyObject(d);
  const dup = sameIdV1(db, op, 'facts', d.factId, 'fact_clash', '事實');
  if (dup === 'held') return dup;
  // 內容相同（同一筆重送）：照 task6-done 的語意，只是 INSERT OR IGNORE 不寫入、全文索引不動；引用檢查與取代照樣做
  const fresh = dup === undefined;
  const targets = [d.objectFact, ...(Array.isArray(d.supersedes) ? d.supersedes : [])];
  for (const id of targets) {
    const c = heldFactWrite(db, op.space, id);
    if (c !== null) return hold(db, op, 'fact_ref_held', c, `引用的事實 ${id} 有一筆寫入被擱置（還在待決定，或已經決定不寫入），這筆跟著擱置`);
  }
  for (const id of Array.isArray(d.supersedes) ? d.supersedes : []) {
    const where = otherSpaceFact(db, op.space, id);
    if (where !== null) return crossHold(db, op, id, where, '要取代');
  }
  const re = v1ReinsertWhy(db, op, opts, [[d.validFrom, `事實 ${d.factId} 的開始`], [d.validTo, `事實 ${d.factId} 的結束`]]);
  if (re) return hold(db, op, ...re);
  const ce = heldEpisodeWrite(db, op.space, d.sourceEpisode);
  if (ce !== null) return hold(db, op, 'fact_ref_held', ce, `來源紀錄 ${d.sourceEpisode} 有一筆寫入被擱置（還在待決定，或已經決定不寫入），這筆跟著擱置`);
  // 來源紀錄從來不存在（較早的程式寫入時不檢查）：結果照舊（寫入，查詢時看不到來源），留警告讓人知道資料有懸空的引用
  if (typeof d.sourceEpisode === 'string' && d.sourceEpisode !== ''
    && !db.prepare('SELECT 1 AS x FROM episodes WHERE id = ? AND space IS ?').get(d.sourceEpisode, nul(op.space))) {
    console.warn(`事實的來源紀錄不存在，照舊寫入：${d.sourceEpisode}（${op.id}）`);
  }
  // Task 8 第二輪 C1：要取代的事實已被更正（不分作品），或更正它的新事實已被取代：整筆擱置成 corrected_target
  for (const oldId of Array.isArray(d.supersedes) ? d.supersedes : []) {
    const ct = correctedTargetWhy(db, oldId, opts, { what: '要取代', ends: 'supersede' });
    if (ct) return hold(db, op, ...ct);
  }
  // 7b 第三輪 1：要取代的事實已有版本 2（以上）寫的生效取代（不論有沒有時間）：版本 1 的例外只限相關事件全是版本 1，
  // 這裡整筆擱置成 double_supersede（新事實與事件 held），作者在待決清單決議。全是版本 1 的照 7a 的 UPDATE。
  const olds1 = Array.isArray(d.supersedes) ? d.supersedes : [];
  const blockers1 = olds1.map((oldId) => activeSupersedes(db, oldId).find((e) => e.src === 'v2') ?? null);
  const bi1 = blockers1.findIndex((b) => b !== null);
  const insert = (status, heldBy) => db.prepare(`INSERT INTO facts(id, space, subject_id, predicate, object_entity, object_text,
    object_fact, valid_from, valid_to, audience, source_episode, confidence, author, superseded_by, hlc,
    subject_kind, object_kind, object_ref, created_op, created_sig, own_valid_to, status, held_by, created_v)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,'entity',?,?,?,?,?,?,?,1)`)
    .run(nul(d.factId), nul(op.space), nul(d.subjectId), nul(d.predicate), nul(d.objectEntity), nul(d.objectText),
      nul(d.objectFact), nul(d.validFrom), nul(d.validTo), d.audience, nul(d.sourceEpisode),
      d.confidence ?? 1, nul(d.author), nul(op.hlc), obj.kind, nul(obj.ref), String(op.id), contentSig(op), nul(d.validTo), status, heldBy);
  if (bi1 >= 0) {
    if (fresh) {
      insert('held', String(op.id));
      ftsSet(db, 'fact', d.factId, op.space, [d.predicate, d.objectText].filter((x) => x != null && x !== '').join(' '));
    }
    olds1.forEach((oldId, i) => addEvent(db, { id: `${op.id}:s${i}`, space: op.space, factId: oldId, kind: 'supersede', at: d.validFrom, byFact: d.factId,
      status: 'held', op }));
    return hold(db, op, 'double_supersede', blockers1[bi1].id,
      `事實 ${olds1[bi1]} 已經被 ${blockers1[bi1].by_fact} 取代（事件 ${blockers1[bi1].id}，較新版的程式寫的）；這筆版本 1 的 remember 擱置，新事實 ${d.factId} 不生效`);
  }
  if (fresh) insert('active', null);
  // 被取代的舊事實依約定已存在；若不存在，UPDATE 不影響任何列，略過（在別的空間的上面已經擱置）。
  // 7b：UPDATE 照舊，之後每條加一筆 supersede 事件（UPDATE 有改到列是 active，否則 ignored；不重算快取）
  let si = 0;
  for (const oldId of d.supersedes ?? []) {
    const r = db.prepare(`UPDATE facts SET valid_to = ?, superseded_by = ? WHERE id = ? AND space IS ? AND (valid_to IS NULL OR valid_to = '')`)
      .run(nul(d.validFrom), nul(d.factId), nul(oldId), nul(op.space));
    addEvent(db, { id: `${op.id}:s${si++}`, space: op.space, factId: oldId, kind: 'supersede', at: d.validFrom, byFact: d.factId,
      status: r.changes > 0 ? 'active' : 'ignored', op });
    if (r.changes > 0) afterUpdate(db, oldId); // 更正它的新事實沿用終止（C1；沒有更正事件時什麼都不做）
  }
  if (fresh) ftsSet(db, 'fact', d.factId, op.space,
    [d.predicate, d.objectText].filter((x) => x != null && x !== '').join(' '));
  return undefined;
}

// 用 validFrom 取代舊事實 old（還沒失效的才會被改）之後，old 會不會變成開始晚於結束。回說明或 null。
// Store 寫入前也用它（單機就能觸發，當下拒絕）。時間點不在清單裡的比不出先後，不算。
export function supersedeProblem(db, sp, old, validFrom) {
  const blank = (v) => v == null || v === '';
  if (!blank(old.valid_to) || blank(old.valid_from) || blank(validFrom)) return null;
  const tp = unitTimeProblem(db, sp, old.valid_from, validFrom);
  return tp?.problem === 'inverted' ? `取代之後事實 ${old.id} 會變成開始（${old.valid_from}）晚於結束（${validFrom}）` : null;
}

// 版本 2 的 remember（設計 5.10，欄位與衝突種類見 refs.mjs）。
// 先做會丟錯的檢查（格式、從來不存在的引用），再判斷要不要擱置；被擱置的操作之後重試時不該才發現資料有誤。
// opts.retry：作者對被擱置的這筆選了改採後到者，只跳過「時間點被重新擺放過」那項比對，其餘照查。
// 新事實的檢查與寫入抽成 factV2Check、insertFactV2，7b 的 supersede 共用（新事實的 validFrom 是 supersede 的 at）。
function rememberV2(db, op, opts = {}) {
  const d = op.data ?? {};
  checkAudience(d.audience);
  const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  if (typeof d.factId !== 'string' || d.factId === '') throw new Error(`事實的 id 要是非空字串：${JSON.stringify(d.factId)}`);
  // 引用種類不在登記表裡：可能是較新版的程式寫的，也可能是打錯字。不略過（升級後補不回來）、也不讓 Store 開不起來
  // （一筆錯字會鎖死所有裝置）：整筆擱置，完整的操作留在衝突紀錄裡。之後程式登記了這個種類，開啟時會重播，這筆就照常生效；
  // 錯字則留在待決定清單，作者選保留先到者結案。改採後到者時種類還是不認得就維持待決定。
  const unknown = unknownRefKind(op);
  if (unknown !== null) return hold(db, op, 'fact_kind_unknown', null, `這個程式不認得的引用種類：${unknown}（較新版的程式寫的就升級；打錯的就選保留先到者）`);
  const chk = factV2Check(db, sp, d, opts);
  // 同一個 id 已經有事實：只能保留先到者（不比內容、不合併）
  const cur = db.prepare('SELECT created_op FROM facts WHERE id = ?').get(d.factId);
  if (cur) return hold(db, op, 'fact_clash', cur.created_op, `事實 ${d.factId} 已經存在（另一筆操作寫入的），這筆沒有寫入`);
  if (chk.why) return hold(db, op, ...chk.why);
  // 第四輪、第五輪 C-1：明寫的作品要等於要取代的事實的作品（格式錯，略過並警告；沒寫作品的舊格式操作照舊）
  if (canonRulesOn(sp) && d.work != null && d.work !== '') {
    for (const oldId of d.supersedes ?? []) {
      const o = db.prepare('SELECT work FROM facts WHERE id = ? AND space IS ?').get(nul(oldId), nul(op.space));
      const ww = o ? workMismatchWhy(o.work, d.work) : null;
      if (ww) throw new Error(ww);
    }
  }
  for (const oldId of d.supersedes ?? []) {
    const ct = correctedTargetWhy(db, oldId, opts, { what: '要取代', ends: 'supersede' });
    if (ct) return hold(db, op, ...ct);
    assertRouteTarget(db.prepare('SELECT route FROM facts WHERE id = ?').get(oldId), null, '要取代的事實');
  }

  // 第二輪 I4：要取代的事實已經有生效的取代（不論有沒有時間）：跟 supersede 一樣整筆擱置成 double_supersede，
  // 新事實與每一條取代事件都留成 held（against 是第一筆擋住它的取代事件）。其餘照 7a 的 UPDATE（已結束的記 ignored）。
  const olds = d.supersedes ?? [];
  const blockers = olds.map((oldId) => activeSupersedes(db, oldId)[0] ?? null);
  const bi = blockers.findIndex((b) => b !== null);
  if (bi >= 0) {
    insertFactV2(db, sp, d, op, chk, { status: 'held', heldBy: op.id });
    olds.forEach((oldId, i) => addEvent(db, { id: `${op.id}:s${i}`, space: sp.id, factId: oldId, kind: 'supersede', at: d.validFrom, byFact: d.factId,
      status: 'held', op }));
    return hold(db, op, 'double_supersede', blockers[bi].id,
      `事實 ${olds[bi]} 已經被 ${blockers[bi].by_fact} 取代（事件 ${blockers[bi].id}）；這筆 remember 擱置，新事實 ${d.factId} 不生效`);
  }
  insertFactV2(db, sp, d, op, chk);
  olds.forEach((oldId, i) => {
    const r = db.prepare(`UPDATE facts SET valid_to = ?, superseded_by = ? WHERE id = ? AND space = ? AND (valid_to IS NULL OR valid_to = '')`)
      .run(nul(d.validFrom), d.factId, oldId, sp.id);
    addEvent(db, { id: `${op.id}:s${i}`, space: sp.id, factId: oldId, kind: 'supersede', at: d.validFrom, byFact: d.factId,
      status: r.changes > 0 ? 'active' : 'ignored', op });
    if (r.changes > 0) afterUpdate(db, oldId);
  });
  return undefined;
}

// 版本 2 的新事實：格式有誤丟錯；回 { why, obj, subjectKind }（why 是第一個要擱置的理由，或 null）。
function factV2Check(db, sp, d, opts) {
  const subjectKind = d.subjectKind ?? 'entity';
  if (typeof subjectKind !== 'string') throw new Error(`subjectKind 要是字串：${JSON.stringify(subjectKind)}`);
  if (!REF_KINDS[subjectKind].asSubject) throw new Error(`這種引用不能當主體：${subjectKind}`);
  const obj = objectOf(d);
  const blank = (v) => v == null || v === '';
  for (const v of [d.validFrom, d.validTo]) {
    if (!blank(v) && typeof v !== 'string') throw new Error(`事實的時間要是字串：${JSON.stringify(v)}`);
  }
  if (d.supersedes != null && (!Array.isArray(d.supersedes) || d.supersedes.some((x) => typeof x !== 'string' || x === ''))) {
    throw new Error(`supersedes 要是事實 id 的陣列：${JSON.stringify(d.supersedes)}`);
  }
  if (d.supersedesGen != null && (!Array.isArray(d.supersedesGen) || d.supersedesGen.length !== (d.supersedes ?? []).length)) {
    throw new Error(`supersedesGen 要是跟 supersedes 等長的陣列：${JSON.stringify(d.supersedesGen)}`);
  }
  // Task 8：等級（decided 與不認得的值丟錯；社交空間給了丟錯）、出處位置（物件）
  checkCanon(sp, d.canon);
  checkSourceRef(sp, d.sourceRef);
  needSourceRef(sp, d.canon, d.sourceRef); // Task 9
  checkDocSync(sp, d.docSync);

  let why = checkRef(db, sp, subjectKind, d.subjectId, d.subjectGen, '主體', opts);
  if (obj && obj.kind !== 'text') {
    const w = checkRef(db, sp, obj.kind, obj.ref, d.objectGen, '客體', opts);
    why ??= w;
  }
  const sw = stanceWhy(db, sp, d, obj, subjectKind);
  why ??= sw;
  // Task 8：作品範圍是引用（帶作品的建立身分 workGen）；指到的不是作品就丟錯
  why ??= workWhy(db, sp, d.work, d.workGen);
  why ??= factRouteWhy(db, sp, d);
  // 要取代的舊事實：每一條都帶建立身分（supersedesGen，跟 supersedes 等長），用 refFact 核對。
  // 對不上、沒帶、或它的寫入被擱置：整筆擱置，不取代別人的事實；從來不存在或在別的空間：丟錯。
  // 取代的效果沿用舊語意（還沒失效的舊事實，valid_to 設成這筆的 validFrom）。
  const olds = [];
  (d.supersedes ?? []).forEach((oldId, i) => {
    const r = refFact(db, sp, oldId, d.supersedesGen?.[i], '要取代的事實');
    why ??= r.why ?? null;
    if (r.f) olds.push(r.f);
  });
  // 來源紀錄：帶建立身分（sourceEpisodeGen），用 refEpisode 核對。它的寫入被擱置、身分對不上或沒帶：擱置；從來不存在：丟錯。
  if (!blank(d.sourceEpisode)) {
    if (typeof d.sourceEpisode !== 'string') throw new Error(`sourceEpisode 要是紀錄的 id：${JSON.stringify(d.sourceEpisode)}`);
    why ??= refEpisode(db, sp, d.sourceEpisode, d.sourceEpisodeGen, '來源紀錄').why ?? null;
  }
  // 時間：引用的點要在清單裡、開始不晚於結束（另一台可能並行移除或移動了時間點）
  const tp = unitTimeProblem(db, sp, blank(d.validFrom) ? null : d.validFrom, blank(d.validTo) ? null : d.validTo);
  if (tp) why ??= [tp.problem === 'missing' ? 'fact_time_missing' : 'fact_time_inverted', null, `事實 ${d.factId}：${tp.detail}`];
  // 起訖的擺放：帶寫入當下所在的節點（validFromGen、validToGen）。點被移動過、移除後同 id 重新插入、或沒帶節點：擱置。
  for (const [v, node, what] of [[d.validFrom, d.validFromGen, '開始的時間點'], [d.validTo, d.validToGen, '結束的時間點']]) {
    why ??= pointWhy(db, sp, v, node, `事實 ${d.factId} ${what}`, opts, { missing: 'fact_time_missing', moved: 'fact_time_moved' });
  }
  // 取代會改舊事實的結束點：改完之後舊事實不能變成開始晚於結束（這筆的 validFrom 早於舊事實的 valid_from）
  for (const old of olds) {
    const bad = supersedeProblem(db, sp, old, d.validFrom);
    if (bad) why ??= ['fact_time_inverted', old.id, bad];
  }
  return { why, obj, subjectKind };
}

function insertFactV2(db, sp, d, op, { obj, subjectKind }, { status = 'active', heldBy = null } = {}) {
  const kind = obj?.kind ?? null;
  db.prepare(`INSERT INTO facts(id, space, subject_id, predicate, object_entity, object_text,
    object_fact, valid_from, valid_to, audience, source_episode, confidence, author, superseded_by, hlc,
    subject_kind, object_kind, object_ref, created_op, created_sig, own_valid_to, status, held_by, created_v, canon, work, source_ref_json, doc_state,
    stance, content_only, contradicts)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(d.factId, sp.id, d.subjectId, nul(d.predicate), kind === 'entity' ? obj.ref : null, obj?.text ?? null,
      kind === 'fact' ? obj.ref : null, nul(d.validFrom), nul(d.validTo), d.audience, nul(d.sourceEpisode),
      d.confidence ?? 1, nul(d.author), nul(op.hlc), subjectKind, kind, obj?.ref ?? null, String(op.id), contentSig(op), nul(d.validTo),
      status, nul(heldBy), Math.max(2, Number(op.v) || 2), nul(d.canon), nul(d.work), d.sourceRef == null ? null : JSON.stringify(d.sourceRef),
      d.docSync === 'pending' ? 'pending' : null, d.stance ?? 'fact', d.contentOnly ? 1 : 0, nul(d.contradicts));
  if (d.route != null && d.route !== '') db.prepare('UPDATE facts SET route = ? WHERE id = ?').run(d.route, d.factId);
  ftsSet(db, 'fact', d.factId, sp.id, [d.predicate, obj?.text].filter((x) => x != null && x !== '').join(' '));
}

// 版本 2 的 supersede（Task 7b，計畫 Task 7「7b 設計補充」第 2、3 點）：
//   data = { oldFactId, oldFactGen, at, atGen?, route, fact }；fact 的形狀同 remember 的 data（含 factId），新事實的開始就是 at。
// 依序：格式丟錯 → 舊事實（refFact：身分、被擱置、status = held）與新事實的引用核對、at 嚴格晚於舊事實的開始 → fact_clash → 其他擱置 →
//   建立新事實 → 舊事實已被取代或在 at 已不成立（supersedeBlocker）：新事實與事件 held，擱置成 double_supersede →
//   否則事件 active、refreshCache。被擱置在建立新事實之前的，不寫事實也不寫事件。
function supersede(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  const blank = (v) => v == null || v === '';
  for (const [k, v] of [['oldFactId', d.oldFactId], ['at', d.at]]) {
    if (typeof v !== 'string' || v === '') throw new Error(`supersede 的 ${k} 要是非空字串：${JSON.stringify(v)}`);
  }
  const nf = d.fact;
  if (nf === null || typeof nf !== 'object' || Array.isArray(nf)) throw new Error(`supersede 的 fact 要是物件：${JSON.stringify(nf)}`);
  if (!blank(nf.route)) throw new Error('路線寫在 supersede 上（route），不寫在新事實上');
  if (nf.validFrom !== undefined || nf.supersedes !== undefined || nf.supersedesGen !== undefined) {
    throw new Error('supersede 的新事實不能另給 validFrom 或 supersedes（新事實的開始就是 at）');
  }
  checkAudience(nf.audience);
  if (typeof nf.factId !== 'string' || nf.factId === '') throw new Error(`事實的 id 要是非空字串：${JSON.stringify(nf.factId)}`);
  const unknown = unknownRefKind(op);
  if (unknown !== null) return hold(db, op, 'fact_kind_unknown', null, `這個程式不認得的引用種類：${unknown}（較新版的程式寫的就升級；打錯的就選保留先到者）`);
  const old = refFact(db, sp, d.oldFactId, d.oldFactGen, '要取代的事實');
  const fd = { ...inheritStance(nf, old.f), validFrom: d.at, validFromGen: d.atGen };
  if (!blank(d.route)) { fd.route = d.route; fd.routeGen = d.routeGen; }
  if (old.f) { checkSameClass(old.f, fd); assertRouteTarget(old.f, d.route, '要取代的事實'); }
  if (old.f && old.f.valid_from === d.at) throw new Error(`取代的時間點跟事實 ${old.f.id} 的開始相同：同一時間點的改寫是更正，請用 correct`);
  // 第四輪、第五輪 C-1：明寫的作品要等於舊事實的作品（沒寫作品的舊格式操作照舊）
  if (old.f && canonRulesOn(sp) && !blank(nf.work)) {
    const ww = workMismatchWhy(old.f.work, nf.work);
    if (ww) throw new Error(ww);
  }
  const chk = factV2Check(db, sp, fd, opts);
  let why = old.why ?? null;
  why ??= chk.why;
  if (old.f && !blank(old.f.valid_from)) {
    const c = cmpAtOf(db, sp, old.f.valid_from, d.at);
    if (c === null || c >= 0) {
      why ??= ['fact_time_inverted', old.f.id, `取代的時間點 ${d.at} 不晚於事實 ${old.f.id} 的開始（${old.f.valid_from}）${c === null ? '，或比不出先後' : ''}`];
    }
  }
  const cur = db.prepare('SELECT created_op FROM facts WHERE id = ?').get(nf.factId);
  if (cur) return hold(db, op, 'fact_clash', cur.created_op, `事實 ${nf.factId} 已經存在（另一筆操作寫入的），這筆沒有寫入`);
  if (why) return hold(db, op, ...why);
  const ct = correctedTargetWhy(db, old.f.id, opts, { what: '要取代', ends: 'supersede' });
  if (ct) return hold(db, op, ...ct);

  if (!blank(d.route)) {
    const r = routeEndWhy(db, sp, old.f, d, '取代的時間點');
    if (r.why) return hold(db, op, ...r.why);
    if (r.superseded || r.ended) {
      return hold(db, op, 'route_double_supersede', old.f.id, `事實 ${old.f.id} 在這條路線上已經被取代，或在 ${d.at} 已經不成立；這筆取代擱置，新事實 ${nf.factId} 沒有寫入（只能保留先到者）`);
    }
    insertFactV2(db, sp, fd, op, chk);
    addEvent(db, { id: op.id, space: sp.id, factId: old.f.id, kind: 'supersede', route: d.route, at: d.at, byFact: nf.factId, status: 'active', op });
    return undefined;
  }
  const event = (status) => addEvent(db, { id: op.id, space: sp.id, factId: old.f.id, kind: 'supersede', at: d.at, byFact: nf.factId, status, op });
  const blocker = supersedeBlocker(db, old.f, d.at);
  if (blocker !== null) {
    insertFactV2(db, sp, fd, op, chk, { status: 'held', heldBy: op.id });
    event('held');
    return hold(db, op, 'double_supersede', blocker === 'own' ? old.f.id : blocker,
      `事實 ${old.f.id} 已經被取代，或在 ${d.at} 已經不成立（${blocker === 'own' ? '它自帶的結束' : `事件 ${blocker}`}）；這筆取代擱置，新事實 ${nf.factId} 不生效`);
  }
  insertFactV2(db, sp, fd, op, chk);
  event('active');
  refreshCache(db, old.f.id);
  return undefined;
}

// 版本 4 的 correct（Task 8，計畫 Task 8「7b 之後的更新」第 4 點）：同一個命題、同一個時間點的另一種說法（改的是設定本身，不是世界在之後改變）。
//   data = { oldFactId, oldFactGen, reason, audience, fact?, canon?, work?, workGen? }。fact 省略是只撤回（等級用 data.canon）；
//   給了 fact 時等級是 fact.canon，data.canon 不能另給。新事實沒給 validFrom 沿用舊事實的開始（用那個點現在的節點）；
//   作品範圍依序取 fact.work、data.work、舊事實的 work。route 一律丟錯，新事實不能帶 supersedes。
// 依序：格式丟錯 → fact_kind_unknown → 引用核對（舊事實、作品、新事實）→ fact_clash → 其他擱置 → 建立新事實 →
//   同一事實、同一個 work 值已有生效的更正：double_correct（against 是先到的更正事件）→
//   小說空間而這次的等級低於舊事實：canon_downgrade（against 是舊事實）→ 否則事件 active，work 為空時填舊事實的 corrected_by。
//   被擱置在建立新事實之前的，不寫事實也不寫事件；之後的，新事實與事件都留 held。
export function activeCorrect(db, factId, work, exceptOp = null) {
  return db.prepare(`SELECT * FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND work IS ? AND op_id IS NOT ?
    ORDER BY hlc, id LIMIT 1`).get(factId, nul(work), exceptOp) ?? null;
}

function correct(db, op, opts = {}) {
  const d = op.data ?? {};
  if (!(Number(op.v) >= 4)) throw new Error('correct 是版本 4 的操作（沒有 v 或版本較舊的 correct 是資料有誤）');
  const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  const blank = (v) => v == null || v === '';
  if (typeof d.oldFactId !== 'string' || d.oldFactId === '') throw new Error(`correct 的 oldFactId 要是非空字串：${JSON.stringify(d.oldFactId)}`);
  if (typeof d.reason !== 'string' || d.reason.trim() === '') throw new Error('correct 要給原因（reason）');
  checkAudience(d.audience);
  if (!blank(d.route)) throw new Error(ROUTE_CLOSED);
  const nf = d.fact ?? null;
  if (nf !== null && (typeof nf !== 'object' || Array.isArray(nf))) throw new Error(`correct 的 fact 要是物件：${JSON.stringify(nf)}`);
  if (nf) {
    if (!blank(nf.route)) throw new Error(ROUTE_CLOSED);
    if (nf.supersedes !== undefined || nf.supersedesGen !== undefined) throw new Error('correct 的新事實不能帶 supersedes（要取代請用 supersede）');
    if (d.canon !== undefined) throw new Error('有新事實時等級寫在新事實上（fact.canon），不另給 canon');
    checkAudience(nf.audience);
    if (typeof nf.factId !== 'string' || nf.factId === '') throw new Error(`事實的 id 要是非空字串：${JSON.stringify(nf.factId)}`);
  }
  checkCanon(sp, nf ? nf.canon : d.canon);
  const unknown = unknownRefKind(op);
  if (unknown !== null) return hold(db, op, 'fact_kind_unknown', null, `這個程式不認得的引用種類：${unknown}（較新版的程式寫的就升級；打錯的就選保留先到者）`);
  const old = refFact(db, sp, d.oldFactId, d.oldFactGen, '要更正的事實');
  let why = old.why ?? null;
  why ??= workWhy(db, sp, d.work, d.workGen);
  // 第四輪：更正的範圍不能比舊事實的作品寬（範圍的作品鏈要含舊事實的作品），不然新事實會出現在舊事實本來看不到的作品
  if (old.f && canonRulesOn(sp) && !blank(old.f.work) && !blank(d.work) && !workChain(db, d.work).includes(old.f.work)) {
    throw new Error(`更正的範圍（作品 ${d.work}）要是舊事實的作品（${old.f.work}）或以它為本的作品`);
  }
  let fd = null;
  let chk = null;
  if (nf) {
    fd = inheritStance(nf, old.f, { correct: true });
    if (!blank(fd.contradicts) && fd.contradictsGen === undefined && nf.contradicts === undefined) {
      fd.contradictsGen = db.prepare('SELECT created_op FROM facts WHERE id = ?').get(fd.contradicts)?.created_op;
    }
    if (fd.validFrom === undefined && old.f && !blank(old.f.valid_from)) {
      fd.validFrom = old.f.valid_from;
      const node = sp.time_axis === 'chapter' ? pointNode(db, sp.id, old.f.valid_from) : null;
      if (node != null) fd.validFromGen = node;
    }
    if (fd.work === undefined) {
      if (d.work != null) { fd.work = d.work; fd.workGen = d.workGen; }
      else if (old.f && old.f.work != null) {
        fd.work = old.f.work;
        fd.workGen = db.prepare('SELECT created_op FROM units WHERE id = ?').get(old.f.work)?.created_op;
      }
    }
    // 審查 I3：新事實的作品要等於更正的範圍（不分作品時等於舊事實的作品）；不然某部作品的設定會整條消失或出現兩種說法
    if (old.f && canonRulesOn(sp) && (fd.work ?? null) !== (d.work ?? old.f.work ?? null)) {
      throw new Error(`更正的新事實的作品（${fd.work ?? '不分作品'}）要等於這次更正的範圍（${d.work ?? old.f.work ?? '不分作品'}）`);
    }
    // 路線沿用舊事實的
    if (old.f && !blank(old.f.route)) { fd.route = old.f.route; fd.routeGen = routeRow(db, sp.id, old.f.route)?.created_op; }
    chk = factV2Check(db, sp, fd, opts);
    why ??= chk.why;
    const cur = db.prepare('SELECT created_op FROM facts WHERE id = ?').get(nf.factId);
    if (cur) return hold(db, op, 'fact_clash', cur.created_op, `事實 ${nf.factId} 已經存在（另一筆操作寫入的），這筆沒有寫入`);
  }
  if (why) return hold(db, op, ...why);

  const byFact = nf ? nf.factId : null;
  const event = (status) => addEvent(db, { id: op.id, space: sp.id, factId: old.f.id, kind: 'correct', byFact, work: d.work ?? null, status, op });
  const heldAs = (kind, against, detail) => {
    if (nf) insertFactV2(db, sp, fd, op, chk, { status: 'held', heldBy: op.id });
    event('held');
    return hold(db, op, kind, against, detail);
  };
  // 第三輪：範圍互相包含（不分作品與作品、原作與續作）的更正可以同時生效，查詢時最具體的範圍勝出（query.mjs 的 overridden）
  const first = activeCorrect(db, old.f.id, d.work ?? null, op.id);
  if (first) {
    return heldAs('double_correct', first.id, `事實 ${old.f.id} 在${d.work == null ? '不分作品的範圍' : `作品 ${d.work} 的範圍`}已經被更正（事件 ${first.id}）；`
      + `這筆更正擱置${nf ? `，新事實 ${nf.factId} 不生效` : ''}`);
  }
  if (canonRulesOn(sp)) {
    const mine = nf ? nf.canon : d.canon;
    if (rankOf(mine) < rankOf(old.f.canon)) {
      return heldAs('canon_downgrade', old.f.id, `這筆更正的等級（${mine ?? '未分級'}）低於事實 ${old.f.id} 目前的等級（${old.f.canon}）；擱置${nf ? `，新事實 ${nf.factId} 不生效` : ''}`);
    }
  }
  if (nf) insertFactV2(db, sp, fd, op, chk);
  event('active');
  if (d.work == null) db.prepare('UPDATE facts SET corrected_by = ? WHERE id = ?').run(String(op.id), old.f.id);
  if (nf) refreshCache(db, nf.factId); // 新事實沿用舊事實的終止（C1）
  return undefined;
}

// 章節軸比排名、日期軸比字串；章節軸有一端不在清單裡回 null。
function cmpAtOf(db, sp, a, b) {
  return cmpAtRank(rankFor(db, sp.id), a, b);
}

// 版本 1（不帶 v）的 invalidate：語意照舊（事實不存在就略過；已經有較早的結束就不改）。兩處收緊：
//   - 目標或 by 指的事實有寫入正被擱置、已被決定不採用：這筆失效跟著擱置成 fact_ref_held（不讓目標失效、不留懸空的 superseded_by，
//     也不再無聲略過）。只在有那種衝突紀錄時才發生。
//   - 只改同一個空間的事實。
// 版本 2（Store 在小說空間寫出）：{ factId, factGen, at, atGen?, by?, byGen? }
//   目標與 by 都用 refFact 核對建立身分：對不上、沒帶、或它的寫入被擱置 → fact_ref_held；從來不存在或在別的空間 → 丟錯（略過並警告）。
//   at 比對擺放（章節軸）：不在清單 → fact_time_missing；被重新擺放過 → fact_time_moved（改採後到者時放行）。
//   改完之後事實會變成開始晚於結束 → fact_time_inverted（對象欄是那條事實）。已經有較早的結束就照舊不改。
function invalidate(db, op, opts = {}) {
  const d = op.data ?? {};
  if (op.v >= 2) return invalidateV2(db, op, opts);
  for (const id of [d.factId, d.by]) {
    const c = heldFactWrite(db, op.space, id);
    if (c !== null) return hold(db, op, 'fact_ref_held', c, `事實 ${id} 有一筆寫入被擱置（還在待決定，或已經決定不寫入），這筆失效跟著擱置`);
  }
  for (const [id, what] of [[d.factId, '要失效'], [d.by, '取代它']]) {
    const where = otherSpaceFact(db, op.space, id);
    if (where !== null) return crossHold(db, op, id, where, what);
  }
  // 7b：照舊執行到 UPDATE 之後加一筆 end 事件；UPDATE 有改到列是 active，提早返回（事實不存在、已經有較早的結束）是 ignored
  const end = (status) => addEvent(db, { id: op.id, space: op.space, factId: d.factId, kind: 'end', at: d.at, byFact: d.by, status, op });
  const f = db.prepare('SELECT space, valid_to FROM facts WHERE id = ? AND space IS ?').get(nul(d.factId), nul(op.space));
  if (!f) { end('ignored'); return undefined; }
  const ct = correctedTargetWhy(db, d.factId, opts, { what: '要失效', ends: 'end' }); // Task 8 第二輪 C1（沒有更正事件時不會發生）
  if (ct) return hold(db, op, ...ct);
  const re = v1ReinsertWhy(db, op, opts, [[d.at, `事實 ${d.factId} 失效的時間點`]]);
  if (re) return hold(db, op, ...re); // 依排序約定，失效操作晚於該事實的建立；不存在代表資料有誤，略過
  if (f.valid_to != null && f.valid_to !== '' && cmpAt(db, f.space, f.valid_to, d.at) <= 0) { end('ignored'); return undefined; }
  db.prepare('UPDATE facts SET valid_to = ?, superseded_by = COALESCE(?, superseded_by) WHERE id = ?')
    .run(nul(d.at), nul(d.by), nul(d.factId));
  end('active');
  afterUpdate(db, d.factId);
  return undefined;
}

function invalidateV2(db, op, opts) {
  const d = op.data ?? {};
  const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  for (const [k, v] of [['factId', d.factId], ['at', d.at]]) {
    if (typeof v !== 'string' || v === '') throw new Error(`invalidate 的 ${k} 要是非空字串：${JSON.stringify(v)}`);
  }
  if (d.by != null && (typeof d.by !== 'string' || d.by === '')) throw new Error(`invalidate 的 by 要是事實的 id：${JSON.stringify(d.by)}`);
  const target = refFact(db, sp, d.factId, d.factGen, '要失效的事實');
  let why = target.why ?? null;
  if (d.by != null) why ??= refFact(db, sp, d.by, d.byGen, '取代它的事實').why ?? null;
  why ??= pointWhy(db, sp, d.at, d.atGen, `事實 ${d.factId} 失效的時間點`, opts, { missing: 'fact_time_missing', moved: 'fact_time_moved' });
  if (why) return hold(db, op, ...why);
  const ct = correctedTargetWhy(db, target.f.id, opts, { what: '要失效', ends: 'end' });
  if (ct) return hold(db, op, ...ct);
  const f = target.f;
  const blank = (v) => v == null || v === '';
  assertRouteTarget(f, d.route, '要失效的事實');
  if (!blank(d.route)) {
    const r = routeEndWhy(db, sp, f, d, '失效的時間點');
    if (r.why) return hold(db, op, ...r.why);
    if (unitTimeProblem(db, sp, blank(f.valid_from) ? null : f.valid_from, d.at)?.problem === 'inverted') {
      return hold(db, op, 'fact_time_inverted', f.id, `失效之後事實 ${f.id} 會變成開始（${f.valid_from}）晚於結束（${d.at}）`);
    }
    addEvent(db, { id: op.id, space: sp.id, factId: f.id, kind: 'end', route: d.route, at: d.at, byFact: d.by, status: r.ended ? 'ignored' : 'active', op });
    return undefined;
  }
  const end = (status) => addEvent(db, { id: op.id, space: sp.id, factId: f.id, kind: 'end', at: d.at, byFact: d.by, status, op });
  if (!blank(f.valid_to) && cmpAt(db, sp.id, f.valid_to, d.at) <= 0) { end('ignored'); return undefined; }
  const tp = unitTimeProblem(db, sp, blank(f.valid_from) ? null : f.valid_from, d.at);
  if (tp?.problem === 'inverted') {
    return hold(db, op, 'fact_time_inverted', f.id, `失效之後事實 ${f.id} 會變成開始（${f.valid_from}）晚於結束（${d.at}）`);
  }
  db.prepare('UPDATE facts SET valid_to = ?, superseded_by = COALESCE(?, superseded_by) WHERE id = ?').run(d.at, nul(d.by), f.id);
  end('active');
  afterUpdate(db, f.id);
  return undefined;
}

// ---- 待修復紀錄（Task 9）----
// mark_doc_synced：文件已經跟著事實改好。清掉 doc_state；有給 sourceRef 就換成新的出處（文件改過，引用的位置也變了）。
// 事實帶建立身分（factGen），用 refFact 核對：對不上、沒帶、它的寫入被擱置就擱置；從來不存在或在別的空間丟錯（略過）。
// 兩台各自標記同一條：依 (hlc, dev, id) 排序重播，後寫的出處為準；不給 sourceRef 的那筆不動出處。
function markDocSynced(db, op) {
  const d = op.data ?? {};
  const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  if (!canonRulesOn(sp)) throw new Error('只有小說空間的事實有待修復紀錄（mark_doc_synced）');
  if (typeof d.factId !== 'string' || d.factId === '') throw new Error(`mark_doc_synced 的 factId 要是非空字串：${JSON.stringify(d.factId)}`);
  if (d.sourceRef != null) checkSourceRef(sp, d.sourceRef);
  const t = refFact(db, sp, d.factId, d.factGen, '待修復的事實');
  if (t.why) return hold(db, op, ...t.why);
  db.prepare('UPDATE facts SET doc_state = NULL, source_ref_json = COALESCE(?, source_ref_json) WHERE id = ?')
    .run(d.sourceRef == null ? null : JSON.stringify(d.sourceRef), t.f.id);
  return undefined;
}

// ---- 合併 ----
// 某個 from 的合併狀態重算：只有一筆 active 才生效；多個不同對象 → 全部 pending 且不指向任何人。
function recomputeMerge(db, fromId) {
  const live = db.prepare(`SELECT id, to_id, status FROM merges WHERE from_id = ? AND status != 'undone'`).all(nul(fromId));
  const targets = new Set(live.map((m) => m.to_id));
  if (live.length === 0) {
    db.prepare('UPDATE entities SET merged_into = NULL WHERE id = ?').run(fromId);
  } else if (targets.size > 1) {
    db.prepare(`UPDATE merges SET status = 'pending' WHERE from_id = ? AND status = 'active'`).run(fromId);
    db.prepare('UPDATE entities SET merged_into = NULL WHERE id = ?').run(fromId);
  } else {
    // 同一對象的重複合併：全部視為 active
    db.prepare(`UPDATE merges SET status = 'active' WHERE from_id = ? AND status = 'pending'`).run(fromId);
    db.prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run([...targets][0], fromId);
  }
}

// 同一個合併 id 已經有一筆真的合併（不是 unmerge 先到留下的墓碑）：空間、from、to、reason 都相同就是同一筆（照舊補欄位）；
// 不同就擱置成 merge_clash（以前會靜默覆寫 merges 那一列，被覆寫的 from 卻還留著 merged_into）。
function merge(db, op) {
  const d = op.data;
  const row = db.prepare('SELECT status, space, from_id, to_id, reason FROM merges WHERE id = ?').get(nul(d.mergeId));
  if (row && row.from_id != null
    && (row.space !== nul(op.space) || row.from_id !== nul(d.fromId) || row.to_id !== nul(d.toId) || row.reason !== nul(d.reason))) {
    return holdOp(db, op, 'merge_clash', d.mergeId, `合併 ${d.mergeId} 已經存在（另一筆操作寫入的，內容不同），這筆沒有寫入`);
  }
  if (row) {
    // 先到的 unmerge 留下的墓碑：補欄位，狀態維持 undone
    db.prepare('UPDATE merges SET space = ?, from_id = ?, to_id = ?, reason = ?, hlc = ? WHERE id = ?')
      .run(nul(op.space), nul(d.fromId), nul(d.toId), nul(d.reason), nul(op.hlc), nul(d.mergeId));
  } else {
    db.prepare(`INSERT INTO merges(id, space, from_id, to_id, reason, status, hlc) VALUES (?,?,?,?,?,'active',?)`)
      .run(nul(d.mergeId), nul(op.space), nul(d.fromId), nul(d.toId), nul(d.reason), nul(op.hlc));
  }
  recomputeMerge(db, d.fromId);
}

function unmerge(db, op) {
  const d = op.data;
  const held = heldWrite(db, op.space, 'merge', d.mergeId);
  if (held !== null) return holdOp(db, op, 'merge_ref_held', held, `合併 ${d.mergeId} 有一筆寫入被擱置，認不出指的是哪一筆，這筆撤銷跟著擱置`);
  const row = db.prepare('SELECT from_id FROM merges WHERE id = ?').get(nul(d.mergeId));
  if (!row) {
    db.prepare(`INSERT INTO merges(id, space, status, hlc) VALUES (?,?,'undone',?)`).run(nul(d.mergeId), nul(op.space), nul(op.hlc));
    return;
  }
  db.prepare(`UPDATE merges SET status = 'undone' WHERE id = ?`).run(nul(d.mergeId));
  if (row.from_id != null) recomputeMerge(db, row.from_id);
}

function resolveMerge(db, op) {
  const held = heldWrite(db, op.space, 'merge', op.data?.keepMergeId);
  if (held !== null) return holdOp(db, op, 'merge_ref_held', held, `合併 ${op.data.keepMergeId} 有一筆寫入被擱置，認不出指的是哪一筆，這筆跟著擱置`);
  const keep = db.prepare('SELECT from_id, to_id FROM merges WHERE id = ?').get(nul(op.data.keepMergeId));
  if (!keep || keep.from_id == null) {
    // 依排序約定，保留的合併必先於此操作存在；缺少代表資料有誤。結果照舊（略過），留警告讓人看得到（第三輪 6）
    console.warn(`要保留的合併不存在，這筆選定略過：${op.data?.keepMergeId}（${op.id}）`);
    return;
  }
  db.prepare(`UPDATE merges SET status = 'undone' WHERE from_id = ? AND id != ? AND status != 'undone'`)
    .run(keep.from_id, nul(op.data.keepMergeId));
  db.prepare(`UPDATE merges SET status = 'active' WHERE id = ?`).run(nul(op.data.keepMergeId));
  db.prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(keep.to_id, keep.from_id);
}

// ---- 待決定衝突 ----
const CHOICES = ['keep_first', 'take_second', 'keep_both'];

// 處理函式簽名 (db, op, opts)：opts.retry === true 表示作者選了改採後到者，
// 只因並行才有的檢查（同名、from 不符）要跳過。回傳 'held' 表示這筆被擱置成衝突。
function resolveConflict(db, op, opts = {}) {
  const { conflictId, choice } = op.data ?? {};
  if (!CHOICES.includes(choice)) throw new Error(`未知的衝突選擇：${choice}`);
  const row = db.prepare('SELECT * FROM conflicts WHERE id = ? AND space IS ?').get(nul(conflictId), nul(op.space));
  // 衝突只能由同一個空間的解決操作解掉；空間不符當成找不到。解決時套用被擱置的操作一律用衝突紀錄自己的內容（含 space）。
  if (!row || row.status === 'resolved') {
    // 更早的操作晚到、整份重建後被擱置的對象換了，原本的選擇就不生效；新的衝突會再出現在待決定清單
    console.warn(`找不到待決定的衝突，這次選擇不生效：${conflictId}（${op.id}）`);
    return;
  }
  const other = () => {
    if (RESOLVERS[row.kind]) return RESOLVERS[row.kind](db, row, choice, op);
    if (choice !== 'take_second') return false; // keep_both 沒有專屬處理：維持待決定
    const held = JSON.parse(row.held_json);
    return HANDLERS[held.type](db, held, { retry: true }) !== 'held';
  };
  let done;
  if (choice === 'keep_first') {
    done = true;
  } else if (opts.declined?.has(row.id)) {
    // 作者之後對這筆選了保留先到者（不採用）：在那之前的其他選擇不得讓它生效。
    // 照常試一次（條件仍不符時衝突紀錄的理由會更新，跟當時一樣）；試了會生效就整個退回、維持待決定。
    db.exec('SAVEPOINT declined_retry');
    done = other();
    if (done) db.exec('ROLLBACK TO declined_retry');
    db.exec('RELEASE declined_retry');
    done = false;
  } else {
    done = other();
  }
  if (done) db.prepare(`UPDATE conflicts SET status = 'resolved', resolution = ? WHERE id = ?`).run(choice, row.id);
}

export const HANDLERS = {
  create_space: createSpace,
  ...timePointHandlers, // set_chapters 與四種時間點增量操作
  ...unitHandlers, // create_unit、update_unit、move_unit
  create_entity: createEntity,
  update_entity: updateEntity,
  add_alias: addAlias,
  log_episode: logEpisode,
  set_no_proactive: setNoProactive,
  remember,
  invalidate,
  supersede,
  correct,
  merge,
  unmerge,
  resolve_merge: resolveMerge,
  resolve_conflict: resolveConflict,
  mark_doc_synced: markDocSynced,
  ...decideHandlers, // Task 10：decide、reject、reopen（decide.mjs）
  ...routeHandlers, // create_route、update_route（routes.mjs）
  batch: applyBatch, // Task 11：批次操作（設計 5.11）
};

// ---- 批次操作（Task 11，設計 5.11） ----
// data = { label, ops: [{ type, space?, data, v? }] }。整批在 applyOp 的 SAVEPOINT 內依陣列順序套用。
// 子操作 i 的 id 是「批次 id:i」，hlc 是「批次 hlc#六位序號」：排在批次之後、同批內依序號（欄位時間戳靠它分先後，見 Review Focus 5），
// 比任何更晚的操作都早（更晚的操作 hlc 的毫秒或計數比較大）。applied 只記批次本身。
export const BATCH_FORBIDDEN = new Set(['batch', 'resolve_conflict']);
// 子操作序號的位數與筆數上限要一致（第三輪 I1）：序號固定六位，字串順序才等於數值順序（#1000000 會排在 #999999 前面）。
// 上限 999999 筆，最後一筆的序號是 999998。作者入口、同步進來的操作（isValidOp）、套用層都擋。
export const BATCH_SEQ_DIGITS = 6;
export const MAX_BATCH_OPS = 999999;
export function checkBatchCount(n, max = MAX_BATCH_OPS) {
  if (n > max) throw new Error(`批次超過 ${max} 筆，請分卷匯入`);
}
export function expandSub(op, sub, i) {
  const out = { id: `${op.id}:${i}`, dev: op.dev, hlc: `${op.hlc}#${String(i).padStart(BATCH_SEQ_DIGITS, '0')}`, type: sub.type,
    space: sub.space ?? op.space, data: sub.data, batch: op.id };
  if (sub.v !== undefined) out.v = sub.v;
  return out;
}
const isSub = (s) => s !== null && typeof s === 'object' && !Array.isArray(s);

// 只看操作本身：批次裡每筆子操作的格式（給 assertSupported 與套用共用）。資料有誤丟一般 Error（重播略過整批）。
export function batchSubs(op) {
  const subs = op.data?.ops;
  if (!Array.isArray(subs) || subs.length === 0) throw new Error('批次的 ops 要是非空陣列');
  checkBatchCount(subs.length);
  return subs.map((s, i) => {
    if (!isSub(s) || typeof s.type !== 'string') throw new Error(`第 ${i + 1} 筆：子操作要是有 type 的物件`);
    if (BATCH_FORBIDDEN.has(s.type)) throw new Error(`第 ${i + 1} 筆：批次裡不能有 ${s.type}`);
    if (s.data !== undefined && !isSub(s.data)) throw new Error(`第 ${i + 1} 筆：子操作的 data 要是物件`);
    return expandSub(op, s, i);
  });
}

// 重播時三種情況：子操作看不懂（assertSupported 先整批檢查過）→ 整批停下；資料有誤 → 整批回滾並略過（訊息帶第幾筆）；
// 因並行被擱置 → 只擱置那一筆，引用到它建立的紀錄的後續子操作一併擱置（batch_dependent），其餘照常。
function applyBatch(db, op, opts = {}) {
  const subs = batchSubs(op);
  const held = new Map(); // 'kind:id' → 擱置它的子操作 id
  subs.forEach((sub, i) => {
    const dep = referencedIds(sub).find((r) => held.has(r));
    let r;
    if (dep) {
      r = holdOp(db, sub, 'batch_dependent', held.get(dep), '這筆引用了同一批前面被擱置的子操作建立的紀錄；那一筆生效之後才能改採這筆');
    } else {
      const handler = HANDLERS[sub.type];
      try {
        r = opts.declined?.has(sub.id) ? applyDeclined(db, sub, handler, opts) : handler(db, sub, opts);
      } catch (e) {
        if (e instanceof UnsupportedOpError || e instanceof NewerDbError || e.infra) throw e;
        e.message = `第 ${i + 1} 筆（${sub.type}）：${e.message}`;
        throw e;
      }
    }
    if (r === 'held') for (const p of producedIds(sub)) if (!held.has(p)) held.set(p, sub.id);
  });
}

// 依賴者在同一批裡的全部上游（第二輪 I1）：同批、序號比它小、被擱置過（有衝突紀錄）、建立的紀錄被它引用的子操作。
// 從衝突紀錄裡同批子操作的內容還原，不只看 against（against 只記第一個）。依賴鏈上的中間者本身也是被擱置的子操作，一樣列進來。
function batchUpstreams(db, row, held) {
  const m = typeof held.batch === 'string' ? held.id.slice(held.batch.length + 1) : null;
  if (m == null || !/^\d+$/.test(m)) return row.against != null ? [row.against] : [];
  const prefix = `${held.batch}:`;
  const refs = new Set(referencedIds(held));
  const out = [];
  for (const r of db.prepare('SELECT id, held_json FROM conflicts WHERE substr(id, 1, ?) = ? AND id != ?').all(prefix.length, prefix, row.id)) {
    const j = r.id.slice(prefix.length);
    if (!/^\d+$/.test(j) || Number(j) >= Number(m)) continue;
    let sib;
    try { sib = JSON.parse(r.held_json); } catch { continue; }
    if (producedIds(sib).some((p) => refs.has(p))) out.push(r.id);
  }
  return out;
}

// batch_dependent 的決議：任何一個批內上游還在待決、或被保留先到者（不採用）時，改採後到者維持待決；
// 上游都已經生效就在 SAVEPOINT 裡照一般寫入重套（所有檢查照查），又被擱置或資料有誤就退回、維持待決並寫下理由。
RESOLVERS.batch_dependent = (db, row, choice) => {
  if (choice !== 'take_second') return false;
  const held = JSON.parse(row.held_json);
  const note = (msg) => { db.prepare('UPDATE conflicts SET detail = ? WHERE id = ?').run(msg, row.id); return false; };
  const ups = batchUpstreams(db, row, held);
  const blocked = ups.some((id) => {
    const up = db.prepare('SELECT status, resolution FROM conflicts WHERE id = ?').get(id);
    return up && (up.status !== 'resolved' || up.resolution === 'keep_first');
  });
  if (blocked) return note('上游的子操作還沒全部生效（待決或不採用），這次選擇不生效（維持待決）');
  db.exec('SAVEPOINT bd_resolve');
  db.prepare("UPDATE conflicts SET kind = '_retry' WHERE id = ?").run(row.id);
  let r;
  try {
    r = HANDLERS[held.type](db, held, {});
  } catch (e) {
    db.exec('ROLLBACK TO bd_resolve');
    db.exec('RELEASE bd_resolve');
    return note(`重查時發現資料有誤（${e.message}），這次選擇不生效（維持待決）`);
  }
  if (r === 'held') {
    db.exec('ROLLBACK TO bd_resolve');
    db.exec('RELEASE bd_resolve');
    return note('重查時又會被擱置，這次選擇不生效（維持待決）');
  }
  db.prepare('UPDATE conflicts SET kind = ? WHERE id = ?').run(row.kind, row.id);
  db.exec('RELEASE bd_resolve');
  return true;
};

// corrected_target 的決議（Task 8 第二輪 C1；決議限制表）：keep_both 不適用。take_second 在 SAVEPOINT 裡把整筆操作重新套一次
// （所有檢查照常重查；取代、失效、remember.supersedes 對不分作品已被更正的事實放行，新事實沿用這次的終止），
// 又被擱置（任何理由）或資料有誤就整個退回、維持待決並把理由寫進說明。
RESOLVERS.corrected_target = (db, row, choice) => {
  if (choice !== 'take_second') return false;
  const held = JSON.parse(row.held_json);
  const note = (msg) => {
    db.prepare('UPDATE conflicts SET detail = ? WHERE id = ?').run(msg, row.id);
    return false;
  };
  db.exec('SAVEPOINT ct_resolve');
  // 重套時又被擱置的理由要讀得到：hold 只在種類不同時改寫說明，先把種類換成暫時值（退回或成功後都還原）
  db.prepare("UPDATE conflicts SET kind = '_retry' WHERE id = ?").run(row.id);
  let r;
  try {
    r = HANDLERS[held.type](db, held, { retry: true, acceptCorrected: true });
  } catch (e) {
    db.exec('ROLLBACK TO ct_resolve');
    db.exec('RELEASE ct_resolve');
    return note(`重查時發現資料有誤（${e.message}），這次選擇不生效（維持待決）`);
  }
  if (r === 'held') {
    const c = db.prepare('SELECT kind, detail FROM conflicts WHERE id = ?').get(row.id);
    db.exec('ROLLBACK TO ct_resolve');
    db.exec('RELEASE ct_resolve');
    return note(`重查沒過（${c?.kind}）：${c?.detail ?? ''}；這次選擇不生效（維持待決）`);
  }
  db.prepare('UPDATE conflicts SET kind = ? WHERE id = ?').run(row.kind, row.id);
  db.exec('RELEASE ct_resolve');
  return true;
};

// 本程式支援的操作格式版本。沒有 v 欄的操作是版本 1。版本 3 是版本 2 加上新的引用欄位（registry.mjs 的 V3_FIELDS），
// 套用層對 2 與 3 用同一套語意，差別只在讓只懂版本 2 的程式停下。版本 4（Task 8）：等級、作品範圍、出處與 correct（registry.mjs 的 V4_FIELDS、V4_WHEN），
// 套用層對 2 到 4 用同一套語意（新欄位沒出現就等於沒給），差別只在讓只懂到版本 3 的程式停下。
// 版本 5：說詞與信念（beliefs.mjs），只有用到那些欄位的操作才寫。
// 版本 6：路線（routes.mjs），只有用到路線的操作才寫。
export const OP_VERSION = 6;

// 看得到操作但看不懂（格式版本高於程式支援，或類型不認得）：必須停下，不可略過、不可記成已處理。
// 跟「看得懂但資料有誤」（一般 Error，重播時略過並警告）分開。
export class UnsupportedOpError extends Error {
  constructor(op, reason, where) {
    const v = op?.v === undefined ? '1' : JSON.stringify(op.v);
    const loc = where ? `（${where.file} 第 ${where.line} 行）` : '';
    super(`看不懂操作 ${op?.id}（${op?.type}，格式版本 ${v}）${loc}：${reason}。`
      + `可能需要升級 mycelium 再開啟（目前這版只支援到格式版本 ${OP_VERSION}，升級後這筆操作會自動套用）；`
      + '若這筆不是較新版本寫的，則是資料有誤，需要修復那一行');
    this.name = 'UnsupportedOpError';
    this.opId = String(op?.id);
    this.opType = String(op?.type);
    this.opV = op?.v === undefined ? 1 : op.v;
    this.op = op;
    this.reason = reason;
    this.where = where ?? null;
  }
}

// 純函式：這筆操作程式看不看得懂。只看操作本身（v、type），不看資料庫、不看 applied。
// 沒有 v 欄視為版本 1；明示的 v 只要不是「1 到 OP_VERSION 的整數」、或類型不在處理表，一律看不懂，
// 丟 UnsupportedOpError（不略過、不記 applied）。
export function assertSupported(op, where) {
  const v = op.v === undefined ? 1 : op.v;
  if (!Number.isInteger(v) || v < 1 || v > OP_VERSION) {
    throw new UnsupportedOpError(op, `操作格式版本 ${JSON.stringify(v)} 不在支援的範圍（1 到 ${OP_VERSION} 的整數）`, where);
  }
  if (!Object.hasOwn(HANDLERS, op.type)) throw new UnsupportedOpError(op, `未知的操作類型：${op.type}`, where);
  // 批次：子操作看不懂，整批停下（開啟、補套、重建前的整體檢查也會擋到）。子操作格式有誤不在這裡處理（套用時當資料有誤略過）。
  if (op.type === 'batch' && Array.isArray(op.data?.ops)) {
    op.data.ops.forEach((s, i) => { if (isSub(s) && typeof s.type === 'string') assertSupported(expandSub(op, s, i), where); });
  }
}

// ---- 保留先到者是永久的決議 ----
// 作者對一筆被擱置的操作選了保留先到者，就是決定「這筆操作不採用」。這個決議跨重播有效：之後整份重播時，
// 就算當初擋住它的條件消失了（例如引用種類後來登記了、更早的操作晚到讓衝突的對象換了），它也不會生效。
// 對所有衝突種類一體適用。回傳操作紀錄裡被決定不採用的操作 id：有一筆 keep_first 的解決操作指著它、
// 兩筆在同一個空間、解決操作排在它之後。只看操作紀錄本身，每台裝置算出來一樣。
// resolve_conflict 不會被擱置，不在此列。create_space 只有清單部分會被擱置，不採用的也只有清單（applyDeclined）。
export function declinedOps(ops) {
  const byId = new Map();
  for (const op of ops) {
    if (!op || typeof op.id !== 'string') continue;
    byId.set(op.id, op);
    // 批次的子操作也可能被擱置、被決定不採用（衝突 id 是子操作 id）
    if (op.type === 'batch' && Array.isArray(op.data?.ops)) {
      op.data.ops.forEach((s, i) => { if (isSub(s) && typeof s.type === 'string') byId.set(`${op.id}:${i}`, expandSub(op, s, i)); });
    }
  }
  const out = new Set();
  for (const r of ops) {
    if (r?.type !== 'resolve_conflict' || r.data?.choice !== 'keep_first') continue;
    const x = byId.get(r.data.conflictId);
    // resolve_conflict 不會被擱置。create_space 帶清單時清單部分會被擱置（time_list_overwrite），一樣能被永久不採用（第四輪 I2）
    if (!x || x.type === 'resolve_conflict') continue;
    // 先後看整筆操作的全序：子操作比的是所屬批次（第三輪 M1）。子操作 hlc 帶的 #序號 只用來排同批內的欄位，
    // 拿它比會讓同 hlc、靠 id 排在批次之後的決議被誤判成排在子操作之前。
    if (nul(x.space) !== nul(r.space) || compareOps(typeof x.batch === 'string' ? byId.get(x.batch) ?? x : x, r) >= 0) continue;
    out.add(x.id);
  }
  return out;
}

// 套用一筆被決定不採用的操作：照常試一次，它自己被擱置就留著那筆衝突紀錄（種類是原本的）；
// 不會被擱置（會生效）就整個退回，改留一筆通用種類的衝突紀錄。兩種情況後面那筆 keep_first 都會把它結案。
// 操作本身無效（丟錯）照舊往外丟，由重播略過。
function applyDeclined(db, op, handler, opts) {
  db.exec('SAVEPOINT declined_op');
  let result;
  try {
    result = handler(db, op, opts);
  } catch (e) {
    db.exec('ROLLBACK TO declined_op');
    db.exec('RELEASE declined_op');
    throw e;
  }
  if (result === 'held' && db.prepare('SELECT 1 AS x FROM conflicts WHERE id = ?').get(op.id)) {
    db.exec('RELEASE declined_op');
    return 'held';
  }
  db.exec('ROLLBACK TO declined_op');
  db.exec('RELEASE declined_op');
  // create_space 被擱置的只有清單那部分：不採用的也只是清單，名稱、種類照寫（跟清單被擱置時一樣），空間照樣存在（第四輪 I2）
  if (op.type === 'create_space') handler(db, op, { ...opts, declineList: true });
  return holdOp(db, op, DECLINED, null, '作者已經決定不採用這筆操作（保留先到者）；當初擋住它的理由現在不成立，但決議照舊有效');
}

// opts.declined：被決定不採用的操作 id（declinedOps 算的）。重播、補套、重建都會帶；單獨套用一筆時可以不帶。
export function applyOp(db, op, opts = {}) {
  assertSupported(op);
  const handler = HANDLERS[op.type];
  db.exec('SAVEPOINT apply_op');
  try {
    assertDbNotNewer(db);
    if (db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get(nul(op.id))) {
      db.exec('RELEASE apply_op');
      return undefined;
    }
    const result = opts.declined?.has(op.id) ? applyDeclined(db, op, handler, opts) : handler(db, op, opts);
    db.prepare('INSERT INTO applied(op_id, hlc) VALUES (?,?)').run(nul(op.id), nul(op.hlc));
    db.exec('RELEASE apply_op');
    return result; // 'held' 表示這筆被擱置成待決定衝突（Store 寫入時用來擋下自己寫出的衝突）
  } catch (e) {
    db.exec('ROLLBACK TO apply_op');
    db.exec('RELEASE apply_op');
    throw e;
  }
}
