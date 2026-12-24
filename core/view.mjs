// 本機的審閱與修改頁（mycelium view；設計第十節）。只綁 127.0.0.1，資料不離開這台電腦，頁面不載任何外部資源。
//
// 防線：
//   - 每次啟動產生一組通行碼，寫在網址的 # 後面（不會送進伺服器紀錄），頁面用標頭帶上；沒帶或不對一律 403。
//   - 只認 Host 是 127.0.0.1／localhost 加上這個連接埠（擋 DNS rebinding）；寫入只收 application/json。
//   - 定案、退回、重開只有在作者自己從互動式終端機啟動時才開放（跟命令列 decide 同一條規則）：agent 代開的頁面不能替作者定案。
//   - 這是作者本機入口，看得到全部可見範圍。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { subjectLabel, renderObject, timeText } from './query.mjs';
import { workOf } from './units.mjs';
import { KINDS as ISSUES } from './casecheck.mjs';

const PAGE = new URL('../view/', import.meta.url);
const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const HEADERS = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const MAX_BODY = 256 * 1024;
const AUTHOR = '作者（審閱頁）';
const blank = (v) => v == null || v === '';
class UserError extends Error { constructor(m, code = 400) { super(m); this.code = code; } }

const all = (st, sql, ...p) => st.db.prepare(sql).all(...p);
const get = (st, sql, ...p) => st.db.prepare(sql).get(...p);

export function everyAudience(st, space) {
  return [...new Set(['public', ...['facts', 'episodes', 'aliases'].flatMap((t) => all(st, `SELECT DISTINCT audience AS a FROM ${t} WHERE space = ?`, space).map((r) => r.a)).filter(Boolean)])];
}

function context(st, q) {
  const sp = get(st, 'SELECT * FROM spaces WHERE id = ?', q.space ?? null);
  if (!sp) throw new UserError(`找不到空間：${q.space}`, 404);
  const story = sp.kind === 'story';
  const opts = { audiences: everyAudience(st, sp.id) };
  if (story && !blank(q.work)) opts.work = q.work;
  if (story && !blank(q.route)) opts.route = q.route;
  if (!blank(q.at)) opts.at = q.at;
  return { sp, story, opts, see: Object.assign(() => true, { scope: null }) };
}

// 一條事實在頁面上要用到的東西
function factView(st, c, f) {
  const r = get(st, 'SELECT * FROM facts WHERE id = ?', f.id);
  const who = r.subject_kind === 'entity' || r.subject_kind == null;
  let src = null;
  try { src = r.source_ref_json ? JSON.parse(r.source_ref_json) : null; } catch { src = null; }
  const obj = renderObject(st, r, c.see);
  return {
    id: r.id, subject: who ? { id: st.resolve(r.subject_id), name: subjectLabel(st, r) } : { unit: r.subject_id, name: subjectLabel(st, r) },
    predicate: r.predicate, object: obj.ok ? obj.text : '（引用的紀錄已經不成立）', objectEntity: r.object_entity ? st.resolve(r.object_entity) : null,
    // 只有內容是文字或人事物的才能在頁面上直接改；指到另一條事實、時間點、場次的不行
    editable: r.object_fact == null && (r.object_kind == null || ['text', 'entity'].includes(r.object_kind)) && ['fact', 'claim', null].includes(r.stance ?? null),
    from: r.valid_from || null, fromText: r.valid_from ? timeText(st, c.sp, r.valid_from).replace(/［.*］$/u, '') : null,
    to: f.valid_to || null, toText: f.valid_to ? timeText(st, c.sp, f.valid_to).replace(/［.*］$/u, '') : null,
    canon: r.canon ?? null, relayed: !!r.relayed, status: r.status ?? 'active', stance: r.stance ?? 'fact', needsReview: !!f.needs_review,
    docPending: r.doc_state === 'pending', source: src ? { path: src.path, locator: src.locator } : null, route: r.route || null,
    audience: r.audience, author: r.author ?? null,
  };
}

// ---- 讀 ----
const READ = {
  spaces: (st) => st.listSpaces().map((s) => ({ id: s.id, name: s.name, kind: s.kind })),

  version: (st) => ({ v: get(st, 'SELECT COUNT(*) AS n FROM applied').n }),

  space(st, q, env) {
    const c = context(st, q);
    const id = c.sp.id;
    const units = c.story ? st.listUnits(id) : [];
    const label = new Map(units.map((u) => [u.id, u]));
    const counts = new Map(all(st, "SELECT valid_from AS t, COUNT(*) AS n FROM facts WHERE space = ? AND status = 'active' AND valid_from <> '' GROUP BY valid_from", id).map((r) => [r.t, r.n]));
    let times;
    if (c.sp.time_axis === 'chapter') times = st.listTimePoints(id).map((t) => ({ id: t.id, label: t.label || t.id, n: counts.get(t.id) ?? 0 }));
    else {
      const days = new Map();
      for (const [t, n] of counts) { const d = String(t).slice(0, 10); days.set(d, (days.get(d) ?? 0) + n); }
      times = [...days].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(-120).map(([d, n]) => ({ id: d, label: d, n }));
    }
    const used = new Map();
    for (const r of all(st, "SELECT subject_id AS s, object_entity AS o FROM facts WHERE space = ? AND status = 'active'", id)) {
      for (const x of [r.s, r.o]) if (x) { const e = st.resolve(x); used.set(e, (used.get(e) ?? 0) + 1); }
    }
    return {
      id, name: c.sp.name, kind: c.sp.kind, canDecide: env.canDecide && c.story, times,
      units: units.map((u) => ({ ...u, work: workOf(st.db, u.id), parentTitle: label.get(u.parent)?.title ?? null })),
      routes: c.story ? st.listRoutes(id) : [],
      entities: all(st, 'SELECT id, type, name, summary FROM entities WHERE space = ? ORDER BY id', id).filter((e) => st.resolve(e.id) === e.id)
        .map((e) => ({ ...e, n: used.get(e.id) ?? 0 })),
      waiting: c.story ? waiting(st, c) : 0,
    };
  },

  entity(st, q) {
    const c = context(st, q);
    const r = st.getEntity(c.sp.id, q.id, c.opts);
    if (!r) throw new UserError('找不到這個人物或事物', 404);
    const out = { entity: { id: r.entity.id, type: r.entity.type, name: r.entity.name, summary: r.entity.summary }, aliases: r.aliases.map((a) => a.alias),
      active: r.activeFacts.map((f) => factView(st, c, f)), past: r.pastFacts.map((f) => factView(st, c, f)), minds: null };
    if (c.story && r.entity.type === 'person') {
      const at = c.opts.at ?? st.listTimePoints(c.sp.id).at(-1)?.id;
      if (at) {
        const k = st.knowledgeOf(c.sp.id, { ...c.opts, entityId: r.entity.id, at });
        out.minds = Object.fromEntries(['known', 'believed', 'suspects', 'unaware'].map((x) => [x, k[x].map((m) => ({ text: m.text, factId: m.factId }))]));
        out.minds.said = (k.said ?? []).map((m) => ({ text: m.text, factId: m.factId ?? null }));
      }
    }
    return out;
  },

  scene(st, q) {
    const c = context(st, q);
    const { route } = c.opts;
    const r = st.getUnit(c.sp.id, q.id, { audiences: c.opts.audiences, ...(route ? { route } : {}) });
    if (!r) throw new UserError('這條路線上沒有這一場', 404);
    const at = r.unit.timeFrom;
    const out = { unit: r.unit, present: r.present, facts: r.facts.map((f) => factView(st, c, f)), starts: [], ends: [], brief: null, briefError: null };
    if (at) {
      const line = st.timeline(c.sp.id, { audiences: c.opts.audiences, work: workOf(st.db, r.unit.id), route: route ?? r.unit.route ?? undefined });
      const own = line.filter((f) => f.subject_kind !== 'unit');
      out.starts = own.filter((f) => f.valid_from === at).map((f) => factView(st, c, f));
      out.ends = own.filter((f) => f.valid_to === at).map((f) => factView(st, c, f));
    }
    try {
      const b = st.sceneBrief(c.sp.id, { unitId: r.unit.id, audiences: c.opts.audiences, maxChars: 16000, ...(route ? { route } : {}) });
      out.brief = { text: b.text, complete: b.complete };
    } catch (e) { out.briefError = e.message; }
    return out;
  },

  search(st, q) {
    const c = context(st, q);
    return st.search(c.sp.id, String(q.q ?? ''), { ...c.opts, limit: 60 }).filter((h) => h.kind !== 'episode')
      .map((h) => (h.kind === 'entity' ? { kind: 'entity', id: h.id, name: h.name } : { kind: 'fact', fact: factView(st, c, h.fact) }));
  },

  review(st, q) {
    const c = context(st, q);
    if (!c.story) return { proposed: [], relayed: [], repairs: [], conflicts: [] };
    const r = st.listReview(c.sp.id, { audiences: c.opts.audiences });
    return {
      proposed: r.unrated.map((f) => factView(st, c, f)), relayed: r.relayed.map((f) => factView(st, c, f)),
      repairs: st.listRepairs(c.sp.id, { audiences: c.opts.audiences }).map((f) => factView(st, c, { ...f, id: f.id ?? f.factId })),
      conflicts: conflicts(st, c),
    };
  },

  // 最近的改動：同一次寫入（批次）算一組
  changes(st, q) {
    const c = context(st, q);
    const rows = [
      ...all(st, "SELECT id, hlc, 'new' AS kind, id AS fact FROM facts WHERE space = ?", c.sp.id),
      ...all(st, "SELECT id, hlc, kind, fact_id AS fact FROM fact_events WHERE space = ? AND status = 'active'", c.sp.id),
    ].filter((r) => r.hlc);
    const groups = new Map();
    for (const r of rows) { const k = r.hlc.split('#')[0]; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    return [...groups].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 80).map(([hlc, list]) => ({
      hlc, time: Number(hlc.slice(0, 13)), count: list.length,
      items: list.slice(0, 40).map((r) => ({ kind: r.kind, fact: factView(st, c, get(st, 'SELECT * FROM facts WHERE id = ?', r.fact) ?? { id: r.fact }) })),
    }));
  },

  check(st, q) {
    const c = context(st, q);
    const works = blank(q.work) ? all(st, "SELECT id, title FROM units WHERE space = ? AND kind = 'work' ORDER BY ord, id", c.sp.id) : [get(st, 'SELECT id, title FROM units WHERE id = ?', q.work)];
    return works.filter(Boolean).map((w) => {
      const r = st.caseCheck(c.sp.id, { audiences: c.opts.audiences, work: w.id, ...(c.opts.route ? { route: c.opts.route } : {}) });
      return { work: w.title, readerChecked: r.readerChecked, issues: r.issues.map((x) => ({ kind: ISSUES[x.kind] ?? x.kind, text: x.text })) };
    });
  },
};
function conflicts(st, c) {
  return st.listConflicts(c.sp.id, { status: 'pending', audiences: c.opts.audiences }).map((x) => {
    // held_by 是這筆衝突的是「後寫的」；跟它撞到的那筆操作（against）建立的是「先寫的」；其餘是兩邊都想改的那條
    const facts = x.facts.map((id) => get(st, 'SELECT * FROM facts WHERE id = ?', id)).filter(Boolean);
    const first = new Set([x.against, ...all(st, 'SELECT id FROM facts WHERE created_op = ?', x.against ?? '').map((r) => r.id), ...facts.map((f) => f.superseded_by)].filter(Boolean));
    return { id: x.conflictId, kind: x.kind, detail: x.detail, facts: facts.map((f) => ({
      role: f.held_by ? '後寫的' : first.has(f.id) ? '先寫的' : '原本', fact: factView(st, c, f) })) };
  });
}
function waiting(st, c) {
  const r = st.listReview(c.sp.id, { audiences: c.opts.audiences });
  return r.unrated.length + r.relayed.length + r.pendingConflicts;
}

// ---- 寫 ----
const factIn = (st, sp, id) => {
  const f = typeof id === 'string' ? get(st, 'SELECT * FROM facts WHERE id = ? AND space = ?', id, sp.id) : null;
  if (!f) throw new UserError('找不到這條紀錄，可能剛被改過，請重新整理', 404);
  return f;
};
const content = (b) => {
  if (!blank(b.objectEntity)) return { objectEntity: b.objectEntity };
  if (typeof b.objectText !== 'string' || b.objectText.trim() === '') throw new UserError('內容不能是空的');
  return { objectText: b.objectText.trim() };
};
const WRITE = {
  decide(st, b, env) {
    const c = context(st, b);
    st.decide(c.sp.id, factIn(st, c.sp, b.id).id, env.confirm());
    return { ok: true };
  },
  reject(st, b, env) {
    const c = context(st, b);
    st.reject(c.sp.id, factIn(st, c.sp, b.id).id, env.confirm());
    return { ok: true };
  },
  reopen(st, b, env) {
    env.confirm();
    const c = context(st, b);
    st.reopen(c.sp.id, factIn(st, c.sp, b.id).id);
    return { ok: true };
  },
  // mode：fix 本來就寫錯（更正）；change 從某個時間點起變了（取代）
  edit(st, b, env) {
    const c = context(st, b);
    const f = factIn(st, c.sp, b.id);
    if (f.canon === 'decided') throw new UserError('這條已經定案，先按「重開」再改');
    const base = { ...content(b), audience: f.audience, author: AUTHOR, ...(blank(b.predicate) ? {} : { predicate: b.predicate.trim() }) };
    if (b.decide) env.confirm();
    let r;
    if (b.mode === 'fix') {
      const src = f.source_ref_json ? JSON.parse(f.source_ref_json) : null;
      // 更正不能降等級：沿用原本的等級與出處，並標成「文件還沒跟著改」，AI 看 list_repairs 就知道要去改文件
      const grade = c.story ? { canon: f.canon ?? 'proposed', ...(src ? { sourceRef: src } : {}), docSync: 'pending' } : {};
      r = st.correct(c.sp.id, f.id, { fact: { ...base, ...grade }, reason: blank(b.reason) ? '作者在審閱頁修改' : String(b.reason), audience: f.audience });
    } else if (b.mode === 'change') {
      if (blank(b.at)) throw new UserError('要選從什麼時候起變成這樣');
      r = st.supersede(c.sp.id, f.id, { ...base, at: b.at, ...(blank(b.route) && blank(f.route) ? {} : { route: blank(b.route) ? f.route : b.route }), ...(c.story ? { canon: 'proposed', docSync: 'pending' } : {}) });
    } else throw new UserError('要選是寫錯了，還是後來變了');
    if (b.decide) st.decide(c.sp.id, r.factId, env.confirm());
    return { ok: true, factId: r.factId, affected: (r.affected ?? []).length };
  },
  add(st, b, env) {
    const c = context(st, b);
    if (blank(b.predicate)) throw new UserError('要寫是哪方面的事，例如「身分」「帶著」');
    if (b.decide) env.confirm();
    const r = st.remember(c.sp.id, { subjectId: b.entity, predicate: b.predicate.trim(), ...content(b), ...(blank(b.at) ? {} : { validFrom: b.at }), audience: 'public', author: AUTHOR,
      ...(c.story ? { canon: 'proposed', docSync: 'pending', ...(blank(b.work) ? {} : { work: b.work }), ...(blank(b.route) ? {} : { route: b.route }) } : {}) });
    if (b.decide) st.decide(c.sp.id, r.factId, env.confirm());
    return { ok: true, factId: r.factId };
  },
  present(st, b) {
    const c = context(st, b);
    if (!Array.isArray(b.present) || b.present.some((x) => typeof x !== 'string')) throw new UserError('在場的人要是清單');
    st.updateUnit(c.sp.id, b.id, { present: b.present });
    return { ok: true };
  },
  resolve(st, b, env) {
    env.confirm();
    const c = context(st, b);
    st.resolveConflict(c.sp.id, b.id, b.choice);
    const left = get(st, 'SELECT status FROM conflicts WHERE id = ?', b.id);
    if (left?.status === 'pending') throw new UserError('這個選擇目前還不能生效：引用的紀錄還在待決定，或這種情況只能保留先到的');
    return { ok: true };
  },
};

export async function startView(store, { port = 4870, canDecide = false } = {}) {
  const token = randomBytes(24).toString('base64url');
  const session = randomBytes(4).toString('hex');
  const env = {
    canDecide,
    confirm() {
      if (!canDecide) throw new UserError('這個頁面不是作者從終端機開的，不能定案、退回或決定衝突。請自己在終端機執行 mycelium view', 403);
      return { channel: 'review_page', ref: `page:${session}`, by: os.userInfo().username, at: new Date().toISOString() };
    },
  };
  const okToken = (v) => { const a = Buffer.from(String(v ?? '')); const b = Buffer.from(token); return a.length === b.length && timingSafeEqual(a, b); };
  const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { ...HEADERS, 'content-type': `${type}; charset=utf-8` }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
  const server = http.createServer(async (req, res) => {
    try {
      const { port: p } = server.address();
      if (![`127.0.0.1:${p}`, `localhost:${p}`].includes(req.headers.host)) return send(res, 403, { error: '只能從這台電腦開' });
      const url = new URL(req.url, `http://127.0.0.1:${p}`);
      if (req.method === 'GET' && Object.hasOwn(FILES, url.pathname)) {
        const [file, type] = FILES[url.pathname];
        return send(res, 200, fs.readFileSync(new URL(file, PAGE)), type);
      }
      const name = /^\/api\/([a-z]+)$/.exec(url.pathname)?.[1];
      if (!name) return send(res, 404, { error: '沒有這一頁' });
      if (!okToken(req.headers['x-mycelium-token'])) return send(res, 403, { error: '通行碼不對，請用終端機印出來的完整網址重新開啟' });
      if (req.method === 'GET' && Object.hasOwn(READ, name)) return send(res, 200, READ[name](store, Object.fromEntries(url.searchParams), env));
      if (req.method !== 'POST' || !Object.hasOwn(WRITE, name)) return send(res, 404, { error: '沒有這個動作' });
      if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: '格式不對' });
      const parts = [];
      let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) return send(res, 413, { error: '內容太長' }); parts.push(chunk); }
      let body;
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return send(res, 400, { error: '格式不對' }); }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: '格式不對' });
      return send(res, 200, WRITE[name](store, body, env));
    } catch (e) {
      if (!res.headersSent) send(res, e.code >= 400 && e.code < 500 ? e.code : 400, { error: e.message });
      else res.end();
    }
    return undefined;
  });
  await new Promise((resolve, reject) => {
    server.once('error', (e) => {
      // 預設的連接埠被占用就換一個空的
      if (e.code === 'EADDRINUSE' && port !== 0) server.listen(0, '127.0.0.1', resolve); else reject(e);
    });
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, token, url: `http://127.0.0.1:${server.address().port}/#t=${token}`,
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) };
}
