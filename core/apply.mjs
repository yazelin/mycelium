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
import { nul, RESOLVERS } from './registry.mjs';
import { timePointHandlers, applyList } from './timepoints.mjs';
import { unitHandlers, unitTimeProblem, hold } from './units.mjs';
import { REF_KINDS, knownKind, checkRef, refFact, legacyObject, objectOf, unknownRefKind } from './refs.mjs';

const AUDIENCE_RE = /^(public|(person|group|role):.+)$/u;

function checkAudience(a) {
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
  if (d.chapters != null) return applyList(db, op, d.chapters);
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
  db.prepare(`INSERT OR IGNORE INTO aliases(id, space, entity_id, alias, alias_key, platform, is_handle, conflict, audience)
    VALUES (?,?,?,?,?,?,?,0,?)`).run(nul(d.aliasId), nul(op.space), nul(d.entityId), nul(d.alias), key, platform, handle, audience);
  if (handle) {
    const others = db.prepare(`SELECT id FROM aliases WHERE space = ? AND platform IS ? AND is_handle = 1
      AND alias_key = ? AND entity_id != ?`).all(nul(op.space), platform, key, nul(d.entityId));
    if (others.length) {
      const mark = db.prepare('UPDATE aliases SET conflict = 1 WHERE id = ?');
      mark.run(d.aliasId);
      for (const o of others) mark.run(o.id);
    }
  }
  ftsSet(db, 'alias', d.aliasId, op.space, d.alias);
}

// ---- 事件與事實 ----
function logEpisode(db, op) {
  const d = op.data;
  checkAudience(d.audience);
  db.prepare(`INSERT OR IGNORE INTO episodes(id, space, at, source, audience, body, entity_ids_json, hlc)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(nul(d.episodeId), nul(op.space), nul(d.at), nul(d.source), d.audience, nul(d.body),
      JSON.stringify(d.entityIds ?? []), nul(op.hlc));
  ftsSet(db, 'episode', d.episodeId, op.space, d.body);
}

// 版本 1（不帶 v）的 remember：語意照舊，不檢查引用與時間（加了會改變舊操作的重播結果）。
// 新欄位由舊欄位推出：主體一律是實體；客體的種類依 objectEntity、objectFact、objectText 的順序取第一個非空的。
// 版本 2 的 remember 走 rememberV2（引用的種類、身分、時間點都在套用層檢查）。
function remember(db, op, opts = {}) {
  if (op.v === 2) return rememberV2(db, op, opts);
  const d = op.data;
  checkAudience(d.audience);
  const obj = legacyObject(d);
  db.prepare(`INSERT OR IGNORE INTO facts(id, space, subject_id, predicate, object_entity, object_text,
    object_fact, valid_from, valid_to, audience, source_episode, confidence, author, superseded_by, hlc,
    subject_kind, object_kind, object_ref, created_op)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,'entity',?,?,?)`)
    .run(nul(d.factId), nul(op.space), nul(d.subjectId), nul(d.predicate), nul(d.objectEntity), nul(d.objectText),
      nul(d.objectFact), nul(d.validFrom), nul(d.validTo), d.audience, nul(d.sourceEpisode),
      d.confidence ?? 1, nul(d.author), nul(op.hlc), obj.kind, nul(obj.ref), String(op.id));
  // 被取代的舊事實依約定已存在；若不存在，UPDATE 不影響任何列，略過是安全的。
  for (const oldId of d.supersedes ?? []) {
    db.prepare(`UPDATE facts SET valid_to = ?, superseded_by = ? WHERE id = ? AND (valid_to IS NULL OR valid_to = '')`)
      .run(nul(d.validFrom), nul(d.factId), nul(oldId));
  }
  ftsSet(db, 'fact', d.factId, op.space,
    [d.predicate, d.objectText].filter((x) => x != null && x !== '').join(' '));
}

// 版本 2 的 remember（設計 5.10，欄位與衝突種類見 refs.mjs）。
// 先做會丟錯的檢查（格式、從來不存在的引用），再判斷要不要擱置；被擱置的操作之後重試時不該才發現資料有誤。
// opts.retry：作者對被擱置的這筆選了改採後到者，只跳過「時間點被重新擺放過」那項比對，其餘照查。
function rememberV2(db, op, opts = {}) {
  const d = op.data ?? {};
  checkAudience(d.audience);
  const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  if (typeof d.factId !== 'string' || d.factId === '') throw new Error(`事實的 id 要是非空字串：${JSON.stringify(d.factId)}`);
  const subjectKind = d.subjectKind ?? 'entity';
  if (!knownKind(subjectKind)) throw new Error(`未知的引用種類：${subjectKind}`);
  if (!REF_KINDS[subjectKind].asSubject) throw new Error(`這種引用不能當主體：${subjectKind}`);
  const obj = objectOf(d);
  const blank = (v) => v == null || v === '';
  for (const v of [d.validFrom, d.validTo]) {
    if (!blank(v) && typeof v !== 'string') throw new Error(`事實的時間要是字串：${JSON.stringify(v)}`);
  }
  if (d.supersedes != null && (!Array.isArray(d.supersedes) || d.supersedes.some((x) => typeof x !== 'string' || x === ''))) {
    throw new Error(`supersedes 要是事實 id 的陣列：${JSON.stringify(d.supersedes)}`);
  }

  let why = checkRef(db, sp, subjectKind, d.subjectId, d.subjectGen, '主體', opts);
  if (obj && obj.kind !== 'text') {
    const w = checkRef(db, sp, obj.kind, obj.ref, d.objectGen, '客體', opts);
    why ??= w;
  }
  // 要取代的舊事實：要在這個空間。它的寫入被擱置的話跟著擱置（照舊語意它「不存在就不影響任何列」，取代的效果會無聲消失）。
  // 這一欄沿用舊語意、只認 id；帶建立身分的取代是 Task 7 的 supersede 操作。
  for (const oldId of d.supersedes ?? []) {
    const old = db.prepare('SELECT space, created_op FROM facts WHERE id = ?').get(oldId);
    if (old && old.space !== sp.id) throw new Error(`要取代的事實不在這個空間：${oldId}`);
    const w = old ? null : refFact(db, sp, oldId, undefined, '要取代的事實').why;
    why ??= w;
  }
  // 時間：引用的點要在清單裡、開始不晚於結束（另一台可能並行移除或移動了時間點）
  const tp = unitTimeProblem(db, sp, blank(d.validFrom) ? null : d.validFrom, blank(d.validTo) ? null : d.validTo);
  if (tp) why ??= [tp.problem === 'missing' ? 'fact_time_missing' : 'fact_time_inverted', null, `事實 ${d.factId}：${tp.detail}`];
  // 同一個 id 已經有事實：只能保留先到者（不比內容、不合併）
  const cur = db.prepare('SELECT created_op FROM facts WHERE id = ?').get(d.factId);
  if (cur) return hold(db, op, 'fact_clash', cur.created_op, `事實 ${d.factId} 已經存在（另一筆操作寫入的），這筆沒有寫入`);
  if (why) return hold(db, op, ...why);

  const kind = obj?.kind ?? null;
  db.prepare(`INSERT INTO facts(id, space, subject_id, predicate, object_entity, object_text,
    object_fact, valid_from, valid_to, audience, source_episode, confidence, author, superseded_by, hlc,
    subject_kind, object_kind, object_ref, created_op)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?)`)
    .run(d.factId, sp.id, d.subjectId, nul(d.predicate), kind === 'entity' ? obj.ref : null, obj?.text ?? null,
      kind === 'fact' ? obj.ref : null, nul(d.validFrom), nul(d.validTo), d.audience, nul(d.sourceEpisode),
      d.confidence ?? 1, nul(d.author), nul(op.hlc), subjectKind, kind, obj?.ref ?? null, String(op.id));
  for (const oldId of d.supersedes ?? []) {
    db.prepare(`UPDATE facts SET valid_to = ?, superseded_by = ? WHERE id = ? AND (valid_to IS NULL OR valid_to = '')`)
      .run(nul(d.validFrom), d.factId, oldId);
  }
  ftsSet(db, 'fact', d.factId, sp.id, [d.predicate, obj?.text].filter((x) => x != null && x !== '').join(' '));
  return undefined;
}

function invalidate(db, op) {
  const d = op.data;
  const f = db.prepare('SELECT space, valid_to FROM facts WHERE id = ?').get(nul(d.factId));
  if (!f) return; // 依排序約定，失效操作晚於該事實的建立；不存在代表資料有誤，略過
  if (f.valid_to != null && f.valid_to !== '' && cmpAt(db, f.space, f.valid_to, d.at) <= 0) return;
  db.prepare('UPDATE facts SET valid_to = ?, superseded_by = COALESCE(?, superseded_by) WHERE id = ?')
    .run(nul(d.at), nul(d.by), nul(d.factId));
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

function merge(db, op) {
  const d = op.data;
  const row = db.prepare('SELECT status FROM merges WHERE id = ?').get(nul(d.mergeId));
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
  const row = db.prepare('SELECT from_id FROM merges WHERE id = ?').get(nul(d.mergeId));
  if (!row) {
    db.prepare(`INSERT INTO merges(id, space, status, hlc) VALUES (?,?,'undone',?)`).run(nul(d.mergeId), nul(op.space), nul(op.hlc));
    return;
  }
  db.prepare(`UPDATE merges SET status = 'undone' WHERE id = ?`).run(nul(d.mergeId));
  if (row.from_id != null) recomputeMerge(db, row.from_id);
}

function resolveMerge(db, op) {
  const keep = db.prepare('SELECT from_id, to_id FROM merges WHERE id = ?').get(nul(op.data.keepMergeId));
  if (!keep || keep.from_id == null) return; // 依排序約定，保留的合併必先於此操作存在；缺少時略過
  db.prepare(`UPDATE merges SET status = 'undone' WHERE from_id = ? AND id != ? AND status != 'undone'`)
    .run(keep.from_id, nul(op.data.keepMergeId));
  db.prepare(`UPDATE merges SET status = 'active' WHERE id = ?`).run(nul(op.data.keepMergeId));
  db.prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(keep.to_id, keep.from_id);
}

// ---- 待決定衝突 ----
const CHOICES = ['keep_first', 'take_second', 'keep_both'];

// 處理函式簽名 (db, op, opts)：opts.retry === true 表示作者選了改採後到者，
// 只因並行才有的檢查（同名、from 不符）要跳過。回傳 'held' 表示這筆被擱置成衝突。
function resolveConflict(db, op) {
  const { conflictId, choice } = op.data ?? {};
  if (!CHOICES.includes(choice)) throw new Error(`未知的衝突選擇：${choice}`);
  const row = db.prepare('SELECT * FROM conflicts WHERE id = ? AND space IS ?').get(nul(conflictId), nul(op.space));
  // 衝突只能由同一個空間的解決操作解掉；空間不符當成找不到。解決時套用被擱置的操作一律用衝突紀錄自己的內容（含 space）。
  if (!row || row.status === 'resolved') {
    // 更早的操作晚到、整份重建後被擱置的對象換了，原本的選擇就不生效；新的衝突會再出現在待決定清單
    console.warn(`找不到待決定的衝突，這次選擇不生效：${conflictId}（${op.id}）`);
    return;
  }
  let done;
  if (choice === 'keep_first') {
    done = true;
  } else if (RESOLVERS[row.kind]) {
    done = RESOLVERS[row.kind](db, row, choice, op);
  } else if (choice === 'take_second') {
    const held = JSON.parse(row.held_json);
    done = HANDLERS[held.type](db, held, { retry: true }) !== 'held';
  } else {
    done = false; // keep_both 沒有專屬處理：維持待決定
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
  remember,
  invalidate,
  merge,
  unmerge,
  resolve_merge: resolveMerge,
  resolve_conflict: resolveConflict,
};

// 本程式支援的操作格式版本。沒有 v 欄的操作是版本 1。
export const OP_VERSION = 2;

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
  // 引用種類是可以往上加的登記表：操作用了這個程式沒登記的種類，一樣是看不懂（可能是較新版寫的）
  const kind = unknownRefKind(op);
  if (kind !== null) throw new UnsupportedOpError(op, `未知的引用種類：${kind}`, where);
}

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
    const result = handler(db, op, opts);
    db.prepare('INSERT INTO applied(op_id, hlc) VALUES (?,?)').run(nul(op.id), nul(op.hlc));
    db.exec('RELEASE apply_op');
    return result; // 'held' 表示這筆被擱置成待決定衝突（Store 寫入時用來擋下自己寫出的衝突）
  } catch (e) {
    db.exec('ROLLBACK TO apply_op');
    db.exec('RELEASE apply_op');
    throw e;
  }
}
