// Task 11：每種操作「建立了哪些紀錄」「引用了哪些紀錄」，給批次操作判斷批內的依賴（設計 5.11）。
// 回傳 'kind:id' 字串陣列（依欄位宣告的順序、去重）。kind：space、time_point、unit、entity、alias、episode、fact、merge、conflict。
// 時間點的 id 只在一個空間裡唯一（兩個空間都可以有 x），鍵寫成 'time_point:["空間","id"]'（第二輪 I3）；
// 其餘種類的 id 全庫唯一（資料表主鍵只有 id），鍵不帶空間。
// 只看操作本身，不看資料庫。引用的對象實際在不在、身分對不對，由各操作的套用層核對；這裡只用來找「引用到批內被擱置的紀錄」。

const one = (out, kind, id) => { if (typeof id === 'string' && id !== '') out.push(`${kind}:${id}`); };
const many = (out, kind, ids) => { if (Array.isArray(ids)) for (const id of ids) one(out, kind, id); };
const tp = (out, op, id) => { if (typeof id === 'string' && id !== '') out.push(`time_point:${JSON.stringify([op.space ?? null, id])}`); };
const tps = (out, op, ids) => { if (Array.isArray(ids)) for (const id of ids) tp(out, op, id); };
const chapterIds = (out, op, list) => {
  if (!Array.isArray(list)) return;
  for (const c of list) tp(out, op, c !== null && typeof c === 'object' ? c.id : c);
};

// remember 形狀的事實（remember 的 data、supersede 與 correct 的 data.fact）引用的對象
function factRefs(out, d, op) {
  if (!d || typeof d !== 'object') return;
  const ref = (kind, id) => (kind === 'time_point' ? tp(out, op, id) : one(out, kind, id));
  if (d.subject && typeof d.subject === 'object') ref(d.subject.kind, d.subject.id);
  else one(out, d.subjectKind === 'unit' ? 'unit' : 'entity', d.subjectId);
  one(out, 'entity', d.objectEntity);
  one(out, 'fact', d.objectFact);
  if (d.object && typeof d.object === 'object' && d.object.kind !== 'text') ref(d.object.kind, d.object.id);
  many(out, 'fact', d.supersedes);
  one(out, 'episode', d.sourceEpisode);
  tp(out, op, d.validFrom);
  tp(out, op, d.validTo);
  one(out, 'unit', d.work);
  one(out, 'route', d.route);
}

const UNIT_VALUE = { present: 'entity', time_from: 'time_point', time_to: 'time_point' };
const factId = (out, d) => one(out, 'fact', d.factId);

// 每種操作：[建立, 引用]，各是 (out, data, op) => void。
export const OPREFS = {
  create_space: [(o, d, op) => { one(o, 'space', op.space); chapterIds(o, op, d.chapters); }, () => {}],
  set_chapters: [(o, d, op) => chapterIds(o, op, d.chapters), () => {}],
  insert_time_point: [(o, d, op) => tp(o, op, d.id), (o, d, op) => { tp(o, op, d.after); tp(o, op, d.before); }],
  update_time_point: [() => {}, (o, d, op) => tp(o, op, d.id)],
  move_time_point: [() => {}, (o, d, op) => { tp(o, op, d.id); tp(o, op, d.after); tp(o, op, d.before); }],
  remove_time_point: [() => {}, (o, d, op) => tp(o, op, d.id)],
  create_unit: [(o, d, op) => one(o, 'unit', d.unitId), (o, d, op) => {
    one(o, 'unit', d.parent); one(o, 'unit', d.basedOn); many(o, 'entity', d.present);
    tp(o, op, d.timeFrom); tp(o, op, d.timeTo); one(o, 'unit', d.afterUnit); one(o, 'route', d.route);
  }],
  create_route: [(o, d) => one(o, 'route', d.routeId), (o, d, op) => { one(o, 'route', d.parent); tp(o, op, d.forkAt); one(o, 'unit', d.forkUnit); }],
  update_route: [() => {}, (o, d) => one(o, 'route', d.routeId)],
  update_unit: [() => {}, (o, d, op) => {
    one(o, 'unit', d.unitId);
    const k = UNIT_VALUE[d.field];
    if (k === 'time_point') Array.isArray(d.value) ? tps(o, op, d.value) : tp(o, op, d.value);
    else if (k) Array.isArray(d.value) ? many(o, k, d.value) : one(o, k, d.value);
  }],
  move_unit: [() => {}, (o, d, op) => { one(o, 'unit', d.unitId); one(o, 'unit', d.parent); one(o, 'unit', d.fromParent); one(o, 'unit', d.afterUnit); }],
  create_entity: [(o, d, op) => one(o, 'entity', d.entityId), () => {}],
  update_entity: [() => {}, (o, d, op) => one(o, 'entity', d.entityId)],
  add_alias: [(o, d, op) => one(o, 'alias', d.aliasId), (o, d, op) => one(o, 'entity', d.entityId)],
  log_episode: [(o, d, op) => one(o, 'episode', d.episodeId), (o, d, op) => { tp(o, op, d.at); many(o, 'entity', d.entityIds); }],
  set_no_proactive: [() => {}, (o, d) => { if (d.kind === 'fact' || d.kind === 'episode') one(o, d.kind, d.refId); }],
  remember: [factId, (o, d, op) => factRefs(o, d, op)],
  invalidate: [() => {}, (o, d, op) => { factId(o, d); tp(o, op, d.at); one(o, 'fact', d.by); one(o, 'route', d.route); }],
  supersede: [(o, d, op) => one(o, 'fact', d.fact?.factId), (o, d, op) => { one(o, 'fact', d.oldFactId); tp(o, op, d.at); one(o, 'route', d.route); factRefs(o, d.fact, op); }],
  correct: [(o, d, op) => one(o, 'fact', d.fact?.factId), (o, d, op) => { one(o, 'fact', d.oldFactId); one(o, 'unit', d.work); factRefs(o, d.fact, op); }],
  mark_doc_synced: [() => {}, factId],
  decide: [() => {}, factId],
  reject: [() => {}, factId],
  reopen: [() => {}, factId],
  merge: [(o, d, op) => one(o, 'merge', d.mergeId), (o, d, op) => { one(o, 'entity', d.fromId); one(o, 'entity', d.toId); }],
  unmerge: [() => {}, (o, d, op) => one(o, 'merge', d.mergeId)],
  resolve_merge: [() => {}, (o, d, op) => one(o, 'merge', d.keepMergeId)],
  resolve_conflict: [() => {}, (o, d, op) => one(o, 'conflict', d.conflictId)],
  // 批次：建立＝每筆子操作建立的；引用＝子操作引用、而且不是批內前面的子操作建立的
  batch: [(o, d, op) => { for (const s of subsOf(d, op)) o.push(...producedIds(s)); }, (o, d, op) => {
    const made = new Set();
    for (const s of subsOf(d, op)) {
      for (const r of referencedIds(s)) if (!made.has(r)) o.push(r);
      for (const p of producedIds(s)) made.add(p);
    }
  }],
};

function subsOf(d, op) {
  return (Array.isArray(d.ops) ? d.ops : []).filter((s) => s !== null && typeof s === 'object')
    .map((s) => ({ ...s, space: s.space ?? op.space }));
}

function collect(op, which) {
  const e = OPREFS[op?.type];
  if (!e) throw new Error(`未知的操作類型：${op?.type}`);
  const out = [];
  const d = op.data && typeof op.data === 'object' ? op.data : {};
  e[which](out, d, op);
  return [...new Set(out)];
}

export const producedIds = (op) => collect(op, 0);
export const referencedIds = (op) => collect(op, 1);
