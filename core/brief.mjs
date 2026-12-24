// 動筆前檢查與伏筆（設計 5.6、5.7、第六節）。只讀，不寫操作、不呼叫模型；同一份資料每次輸出逐字相同。
//   規則：type 是 rule 的實體，摘要是規則本文，用「適用於」（客體是人物、敘事單位或作品）標範圍。
//   伏筆：type 是 thread 的實體，「埋於」「收於」的客體是敘事單位，「預計收於」是敘事單位或時間點，「棄用」寫原因。
//   讀者已知：主體是敘事單位的「揭露」事實。
// 裁剪原則：先過濾、再排序、最後才套上限；裁掉幾筆、去哪裡查完整的，一律寫出來，不悄悄截斷。
import { cmpTime } from './time.mjs';
import { unitOrder, workOf, workChain } from './units.mjs';
import { nameKey } from './names.mjs';
import { framed, isBelief, BELIEF_WORD } from './beliefs.mjs';
import { renderObject, timeText, scanNames, listConflicts, proposedEnds, listRepairs, wholeSeen } from './query.mjs';
import { context, entityIn, versions, statementsOf, mindsOn } from './casebook.mjs';

const get = (store, sql, ...p) => store.db.prepare(sql).get(...p);
const all = (store, sql, ...p) => store.db.prepare(sql).all(...p);
const blank = (v) => v == null || v === '';
const cmpId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const NO_PLACE = '缺少敘事位置，未檢查';

// 敘事單位的 id 或標題（同一個空間裡標題剛好一個才認）。
function unitIn(store, space, ref) {
  const u = typeof ref === 'string' ? get(store, 'SELECT * FROM units WHERE id = ? AND space = ?', ref, space) : null;
  if (u) return u;
  const key = typeof ref === 'string' ? nameKey(ref) : '';
  const hits = key === '' ? [] : all(store, 'SELECT * FROM units WHERE space = ? ORDER BY id', space).filter((x) => nameKey(x.title) === key);
  if (hits.length > 1) throw new Error(`有 ${hits.length} 個敘事單位的標題都是「${ref}」，請改給 id：${hits.map((x) => x.id).join('、')}`);
  if (!hits.length) throw new Error(`找不到敘事單位：${ref}`);
  return hits[0];
}

// 書裡的先後，以 q 為準。續作的前作整部都算在前面；不在作品鏈上的作品不算。
function readingOrder(store, space, q) {
  const pos = new Map(unitOrder(store.db, space).map((id, i) => [id, i]));
  const chain = workChain(store.db, workOf(store.db, q.id));
  const above = new Set();
  for (let u = q; u?.parent != null && !above.has(u.parent);) {
    above.add(u.parent);
    u = get(store, 'SELECT id, parent FROM units WHERE id = ?', u.parent);
  }
  const works = new Map();
  const workAt = (id) => { if (!works.has(id)) works.set(id, chain.indexOf(workOf(store.db, id))); return works.get(id); };
  const title = (id) => get(store, 'SELECT title FROM units WHERE id = ?', id)?.title ?? id;
  return {
    title,
    contains: (id) => above.has(id), // 只寫到章、部那一層，分不出在這一場之前還是之後
    before: (id) => pos.has(id) && !above.has(id) && (workAt(id) > 0 || (workAt(id) === 0 && pos.get(id) < pos.get(q.id))),
    // 由前到後排：前作在前
    compare: (a, b) => workAt(b) - workAt(a) || (pos.get(a) ?? -1) - (pos.get(b) ?? -1),
  };
}

const unitObject = (f) => (f.object_kind === 'unit' ? f.object_ref : null);
const nowTrue = (f) => blank(f.valid_to); // 伏筆的安排、讀者知道什麼不跟故事時間走，只看目前有效的那一版

// 伏筆。回 { open, plantHere }：open 是在 q 之前埋下、進到這一場時還沒收、沒棄用的；plantHere 是預定在這一場埋的。
function threadsAt(c, q, order) {
  const { store } = c;
  const mine = new Map();
  for (const f of c.facts) {
    const id = c.person(f);
    if (id == null || !nowTrue(f) || !['埋於', '預計收於', '收於', '棄用'].includes(f.predicate)) continue;
    if (!mine.has(id)) mine.set(id, []);
    mine.get(id).push(f);
  }
  const open = [];
  const plantHere = [];
  const threads = all(store, "SELECT id, name, summary FROM entities WHERE space = ? AND type = 'thread' AND merged_into IS NULL ORDER BY id", c.space);
  const unplaced = [];
  for (const t of threads) {
    const fs = mine.get(t.id) ?? [];
    const of = (p) => fs.filter((f) => f.predicate === p);
    if (of('棄用').length) continue;
    const planted = of('埋於').map(unitObject).filter((x) => x != null).sort(order.compare);
    const closed = of('收於').map(unitObject).filter((x) => x != null);
    if (closed.some((u) => order.before(u))) continue;
    const label = `${t.name}${t.summary ? `：${t.summary}` : ''}`;
    if (!planted.length) { unplaced.push({ entityId: t.id, name: t.name }); continue; }
    const first = planted.find((u) => order.before(u) || order.contains(u));
    if (first === undefined) {
      if (planted.includes(q.id)) plantHere.push({ entityId: t.id, name: t.name, state: 'plant', text: `這一場要埋：${label}` });
      continue;
    }
    const due = of('預計收於')[0] ?? null;
    const dueUnit = due ? unitObject(due) : null;
    const dueTime = due?.object_kind === 'time_point' ? due.object_ref : null;
    const overdue = dueUnit != null ? order.before(dueUnit)
      : dueTime != null && !blank(q.time_from) && cmpTime(c.sp, dueTime, q.time_from) < 0;
    const here = closed.includes(q.id) || dueUnit === q.id;
    const dueText = dueUnit != null ? order.title(dueUnit) : dueTime != null ? timeText(store, c.sp, dueTime) : due ? renderObject(store, due, c.isVisible).text : null;
    open.push({ entityId: t.id, name: t.name, plantedIn: first, dueUnitId: dueUnit, dueAt: dueTime, state: overdue ? 'overdue' : here ? 'close' : 'open',
      text: `${overdue ? '【逾期】' : here ? '【這一場要收】' : ''}${label}（埋於 ${order.title(first)}；${dueText != null ? `預計收於 ${dueText}` : '沒寫預計在哪收'}）` });
  }
  const rank = { overdue: 0, close: 1, open: 2 };
  open.sort((a, b) => rank[a.state] - rank[b.state] || order.compare(a.plantedIn, b.plantedIn) || cmpId(a.entityId, b.entityId));
  return { open, plantHere, unplaced };
}

// 查一個敘事單位時還沒收的伏筆（逾期的在前）。unitId 可以給標題。
export function openThreads(store, space, { unitId, audiences, work } = {}) {
  if (unitId == null) throw new Error('要給敘事單位（unitId）：看的是寫到這一場時還有哪些沒收');
  const q = unitIn(store, space, unitId);
  const c = context(store, space, { audiences, work: work ?? workOf(store.db, q.id) ?? undefined }, 'open_threads');
  const r = threadsAt(c, q, readingOrder(store, space, q));
  const lines = [`【伏筆】寫到「${q.title ?? q.id}」時`, ...[...r.plantHere, ...r.open].map((t) => `- ${t.text}`)];
  if (lines.length === 1) lines.push('- 沒有未收的伏筆');
  if (r.unplaced.length) lines.push(`- 沒寫埋在哪裡，沒列入：${r.unplaced.map((t) => t.name).join('、')}`);
  return { ...r, text: lines.join('\n') };
}

// 各段筆數上限與保底；沒有列的段不裁。順序是字數超過時從尾端裁的先後（設計 6.3）。
const LIMIT = { states: 12, relations: 4, minds: 10, gaps: 20, threads: 10, reader: 10, review: 10 };
const TRIM = ['reader', 'threads', 'review', 'relations', 'states', 'minds', 'gaps'];
const FLOOR = 3;
const TITLE = { rules: '一、規則與紅線', states: '二、在場的人現在的狀態', relations: '三、在場的人之間', minds: '四、各人知道、以為、懷疑、不知道的事與說過的話', gaps: '五、資訊落差',
  threads: '六、伏筆', reader: '七、讀者已經知道的', review: '八、待審閱' };
const HOWTO = { states: 'get_entity', relations: 'get_entity 或 neighbors', minds: 'knowledge_of', gaps: 'who_knows（一次問一件事）', threads: 'open_threads',
  reader: 'get_unit（看前面各場的「揭露」）', review: 'list_review、list_conflicts、list_repairs' };
const CANON_RANK = { decided: 0, source: 1, derived: 2, proposed: 3 };

export function sceneBrief(store, space, { unitId, beforeUnitId, at, present = [], topics = [], factIds = [], audiences, work, maxChars = 4000 } = {}) {
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error('maxChars 要是正整數');
  if (unitId != null && beforeUnitId != null) throw new Error('unitId 與 beforeUnitId 擇一');
  for (const [k, v] of Object.entries({ present, topics, factIds })) if (!Array.isArray(v)) throw new Error(`${k} 要是陣列`);
  const unit = unitId != null ? unitIn(store, space, unitId) : null;
  const place = unit ?? (beforeUnitId != null ? unitIn(store, space, beforeUnitId) : null);
  at = blank(at) ? unit?.time_from ?? null : at;
  work ??= place ? workOf(store.db, place.id) ?? undefined : undefined;
  if (work == null) { // 混著列會把各作品互相矛盾的版本當成同時成立
    const n = get(store, "SELECT count(*) AS n FROM units WHERE space = ? AND kind = 'work'", space).n;
    if (n > 1) throw new Error(`這個空間有 ${n} 部作品，要給敘事單位或作品（work）`);
  }
  const c = context(store, space, { audiences, work, at }, 'scene_brief');
  const why = []; // 不完整的原因

  // 在場者、主題：id 或名稱
  const byName = (t) => { const k = nameKey(t); return k === '' ? [] : [...scanNames(store, space, '', new Set([k]), c.isVisible)]; };
  const who = (ref) => {
    if (typeof ref !== 'string' || ref === '') throw new Error(`在場者要是人物的 id 或名稱：${JSON.stringify(ref)}`);
    if (get(store, 'SELECT 1 AS x FROM entities WHERE id = ? AND space = ?', ref, space)) return entityIn(c, ref);
    const hits = byName(ref);
    if (hits.length !== 1) throw new Error(hits.length ? `有 ${hits.length} 個人物叫「${ref}」，請改給 id：${hits.join('、')}` : `找不到在場者：${ref}`);
    return hits[0];
  };
  const people = [...new Set([...(unit?.present_json ? JSON.parse(unit.present_json) : []), ...present].map(who))];
  if (!people.length) throw new Error('缺少在場者：敘事單位沒有 present，呼叫時也沒有補，不猜');
  const P = new Set(people);
  const S = new Set();
  const unknownTopics = [];
  for (const t of topics) {
    const hits = typeof t === 'string' && get(store, 'SELECT 1 AS x FROM entities WHERE id = ? AND space = ?', t, space) ? [entityIn(c, t)] : byName(String(t));
    if (hits.length) for (const h of hits) S.add(h); else unknownTopics.push(String(t));
  }
  const Q = new Set();
  for (const id of factIds) {
    const f = c.fact(id);
    if (!f || !wholeSeen(store, f, c.isVisible)) throw new Error('找不到關注的事實，或你沒有權限');
    for (const v of versions(c, id)) Q.add(v);
  }

  // ---- 相關分級與排序（設計 6.3）----
  const inner = (f) => { let g = f; for (let i = 0; g?.object_fact && i < 6; i++) g = c.fact(g.object_fact) ?? null; return g ?? f; };
  const ends = (f) => [c.person(f), f.object_entity ? store.resolve(f.object_entity) : null].filter((x) => x != null);
  const grade = (f) => {
    const g = inner(f);
    const e = ends(g);
    if (Q.has(g.id) || Q.has(f.id) || e.some((x) => S.has(x)) || (g === f && ends(f).some((x) => S.has(x)))) return 0;
    return (g === f ? e.length === 2 && e.every((x) => P.has(x)) : e.some((x) => P.has(x))) ? 1 : 2;
  };
  const near = (a, b) => { // 生效點離現在近的在前；沒有時間的最後
    if (blank(a.valid_from) || blank(b.valid_from)) return (blank(a.valid_from) ? 1 : 0) - (blank(b.valid_from) ? 1 : 0);
    return -cmpTime(c.sp, a.valid_from, b.valid_from);
  };
  const order = (a, b) => grade(a) - grade(b) || (CANON_RANK[a.canon] ?? 4) - (CANON_RANK[b.canon] ?? 4) || near(a, b) || cmpId(a.id, b.id);
  const tag = (f) => `${f.canon === 'proposed' ? '（未定案）' : ''}${c.review(f)}`;
  const say = (f) => `${f.predicate}：${renderObject(store, f, c.isVisible).text}${c.note(f)}${blank(f.valid_from) ? '' : `（自 ${timeText(store, c.sp, f.valid_from)}）`}${tag(f)}`;
  const quote = (f) => `${framed(f) ? '說法' : ''}「${c.sentence(f)}」`;

  const sec = { rules: [], states: [], relations: [], minds: [], gaps: [], threads: [], reader: [], review: [] };
  const cut = Object.fromEntries(Object.keys(LIMIT).map((k) => [k, 0]));
  const take = (k, rows, n = LIMIT[k]) => { cut[k] += Math.max(0, rows.length - n); sec[k].push(...rows.slice(0, n)); };
  const active = c.facts.filter(c.active);

  // 一、規則。沒寫「適用於」的規則無從判斷範圍：照列並標明，漏掉紅線比多看一條嚴重
  const levels = new Set();
  for (let u = place; u && !levels.has(u.id); u = u.parent == null ? null : get(store, 'SELECT * FROM units WHERE id = ?', u.parent)) levels.add(u.id);
  if (work != null) for (const w of c.isVisible.scope.chain ?? []) levels.add(w);
  for (const r of all(store, "SELECT id, name, summary FROM entities WHERE space = ? AND type = 'rule' AND merged_into IS NULL ORDER BY id", space)) {
    const own = c.facts.filter((f) => c.person(f) === r.id);
    const scope = own.filter((f) => f.predicate === '適用於');
    const hit = scope.filter((f) => c.active(f) && (levels.has(unitObject(f)) || (f.object_entity && (P.has(store.resolve(f.object_entity)) || S.has(store.resolve(f.object_entity))))));
    if (scope.length && !hit.length) continue;
    const body = own.filter((f) => f.predicate !== '適用於' && c.active(f) && !isBelief(f.stance)).sort(order).map((f) => `${f.predicate}：${renderObject(store, f, c.isVisible).text}${tag(f)}`);
    const to = [...new Set(hit.map((f) => renderObject(store, f, c.isVisible).text))];
    sec.rules.push({ entityId: r.id, scoped: scope.length > 0,
      text: `${r.name}${r.summary ? `：${r.summary}` : ''}${body.length ? `；${body.join('；')}` : ''}${to.length ? `（適用於 ${to.join('、')}）` : '（沒寫適用範圍）'}` });
  }

  // 二、三：在場的人的狀態、彼此的關係
  const pairs = new Map();
  const solo = new Map(people.map((id) => [id, []]));
  for (const f of active) {
    if (isBelief(f.stance) || f.predicate === '說') continue; // 第四段列
    const id = c.person(f);
    const o = f.object_entity ? store.resolve(f.object_entity) : null;
    if (P.has(id) && P.has(o) && id !== o) {
      const k = [id, o].sort().join('|');
      if (!pairs.has(k)) pairs.set(k, []);
      pairs.get(k).push(f);
    } else if (P.has(id)) solo.get(id).push(f);
    else if (P.has(o)) solo.get(o).push(f); // 別人對他的關係也是他的狀態（例如「丁 追捕 甲」）
  }
  const byRow = (a, b) => order(a.f, b.f);
  const strip = ({ f, ...r }) => r;
  for (const id of people) {
    take('states', solo.get(id).sort(order).map((f) => ({ entityId: id, factId: f.id, f, text: c.person(f) === id ? `${c.name(id)}　${say(f)}` : `${c.name(id)}　（${c.name(c.person(f))}）${say(f)}` })));
  }
  for (const k of [...pairs.keys()].sort()) {
    take('relations', pairs.get(k).sort(order).map((f) => ({ factId: f.id, f, text: `${c.name(c.person(f))}　${say(f)}` })));
  }
  // 每人各有上限；排成重要的在前，之後從尾端裁才不會整個人被裁掉
  for (const k of ['states', 'relations']) sec[k] = sec[k].sort(byRow).map(strip);

  // 四、想法與說過的話（跟事實不符的在前）
  const minds = [];
  for (const id of people) {
    const own = c.beliefs.filter((f) => c.person(f) === id).sort(order)
      .map((f) => ({ entityId: id, factId: f.id, f, text: `${c.name(id)}　${BELIEF_WORD[f.stance]}：${renderObject(store, f, c.isVisible).text}${c.note(f)}${tag(f)}` }));
    const said = statementsOf(c, id).map((r) => ({ entityId: id, factId: r.factId, f: c.fact(r.factId), bad: r.falseTo != null, text: `${c.name(id)}　說過：${r.text}` }))
      .sort((a, b) => Number(b.bad) - Number(a.bad) || byRow(a, b));
    cut.minds += Math.max(0, own.length + said.length - LIMIT.minds);
    minds.push(...[...said.filter((r) => r.bad), ...own, ...said.filter((r) => !r.bad)].slice(0, LIMIT.minds).map((r, i) => ({ ...r, i })));
  }
  sec.minds = minds.sort((a, b) => a.i - b.i || people.indexOf(a.entityId) - people.indexOf(b.entityId)).map(({ f, bad, i, ...r }) => r);

  // 七要先算：讀者知道哪些，第五段也要標
  const reading = place ? readingOrder(store, space, place) : null;
  const shownTo = place ? c.facts.filter((f) => f.subject_kind === 'unit' && f.predicate === '揭露' && nowTrue(f)) : [];
  const told = shownTo.filter((f) => reading.before(f.subject_id));
  const toldIds = new Set(told.filter((f) => f.object_fact).flatMap((f) => [...versions(c, f.object_fact)]));

  // 五、資訊落差：同一個命題，在場的人狀態不同，而且至少一人知道、以為或懷疑
  const props = new Map();
  for (const b of c.beliefs) {
    if (!P.has(c.person(b))) continue;
    const g = c.fact(b.object_fact);
    if (!g || isBelief(g.stance)) continue; // 「以為別人不知道」這類在第四段，不當成一件事來比
    const x = c.contradicted(g.id) ?? g;
    const same = versions(c, x.id);
    const key = [...same].sort()[0];
    if (!props.has(key)) props.set(key, c.facts.find((f) => same.has(f.id)) ?? x);
  }
  const gaps = [];
  for (const x of props.values()) {
    const m = mindsOn(c, x, { unit, list: people });
    const by = new Map(people.map((id) => [id, []]));
    for (const [k, rows] of Object.entries(m)) for (const r of rows) by.get(r.entityId)?.push(r.aboutOpposite ? `${k}Opposite` : k);
    const kinds = new Set([...by.values()].map((v) => [...v].sort().join('+')));
    const has = (...ks) => [...by.values()].some((v) => v.some((k) => ks.includes(k)));
    if (kinds.size < 2 || !has('known', 'believed', 'believedOpposite', 'suspects', 'suspectsOpposite')) continue;
    const kind = has('known') && has('believedOpposite') ? 0 : has('known') && has('unaware', 'closed') ? 1 : has('known') && has('suspects', 'suspectsOpposite') ? 2 : has('unrecorded') ? 3 : 2;
    const WORD = { known: '知道', believed: '相信這個說法', believedOpposite: '誤信相反的說法', suspects: '懷疑是這樣', suspectsOpposite: '懷疑是相反的說法', unaware: '不知道', unawareOpposite: '不知道有相反的說法', closed: '不知道（知情名單完整）', unrecorded: '未記錄' };
    const groups = new Map();
    for (const [id, ks] of by) { const w = [...new Set(ks)].map((k) => WORD[k] ?? k).join('、'); groups.set(w, [...(groups.get(w) ?? []), c.name(id)]); }
    const reader = place ? (toldIds.has(x.id) ? '；讀者：已揭露' : '；讀者：還沒揭露') : '';
    gaps.push({ factId: x.id, kind, f: x, states: Object.fromEntries(by), text: `${quote(x)}——${[...groups].map(([w, ns]) => `${ns.join('、')}：${w}`).join('；')}${reader}` });
  }
  gaps.sort((a, b) => grade(a.f) - grade(b.f) || a.kind - b.kind || (CANON_RANK[a.f.canon] ?? 4) - (CANON_RANK[b.f.canon] ?? 4) || cmpId(a.factId, b.factId));
  take('gaps', gaps.map(({ f, kind, ...r }) => r));

  // 六、七
  let unplaced = [];
  if (place) {
    const t = threadsAt(c, place, reading);
    unplaced = t.unplaced;
    take('threads', [...t.plantHere, ...t.open]);
    const touches = (f) => { // 揭露的說法跟在場者的真相相反時也算有關
      const g = inner(f);
      const x = framed(g) ? c.contradicted(g.id) : null;
      return Q.has(g.id) || Q.has(f.object_fact) || [...ends(g), ...(x ? ends(x) : [])].some((e) => P.has(e) || S.has(e));
    };
    const what = (f) => (f.object_fact ? quote(c.fact(f.object_fact)) : renderObject(store, f, c.isVisible).text);
    const here = shownTo.filter((f) => f.subject_id === place.id).sort((a, b) => cmpId(a.id, b.id))
      .map((f) => ({ factId: f.object_fact ?? f.id, unitId: f.subject_id, text: `這一場要揭露：${what(f)}` }));
    const past = told.filter(touches).sort((a, b) => grade(a) - grade(b) || reading.compare(b.subject_id, a.subject_id) || cmpId(a.id, b.id))
      .map((f) => ({ factId: f.object_fact ?? f.id, unitId: f.subject_id, text: `${what(f)}（${reading.title(f.subject_id)}）` }));
    take('reader', [...here, ...past]);
  } else {
    why.push('缺少敘事位置，伏筆與讀者已知沒有檢查');
  }

  // 八、待審閱：只列跟在場者、主題、關注事實有關的
  const about = (id) => { const f = c.fact(id); return !!f && (Q.has(id) || ends(f).some((x) => P.has(x) || S.has(x)) || ends(inner(f)).some((x) => P.has(x) || S.has(x))); };
  const line = (id) => { const f = c.fact(id); return wholeSeen(store, f, c.isVisible) ? quote(f) : `事實 ${id}`; };
  const begunEvent = (id) => { // 查詢時間點之後才發生的改動不提
    const t = get(store, 'SELECT at FROM fact_events WHERE id = ?', id)?.at;
    return c.at == null || blank(t) || cmpTime(c.sp, t, c.at) <= 0;
  };
  take('review', [
    ...listConflicts(store, space, { status: 'pending', audiences }).filter((x) => x.facts.some(about))
      .map((x) => ({ kind: 'conflict', factIds: x.facts, text: `待決衝突（${x.kind}）：${x.facts.filter(about).map(line).join('、')}` })),
    ...active.filter((f) => f.needs_review && about(f.id)).sort(order).map((f) => ({ kind: 'needs_review', factIds: [f.id], text: `引用的設定已被更正：${quote(f)}` })),
    ...proposedEnds(store, space, audiences).filter((e) => about(e.oldFactId) && begunEvent(e.eventId)).map((e) => ({ kind: 'proposed_ends_higher', factIds: [e.oldFactId], text: `未定案的改動結束了較高等級的設定：${line(e.oldFactId)}` })),
    ...listRepairs(store, space, { audiences }).filter((f) => about(f.id)).map((f) => ({ kind: 'repair', factIds: [f.id], text: `設定文件還沒跟著改：${line(f.id)}` })),
  ]);

  if (blank(at)) why.push('缺少故事時間點，用的是目前最新的狀態');
  if (unknownTopics.length) why.push(`未辨識主題：${unknownTopics.join('、')}`);
  if (unplaced.length) why.push(`這些伏筆沒寫埋在哪裡，沒列入：${unplaced.map((t) => t.name).join('、')}`);

  // ---- 輸出與裁剪 ----
  const head = `【動筆前檢查】${unit ? `${unit.title ?? unit.id}　` : ''}${blank(at) ? '' : `時間：${timeText(store, c.sp, at)}　`}在場：${people.map((id) => c.name(id)).join('、')}`;
  const NONE = { rules: '沒有適用的規則', threads: '沒有未收的伏筆', reader: '沒有跟這一場有關的揭露紀錄', review: '沒有' };
  const compose = (over) => {
    const status = why.length || over ? `不完整：${[...(over ? ['超量'] : []), ...why].join('；')}` : '完整';
    const lines = [head, `檢查狀態：${status}`];
    for (const [k, title] of Object.entries(TITLE)) {
      lines.push(`${title}`);
      if (!place && (k === 'threads' || k === 'reader')) lines.push(`- ${NO_PLACE}`);
      else if (!sec[k].length) lines.push(`- ${NONE[k] ?? '沒有紀錄'}`);
      else lines.push(...sec[k].map((r) => `- ${r.text}`));
    }
    const cuts = Object.keys(cut).filter((k) => cut[k] > 0);
    lines.push('九、裁掉的', ...(cuts.length ? cuts.map((k) => `- ${TITLE[k].split('、')[0]}段少列 ${cut[k]} 筆，完整內容用 ${HOWTO[k]}`) : ['- 沒有裁']));
    return { status, text: lines.join('\n') };
  };
  const size = (s) => [...s].length;
  let over = false;
  let out = compose(false);
  let need = size(out.text) - maxChars;
  for (const k of TRIM) {
    if (need <= 0) break;
    while (need > 0 && sec[k].length > FLOOR) {
      need -= size(sec[k].pop().text) + 3; // 「- 」與換行
      cut[k]++;
      if (need <= 0) { out = compose(false); need = size(out.text) - maxChars; } // 裁剪說明自己也佔字數，重算
    }
  }
  // 各段都只剩保底還是放不下：規則照樣全文列出，狀態寫明超量
  over = size(compose(false).text) > maxChars;
  out = compose(over);
  return { status: out.status, complete: !over && !why.length, at: at ?? null, unitId: unit?.id ?? null, present: people.map((id) => ({ entityId: id, name: c.name(id) })),
    ...sec, unknownTopics, cut, text: out.text };
}
