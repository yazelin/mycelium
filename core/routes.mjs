// 路線（設計 5.3、5.8）：同一部作品分岔成好幾條發展。空值（NULL）是主線；每條支線有上層路線與分岔的時間點（fork_at）。
// 分岔之前的事各路線共用；分岔點當下與之後，各路線各記各的，祖先後來的新增、失效、取代都不傳進來。更正（correct）不受界線限制。不做合流。
//
// 查詢的做法：查支線、或查有支線的空間的主線時，另開一條唯讀連線，把「這條路線看得到的」事實、事件、敘事單位投影成暫存表
// （蓋過同名的正式表），再讓原本的查詢原封不動地跑。沒有任何路線的空間不走這裡，結果與速度都跟以前一樣。
//
// 操作（版本 6）：
//   create_route { routeId, name, parent?, parentGen?, forkAt, forkAtGen?, forkUnit?, forkUnitGen?, condition? }
//   update_route { routeId, routeGen, field: 'name' | 'condition', value }：逐欄位較晚者勝。
//   remember、supersede、invalidate、create_unit 可以帶 route＋routeGen。更正的新事實沿用舊事實的路線。
// 分岔點與上層路線建立後不能改（建錯了就另建一條）。
import { nul, opVersion, V6_WHEN, HELD_TARGET, TIME_REF_OPS, holdOp, heldWrite } from './registry.mjs';
import { rankFor, cmpAt, timeKey } from './events.mjs';
import { REF_COUNTERS, ORDER_CHECKS, LIST_CHECKS } from './timepoints.mjs';
import { pointWhy } from './refs.mjs';
import { unitOrder, refUnit } from './units.mjs';

const get = (db, sql, ...p) => db.prepare(sql).get(...p);
const all = (db, sql, ...p) => db.prepare(sql).all(...p);
const run = (db, sql, ...p) => db.prepare(sql).run(...p);
const blank = (v) => v == null || v === '';
const cmpText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

TIME_REF_OPS.add('create_route');
HELD_TARGET.create_route = (d) => ['route', d.routeId];
V6_WHEN.create_route = () => true;
V6_WHEN.update_route = () => true;
for (const t of ['remember', 'supersede', 'invalidate', 'create_unit']) V6_WHEN[t] = (d) => !blank(d?.route);

// 批次裡有任何一筆用到路線，整批就是版本 6：舊程式整批停下，不會只看懂一半
V6_WHEN.batch = (d) => Array.isArray(d?.ops) && d.ops.some((o) => o && o.type !== 'batch' && opVersion(o.type, o.data) === 6);

// ---- 路線鏈與界線 ----
export const hasRoutes = (db, space) => !!get(db, 'SELECT 1 AS x FROM routes WHERE space = ? LIMIT 1', nul(space));
// 從 route 往上到主線：[route, 上層, …, null]
export function routeChain(db, route) {
  const out = [];
  let cur = blank(route) ? null : route;
  while (cur != null && !out.includes(cur)) { out.push(cur); cur = get(db, 'SELECT parent FROM routes WHERE id = ?', cur)?.parent ?? null; }
  return [...out, null];
}
// 查詢情境。cuts：鏈上每條路線 → 界線 { at, unit }（這條路線本身是 null，表示沒有界線）
export function routeCtx(db, space, route) {
  const chain = routeChain(db, route);
  const cuts = new Map();
  chain.forEach((r, i) => {
    const child = i === 0 ? null : get(db, 'SELECT fork_at, fork_unit FROM routes WHERE id = ?', chain[i - 1]);
    cuts.set(r, child ? { at: child.fork_at, unit: child.fork_unit ?? null } : null);
  });
  return { db, space, route: chain[0], cuts, rank: rankFor(db, space), units: null, terms: new Map() };
}
// 屬於 route、時間點 t 的世界事件看不看得到
function seenAt(c, route, t) {
  const r = blank(route) ? null : route;
  if (!c.cuts.has(r)) return false;
  const cut = c.cuts.get(r);
  return cut === null || blank(t) || cmpAt(c.rank, t, cut.at) === -1;
}
// 看得到的敘事單位（id 集合）。祖先的單位只算書裡排在分岔單位之前的；沒給分岔單位就看時間點早於界線（自己沒寫時間的看上層）。
// 看得到的單位，它的上層都看得到（支線的場次常放在主線的卷、章底下）；作品一律看得到。
export function seenUnits(c) {
  if (c.units) return c.units;
  const rows = new Map(all(c.db, 'SELECT id, parent, kind, time_from, route FROM units WHERE space = ?', c.space).map((u) => [u.id, u]));
  const pos = new Map(unitOrder(c.db, c.space).map((id, i) => [id, i]));
  const up = (u) => rows.get(u.parent);
  const seen = new Set();
  for (const u of rows.values()) {
    const r = blank(u.route) ? null : u.route;
    if (u.kind === 'work') { seen.add(u.id); continue; }
    if (!c.cuts.has(r)) continue;
    const cut = c.cuts.get(r);
    if (cut === null) { seen.add(u.id); continue; }
    if (cut.unit != null && pos.has(cut.unit)) { if (pos.get(u.id) < pos.get(cut.unit)) seen.add(u.id); continue; }
    let x = u;
    while (x && blank(x.time_from)) x = up(x);
    if (!x || cmpAt(c.rank, x.time_from, cut.at) === -1) seen.add(u.id);
  }
  for (const id of [...seen]) for (let x = up(rows.get(id)); x && !seen.has(x.id); x = up(x)) seen.add(x.id);
  c.units = seen;
  c.unitRoute = new Map([...rows.values()].map((u) => [u.id, u.route]));
  return seen;
}
// 事實屬於哪條路線：自己寫的；沒寫而主體是敘事單位時跟著那個單位
function ownRoute(c, f) {
  if (!blank(f.route)) return f.route;
  if (f.subject_kind !== 'unit') return null;
  seenUnits(c);
  return c.unitRoute.get(f.subject_id) ?? null;
}
const FACT_COLS = 'id, route, subject_kind, subject_id, object_kind, object_ref, valid_from, valid_to, own_valid_to, superseded_by';
const factRow = (c, id) => get(c.db, `SELECT ${FACT_COLS} FROM facts WHERE id = ?`, id);
const correctionOf = (c, id) => get(c.db, "SELECT id, fact_id, work FROM fact_events WHERE by_fact = ? AND kind = 'correct' AND status = 'active' ORDER BY hlc, id LIMIT 1", id);

// 這條事實對這條路線看不看得到（只看路線，不看時間點是否成立）
export function factSeenOn(c, f, depth = 0) {
  if (f.subject_kind === 'unit' && !seenUnits(c).has(f.subject_id)) return false;
  if (f.object_kind === 'unit' && !seenUnits(c).has(f.object_ref)) return false;
  if (seenAt(c, ownRoute(c, f), f.valid_from)) return true;
  // 更正不受界線限制：舊事實看得到，更正後的新事實就看得到（就算作者順便把開始時間改到分岔之後）
  const e = depth < 50 ? correctionOf(c, f.id) : null;
  const old = e ? factRow(c, e.fact_id) : null;
  return !!old && factSeenOn(c, old, depth + 1);
}
// 這條路線上，這條事實最早的終止 { at, by }（沒有就是兩個 null）。規則同 events.mjs 的 cacheOf，只是事件先照路線過濾。
export function endOn(c, f, depth = 0) {
  if (c.terms.has(f.id)) return c.terms.get(f.id);
  const route = ownRoute(c, f);
  const evs = all(c.db, "SELECT id, route, at, by_fact, hlc, kind FROM fact_events WHERE fact_id = ? AND status = 'active' AND kind IN ('end','supersede') ORDER BY hlc, id", f.id)
    .filter((e) => seenAt(c, blank(e.route) ? route : e.route, e.at));
  const terms = evs.filter((e) => !blank(e.at)).map((e) => ({ at: e.at, by: e.by_fact ?? null, key: [...timeKey(c.rank, e.at), 0, e.hlc ?? '', e.id] }));
  if (!blank(f.own_valid_to) && seenAt(c, route, f.own_valid_to)) terms.push({ at: f.own_valid_to, by: null, key: [...timeKey(c.rank, f.own_valid_to), 1, '', ''] });
  let inh = null;
  const e = depth < 50 ? correctionOf(c, f.id) : null;
  if (e && !(!blank(e.work) && evs.some((x) => x.kind === 'supersede'))) {
    const old = factRow(c, e.fact_id);
    if (old) inh = endOn(c, old, depth + 1);
    if (inh && !blank(inh.at)) terms.push({ ...inh, key: [...timeKey(c.rank, inh.at), 0, '', ''] });
  }
  terms.sort((a, b) => { for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i] < b.key[i] ? -1 : 1; return 0; });
  const out = terms.length ? { at: terms[0].at, by: terms[0].by }
    : { at: null, by: evs.filter((x) => x.kind === 'supersede').at(-1)?.by_fact ?? inh?.by ?? null };
  c.terms.set(f.id, out);
  return out;
}

// ---- 寫入前與套用時的檢查 ----
export const routeRow = (db, space, id) => get(db, 'SELECT * FROM routes WHERE id = ? AND space IS ?', nul(id), nul(space)) ?? null;
// 引用一條路線：回 { r } 或 { why }；從來沒有就丟錯。
export function refRoute(db, sp, id, gen, what) {
  if (typeof id !== 'string' || id === '') throw new Error(`${what}的 id 要是非空字串：${JSON.stringify(id)}`);
  const r = routeRow(db, sp.id, id);
  if (r && r.created_op === gen) return { r };
  if (r) return { why: ['route_ref_held', r.created_op, `${what} ${id}：這筆操作寫入時看到的不是目前這一條路線`] };
  const h = heldWrite(db, sp.id, 'route', id, { any: true });
  if (h !== null) return { why: ['route_ref_held', h, `${what} ${id} 的建立被擱置，這筆跟著擱置`] };
  throw new Error(`找不到路線：${id}（${what}）`);
}
// 支線上的世界事件要有時間點，而且不早於分岔點。回擱置理由或 null；沒寫時間點丟錯（怎麼到達都一樣，不必擱置）。
export function forkWhy(db, sp, r, t, what) {
  if (blank(t)) throw new Error(`支線上的紀錄要寫從什麼時候起（${what}）；一直成立的事請記在主線`);
  const c = cmpAt(rankFor(db, sp.id), t, r.fork_at);
  return c === -1 ? ['route_before_fork', r.created_op, `${what} ${t} 早於路線「${r.name}」的分岔點 ${r.fork_at}，請記在上層路線`] : null;
}
// 新事實帶的路線：回擱置理由或 null
export function factRouteWhy(db, sp, d) {
  if (blank(d.route)) return null;
  if (sp.kind !== 'story') throw new Error('路線只能用在小說空間');
  if (Array.isArray(d.supersedes) && d.supersedes.length) throw new Error('支線上要取代既有事實請用 supersede（帶 route），remember 不能同時給 route 與 supersedes');
  if (d.subjectKind === 'unit') throw new Error('主體是敘事單位的紀錄跟著那個單位的路線，不用給 route');
  const x = refRoute(db, sp, d.route, d.routeGen, '路線');
  return x.why ?? forkWhy(db, sp, x.r, d.validFrom, `事實 ${d.factId} 的開始`);
}
// 要在 route 上（空值是主線）改這條事實。主線的改動不能套到支線專屬的事實上。
export function assertRouteTarget(f, route, what) {
  if (blank(route) && !blank(f?.route)) throw new Error(`${what}屬於一條支線（${f.route}），要指明在哪條路線上改（route）`);
}
// 在支線上結束或取代一條事實。回 { why }（擱置），或 { ended: 在那時已經不成立, superseded: 這條路線上已經有取代 }。
export function routeEndWhy(db, sp, f, d, what) {
  const x = refRoute(db, sp, d.route, d.routeGen, '路線');
  if (x.why) return { why: x.why };
  const late = forkWhy(db, sp, x.r, d.at, what);
  if (late) return { why: late };
  const c = routeCtx(db, sp.id, d.route);
  if (!factSeenOn(c, f)) throw new Error(`事實 ${f.id} 不在路線「${x.r.name}」上（分岔之後別條路線的事，這條路線看不到）`);
  const end = endOn(c, f);
  const cmp = blank(end.at) ? (end.by != null ? -1 : 1) : cmpAt(c.rank, end.at, d.at);
  const superseded = all(db, "SELECT route, at FROM fact_events WHERE fact_id = ? AND status = 'active' AND kind = 'supersede'", f.id)
    .some((e) => seenAt(c, blank(e.route) ? ownRoute(c, f) : e.route, e.at)) || end.by != null;
  return { ended: cmp !== 1, superseded };
}
// 路線與它底下單位的關係：上層單位的路線要在這條路線的鏈上
export function unitRouteOk(db, route, parentRoute) {
  return routeChain(db, route).includes(blank(parentRoute) ? null : parentRoute);
}

// ---- 操作 ----
const NAME_LIMIT = '路線的名稱要是非空字串';
function routeSig(d, sp) { return JSON.stringify([sp.id, d.routeId, d.name, nul(d.parent), nul(d.parentGen), d.forkAt, nul(d.forkUnit), nul(d.forkUnitGen), nul(d.condition)]); }
function storyOf(db, op) {
  const sp = get(db, 'SELECT * FROM spaces WHERE id = ?', nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  if (sp.kind !== 'story') throw new Error('路線只能用在小說空間');
  return sp;
}
function createRoute(db, op, opts = {}) {
  const d = op.data ?? {};
  const sp = storyOf(db, op);
  if (typeof d.routeId !== 'string' || d.routeId === '') throw new Error(`路線的 id 要是非空字串：${JSON.stringify(d.routeId)}`);
  if (typeof d.name !== 'string' || d.name.trim() === '') throw new Error(NAME_LIMIT);
  if (d.condition != null && typeof d.condition !== 'string') throw new Error('進入條件（condition）要是文字');
  if (typeof d.forkAt !== 'string' || d.forkAt === '') throw new Error('路線要給分岔的時間點（forkAt）');
  let why = null;
  let up = null;
  if (!blank(d.parent)) {
    const p = refRoute(db, sp, d.parent, d.parentGen, '上層路線');
    why ??= p.why ?? null;
    up = p.r ?? null;
  }
  why ??= pointWhy(db, sp, d.forkAt, d.forkAtGen, `路線「${d.name}」的分岔點`, opts, { missing: 'route_time_missing', moved: 'route_time_moved' });
  if (up) why ??= forkWhy(db, sp, up, d.forkAt, `路線「${d.name}」的分岔點`);
  if (!blank(d.forkUnit)) {
    const u = refUnit(db, sp, d.forkUnit, d.forkUnitGen, '分岔的敘事單位');
    why ??= u.why ?? null;
    if (u.u && u.u.kind === 'work') throw new Error('分岔的敘事單位不能是作品');
    if (u.u && !unitRouteOk(db, up?.id ?? null, u.u.route)) throw new Error('分岔的敘事單位要在上層路線看得到的地方');
  }
  const cur = get(db, 'SELECT * FROM routes WHERE id = ?', d.routeId);
  const sig = routeSig(d, sp);
  if (cur) {
    if (cur.created_sig === sig && cur.created_op === String(op.id)) return undefined;
    return holdOp(db, op, 'route_clash', cur.created_op, `路線 ${d.routeId} 已經存在，只能保留先到者`);
  }
  if (why) return holdOp(db, op, ...why);
  run(db, `INSERT INTO routes(id, space, name, parent, fork_at, fork_unit, condition, created_op, created_hlc, created_sig, name_hlc, condition_hlc)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, d.routeId, sp.id, d.name, up?.id ?? null, d.forkAt, nul(d.forkUnit), nul(d.condition), String(op.id), nul(op.hlc), sig, nul(op.hlc), nul(op.hlc));
  return undefined;
}
function updateRoute(db, op) {
  const d = op.data ?? {};
  const sp = storyOf(db, op);
  if (!['name', 'condition'].includes(d.field)) throw new Error(`路線只能改 name、condition：${JSON.stringify(d.field)}`);
  if (d.field === 'name' ? typeof d.value !== 'string' || d.value.trim() === '' : d.value != null && typeof d.value !== 'string') throw new Error(d.field === 'name' ? NAME_LIMIT : '進入條件（condition）要是文字');
  const x = refRoute(db, sp, d.routeId, d.routeGen, '要改的路線');
  if (x.why) return holdOp(db, op, ...x.why);
  const curH = x.r[`${d.field}_hlc`] ?? '';
  const cur = JSON.stringify(x.r[d.field]);
  const val = JSON.stringify(nul(d.value));
  const wins = op.hlc !== curH ? op.hlc > curH : val > cur;
  if (val !== cur) {
    run(db, 'INSERT OR IGNORE INTO overwrites(id, entity_id, field, old_value, new_value, hlc) VALUES (?,?,?,?,?,?)', `${op.id}:route:${d.field}`, x.r.id, `route.${d.field}`,
      nul(wins ? x.r[d.field] : d.value), nul(wins ? d.value : x.r[d.field]), nul(op.hlc));
  }
  if (wins) run(db, `UPDATE routes SET ${d.field} = ?, ${d.field}_hlc = ? WHERE id = ?`, nul(d.value), nul(op.hlc), x.r.id);
  return undefined;
}
export const routeHandlers = { create_route: createRoute, update_route: updateRoute };

// ---- 時間點的引用與先後 ----
REF_COUNTERS.push((db, space, id) => get(db, 'SELECT COUNT(*) AS n FROM routes WHERE space = ? AND fork_at = ?', space, id).n);
// 換成新的排名之後：支線的事實、事件不能早於分岔點，子路線的分岔點不能早於上層的，支線事件不能早於事實的開始。
function routeOrderProblem(db, space, rank) {
  if (!hasRoutes(db, space)) return null;
  const before = (a, b) => cmpAt(rank, a, b) === -1;
  for (const r of all(db, 'SELECT r.name, r.fork_at, p.fork_at AS up FROM routes r LEFT JOIN routes p ON p.id = r.parent WHERE r.space = ? ORDER BY r.id', space)) {
    if (r.up != null && before(r.fork_at, r.up)) return `路線「${r.name}」的分岔點（${r.fork_at}）會早於上層路線的分岔點（${r.up}）`;
  }
  for (const f of all(db, `SELECT f.id, f.valid_from, r.name, r.fork_at FROM facts f JOIN routes r ON r.id = f.route WHERE f.space = ? AND f.valid_from != '' ORDER BY f.id`, space)) {
    if (before(f.valid_from, f.fork_at)) return `事實 ${f.id} 的開始（${f.valid_from}）會早於路線「${f.name}」的分岔點（${f.fork_at}）`;
  }
  for (const e of all(db, `SELECT e.id, e.at, r.name, r.fork_at, f.valid_from FROM fact_events e JOIN routes r ON r.id = e.route JOIN facts f ON f.id = e.fact_id
      WHERE e.space = ? AND e.status = 'active' AND e.at != '' ORDER BY e.id`, space)) {
    if (before(e.at, e.fork_at)) return `事件 ${e.id} 的時間點（${e.at}）會早於路線「${e.name}」的分岔點（${e.fork_at}）`;
    if (!blank(e.valid_from) && before(e.at, e.valid_from)) return `事件 ${e.id} 的時間點（${e.at}）會早於事實的開始（${e.valid_from}）`;
  }
  return null;
}
ORDER_CHECKS.push((db, space, rank) => routeOrderProblem(db, space, rank));
LIST_CHECKS.push((db, space, was, now) => routeOrderProblem(db, space, now));

// ---- 查詢用的投影 ----
// 名稱或 id 換成路線那一列；main／主線／空值是主線（null）。
export function findRoute(db, space, route) {
  if (blank(route) || route === 'main' || route === '主線') return null;
  if (typeof route !== 'string') throw new Error(`路線要給 id 或名稱：${JSON.stringify(route)}`);
  const byId = routeRow(db, space, route);
  if (byId) return byId;
  const named = all(db, 'SELECT * FROM routes WHERE space = ? AND name = ? ORDER BY id', space, route);
  if (named.length > 1) throw new Error(`有 ${named.length} 條路線叫「${route}」，請給 id`);
  if (!named.length) throw new Error(`找不到路線：${route}`);
  return named[0];
}
export function listRoutes(db, space) {
  return all(db, 'SELECT id, name, parent, fork_at, fork_unit, condition FROM routes WHERE space = ? ORDER BY id', space)
    .map((r) => ({ id: r.id, name: r.name, parent: r.parent, forkAt: r.fork_at, forkUnit: r.fork_unit, condition: r.condition }))
    .sort((a, b) => cmpText(a.id, b.id));
}

function project(ro, space, route) {
  ro.exec('BEGIN'); // 同一個快照裡算完
  const c = routeCtx(ro, space, route);
  const seen = seenUnits(c);
  const gone = [];
  const changed = [];
  // 事件少的空間佔多數：只有「有事件、有自帶結束、或是更正的新事實」的才要重算終止
  const busy = new Set(all(ro, 'SELECT fact_id AS id FROM fact_events WHERE space = ? UNION SELECT by_fact FROM fact_events WHERE space = ? AND by_fact IS NOT NULL', space, space).map((r) => r.id));
  for (const f of all(ro, `SELECT ${FACT_COLS} FROM facts WHERE space = ?`, space)) {
    if (!factSeenOn(c, f)) { gone.push(f.id); continue; }
    if (c.route === null || (!busy.has(f.id) && blank(f.own_valid_to))) continue; // 主線照用主線快取
    const e = endOn(c, f);
    if (e.at !== nul(f.valid_to) || e.by !== f.superseded_by) changed.push([e.at, e.by, f.id]);
  }
  const events = all(ro, 'SELECT id, fact_id, kind, route, at FROM fact_events WHERE space = ?', space)
    .filter((e) => { const f = factRow(c, e.fact_id); return !f || (e.kind !== 'correct' && !seenAt(c, blank(e.route) ? ownRoute(c, f) : e.route, e.at)); }).map((e) => e.id);
  ro.exec(`CREATE TEMP TABLE facts AS SELECT * FROM main.facts WHERE space = '${space.replace(/'/g, "''")}';
    CREATE UNIQUE INDEX temp.t_facts_id ON facts(id);
    CREATE TEMP TABLE fact_events AS SELECT * FROM main.fact_events WHERE space = '${space.replace(/'/g, "''")}';
    CREATE UNIQUE INDEX temp.t_events_id ON fact_events(id);
    CREATE TEMP TABLE units AS SELECT * FROM main.units WHERE space = '${space.replace(/'/g, "''")}';
    CREATE UNIQUE INDEX temp.t_units_id ON units(id)`);
  const each = (sql, rows) => { const s = ro.prepare(sql); for (const r of rows) s.run(...(Array.isArray(r) ? r : [r])); };
  each('DELETE FROM temp.facts WHERE id = ?', gone);
  each('UPDATE temp.facts SET valid_to = ?, superseded_by = ? WHERE id = ?', changed);
  each('DELETE FROM temp.fact_events WHERE id = ?', events);
  each('DELETE FROM temp.fact_events WHERE fact_id = ?', gone);
  ro.exec("UPDATE temp.fact_events SET route = NULL");
  each('DELETE FROM temp.units WHERE id = ?', all(ro, 'SELECT id FROM temp.units').map((u) => u.id).filter((id) => !seen.has(id)));
  ro.exec(`CREATE INDEX temp.t_facts_subject ON facts(subject_id); CREATE INDEX temp.t_facts_object ON facts(object_kind, object_ref);
    CREATE INDEX temp.t_facts_object_fact ON facts(object_fact); CREATE INDEX temp.t_facts_pred ON facts(space, predicate);
    CREATE INDEX temp.t_facts_stance ON facts(stance) WHERE stance <> 'fact';
    CREATE INDEX temp.t_events_fact ON fact_events(fact_id); CREATE INDEX temp.t_events_by ON fact_events(by_fact);
    CREATE INDEX temp.t_units_tree ON units(space, parent, ord);
    COMMIT`);
}
const VIEWS = 6; // 每個 Store 最多留幾條路線的投影
// 每個 Store 一份：open(space, route) 回投影好的唯讀連線。別的連線寫過資料庫（data_version 變了）就重做。
export function routeViews(db) {
  const views = new Map();
  const drop = (k) => { try { views.get(k).ro.close(); } catch { /* 已經關了 */ } views.delete(k); };
  return {
    open(space, route) {
      const k = JSON.stringify([space, route]);
      let v = views.get(k);
      if (v && get(v.ro, 'PRAGMA data_version').data_version !== v.version) { drop(k); v = null; }
      if (v) { views.delete(k); views.set(k, v); return v.ro; }
      const file = all(db, 'PRAGMA database_list').find((r) => r.name === 'main')?.file;
      if (!file) throw new Error('查路線要用檔案形式的資料庫');
      // 用現有連線的類別：直接 import node:sqlite 會印實驗警告，從 sqlite.mjs 匯入會循環
      const ro = new db.constructor(file, { readOnly: true });
      try {
        ro.exec('PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY');
        // 讀 data_version 要在投影之前：投影途中有人寫，下次就會重做
        const version = get(ro, 'PRAGMA data_version').data_version;
        project(ro, space, route);
        views.set(k, { ro, version });
      } catch (e) { ro.close(); throw e; }
      while (views.size > VIEWS) drop(views.keys().next().value);
      return ro;
    },
    close() { for (const k of [...views.keys()]) drop(k); },
  };
}
