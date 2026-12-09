// Task 11：每種操作「建立了哪些紀錄」「引用了哪些紀錄」，給批次操作判斷批內的依賴（設計 5.11）。
// 回傳 'kind:id' 字串陣列（依欄位宣告的順序、去重）。kind：space、time_point、unit、entity、alias、episode、fact、merge、conflict。
// 只看操作本身，不看資料庫。引用的對象實際在不在、身分對不對，由各操作的套用層核對；這裡只用來找「引用到批內被擱置的紀錄」。

const one = (out, kind, id) => { if (typeof id === 'string' && id !== '') out.push(`${kind}:${id}`); };
const many = (out, kind, ids) => { if (Array.isArray(ids)) for (const id of ids) one(out, kind, id); };
const chapterIds = (out, list) => {
  if (!Array.isArray(list)) return;
  for (const c of list) one(out, 'time_point', c !== null && typeof c === 'object' ? c.id : c);
};

// remember 形狀的事實（remember 的 data、supersede 與 correct 的 data.fact）引用的對象
function factRefs(out, d) {
  if (!d || typeof d !== 'object') return;
  if (d.subject && typeof d.subject === 'object') one(out, d.subject.kind, d.subject.id);
  else one(out, d.subjectKind === 'unit' ? 'unit' : 'entity', d.subjectId);
  one(out, 'entity', d.objectEntity);
  one(out, 'fact', d.objectFact);
  if (d.object && typeof d.object === 'object' && d.object.kind !== 'text') one(out, d.object.kind, d.object.id);
  many(out, 'fact', d.supersedes);
  one(out, 'episode', d.sourceEpisode);
  one(out, 'time_point', d.validFrom);
  one(out, 'time_point', d.validTo);
  one(out, 'unit', d.work);
}

const UNIT_VALUE = { present: 'entity', time_from: 'time_point', time_to: 'time_point' };
const factId = (out, d) => one(out, 'fact', d.factId);

// 每種操作：[建立, 引用]，各是 (out, data, op) => void。
export const OPREFS = {
  create_space: [(o, d, op) => { one(o, 'space', op.space); chapterIds(o, d.chapters); }, () => {}],
  set_chapters: [(o, d) => chapterIds(o, d.chapters), () => {}],
  insert_time_point: [(o, d) => one(o, 'time_point', d.id), (o, d) => { one(o, 'time_point', d.after); one(o, 'time_point', d.before); }],
  update_time_point: [() => {}, (o, d) => one(o, 'time_point', d.id)],
  move_time_point: [() => {}, (o, d) => { one(o, 'time_point', d.id); one(o, 'time_point', d.after); one(o, 'time_point', d.before); }],
  remove_time_point: [() => {}, (o, d) => one(o, 'time_point', d.id)],
  create_unit: [(o, d) => one(o, 'unit', d.unitId), (o, d) => {
    one(o, 'unit', d.parent); one(o, 'unit', d.basedOn); many(o, 'entity', d.present);
    one(o, 'time_point', d.timeFrom); one(o, 'time_point', d.timeTo); one(o, 'unit', d.afterUnit);
  }],
  update_unit: [() => {}, (o, d) => {
    one(o, 'unit', d.unitId);
    const k = UNIT_VALUE[d.field];
    if (k) Array.isArray(d.value) ? many(o, k, d.value) : one(o, k, d.value);
  }],
  move_unit: [() => {}, (o, d) => { one(o, 'unit', d.unitId); one(o, 'unit', d.parent); one(o, 'unit', d.fromParent); one(o, 'unit', d.afterUnit); }],
  create_entity: [(o, d) => one(o, 'entity', d.entityId), () => {}],
  update_entity: [() => {}, (o, d) => one(o, 'entity', d.entityId)],
  add_alias: [(o, d) => one(o, 'alias', d.aliasId), (o, d) => one(o, 'entity', d.entityId)],
  log_episode: [(o, d) => one(o, 'episode', d.episodeId), (o, d) => { one(o, 'time_point', d.at); many(o, 'entity', d.entityIds); }],
  remember: [factId, factRefs],
  invalidate: [() => {}, (o, d) => { factId(o, d); one(o, 'time_point', d.at); one(o, 'fact', d.by); }],
  supersede: [(o, d) => one(o, 'fact', d.fact?.factId), (o, d) => { one(o, 'fact', d.oldFactId); one(o, 'time_point', d.at); factRefs(o, d.fact); }],
  correct: [(o, d) => one(o, 'fact', d.fact?.factId), (o, d) => { one(o, 'fact', d.oldFactId); one(o, 'unit', d.work); factRefs(o, d.fact); }],
  mark_doc_synced: [() => {}, factId],
  decide: [() => {}, factId],
  reject: [() => {}, factId],
  reopen: [() => {}, factId],
  merge: [(o, d) => one(o, 'merge', d.mergeId), (o, d) => { one(o, 'entity', d.fromId); one(o, 'entity', d.toId); }],
  unmerge: [() => {}, (o, d) => one(o, 'merge', d.mergeId)],
  resolve_merge: [() => {}, (o, d) => one(o, 'merge', d.keepMergeId)],
  resolve_conflict: [() => {}, (o, d) => one(o, 'conflict', d.conflictId)],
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
