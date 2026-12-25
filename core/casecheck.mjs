// 案情檢查：把整部作品已經記下的事實對一遍，抓出彼此說不通的地方。偵探小說、偵探遊戲用。
// 只讀、確定性的規則，不呼叫模型；只看記下的內容，沒記的不猜，所以「沒有抓到」不等於沒有破綻。
import { cmpTime, activeAt } from './time.mjs';
import { unitOrder, workOf, workChain, workIdOf } from './units.mjs';
import { isBelief } from './beliefs.mjs';
import { renderObject, timeText } from './query.mjs';
import { context, versions, PLACE, CAUSE } from './casebook.mjs';

const get = (store, sql, ...p) => store.db.prepare(sql).get(...p);
const blank = (v) => v == null || v === '';
export const DEATH = '死於';
export const OUT = ['昏迷', '失去意識'];
export const KINDS = {
  two_places: '同一個人同時在兩地', item_two_places: '同一件物品同時在兩地', scene_split: '列在同一場，行蹤卻寫在別的地方', after_death: '死了以後還有行動', while_out: '昏迷的時候還有行動', spoke_unknown: '說出自己當時不知道的事', knew_early: '事情還沒發生就知道',
  cause_loop: '前因後果繞成一圈', no_clue: '真相揭曉了，但沒有記任何線索', late_clue: '真相揭曉前，讀者沒看過任何線索', open_lie: '讀者看過這個錯誤說法，真相一直沒揭曉',
  unsolved: '線索給了，真相一直沒揭曉', hidden_clue: '證據從來沒給讀者看過', early_payoff: '伏筆還沒埋就收了', no_plant: '伏筆收了，卻沒有記在哪裡埋',
  early_reveal: '證物還沒出現，讀者就先看到了', both_ways: '同一件證據又支持又反駁同一個說法',
  misfiled: '記在查不到的地方，動筆前檢查不會列出來',
};

export function caseCheck(store, space, { audiences, work } = {}) {
  const works = store.db.prepare("SELECT id FROM units WHERE space = ? AND kind = 'work' ORDER BY id").all(space);
  if (work == null && works.length > 1) throw new Error(`這個空間有 ${works.length} 部作品，要給作品（work）`);
  const c = context(store, space, { audiences, work: work ?? works[0]?.id }, 'case_check');
  const { sp } = c;
  const issues = [];
  const add = (kind, factIds, text, extra = {}) => issues.push({ kind, factIds, text, ...extra });
  const real = c.facts.filter((f) => f.stance == null || f.stance === 'fact');
  const when = (t) => (blank(t) ? '沒寫時間' : timeText(store, sp, t));
  const after = (a, b) => !blank(a) && !blank(b) && cmpTime(sp, a, b) > 0;
  const by = new Map(); // 人 → 他的事實
  for (const f of c.facts) { const id = c.person(f); if (id != null) { if (!by.has(id)) by.set(id, []); by.get(id).push(f); } }
  const isPerson = (id) => get(store, 'SELECT type FROM entities WHERE id = ?', id)?.type === 'person';

  const isItem = (id) => get(store, 'SELECT type FROM entities WHERE id = ?', id)?.type === 'item';

  // ---- 人物的行動 ----
  // 地點的上層（地點實體自己的「在」「位於」）：在廚房也算在宅子裡，不是兩地
  const placeOf = (f) => (f.object_entity ? store.resolve(f.object_entity) : null);
  const isPlace = (f) => PLACE.includes(f.predicate) && (f.stance == null || f.stance === 'fact');
  const inside = (id) => {
    const out = new Set([id]);
    for (const x of out) for (const f of by.get(x) ?? []) if (isPlace(f) && placeOf(f) && !isPerson(x)) out.add(placeOf(f));
    return out;
  };
  for (const [id, fs] of by) {
    if (!isPerson(id) && !isItem(id)) continue;
    const at = fs.filter((f) => isPlace(f) && !blank(f.valid_from));
    at.forEach((a, i) => at.slice(i + 1).forEach((b) => {
      const [x, y] = [placeOf(a), placeOf(b)];
      const [tx, ty] = [a, b].map((f) => renderObject(store, f, c.isVisible).text);
      if (tx === ty || (x && y && (inside(x).has(y) || inside(y).has(x)))) return;
      const start = cmpTime(sp, a.valid_from, b.valid_from) >= 0 ? a.valid_from : b.valid_from;
      if (activeAt(sp, a, start) && activeAt(sp, b, start)) add(isItem(id) ? 'item_two_places' : 'two_places', [a.id, b.id], `${c.name(id)}在${when(start)}同時在${tx}和${ty}`);
    }));
    if (!isPerson(id)) continue;
    const death = fs.find((f) => f.predicate === DEATH && (f.stance == null || f.stance === 'fact') && !blank(f.valid_from));
    if (death) {
      for (const f of fs) if (f !== death && after(f.valid_from, death.valid_from) && (isPlace(f) || f.predicate === '說' || isBelief(f.stance))) {
        add('after_death', [f.id, death.id], `${c.name(id)}${when(death.valid_from)}死了，${when(f.valid_from)}還有紀錄：${c.sentence(f)}`);
      }
    }
    // 昏迷：人可以被抬走（在哪裡不算行動），但不會說話，也不會得知新的事
    for (const o of fs.filter((f) => OUT.includes(f.predicate) && (f.stance == null || f.stance === 'fact') && !blank(f.valid_from))) {
      for (const f of fs) if (f !== o && !blank(f.valid_from) && activeAt(sp, o, f.valid_from) && (f.predicate === '說' || ['known', 'believed', 'suspects'].includes(f.stance))) {
        add('while_out', [f.id, o.id], `${c.name(id)}${when(o.valid_from)}昏迷，${when(f.valid_from)}還有紀錄：${c.sentence(f)}`);
      }
    }
    for (const f of fs) {
      const g = f.object_fact ? c.fact(f.object_fact) : null;
      if (!g || !(g.stance == null || g.stance === 'fact')) continue;
      const same = versions(c, g.id);
      if (f.predicate === '說' && !blank(f.valid_from)) {
        const b = c.minds.find((m) => c.person(m) === id && m.stance === 'unaware' && same.has(m.object_fact) && activeAt(sp, m, f.valid_from));
        if (b) add('spoke_unknown', [f.id, b.id], `${c.name(id)}在${when(f.valid_from)}說出「${c.sentence(g)}」，但紀錄寫這時不知道這件事`);
      }
      if (f.stance === 'known' && after(g.valid_from, f.valid_from)) {
        add('knew_early', [f.id, g.id], `${c.name(id)}在${when(f.valid_from)}就知道「${c.sentence(g)}」，這件事${when(g.valid_from)}才成立`);
      }
    }
  }

  // ---- 同一場的人，行蹤要在一起 ----
  const chain = work ?? works[0]?.id ? workChain(store.db, workIdOf(store.db, space, work ?? works[0].id)) : [];
  const scenes = store.db.prepare('SELECT id, title, time_from, time_to, present_json FROM units WHERE space = ? AND route IS NULL AND time_from IS NOT NULL ORDER BY id').all(space).filter((u) => chain.includes(workOf(store.db, u.id)));
  const together = (x, y) => x === y || inside(x).has(y) || inside(y).has(x);
  for (const u of scenes) {
    const at = [...new Set(JSON.parse(u.present_json ?? '[]').map((x) => store.resolve(x)))].flatMap((id) => {
      const fs = (by.get(id) ?? []).filter((f) => isPlace(f) && placeOf(f) && !blank(f.valid_from) && activeAt(sp, f, u.time_from));
      return fs.length === 1 && !blank(fs[0].valid_to) ? [{ id, f: fs[0], place: placeOf(fs[0]) }] : []; // 沒寫、寫了兩地（另有一項會抓）、沒寫到什麼時候為止（多半只是大概在哪個城）就不比
    });
    // 只比記在同一個大地點底下的房間：有人寫到房間、有人只寫到城，比了都是假警報
    const siblings = (x, y) => !together(x, y) && [...inside(x)].some((p) => inside(y).has(p));
    const odd = at.filter((a) => at.length > 1 && at.every((b) => a === b || siblings(a.place, b.place)));
    if (odd.length) add('scene_split', odd.map((a) => a.f.id), `${u.title ?? u.id}（${when(u.time_from)}）：${at.map((a) => `${c.name(a.id)}在${c.name(a.place)}`).join('、')}`, { unitId: u.id });
  }

  // ---- 因果繞圈 ----
  const next = new Map();
  for (const f of real) if (f.predicate === CAUSE && f.object_entity && c.person(f) != null) {
    const a = c.person(f);
    if (!next.has(a)) next.set(a, []);
    next.get(a).push({ to: store.resolve(f.object_entity), id: f.id });
  }
  const done = new Set();
  for (const start of [...next.keys()].sort()) {
    const trail = []; // [{ id 節點, i 下一條要走的邊, edge 走進來的邊 }]
    const push = (id, edge) => trail.push({ id, i: 0, edge });
    if (!done.has(start)) push(start, null);
    while (trail.length) {
      const top = trail[trail.length - 1];
      const e = (next.get(top.id) ?? [])[top.i++];
      if (!e) { done.add(top.id); trail.pop(); continue; }
      const k = trail.findIndex((x) => x.id === e.to);
      if (k >= 0) {
        const loop = trail.slice(k);
        add('cause_loop', [...loop.slice(1).map((x) => x.edge), e.id], [...loop.map((x) => c.name(x.id)), c.name(e.to)].join(' → '));
      } else if (!done.has(e.to)) push(e.to, e.id);
    }
  }

  // ---- 讀者看不看得出來 ----
  const pos = new Map(unitOrder(store.db, space).map((id, i) => [id, i]));
  const place = (u) => { const w = chain.indexOf(workOf(store.db, u)); return w < 0 ? null : (chain.length - w) * 1e6 + pos.get(u); };
  const title = (u) => get(store, 'SELECT title FROM units WHERE id = ?', u)?.title ?? u;
  const first = new Map(); // 讀者最早在哪一場看到：事實或實體的 id → { at, unit }
  for (const f of real) {
    if (f.subject_kind !== 'unit' || f.predicate !== '揭露') continue;
    const p = place(f.subject_id);
    if (p == null) continue;
    const ids = f.object_fact ? versions(c, f.object_fact) : f.object_entity ? [store.resolve(f.object_entity)] : [];
    for (const id of ids) if (!first.has(id) || first.get(id).at > p) first.set(id, { at: p, unit: f.subject_id });
  }
  const claims = new Map(); // 真相 → 否定它的說法
  for (const f of c.facts) { // 說法本身不會單獨列出來，從引用它的事實找
    const x = f.object_fact ? c.contradicted(f.object_fact) : null;
    if (x) claims.set(x.id, new Set([...(claims.get(x.id) ?? []), f.object_fact]));
  }
  const proofs = real.filter((f) => ['支持', '反駁'].includes(f.predicate) && f.object_fact);
  const seenAt = (f) => [first.get(f.id), first.get(c.person(f))].filter(Boolean).sort((a, b) => a.at - b.at)[0] ?? null;
  const truths = new Set([...claims.keys(), ...proofs.filter((f) => f.predicate === '支持').map((f) => c.fact(f.object_fact)).filter((g) => g && (g.stance == null || g.stance === 'fact')).map((g) => g.id)]);
  if (first.size) for (const id of [...truths].sort()) {
    const same = versions(c, id);
    const lies = new Set([...same].flatMap((x) => [...(claims.get(x) ?? [])]));
    const mine = proofs.filter((f) => (f.predicate === '支持' ? same.has(f.object_fact) : lies.has(f.object_fact)));
    const shown = mine.map(seenAt).filter(Boolean).sort((a, b) => a.at - b.at)[0] ?? null;
    const told = first.get(id) ?? null;
    const s = `「${c.sentence(c.fact(id))}」`;
    // 一開始就老實告訴讀者、後來才有人說謊否認的事，不是要靠線索猜的真相
    const lieAt = [...lies].map((x) => first.get(x)?.at).filter((x) => x != null).sort((a, b) => a - b)[0];
    const open = told && lieAt != null && told.at < lieAt;
    if (open) { /* 不用線索 */ } else if (told && !mine.length) add('no_clue', [id], `${s}（${title(told.unit)}揭曉）`, { unitId: told.unit });
    else if (told && (!shown || shown.at >= told.at)) add('late_clue', [id, ...mine.map((f) => f.id)], `${s}（${title(told.unit)}揭曉；${shown ? `線索到${title(shown.unit)}才出現` : '線索沒有給讀者看過'}）`, { unitId: told.unit });
    else if (!told && shown) add('unsolved', [id], `${s}（線索最早在${title(shown.unit)}）`, { unitId: shown.unit });
    const lie = [...lies].find((x) => first.has(x));
    if (!told && lie) add('open_lie', [lie, id], `說法「${c.sentence(c.fact(lie))}」（${title(first.get(lie).unit)}）；真相是${s}`, { unitId: first.get(lie).unit });
  }
  if (first.size) for (const f of proofs) if (!seenAt(f)) add('hidden_clue', [f.id], c.sentence(f));

  // ---- 讀者看到的時候，證物出現了沒 ----
  // 一場會延續一段時間：有寫結束時間就比到結束，沒寫就比到下一場開始
  const inOrder = [...scenes].sort((a, b) => pos.get(a.id) - pos.get(b.id));
  const timeOf = new Map(inOrder.map((u, i) => [u.id, u.time_to ?? (after(inOrder[i + 1]?.time_from, u.time_from) ? inOrder[i + 1].time_from : u.time_from)]));
  for (const f of real) {
    if (f.subject_kind !== 'unit' || f.predicate !== '揭露' || !timeOf.has(f.subject_id)) continue;
    if (!f.object_entity || !isItem(store.resolve(f.object_entity))) continue; // 只查證物；事實常有倒敘、預知，比了都是假警報
    const about = by.get(store.resolve(f.object_entity)) ?? []; // 看最早的一條紀錄，有一條沒寫時間就不比
    if (about.length && about.every((x) => after(x.valid_from, timeOf.get(f.subject_id)))) {
      const e = about.reduce((a, b) => (after(a.valid_from, b.valid_from) ? b : a));
      add('early_reveal', [f.id, e.id], `${title(f.subject_id)}就看到「${c.name(store.resolve(f.object_entity))}」，紀錄從${when(e.valid_from)}才開始`, { unitId: f.subject_id });
    }
  }
  for (const f of proofs) if (f.predicate === '支持') {
    const g = proofs.find((x) => x.predicate === '反駁' && x.object_fact === f.object_fact && c.person(x) === c.person(f));
    if (g) add('both_ways', [f.id, g.id], c.sentence(f));
  }

  // ---- 伏筆先後 ----
  const marks = new Map();
  for (const f of real) if (['埋於', '收於'].includes(f.predicate) && f.object_kind === 'unit' && c.person(f) != null) {
    const p = place(f.object_ref);
    if (p == null) continue;
    const m = marks.get(c.person(f)) ?? marks.set(c.person(f), { 埋於: [], 收於: [] }).get(c.person(f));
    m[f.predicate].push({ p, f });
  }
  for (const [id, m] of marks) {
    const [plant, pay] = [m.埋於, m.收於].map((x) => x.sort((a, b) => a.p - b.p)[0]);
    if (pay && !plant && !real.some((f) => f.predicate === '埋於' && c.person(f) === id)) add('no_plant', [pay.f.id], `「${c.name(id)}」在${title(pay.f.object_ref)}收了`);
    if (plant && pay && pay.p < plant.p) add('early_payoff', [pay.f.id, plant.f.id], `「${c.name(id)}」在${title(pay.f.object_ref)}就收了，${title(plant.f.object_ref)}才埋`);
  }

  // ---- 記了卻不會被讀到的寫法 ----
  for (const f of real) {
    if (f.subject_kind === 'unit' && ['在場', '在場者', '出場'].includes(f.predicate)) add('misfiled', [f.id], `${title(f.subject_id)}的「${f.predicate}：${renderObject(store, f, c.isVisible).text}」不會被當成在場的人；請用 update_unit 寫進那一場的 present`);
    if (f.subject_kind !== 'unit' && ['規則', '紅線', '禁忌'].includes(f.predicate)) add('misfiled', [f.id], `「${c.sentence(f)}」不會列在規則與紅線；請建一個 type 是 rule 的實體，摘要寫規則本文，再用「適用於」指向${c.name(c.person(f)) ?? '它管的人或作品'}`);
  }

  const order = Object.keys(KINDS);
  issues.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  const lines = ['【案情檢查】只對已經記下的內容'];
  for (const k of order) { const rows = issues.filter((x) => x.kind === k); if (rows.length) lines.push(`${KINDS[k]}（${rows.length}）`, ...rows.map((r) => `- ${r.text}`)); }
  if (!issues.length) lines.push('- 沒有抓到說不通的地方');
  if (!first.size) lines.push('- 沒有記「揭露」，讀者看不看得出真相沒有檢查');
  return { issues, readerChecked: first.size > 0, text: lines.join('\n') };
}
