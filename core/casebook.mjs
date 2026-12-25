// 誰知道什麼、誰說了什麼、證據、因果、行蹤（設計 5.4 與偵探類故事的查詢）。只讀，全部是確定性的規則。
// 共同規則：先過可見範圍、作品範圍、更正濾網；沒有紀錄一律寫「未記錄」，不推論成不知道；給了 at 就不提之後才發生的事。
import { cmpTime, activeAt } from './time.mjs';
import { workOf } from './units.mjs';
import { BELIEF_WORD, framed, isBelief } from './beliefs.mjs';
import { visibility, scoped, scopeOf, spaceRow, visibleFacts, wholeSeen, renderObject, subjectLabel, quoteNote, timeText } from './query.mjs';

const get = (store, sql, ...p) => store.db.prepare(sql).get(...p);
const all = (store, sql, ...p) => store.db.prepare(sql).all(...p);
const blank = (v) => v == null || v === '';

export function context(store, space, { audiences, work, at }, who) {
  const sp = spaceRow(store, space);
  if (sp.kind !== 'story') throw new Error(`${who} 只能用在小說空間（${space} 是 ${sp.kind}）`);
  if (!blank(at) && sp.time_axis === 'chapter' && !JSON.parse(sp.chapters_json ?? '[]').includes(at)) throw new Error(`未知的時間點：${at}`);
  const isVisible = scoped(visibility(store, audiences, who), scopeOf(store, space, work));
  const c = { store, sp, space, isVisible, at: blank(at) ? null : at };
  c.begun = (f) => c.at == null || blank(f.valid_from) || cmpTime(sp, f.valid_from, c.at) <= 0;
  c.active = (f) => activeAt(sp, f, c.at);
  const cache = new Map(); // 查詢期間資料不變，同一條只讀一次
  c.fact = (id) => {
    if (id == null) return undefined;
    if (!cache.has(id)) cache.set(id, get(store, 'SELECT * FROM facts WHERE id = ? AND space = ?', id, space));
    return cache.get(id);
  };
  c.facts = visibleFacts(store, space, isVisible);
  c.minds = c.facts.filter((f) => isBelief(f.stance)); // 所有時間的信念
  c.beliefs = c.minds.filter(c.active); // 查詢當下成立的
  c.closings = c.facts.filter((f) => f.subject_kind === 'unit' && f.predicate === CLOSED && f.canon === 'decided');
  c.name = (id) => get(store, 'SELECT name FROM entities WHERE id = ?', store.resolve(id))?.name ?? id;
  c.person = (f) => ((f.subject_kind ?? 'entity') === 'entity' ? store.resolve(f.subject_id) : null);
  // 客體是一段說明（八個字以上的自由文字）時加冒號，不然主詞、謂詞、說明會黏成一句讀不懂的話
  c.sentence = (f) => { const o = renderObject(store, f, isVisible).text; return `${subjectLabel(store, f)}${f.predicate}${f.object_kind === 'text' && [...o].length >= 8 ? '：' : ''}${o}`; };
  c.note = (f) => quoteNote(store, sp, f, isVisible, c.at);
  c.when = (f) => (blank(f.valid_from) ? '' : `（${timeText(store, sp, f.valid_from)}）`);
  c.review = (f) => (f.needs_review ? '（引用的設定已被更正，待審閱）' : '');
  c.contradicted = (id) => { // 這條說法否定的事實（看得到、當時已經成立才算）
    const g = c.fact(id);
    const x = g?.stance === 'claim' && g.contradicts ? c.fact(g.contradicts) : null;
    return x && wholeSeen(store, x, isVisible) && c.begun(x) ? x : null;
  };
  return c;
}

function seenFact(c, id, what) {
  const f = c.fact(id);
  if (!f || !wholeSeen(c.store, f, c.isVisible)) throw new Error(`找不到${what}，或你沒有權限`);
  return f;
}
export function entityIn(c, id) {
  const rid = typeof id === 'string' ? c.store.resolve(id) : null;
  if (!rid || get(c.store, 'SELECT space FROM entities WHERE id = ?', rid)?.space !== c.space) throw new Error(`找不到人物：${id}`);
  return rid;
}
// 同一件事的各個版本：更正前後的事實算同一件（信念可能還指著更正前的那一條）。
export function versions(c, id) {
  const out = [id];
  for (let i = 0; i < out.length; i++) {
    for (const e of all(c.store, `SELECT fact_id, by_fact FROM fact_events WHERE kind = 'correct' AND status = 'active' AND by_fact IS NOT NULL
        AND (fact_id = ? OR by_fact = ?) ORDER BY id`, out[i], out[i])) {
      for (const x of [e.fact_id, e.by_fact]) if (!out.includes(x)) out.push(x);
    }
  }
  return new Set(out);
}

// 誰知道一件事。回 { known, believed, believedOpposite, suspects, unaware, closed, unrecorded, text }；每筆 { entityId, name, factId, text }。
// unitId：在場者與預設時間點（time_from）取自那一場；present 另外補人。沒給在場名單就不列「未記錄」的人。
// closed：作者定案過「這一場的知情名單完整」，而且這個人在場又沒有任何紀錄。
export const CLOSED = '知情名單完整';
export function whoKnows(store, space, { factId, at, unitId, present = [], audiences, work } = {}) {
  let unit = null;
  if (unitId != null) {
    unit = get(store, 'SELECT * FROM units WHERE id = ? AND space = ?', unitId, space);
    if (!unit) throw new Error(`找不到敘事單位：${unitId}`);
    at ??= unit.time_from ?? undefined;
    work ??= workOf(store.db, unit.id) ?? undefined;
  }
  const c = context(store, space, { audiences, work, at }, 'who_knows');
  const list = [...new Set([...(unit?.present_json ? JSON.parse(unit.present_json) : []), ...present].map((id) => entityIn(c, id)))];
  const target = seenFact(c, factId, '這條事實');
  const out = mindsOn(c, target, { unit, list });
  const head = framed(target) ? `【說法】「${c.sentence(target)}」` : `【事情】${c.sentence(target)}`;
  return { ...out, text: [head, ...Object.keys(MIND_LABEL).filter((k) => out[k].length)
    .map((k) => `- ${MIND_LABEL[k]}：${out[k].map((r) => (r.factId ? r.text : r.name)).join('；')}`)].join('\n') };
}
export const MIND_LABEL = { known: '知道', believed: '以為（相信這個說法）', believedOpposite: '誤信相反的說法', suspects: '懷疑', unaware: '明確不知道', closed: '確定不知道', unrecorded: '未記錄' };

// 對一個命題，各人的狀態分組。list：在場名單（已換成合併後的 id）；unit：哪一場（可空）。scene_brief 也用。
export function mindsOn(c, target, { unit = null, list = [] } = {}) {
  const { store } = c;
  const same = versions(c, target.id);
  const out = { known: [], believed: [], believedOpposite: [], suspects: [], unaware: [], closed: [], unrecorded: [] };
  const has = new Set();
  for (const f of c.beliefs) {
    const g = c.fact(f.object_fact);
    const opposite = g?.stance === 'claim' && same.has(g.contradicts);
    if (!same.has(f.object_fact) && !opposite) continue;
    const id = c.person(f);
    has.add(id);
    const key = opposite ? (f.stance === 'believed' ? 'believedOpposite' : null) : f.stance;
    const row = { entityId: id, name: c.name(id), factId: f.id, text: `${c.sentence(f)}${c.note(f)}${c.review(f)}` };
    // 懷疑、知道、不知道「相反的說法」：照原句列在同名的組裡，標明對象是相反的說法
    if (key) out[key].push(row); else out[f.stance].push({ ...row, aboutOpposite: true });
  }
  const closing = c.closings.filter((f) => same.has(f.object_fact));
  const inScene = (id) => closing.some((f) => {
    const u = get(store, 'SELECT * FROM units WHERE id = ?', f.subject_id);
    if (unit ? u.id !== unit.id : c.at == null || blank(u.time_from)) return false;
    if (c.at != null && !blank(u.time_from) && cmpTime(c.sp, c.at, u.time_from) < 0) return false;
    if (c.at != null && cmpTime(c.sp, c.at, blank(u.time_to) ? (u.time_from ?? c.at) : u.time_to) > 0) return false;
    return JSON.parse(u.present_json ?? '[]').some((x) => store.resolve(x) === id);
  });
  const everyone = unit ? list : [...new Set([...list, ...closing.flatMap((f) => JSON.parse(get(store, 'SELECT present_json AS p FROM units WHERE id = ?', f.subject_id)?.p ?? '[]')
    .map((x) => store.resolve(x)))])];
  for (const id of everyone) {
    if (has.has(id)) continue;
    if (inScene(id)) out.closed.push({ entityId: id, name: c.name(id), factId: null, text: `${c.name(id)}：不知道（依完整的知情名單）` });
    else if (list.includes(id)) out.unrecorded.push({ entityId: id, name: c.name(id), factId: null, text: `${c.name(id)}：未記錄` });
  }
  return out;
}

// 一個人知道、以為、懷疑、明確不知道的事，四組分開；said 是他到這個時間點為止說過的話。
export function knowledgeOf(store, space, { entityId, at, audiences, work } = {}) {
  const c = context(store, space, { audiences, work, at }, 'knowledge_of');
  const me = entityIn(c, entityId);
  const out = { known: [], believed: [], suspects: [], unaware: [] };
  for (const f of c.facts) {
    if (!isBelief(f.stance) || c.person(f) !== me || !c.active(f)) continue;
    out[f.stance].push({ factId: f.id, aboutFactId: f.object_fact, since: f.valid_from, text: `${renderObject(store, f, c.isVisible).text}${c.note(f)}${c.review(f)}` });
  }
  const said = statementsOf(c, me);
  const lines = [`【${c.name(me)}】`];
  for (const [k, rows] of Object.entries(out)) if (rows.length) lines.push(`- ${BELIEF_WORD[k]}：${rows.map((r) => r.text).join('；')}`);
  if (lines.length === 1) lines.push('- 他對各件事的想法：未記錄');
  if (said.length) lines.push(`- 說過：${said.map((r) => r.text).join('；')}`);
  return { ...out, said, text: lines.join('\n') };
}

// 說詞：謂詞「說」的事實。改口是用新的說詞取代舊的，舊的照列並標「之後改口」。
//   falseTo：這句話跟哪條事實不符；lying：說的當下他知道那件事（明知不符）。說話的人當時的想法沒有紀錄時 knew 是「未記錄」。
export function statementsOf(c, only = null) {
  const rows = [];
  for (const f of c.facts) {
    if (f.predicate !== '說' || !f.object_fact || !c.begun(f)) continue;
    const id = c.person(f);
    if (id == null || (only != null && id !== only)) continue;
    const x = c.contradicted(f.object_fact);
    const withdrawn = !blank(f.valid_to) && !c.active(f);
    let knew = null;
    if (x) {
      const same = versions(c, x.id);
      const mind = c.minds.filter((b) => c.person(b) === id && activeAt(c.sp, b, blank(f.valid_from) ? c.at : f.valid_from)
        && (same.has(b.object_fact) || b.object_fact === f.object_fact));
      knew = mind.some((b) => b.stance === 'known' && same.has(b.object_fact)) ? '明知不符'
        : mind.some((b) => b.stance === 'believed' && b.object_fact === f.object_fact) ? '他自己信以為真' : '他當時的想法未記錄';
    }
    rows.push({ factId: f.id, entityId: id, name: c.name(id), aboutFactId: f.object_fact, at: f.valid_from, falseTo: x?.id ?? null, lying: knew === '明知不符', withdrawn,
      text: `${c.sentence(f)}${c.when(f)}${x ? `（與事實「${c.sentence(x)}」不符，${knew}）` : ''}${withdrawn ? '（之後改口）' : ''}${c.review(f)}` });
  }
  const t = (r) => r.at || null;
  return rows.sort((a, b) => (t(a) && t(b) ? cmpTime(c.sp, a.at, b.at) : (t(a) ? 1 : 0) - (t(b) ? 1 : 0)) || (a.factId < b.factId ? -1 : 1));
}

// 一個命題（事實或說法）的證據：支持、反駁、誰說的，加上互相矛盾的另一邊。
function evidence(c, { factId }) {
  const target = seenFact(c, factId, '這個命題');
  const same = versions(c, target.id);
  const pick = (p) => c.facts.filter((f) => f.predicate === p && same.has(f.object_fact) && c.begun(f) && c.active(f))
    .map((f) => ({ factId: f.id, entityId: c.person(f), name: subjectLabel(c.store, f), at: f.valid_from, text: `${subjectLabel(c.store, f)}${c.when(f)}${c.review(f)}` }));
  const supports = pick('支持');
  const refutes = pick('反駁');
  const saidBy = statementsOf(c).filter((r) => same.has(r.aboutFactId));
  const x = c.contradicted(target.id);
  const rivals = [...(x ? [x] : []), ...all(c.store, "SELECT * FROM facts WHERE space = ? AND stance <> 'fact' AND stance = 'claim' AND contradicts IS NOT NULL ORDER BY id", c.space)
    .filter((g) => same.has(g.contradicts) && wholeSeen(c.store, g, c.isVisible)
      // 還沒有人提過的說法不列：給了時間點時，那是之後才會出現的
      && c.facts.some((f) => f.object_fact === g.id && c.begun(f)))]
    .map((g) => ({ factId: g.id, claim: framed(g), text: c.sentence(g) }));
  const row = (name, rows, none) => `- ${name}：${rows.length ? rows.map((r) => r.text).join('；') : none}`;
  return { factId: target.id, claim: framed(target), falseTo: x?.id ?? null, supports, refutes, saidBy, rivals,
    text: [`【${framed(target) ? '說法' : '事實'}】「${c.sentence(target)}」${x ? '（與設定不符）' : ''}`, row('支持', supports, '沒有紀錄'), row('反駁', refutes, '沒有紀錄'),
      row('誰說的', saidBy, '沒有紀錄'), ...(rivals.length ? [`- 相反的：${rivals.map((r) => `${r.claim ? '說法' : '事實'}「${r.text}」`).join('；')}`] : [])].join('\n') };
}

// 前因後果：沿「導致」走。direction：back（為什麼會這樣，預設）、forward（後來造成什麼）。同一件事只展開一次。
export const CAUSE = '導致';
function causes(c, { entityId, direction = 'back', depth = 10 }) {
  if (!['back', 'forward'].includes(direction)) throw new Error('direction 要是 back 或 forward');
  if (!Number.isInteger(depth) || depth < 1) throw new Error('depth 要是正整數');
  const start = entityIn(c, entityId);
  const edges = c.facts.filter((f) => f.predicate === CAUSE && f.object_entity && c.person(f) != null && c.begun(f) && c.active(f))
    .map((f) => ({ f, from: c.person(f), to: c.store.resolve(f.object_entity) }));
  const seen = new Set([start]);
  const steps = [];
  const lines = [`【${c.name(start)}】${direction === 'back' ? '的前因' : '的後果'}`];
  let truncated = false;
  const go = (id, level) => {
    const next = edges.filter((e) => (direction === 'back' ? e.to : e.from) === id);
    if (next.length && level > depth) { truncated = true; return; }
    for (const e of next) {
      const other = direction === 'back' ? e.from : e.to;
      const again = seen.has(other);
      steps.push({ factId: e.f.id, fromId: e.from, toId: e.to, depth: level, at: e.f.valid_from });
      lines.push(`${'  '.repeat(level - 1)}- ${c.name(other)}${c.when(e.f)}${c.review(e.f)}${again ? '（前面列過）' : ''}`);
      if (!again) { seen.add(other); go(other, level + 1); }
    }
  };
  go(start, 1);
  if (!steps.length) lines.push('- 沒有紀錄');
  if (truncated) lines.push(`- （超過 ${depth} 層，還有更多；調大 depth 再查）`);
  return { entityId: start, direction, steps, truncated, text: lines.join('\n') };
}

// 行蹤：at 那個時間點每個人實際在哪裡，以及各人的說詞怎麼講（asOf：只算到這個時間點為止說出口的話，省略就全部都算）。
export const PLACE = ['在', '位於', '人在'];
function whereabouts(c, { entityIds, asOf, predicates = PLACE }) {
  if (c.at == null) throw new Error('查行蹤要給時間點（at）');
  const words = new Set(predicates);
  const told = { ...c, at: blank(asOf) ? null : asOf };
  told.begun = (f) => told.at == null || blank(f.valid_from) || cmpTime(c.sp, f.valid_from, told.at) <= 0;
  const where = (f) => words.has(f.predicate) && c.active(f) && !blank(f.valid_from);
  const rows = new Map();
  const row = (id) => { if (!rows.has(id)) rows.set(id, { entityId: id, name: c.name(id), actual: [], told: [] }); return rows.get(id); };
  for (const id of entityIds ?? []) row(entityIn(c, id));
  const want = entityIds ? new Set(rows.keys()) : null;
  const wanted = (id) => id != null && (want === null || want.has(id));
  for (const f of c.facts) {
    if (where(f) && wanted(c.person(f))) row(c.person(f)).actual.push({ factId: f.id, text: renderObject(c.store, f, c.isVisible).text });
  }
  for (const f of c.facts) {
    if (f.predicate !== '說' || !f.object_fact || !told.begun(f)) continue;
    const g = c.fact(f.object_fact);
    if (!g || isBelief(g.stance) || !where(g) || !wanted(c.person(g))) continue;
    const place = renderObject(c.store, g, c.isVisible).text;
    const r = row(c.person(g));
    const withdrawn = !blank(f.valid_to) && (told.at == null || cmpTime(c.sp, f.valid_to, told.at) <= 0);
    r.told.push({ factId: f.id, by: c.person(f), byName: subjectLabel(c.store, f), withdrawn, matches: r.actual.length ? r.actual.some((a) => a.text === place) : null, text: place });
  }
  const list = [...rows.values()].sort((a, b) => (a.entityId < b.entityId ? -1 : 1));
  const lines = [`【行蹤】${timeText(c.store, c.sp, c.at)}`];
  for (const r of list) {
    const t = r.told.map((x) => `${x.byName}說在${x.text}${x.matches === false ? '（與事實不符）' : ''}${x.withdrawn ? '（之後改口）' : ''}`);
    lines.push(`- ${r.name}：${r.actual.length ? `實際在${r.actual.map((a) => a.text).join('、')}` : '實際行蹤未記錄'}${t.length ? `；${t.join('；')}` : ''}`);
  }
  return { at: c.at, people: list, text: lines.join('\n') };
}

const VIEWS = { evidence, causes, whereabouts,
  statements: (c, { entityId }) => {
    const rows = statementsOf(c, entityId == null ? null : entityIn(c, entityId));
    return { statements: rows, text: ['【說詞】', ...(rows.length ? rows.map((r) => `- ${r.text}`) : ['- 沒有紀錄'])].join('\n') };
  } };
export function casebook(store, space, { view, audiences, work, at, ...rest } = {}) {
  if (!Object.hasOwn(VIEWS, view ?? '')) throw new Error(`view 要是 ${Object.keys(VIEWS).join('、')} 其中之一：${JSON.stringify(view)}`);
  return VIEWS[view](context(store, space, { audiences, work, at }, 'casebook'), rest);
}
