// mycelium 審閱頁。畫面文字一律用 textContent 放，不組 HTML 字串。
const $ = (s) => document.querySelector(s);
const TYPES = { person: '人物', place: '地點', item: '物件', event: '事件', rule: '規則', thread: '伏筆', concept: '概念' };
const TABS = { scenes: '場次', people: '人物與事物', review: '待審', changes: '最近改動', check: '找矛盾' };
const token = (() => {
  const m = /[#&]t=([\w-]+)/.exec(location.hash);
  if (m) { sessionStorage.setItem('mycelium', m[1]); history.replaceState(null, '', '/'); }
  return m?.[1] ?? sessionStorage.getItem('mycelium') ?? '';
})();
const S = { space: null, work: '', route: '', at: '', tab: 'scenes', open: null, q: '', data: null, version: null, editing: false };

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k in e && !k.startsWith('aria')) e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat(9).filter((x) => x != null && x !== false));
  return e;
}
const svg = (tag, attrs) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
let toastTimer;
function toast(text, undo) {
  const t = $('#toast');
  t.replaceChildren(text, undo ? h('button', { class: 'link', onclick: async () => { t.classList.remove('on'); try { await undo(); } catch (e) { toast(e.message); } } }, '復原') : '');
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), undo ? 9000 : 3200);
}

async function api(name, params = {}, body) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ''));
  let r;
  try {
    r = await fetch(`/api/${name}?${q}`, { method: body ? 'POST' : 'GET', headers: { 'x-mycelium-token': token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  } catch { throw new Error('連不上 mycelium。看看終端機裡的 mycelium view 是不是關掉了。'); }
  const out = await r.json();
  if (!r.ok) throw new Error(out.error);
  return out;
}
const here = (extra) => ({ space: S.space, work: S.work, route: S.route, at: S.at, ...extra });
async function write(name, body, done, undo) {
  const r = await api(name, {}, { space: S.space, ...body });
  S.editing = false;
  await refresh();
  toast(done, undo && (() => write(undo, body, '已復原')));
  return r;
}

// ---- 一條紀錄 ----
const goto = (id) => () => { S.tab = 'people'; S.open = id; S.q = ''; draw(true); };
function factRow(f, { who = false, actions = true, note = null } = {}) {
  const box = h('li', { class: `fact${f.to ? ' past' : ''}` });
  const name = f.subject.id ? h('button', { class: 'link who', onclick: goto(f.subject.id) }, f.subject.name) : h('span', { class: 'who' }, f.subject.name);
  const grade = f.canon === 'decided' ? h('span', { class: 'fixed' }, f.relayed ? 'AI 轉述的定案' : '已定案') : f.canon === 'proposed' ? h('span', { class: 'wait' }, '還沒審') : null;
  const meta = h('div', { class: 'meta' },
    note && h('span', {}, note),
    (f.fromText || f.toText) && h('span', {}, f.toText ? `${f.fromText ?? '一直'}到${f.toText}` : `${f.fromText}起`),
    grade, f.stance === 'claim' && h('span', { class: 'doubt' }, '說法，不一定是真的'), f.needsReview && h('span', { class: 'wait' }, '引用的內容改過，請看一下'),
    f.docPending && h('span', { class: 'wait' }, '設定文件還沒跟著改'), f.source && h('span', {}, `${f.source.path} ${f.source.locator ?? ''}`), f.audience !== 'public' && h('span', { class: 'doubt' }, '私下'));
  if (actions) meta.append(buttons(f, box));
  box.append(h('p', { class: 'say' }, who && name, h('span', { class: 'pred' }, f.predicate), f.objectEntity ? h('button', { class: 'link', onclick: goto(f.objectEntity) }, f.object) : f.object), meta);
  return box;
}
function buttons(f, box) {
  const can = S.data.canDecide;
  const why = can ? null : '要由作者自己在終端機執行 mycelium view 開這個頁面，才能定案或退回';
  const act = (label, name, done, undo) => h('button', { class: 'act', disabled: !can, title: why, onclick: async (e) => { e.target.disabled = true; try { await write(name, { id: f.id }, done, undo); } catch (x) { toast(x.message); e.target.disabled = false; } } }, label);
  const list = h('span', { class: 'acts' });
  const story = S.data.kind === 'story';
  if (f.status === 'active') {
    if (f.canon === 'decided') list.append(act('重開', 'reopen', '已重開，可以改了'));
    else {
      if (f.editable) list.append(h('button', { class: 'act', onclick: () => editForm(f, box) }, '改'));
      // 原文就有的不用逐條定案；要整條拿掉在「改」裡面
      if (story && (f.canon === 'proposed' || !f.editable)) list.append(act('定案', 'decide', '已定案', 'reopen'), act('退回', 'reject', '已退回，之後查不到這條', 'reopen'));
    }
  } else if (f.status === 'rejected' && story) list.append(act('重開', 'reopen', '已重開'));
  return list;
}
const timeSelect = (id, value, first) => h('select', { id, 'aria-label': '時間' }, first && h('option', { value: '' }, first), S.data.times.map((t) => h('option', { value: t.id, selected: t.id === value }, t.label)));
function decideBox() { return S.data.canDecide ? h('label', {}, h('input', { type: 'checkbox', name: 'decide', checked: true }), '存好就定案') : null; }

function editForm(f, box) {
  if (box.querySelector('.edit')) { box.querySelector('.edit').remove(); S.editing = false; return; }
  S.editing = true;
  const err = h('p', { class: 'err', role: 'alert' });
  const text = f.objectEntity ? entityPick(f.objectEntity) : h('textarea', { 'aria-label': '新的內容', value: f.object });
  const story = S.data.kind === 'story';
  const when = timeSelect('', S.at, '選時間點');
  const save = h('button', { class: 'main-act' }, '儲存');
  const form = h('form', { class: 'edit', onsubmit: async (e) => {
    e.preventDefault();
    const d = new FormData(form);
    if (text.value.trim() === String(f.objectEntity ?? f.object).trim()) { err.textContent = '內容跟原本一樣，不用存'; return; }
    save.disabled = true; err.textContent = '';
    try {
      const r = await write('edit', { id: f.id, mode: d.get('mode'), at: when.value, route: S.route, decide: d.get('decide') === 'on', reason: d.get('reason'),
        ...(f.objectEntity ? { objectEntity: text.value } : { objectText: text.value }) }, '已儲存');
      if (r.affected) toast(`已儲存。有 ${r.affected} 條紀錄引用到它，已標出來請你看一下`);
    } catch (x) { err.textContent = x.message; save.disabled = false; S.editing = true; }
  } },
  h('div', {}, h('strong', {}, `${f.subject.name}　${f.predicate}`)), text,
  h('fieldset', {}, h('legend', {}, '為什麼要改'),
    h('label', {}, h('input', { type: 'radio', name: 'mode', value: 'fix', checked: true }), '本來就寫錯，從頭到尾都該是這樣'),
    h('label', {}, h('input', { type: 'radio', name: 'mode', value: 'change' }), '故事裡後來變了，從', when, '起')),
  h('label', {}, '原因（可以不寫）', h('input', { name: 'reason', maxLength: 200 })), story && decideBox(), err,
  h('div', { class: 'row' }, save, h('button', { type: 'button', class: 'act', onclick: () => { form.remove(); S.editing = false; } }, '取消'),
    story && f.canon !== 'proposed' && h('button', { type: 'button', class: 'act', disabled: !S.data.canDecide, onclick: async () => { try { await write('reject', { id: f.id }, '已拿掉，之後查不到這條', 'reopen'); } catch (x) { err.textContent = x.message; } } }, '整條拿掉')));
  when.addEventListener('change', () => { form.querySelector('[value=change]').checked = true; });
  box.append(form);
  text.focus();
}
const entityPick = (value) => h('select', { 'aria-label': '人事物' }, S.data.entities.map((e) => h('option', { value: e.id, selected: e.id === value }, `${e.name}（${TYPES[e.type] ?? e.type}）`)));
function addForm(entity) {
  const err = h('p', { class: 'err', role: 'alert' });
  const pred = h('input', { placeholder: '例如 身分、帶著、害怕', 'aria-label': '哪方面的事', required: true });
  const text = h('textarea', { 'aria-label': '內容', required: true });
  const when = timeSelect('', S.at, S.data.kind === 'story' ? '選從什麼時候起' : '選日期');
  const holder = h('div', {});
  const start = h('button', { class: 'act', onclick: () => { S.editing = true; start.hidden = true; holder.append(form); pred.focus(); } }, '新增一條');
  const form = h('form', { class: 'edit', onsubmit: async (e) => {
    e.preventDefault(); err.textContent = '';
    if (!when.value) { err.textContent = '選一個時間點，之後查那一刻才找得到'; return; }
    try { await write('add', { entity: entity.id, predicate: pred.value, objectText: text.value, at: when.value, work: S.work, route: S.route, decide: new FormData(form).get('decide') === 'on' }, '已新增'); } catch (x) { err.textContent = x.message; }
  } }, h('div', { class: 'row' }, h('strong', {}, entity.name), pred, '從', when, '起'), text, S.data.kind === 'story' && decideBox(), err,
  h('div', { class: 'row' }, h('button', { class: 'main-act' }, '新增'), h('button', { type: 'button', class: 'act', onclick: () => { form.remove(); start.hidden = false; S.editing = false; } }, '取消')));
  holder.append(start);
  return holder;
}
const list = (facts, opts, empty) => (facts.length ? h('ul', {}, facts.map((f) => factRow(f, opts))) : h('p', { class: 'empty' }, empty));

// ---- 各個檢視 ----
const label = (id) => S.data.times.find((t) => t.id === id)?.label ?? id;
const routeName = (id) => S.data.routes.find((r) => r.id === id)?.name ?? id;
const VIEW = {
  async scenes() {
    if (S.open) return scene(await api('scene', here({ id: S.open })));
    const units = S.data.units.filter((u) => u.kind !== 'work' && (!S.work || u.work === S.work) && (!u.route || !S.route || u.route === S.route));
    if (!units.length) return h('div', { class: 'sheet' }, h('h1', {}, '場次'), h('p', { class: 'empty' }, S.data.kind === 'story' ? '還沒有章節或場次。請 AI 把大綱匯進來，或用 create_unit 建立。' : '社交記憶沒有場次，請看「人物與事物」。'));
    const parents = new Set(units.map((u) => u.parent));
    const groups = [];
    for (const u of units) {
      if (parents.has(u.id)) { groups.push({ head: u, items: [] }); continue; }
      let g = groups.find((x) => x.head?.id === u.parent);
      if (!g) { g = { head: null, title: u.parentTitle, items: [] }; groups.push(g); }
      g.items.push(u);
    }
    return h('div', { class: 'sheet' }, h('h1', {}, '場次'), h('p', { class: 'lead' }, '照書裡的先後。點一場，看動筆前要注意什麼。'),
      groups.filter((g) => g.items.length).map((g) => h('section', { class: 'vol' }, h('h2', {}, g.head?.title ?? g.title ?? ''), g.items.map((u) => h('button', { class: `scene${u.route ? ' branch' : ''}`, onclick: () => { S.open = u.id; draw(true); } },
        h('b', {}, u.title ?? '（沒有標題）'), h('span', {}, u.present.map((id) => S.data.entities.find((e) => e.id === id)?.name).filter(Boolean).join('、')),
        h('span', {}, [u.timeFrom && label(u.timeFrom), u.route && routeName(u.route)].filter(Boolean).join('　')))))));
  },
  async people() {
    if (S.open) return person(await api('entity', here({ id: S.open })));
    const by = new Map();
    for (const e of S.data.entities) { if (!by.has(e.type)) by.set(e.type, []); by.get(e.type).push(e); }
    const order = [...Object.keys(TYPES), ...by.keys()];
    return h('div', { class: 'sheet' }, h('h1', {}, '人物與事物'), [...new Set(order)].filter((t) => by.has(t)).map((t) => h('section', {}, h('h2', {}, TYPES[t] ?? t),
      h('div', { class: 'cast' }, by.get(t).sort((a, b) => b.n - a.n).map((e) => h('button', { onclick: goto(e.id) }, h('b', {}, e.name), h('span', {}, `${e.n} 條`)))))));
  },
  async review() {
    const r = await api('review', here());
    if (S.data.kind !== 'story') return h('div', { class: 'sheet' }, h('h1', {}, '待審'), h('p', { class: 'empty' }, '社交記憶不用審，要改請到「人物與事物」。'));
    const total = r.proposed.length + r.relayed.length + r.conflicts.length + r.repairs.length;
    return h('div', { class: 'sheet' }, h('h1', {}, '待審'), !S.data.canDecide && h('p', { class: 'note' }, '這個頁面不是你從終端機開的，所以只能看和改，不能定案。要定案請在終端機執行 mycelium view。'),
      !total && h('p', { class: 'empty' }, '都審完了。AI 之後補的設定會出現在這裡。'),
      r.conflicts.length > 0 && [h('h2', {}, '兩邊改得不一樣，要選一個'), r.conflicts.map((c) => h('div', { class: 'clash' }, c.facts.length ? h('ul', {}, c.facts.map((x) => factRow(x.fact, { who: true, actions: false, note: x.role }))) : null, h('details', {}, h('summary', {}, '系統紀錄的原因'), h('p', { class: 'empty' }, c.detail)), h('div', { class: 'row' },
        [['keep_first', '保留先寫的'], ['take_second', '改用後寫的']].map(([choice, text]) => h('button', { class: 'act', disabled: !S.data.canDecide, onclick: async () => { try { await write('resolve', { id: c.id, choice }, '已決定'); } catch (x) { toast(x.message); } } }, text)))))],
      r.proposed.length > 0 && [h('h2', {}, 'AI 補的，你還沒看', h('small', {}, `${r.proposed.length} 條`)), list(r.proposed, { who: true })],
      r.relayed.length > 0 && [h('h2', {}, 'AI 說你在對話裡定案的', h('small', {}, '不對就重開')), list(r.relayed, { who: true })],
      r.repairs.length > 0 && [h('h2', {}, '改了記憶，設定文件還沒跟著改', h('small', {}, '請 AI「把待修復的寫回文件」')), list(r.repairs, { who: true, actions: false })]);
  },
  async changes() {
    const groups = await api('changes', here());
    const seenKey = `seen:${S.space}`;
    const seen = localStorage.getItem(seenKey) ?? '';
    if (groups[0]) localStorage.setItem(seenKey, groups[0].hlc);
    const word = { new: '新增', end: '不再成立', supersede: '後來變了，原本是', correct: '改正了，原本是' };
    return h('div', { class: 'sheet' }, h('h1', {}, '最近改動'), !groups.length && h('p', { class: 'empty' }, '還沒有任何紀錄。'), groups.map((g) => {
      const rows = () => h('ul', {}, g.items.map((x) => factRow(x.fact, { who: true, note: word[x.kind], actions: x.kind === 'new' })));
      return h('section', {}, h('h2', {}, new Date(g.time).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' }), h('small', {}, seen && g.hlc > seen ? `${g.count} 筆，上次之後的` : `${g.count} 筆`)),
        g.count > 12 ? h('details', { ontoggle: (e) => { if (e.target.open && !e.target.querySelector('ul')) e.target.append(rows(), g.count > g.items.length ? h('p', { class: 'empty' }, `只列前 ${g.items.length} 筆`) : ''); } }, h('summary', {}, '一次寫了很多，展開看')) : rows());
    }));
  },
  async check() {
    if (S.data.kind !== 'story') return h('div', { class: 'sheet' }, h('h1', {}, '找矛盾'), h('p', { class: 'empty' }, '這項只檢查故事。'));
    const r = await api('check', here());
    return h('div', { class: 'sheet' }, h('h1', {}, '找矛盾'), h('p', { class: 'lead' }, '同時在兩地、死後還有動作、說了當時不知道的事、因果繞圈、揭曉前沒給線索。有些可能是你故意的，這裡只列出來。'),
      r.map((w) => h('section', {}, h('h2', {}, w.work), w.issues.length ? [...new Set(w.issues.map((x) => x.kind))].map((k) => [h('h3', { class: 'why' }, k), w.issues.filter((x) => x.kind === k).map((x) => h('p', { class: 'issue' }, x.text))]) : h('p', { class: 'empty' }, '記下來的事裡沒有抓到矛盾。沒記的不會檢查。'),
        !w.readerChecked && h('p', { class: 'empty' }, '還沒有記讀者在哪一場看到什麼，所以沒檢查線索。'))));
  },
};
function back(text) { return h('button', { class: 'link', onclick: () => { S.open = null; draw(true); } }, text); }
function person(r) {
  const m = r.minds;
  const group = [['known', '知道'], ['believed', '以為'], ['suspects', '懷疑'], ['unaware', '不知道'], ['said', '說過']];
  return h('div', { class: 'sheet' }, back('回到清單'), h('h1', {}, r.entity.name, h('small', {}, [TYPES[r.entity.type] ?? r.entity.type, r.aliases.length && `又叫 ${r.aliases.join('、')}`].filter(Boolean).join('，'))),
    r.entity.summary && h('p', { class: 'lead' }, r.entity.summary),
    h('h2', {}, S.at ? `${label(S.at)}的時候` : '現在', h('small', {}, `${r.active.length} 條`)), list(r.active, {}, '這個時候沒有紀錄。'), addForm(r.entity),
    m && group.some(([k]) => m[k].length) && [h('h2', {}, '心裡'), h('div', { class: 'minds' }, group.filter(([k]) => m[k].length).map(([k, t]) => h('section', {}, h('h3', {}, t), h('ul', {}, m[k].map((x) => h('li', {}, x.text))))))],
    r.past.length > 0 && [h('h2', {}, '之前是這樣'), list(r.past, {})]);
}
function scene(r) {
  const u = r.unit;
  const people = S.data.entities.filter((e) => e.type === 'person');
  const now = new Set(u.present);
  const cast = h('details', { ontoggle: (e) => { S.editing = e.target.open; } }, h('summary', {}, r.present.length ? `在場：${r.present.map((p) => p.name).join('、')}` : '還沒記誰在場，點這裡選'),
    h('div', { class: 'chips' }, people.map((p) => h('label', {}, h('input', { type: 'checkbox', checked: now.has(p.id), onchange: (e) => (e.target.checked ? now.add(p.id) : now.delete(p.id)) }), p.name))),
    h('button', { class: 'main-act', onclick: async () => { try { await write('present', { id: u.id, present: [...now] }, '已存在場的人'); } catch (x) { toast(x.message); } } }, '儲存在場的人'));
  return h('div', { class: 'sheet' }, back('回到場次'), h('h1', {}, u.title ?? '（沒有標題）', h('small', {}, [u.timeFrom && label(u.timeFrom), u.route && routeName(u.route)].filter(Boolean).join('，'))), cast,
    h('h2', {}, '動筆前要注意的'), r.brief ? [!r.brief.complete && h('p', { class: 'note' }, '這份檢查還不完整，缺什麼寫在下面。'), h('div', { class: 'brief' }, r.brief.text)] : h('p', { class: 'note' }, r.briefError.includes('在場') ? '先選這一場有誰在場，才列得出來。' : r.briefError),
    r.facts.length > 0 && [h('h2', {}, '這一場揭露、埋下或收回的'), list(r.facts, {})],
    r.starts.length > 0 && [h('h2', {}, `${label(u.timeFrom)}開始的事`), list(r.starts, { who: true })], r.ends.length > 0 && [h('h2', {}, `${label(u.timeFrom)}結束的事`), list(r.ends, { who: true })]);
}
async function results() {
  const hits = await api('search', here({ q: S.q }));
  return h('div', { class: 'sheet' }, h('h1', {}, `找「${S.q}」`), !hits.length && h('p', { class: 'empty' }, '沒有找到。搜尋只比對字面，換個說法再試。'),
    h('div', { class: 'cast' }, hits.filter((x) => x.kind === 'entity').map((e) => h('button', { onclick: goto(e.id) }, h('b', {}, e.name)))), list(hits.filter((x) => x.kind === 'fact').map((x) => x.fact), { who: true }, ''));
}

// ---- 時間主幹 ----
function spine() {
  const box = $('#spine');
  const { times, routes } = S.data;
  const ROW = 34;
  const indexOf = new Map(times.map((t, i) => [t.id, i]));
  const y = (i) => i * ROW + ROW / 2;
  const lanes = routes.filter((r) => indexOf.has(r.forkAt)).slice(0, 6);
  const x = (r) => 18 + (r ? (lanes.indexOf(r) + 1) * 13 : 0);
  const pick = (id) => { S.at = S.at === id ? '' : id; draw(); };
  const g = svg('svg', { width: 18 + lanes.length * 13 + 12, height: times.length * ROW, 'aria-hidden': 'true' });
  const chain = new Set();
  for (let r = routes.find((q) => q.id === S.route); r; r = routes.find((q) => q.id === r.parent)) chain.add(r.id);
  if (times.length) g.append(svg('path', { d: `M18 ${y(0)}V${y(times.length - 1)}` }));
  for (const r of lanes) {
    const from = lanes.find((q) => q.id === r.parent) ?? null;
    const i = indexOf.get(r.forkAt);
    g.append(svg('path', { d: `M${x(from)} ${y(i)}C${x(from)} ${y(i) + 18} ${x(r)} ${y(i) + 8} ${x(r)} ${y(i) + 30}V${Math.max(y(i) + 30, y(times.length - 1))}`, class: S.route && !chain.has(r.id) ? 'other' : '' }));
  }
  const most = Math.max(1, ...times.map((t) => t.n));
  times.forEach((t, i) => g.append(svg('circle', { cx: 18, cy: y(i), r: S.at === t.id ? 7 : t.n ? 3 + 5 * Math.sqrt(t.n / most) : 2.5, class: S.at === t.id ? 'here' : t.n ? '' : 'none' })));
  const trunk = h('div', { class: 'trunk' }, times.map((t) => h('button', { class: 'tick', 'aria-pressed': String(S.at === t.id), title: `${t.label}：${t.n} 件事從這時候開始`, onclick: () => pick(t.id) }, t.label)));
  trunk.style.setProperty('--indent', `${18 + lanes.length * 13 + 18}px`);
  trunk.prepend(g);
  const small = timeSelect('when', S.at, '故事時間：最後');
  small.addEventListener('change', () => { S.at = small.value; draw(); });
  box.replaceChildren(h('p', {}, S.at ? ['停在這一刻。', h('button', { class: 'link', onclick: () => pick(S.at) }, '回到最後')] : '點一個時間，看那一刻的樣子'), trunk, small);
}

// ---- 外框 ----
function frame() {
  const works = S.data.units.filter((u) => u.kind === 'work');
  $('#work').replaceChildren(h('option', { value: '' }, '全部作品'), ...works.map((w) => h('option', { value: w.id, selected: w.id === S.work }, w.title)));
  $('#work').hidden = works.length < 2;
  $('#route').replaceChildren(h('option', { value: '' }, '主線'), ...S.data.routes.map((r) => h('option', { value: r.id, selected: r.id === S.route }, `支線：${r.name}`)));
  $('#route').hidden = !S.data.routes.length;
  $('#tabs').replaceChildren(...Object.entries(TABS).map(([k, t]) => h('button', { 'aria-current': S.tab === k && !S.q ? 'page' : null, onclick: () => { S.tab = k; S.open = null; S.q = ''; $('#q').value = ''; draw(true); } }, t, k === 'review' && S.data.waiting > 0 && h('span', { class: 'count' }, S.data.waiting))));
  spine();
}
let drawing = 0;
async function draw(top = false) {
  const n = ++drawing;
  S.editing = false;
  frame();
  let body;
  try { body = S.q ? await results() : await VIEW[S.tab](); } catch (e) { body = h('div', { class: 'sheet' }, h('p', { class: 'note' }, e.message), S.open && back('回到清單')); }
  if (n !== drawing) return;
  $('#main').replaceChildren(body);
  if (top) { $('#main').scrollTop = 0; $('#main').focus({ preventScroll: true }); }
}
async function refresh() { S.data = await api('space', { space: S.space, work: S.work }); S.version = (await api('version')).v; await draw(); }
async function openSpace(id) {
  S.space = id; S.route = ''; S.at = ''; S.open = null; S.q = '';
  localStorage.setItem('space', id);
  S.data = await api('space', { space: id });
  S.work = S.data.units.find((u) => u.kind === 'work')?.id ?? '';
  if (S.data.kind !== 'story') S.tab = 'people';
  await refresh();
}
async function start() {
  const spaces = await api('spaces');
  if (!spaces.length) { $('#main').append(h('div', { class: 'sheet' }, h('h1', {}, '還沒有記憶'), h('p', { class: 'lead' }, '先用 mycelium init 建一個空間，或請 AI 幫你把設定匯進來。'))); return; }
  const last = localStorage.getItem('space');
  $('#space').replaceChildren(...spaces.map((s) => h('option', { value: s.id }, s.name)));
  $('#space').value = spaces.some((s) => s.id === last) ? last : spaces[0].id;
  $('#space').addEventListener('change', (e) => openSpace(e.target.value));
  $('#work').addEventListener('change', (e) => { S.work = e.target.value; S.open = null; draw(true); });
  $('#route').addEventListener('change', (e) => { S.route = e.target.value; if (S.tab === 'scenes') S.open = null; draw(true); });
  $('#find').addEventListener('submit', (e) => { e.preventDefault(); S.q = $('#q').value.trim(); S.open = null; draw(true); });
  await openSpace($('#space').value);
  // AI 或另一個視窗改了內容就自動更新；正在改的時候不打斷
  setInterval(async () => {
    if (document.hidden || S.editing) return;
    try { const { v } = await api('version'); if (v !== S.version && !S.editing) { await refresh(); toast('內容有更新'); } } catch { /* 下次再試 */ }
  }, 4000);
}
start().catch((e) => $('#main').append(h('p', { class: 'note' }, e.message)));
