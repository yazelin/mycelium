// 引用種類的性質測試：固定種子的亂數產生三台裝置各自寫、隨機同步的操作序列，主角是版本 2 的 remember。
// 產生器會產：幾台各自用同一個 id 建立內容不同（或相同）的單位，再各自對「自己看到的那個」寫事實（主體、客體）；
//   客體是時間點、或 validFrom／validTo 引用時間點，而另一台並行移除、移動、移除後重新插入那個點；
//   客體是事實，而幾台各自用同一個事實 id 寫了不同內容；跨空間的引用、從來不存在的對象（故意的無效輸入）；偶爾不帶身分。
// 斷言（規格判定全部由測試自己算，不讀實作的衍生欄位 created_op、unit_alias、time_points；只在最後另外核對 created_op）：
//   1. 每筆版本 2 的 remember 套用當下的結局恰好是下面其中一種。「資料列沒變」不算交代。
//        生效：事實是這一筆寫出來的（套用前沒有這個 id、套用後有），內容跟操作寫的一樣，而且每個引用的身分都核對過：
//          - 單位：操作帶的建立身分所指的那筆建立，跟目前生效的那筆建立是同一個身分（測試自己從操作內容算），
//            而且寫的人看過同一個身分的建立；單位在同一個空間。
//          - 時間點：這個點在清單裡，而且它目前這次擺放（最後一筆讓它換位置、消失或出現的操作）是寫的人看過的。
//          - 事實：被引用的那條在同一個空間，操作帶的身分就是寫出它的那筆操作，而且寫的人看過那筆。
//          - validFrom、validTo：都在清單裡，開始不晚於結束。
//        擱置：conflicts 有這一筆，沒有寫出事實。
//        明確拒絕（略過並警告）：只能是產生器故意產的無效輸入（清單由產生器記，不看實作的回應）；反過來，無效輸入一定被拒絕。
//   2. 作者對被擱置的 remember 選了改採後到者而生效：內容一樣要對、單位與事實的身分一樣要核對（作者的選擇不能讓事實掛到別人的單位上）；
//      只有「時間點被重新擺放過」可以由作者放行。
//   3. 每套用一筆之後：事實引用的單位、實體、事實都在同一個空間；引用的時間點（客體、validFrom、validTo）都在清單裡；
//      開始不晚於結束。（被引用的時間點不能被移除、移動不能讓區間倒置。）
//   4. 到達順序：隨機挑一部分操作晚到，換序套用、重開、整份重建三者相同（assertThreeWay，含 facts 的新欄位）。
// Task 7 前置補的入口（每一種都有逐筆的結局斷言）：
//   - 起訖時間點帶節點（validFromGen、validToGen）：生效的話，那個點目前這次擺放是寫的人看過的。
//   - log_episode（版本 2，at 帶節點）；幾台各自用同一個紀錄 id 寫入；remember 的 sourceEpisode 帶紀錄的建立身分。
//   - invalidate（版本 2：目標與 by 帶建立身分、at 帶節點；版本 1：較早版本的程式寫的，不帶身分）。
//   - 整份清單覆寫（set_chapters）：加點、少點、換順序。
//   - 社交空間（日期軸，全部版本 1）：幾台各自用同一個事實 id 寫入（內容有時相同），再用 id 取代、引用、失效它。
//     版本 1 的引用生效的話，那個 id 到當時為止只能有一種內容的寫入（不然認不出指的是哪一條）。
//   每套用一筆之後另外核對：事實的 source_episode、紀錄的 at 不懸空；全文索引跟資料表逐列一致。
// 內容全是虛構的甲乙丙丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../core/sqlite.mjs';
import { rebuildAll, replayOp } from '../../core/store.mjs';
import { compareOps } from '../../core/apply.mjs';
import { assertThreeWay, assertFtsConsistent } from './helpers/threeway.mjs';

// 預設固定一組種子；要多跑幾組就設環境變數 PROP_SEED（整數）
const SEED = Number.parseInt(process.env.PROP_SEED ?? '20261208', 10);
// 涵蓋量的門檻是照預設種子調的，只在預設種子檢查；另外指定種子時只驗正確性
const enough = (ok, msg) => { if (process.env.PROP_SEED == null) assert.ok(ok, msg); };
const FULL = 40; // 跑三向比對的組數
const SPEC_ONLY = 260; // 另外只跑逐筆斷言的組數
const DEVS = ['A', 'B', 'C'];
const BASE_POINTS = ['t0', 't1', 't2', 't3', 't4', 't5'];
const SHARED_UNITS = ['d1', 'd2']; // 幾台會各自拿來建立的單位 id
const SHARED_FACTS = ['fx', 'fy']; // 幾台會各自拿來寫入的事實 id
const SHARED_EPISODES = ['px', 'py']; // 幾台會各自拿來寫入的紀錄 id
const SOCIAL_FACTS = ['sx', 'sy']; // 社交空間裡幾台會各自拿來寫入的事實 id（版本 1）
const J = JSON.stringify;

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (xs) => xs[int(xs.length)] };
}

function generate(seed) {
  const r = rng(seed);
  let serial = 0;
  const mk = (type, data, k, dev, space = 's1', v = 2) => {
    const op = { id: `op-${dev}-${String(k).padStart(4, '0')}-${String(++serial).padStart(4, '0')}`, dev,
      hlc: `${String(1000 + k).padStart(13, '0')}-0000-${dev}`, type, space, data };
    if (v) op.v = v;
    return op;
  };
  const base = [mk('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: BASE_POINTS }, 1, 'A', 's1', 0),
    mk('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] }, 2, 'A', 's2', 0),
    mk('create_entity', { entityId: 'e1', type: 'person', name: '甲' }, 3, 'A', 's1', 0),
    mk('create_entity', { entityId: 'e2', type: 'person', name: '乙' }, 4, 'A', 's1', 0),
    mk('create_entity', { entityId: 'x1', type: 'person', name: '丁' }, 5, 'A', 's2', 0),
    mk('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '示範作品', ord: 'i' }, 6, 'A', 's1'),
    mk('create_unit', { unitId: 'v', parent: null, kind: 'work', title: '另一部作品', ord: 'i' }, 7, 'A', 's2'),
    mk('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', audience: 'public', objectText: '城裡' }, 8, 'A', 's1', 0),
    mk('create_space', { name: '聊天', kind: 'social', timeAxis: 'date' }, 9, 'A', 'c', 0),
    mk('create_entity', { entityId: 'q1', type: 'person', name: '丙' }, 10, 'A', 'c', 0),
    mk('log_episode', { episodeId: 'p0', at: 't0', source: '對話', audience: 'public', body: '甲說的第一段話' }, 11, 'A', 's1', 0),
    mk('log_episode', { episodeId: 'pv', at: 't0', source: '對話', audience: 'public', body: '丁說的話' }, 12, 'A', 's2', 0)];
  const PV = base[11].id;
  const W = base[5].id;
  const V = base[6].id;
  const all = base.slice();
  const dev = Object.fromEntries(DEVS.map((d) => [d, { known: new Set(base), db: openDb(':memory:'), k: base.length }]));
  for (const d of DEVS) rebuildAll(dev[d].db, base);
  const seen = new Map(); // 操作 id → 寫的那台當時看過的操作 id
  const invalid = new Set(); // 產生器故意產的無效輸入
  let n = 0;
  const steps = 14 + r.int(26);
  for (let i = 0; i < steps; i++) {
    const name = r.pick(DEVS);
    const me = dev[name];
    if (r.next() < 0.2) { // 跟另一台同步（單向或雙向）
      const other = dev[r.pick(DEVS.filter((d) => d !== name))];
      for (const o of other.known) me.known.add(o);
      if (r.next() < 0.5) for (const o of me.known) other.known.add(o);
      const quiet = console.warn; console.warn = () => {};
      try {
        for (const x of [me, other]) { rebuildAll(x.db, [...x.known]); x.k = Math.max(x.k, ...[...x.known].map((o) => Number(o.hlc.slice(0, 13)) - 1000)); }
      } finally { console.warn = quiet; }
      continue;
    }
    const q = (sql, ...p) => me.db.prepare(sql).all(...p);
    const units = q("SELECT * FROM units WHERE space = 's1'");
    const facts = q("SELECT * FROM facts WHERE space = 's1'");
    const points = JSON.parse(q("SELECT chapters_json FROM spaces WHERE id = 's1'")[0].chapters_json);
    const nodeOf = (id) => q("SELECT node FROM time_points WHERE space = 's1' AND id = ? AND vacated = 0", id)[0]?.node;
    const episodes = q("SELECT * FROM episodes WHERE space = 's1'");
    const cfacts = q("SELECT * FROM facts WHERE space = 'c'");
    const k = ++me.k;
    const fid = () => `f${++n}`;
    const rem = (data, space = 's1') => mk('remember', { subjectId: 'e1', predicate: '相關', audience: 'public', author: name, ...data }, k, name, space);
    const roll = r.next();
    let op;
    const freeUnits = SHARED_UNITS.filter((id) => !q('SELECT 1 AS x FROM units WHERE id = ?', id).length);
    const freeFacts = SHARED_FACTS.filter((id) => !q('SELECT 1 AS x FROM facts WHERE id = ?', id).length);
    const movedFacts = q("SELECT id, space FROM conflicts WHERE status = 'pending' AND kind IN ('fact_time_moved', 'fact_time_inverted') ORDER BY id");
    if (movedFacts.length && r.next() < 0.4) {
      // 這台看得到被擱置的事實（時間點被重新擺放過）：作者選改採後到者
      const c = r.pick(movedFacts);
      op = mk('resolve_conflict', { conflictId: c.id, choice: 'take_second' }, k, name, c.space);
    } else if (freeUnits.length && roll < 0.14) {
      // 共用 id 的單位：這台還沒看過別人建的，自己建一個。內容一半固定（各台相同）、一半各寫各的；偶爾建在另一個空間
      const id = r.pick(freeUnits);
      const far = r.next() < 0.15;
      op = mk('create_unit', { unitId: id, parent: far ? 'v' : 'w', parentGen: far ? V : W, kind: '章',
        title: r.next() < 0.5 ? `共用${id}` : `${name}的${id}`, ord: 'k' }, k, name, far ? 's2' : 's1');
    } else if (freeFacts.length && roll < 0.22) {
      // 共用 id 的事實：各台各寫各的內容
      op = rem({ factId: r.pick(freeFacts), object: { kind: 'text', text: r.next() < 0.3 ? '相同的內容' : `${name}寫的` } });
    } else if (roll < 0.34) {
      // 時間點：移除、移動、插入新的點、把被移除的點加回來
      const lost = BASE_POINTS.filter((p) => !points.includes(p));
      const t = r.next();
      if (lost.length && t < 0.25) op = mk('insert_time_point', { id: r.pick(lost), label: '加回來的', after: points.length ? r.pick([null, ...points]) : null }, k, name);
      else if (t < 0.35) op = mk('insert_time_point', { id: `n${k}${name}`, label: `n${k}${name}`, after: points.length ? r.pick([null, ...points]) : null }, k, name);
      else if (points.length >= 2 && t < 0.55) { const id = r.pick(points); op = mk('remove_time_point', { id, fromNode: nodeOf(id) }, k, name); }
      else if (points.length >= 2) { const id = r.pick(points); op = mk('move_time_point', { id, after: r.pick([null, ...points.filter((x) => x !== id)]), fromNode: nodeOf(id) }, k, name); }
      else { me.k--; continue; }
    } else if (roll < 0.46) {
      const pending = q("SELECT id, space FROM conflicts WHERE status = 'pending' ORDER BY id");
      if (!pending.length) { me.k--; continue; }
      const c = r.pick(pending);
      op = mk('resolve_conflict', { conflictId: c.id, choice: r.pick(['take_second', 'take_second', 'keep_first']) }, k, name, c.space);
    } else if (roll < 0.53) {
      // 故意的無效輸入：別的空間的實體、從來不存在的對象、別的空間的單位（帶著對的建立身分）、不能當主體的種類
      const bad = r.pick([
        { object: { kind: 'entity', id: 'x1' } }, { object: { kind: 'entity', id: '沒有這個人' } }, { subjectId: 'x1', object: { kind: 'text', text: '丁' } },
        { object: { kind: 'unit', id: 'v' }, objectGen: V }, { subjectKind: 'unit', subjectId: 'v', subjectGen: V, object: { kind: 'text', text: '丁' } },
        { object: { kind: 'unit', id: '沒有這個單位' }, objectGen: W }, { object: { kind: 'fact', id: '沒有這條' }, objectGen: W },
        { subjectKind: 'time_point', subjectId: 't0', object: { kind: 'text', text: '丁' } }, { object: { kind: 'text' } },
        // 來源紀錄從來不存在、在別的空間（帶著對的建立身分）
        { object: { kind: 'text', text: '丁' }, sourceEpisode: '沒有這筆', sourceEpisodeGen: W }, { object: { kind: 'text', text: '丁' }, sourceEpisode: 'pv', sourceEpisodeGen: PV }]);
      op = rem({ factId: fid(), ...bad });
      invalid.add(op.id);
    } else if (roll < 0.61 && facts.length) {
      // 版本 1 的 remember（較早版本的程式寫的）：用舊欄位引用、或取代這台看到的事實，不帶任何身分。
      // 目標多挑共用 id 與後來才寫的事實（合併後它的寫入可能被擱置、被決定不採用）
      const sharedF = facts.filter((f) => SHARED_FACTS.includes(f.id));
      const f = sharedF.length && r.next() < 0.5 ? r.pick(sharedF) : facts[facts.length - 1 - r.int(Math.min(3, facts.length))];
      const data = { factId: fid(), subjectId: 'e1', predicate: '知道', audience: 'public', author: name };
      if (r.next() < 0.7) data.objectFact = f.id; else { data.objectText = `取代${k}`; data.supersedes = [f.id]; }
      op = mk('remember', data, k, name, 's1', 0);
    } else if (roll < 0.66) {
      // 紀錄（版本 2，at 帶節點）。共用 id：這台還沒看過別人寫的就自己寫一筆
      const freeEp = SHARED_EPISODES.filter((id) => !q('SELECT 1 AS x FROM episodes WHERE id = ?', id).length);
      if (!points.length) { me.k--; continue; }
      const at = r.pick(points);
      const data = { episodeId: freeEp.length && r.next() < 0.6 ? r.pick(freeEp) : `p${k}${name}`, at, atGen: nodeOf(at), source: '對話', audience: 'public', body: `${name}記的第${k}段` };
      if (r.next() < 0.05) delete data.atGen;
      op = mk('log_episode', data, k, name);
    } else if (roll < 0.74 && facts.length && points.length) {
      // 失效。版本 2：目標與 by 帶這台看到的建立身分、at 帶節點；版本 1（較早版本的程式寫的）：只有 id
      const sharedF = facts.filter((f) => SHARED_FACTS.includes(f.id));
      const f = sharedF.length && r.next() < 0.5 ? r.pick(sharedF) : r.pick(facts);
      const at = r.pick(points);
      const by = r.next() < 0.35 ? r.pick(facts) : null;
      if (r.next() < 0.8) {
        const data = { factId: f.id, factGen: f.created_op, at, atGen: nodeOf(at) };
        if (by) { data.by = by.id; data.byGen = by.created_op; }
        if (r.next() < 0.06) { delete data.factGen; delete data.byGen; }
        if (r.next() < 0.04) delete data.atGen;
        op = mk('invalidate', data, k, name);
      } else {
        // 版本 1 不檢查時間（歷史語意），所以只產不可能留下懸空或倒置的寫法：at 用 t0（基底的紀錄 p0 引用著它，移不掉），
        // 目標挑沒有開始時間的事實。要測的是「不帶身分的目標與 by」。
        const open = facts.filter((x) => x.valid_from == null);
        if (!open.length) { me.k--; continue; }
        const g = r.pick(open);
        op = mk('invalidate', by ? { factId: g.id, at: 't0', by: by.id } : { factId: g.id, at: 't0' }, k, name, 's1', 0);
      }
    } else if (roll < 0.78) {
      // 整份清單覆寫：加一個點、少一個點、或換兩個點的順序
      const list = points.slice();
      const t = r.next();
      if (t < 0.5 || list.length < 3) list.splice(r.int(list.length + 1), 0, `n${k}${name}`);
      else if (t < 0.8) list.splice(r.int(list.length), 1);
      else { const i = r.int(list.length - 1); [list[i], list[i + 1]] = [list[i + 1], list[i]]; }
      // 新版 Store 寫的是版本 2（換序會讓區間倒置就擱置）；一成是舊程式寫的版本 1（照舊語意，可以讓區間倒置）
      op = mk('set_chapters', { chapters: list }, k, name, 's1', r.next() < 0.1 ? 0 : 2);
    } else if (roll < 0.87) {
      // 社交空間（日期軸）：全部是版本 1。共用 id 的事實各寫各的（三成內容相同）；再用 id 取代、引用、失效這台看到的事實
      const freeSoc = SOCIAL_FACTS.filter((id) => !q('SELECT 1 AS x FROM facts WHERE id = ?', id).length);
      const sdata = (extra) => ({ subjectId: 'q1', predicate: '住在', validFrom: '2026-01-01', audience: 'public', author: '測', ...extra });
      const t = r.next();
      if (freeSoc.length && (t < 0.4 || !cfacts.length)) {
        op = mk('remember', sdata({ factId: r.pick(freeSoc), objectText: r.next() < 0.3 ? '相同的內容' : `${name}寫的` }), k, name, 'c', 0);
      } else if (!cfacts.length) {
        op = mk('remember', sdata({ factId: `s${++n}`, objectText: `城${k}` }), k, name, 'c', 0);
      } else {
        const sharedS = cfacts.filter((f) => SOCIAL_FACTS.includes(f.id));
        const f = sharedS.length && r.next() < 0.7 ? r.pick(sharedS) : r.pick(cfacts);
        if (t < 0.6) op = mk('remember', sdata({ factId: `s${++n}`, objectText: `搬到${k}`, validFrom: '2026-02-01', supersedes: [f.id] }), k, name, 'c', 0);
        else if (t < 0.8) op = mk('remember', sdata({ factId: `s${++n}`, predicate: '知道', objectFact: f.id }), k, name, 'c', 0);
        else op = mk('invalidate', r.next() < 0.5 ? { factId: f.id, at: '2026-03-01' } : { factId: f.id, at: '2026-03-01', by: r.pick(cfacts).id }, k, name, 'c', 0);
      }
    } else {
      // 版本 2 的 remember：主體、客體、時間各自隨機
      const data = { factId: fid() };
      const shared = units.filter((u) => SHARED_UNITS.includes(u.id));
      const anyUnit = () => (shared.length && r.next() < 0.75 ? r.pick(shared) : r.pick(units));
      if (r.next() < 0.35) { const u = anyUnit(); Object.assign(data, { subjectKind: 'unit', subjectId: u.id, subjectGen: u.created_op }); }
      const form = r.next();
      if (form < 0.25) { const u = anyUnit(); data.object = { kind: 'unit', id: u.id }; data.objectGen = u.created_op; }
      else if (form < 0.5 && points.length) { const p = r.pick(points); data.object = { kind: 'time_point', id: p }; data.objectGen = nodeOf(p); }
      else if (form < 0.72) {
        const sharedF = facts.filter((f) => SHARED_FACTS.includes(f.id));
        const f = sharedF.length && r.next() < 0.6 ? r.pick(sharedF) : r.pick(facts);
        data.object = { kind: 'fact', id: f.id }; data.objectGen = f.created_op;
      } else if (form < 0.82) data.object = { kind: 'entity', id: r.pick(['e1', 'e2']) };
      else data.object = { kind: 'text', text: `文字${k}` };
      if (r.next() < 0.3 && points.length) {
        const a = r.int(points.length);
        if (r.next() < 0.8) data.validFrom = points[a];
        if (r.next() < 0.8) data.validTo = points[a + r.int(points.length - a)];
      }
      const stampTimes = () => {
        for (const [f, g] of [['validFrom', 'validFromGen'], ['validTo', 'validToGen']]) {
          if (data[f] != null) data[g] = nodeOf(data[f]); else delete data[g];
        }
      };
      // 其他欄位也隨機，生效時逐欄核對
      if (r.next() < 0.5) data.predicate = r.pick(['住在', '知道', '揭露']);
      if (r.next() < 0.2) data.audience = 'person:e1';
      if (r.next() < 0.3) data.confidence = r.pick([0.25, 0.5]);
      if (r.next() < 0.25 && episodes.length) {
        const shared = episodes.filter((e) => SHARED_EPISODES.includes(e.id));
        const e = shared.length && r.next() < 0.6 ? r.pick(shared) : r.pick(episodes);
        data.sourceEpisode = e.id; data.sourceEpisodeGen = e.created_op;
      }
      // 取代舊事實（舊語意：把舊事實的 valid_to 設成這筆的 validFrom）。目標多挑共用 id 的事實（別台可能寫了同 id 的另一條）；
      // validFrom 隨機挑，可能早於舊事實的開始（會讓舊事實倒置）。帶上這台看到的建立身分。
      if (r.next() < 0.3) {
        const sharedF = facts.filter((f) => SHARED_FACTS.includes(f.id));
        const picks = [sharedF.length && r.next() < 0.6 ? r.pick(sharedF) : r.pick(facts)];
        if (r.next() < 0.2) { const more = r.pick(facts); if (more.id !== picks[0].id) picks.push(more); }
        data.supersedes = picks.map((f) => f.id);
        data.supersedesGen = picks.map((f) => f.created_op);
        if (points.length && r.next() < 0.9) { data.validFrom = r.pick(points); delete data.validTo; }
        if (r.next() < 0.05) delete data.supersedesGen;
      }
      stampTimes(); // 起訖帶這台看到的節點
      if (r.next() < 0.05) { delete data.subjectGen; delete data.objectGen; } // 偶爾不帶身分
      if (r.next() < 0.04) { delete data.validFromGen; delete data.validToGen; delete data.sourceEpisodeGen; }
      op = rem(data);
    }
    seen.set(op.id, new Set([...me.known].map((o) => o.id)));
    all.push(op);
    me.known.add(op);
    const quiet = console.warn; console.warn = () => {};
    try { replayOp(me.db, op); } finally { console.warn = quiet; }
  }
  for (const d of DEVS) dev[d].db.close();
  return { ops: all, seen, invalid, r, baseCount: base.length };
}

const newStats = () => ({ episodes: 0, episodeApplied: 0, episodeHeld: 0, invalidates: 0, invalidateApplied: 0, invalidateHeld: 0, invalidateEffects: 0,
  v1Invalidates: 0, v1InvalidateHeld: 0, sourceRefs: 0, timeGenRefs: 0, lists: 0, listApplied: 0, social: 0, socialClash: 0, socialSame: 0, socialRefs: 0, socialRefHeld: 0,
  remembers: 0, applied: 0, held: 0, rejected: 0, unitRefs: 0, unitHeld: 0, pointRefs: 0, pointHeld: 0, pointAfterEvent: 0,
  factRefs: 0, factHeld: 0, clash: 0, supersedes: 0, supersedeEffects: 0, supersedeHeld: 0, v1Refs: 0, v1Held: 0, declinedOps: 0, declinedWouldApply: 0, timeChecks: 0, timeHeld: 0, viaResolve: 0, noGenHeld: 0, byKind: {} });

function stepCheck({ ops, seen, invalid }) {
  const db = openDb(':memory:');
  // 7b 第二輪 I4：被擱置成 double_supersede 的 remember 會留下 status = held 的事實列（資料不丟、查詢看不到）。
  // 這個模型把 held 的列當成沒寫出（跟查詢同一套規則）；held 的列有沒有對應的衝突，由 events.property.test.mjs 檢查。
  db.exec("CREATE TEMP VIEW live_facts AS SELECT * FROM facts WHERE status = 'active'");
  const stats = newStats();
  const byId = new Map(ops.map((o) => [o.id, o]));
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const listOf = (space) => { const sp = one('SELECT chapters_json FROM spaces WHERE id = ?', space); return sp ? JSON.parse(sp.chapters_json) : []; };
  // 測試自己記的帳（不讀 created_op 等衍生欄位）：
  const unitMaker = new Map(); // 單位 id → 第一次把它建出來的那筆 create_unit
  const factMaker = new Map(); // 事實 id → 把它寫出來的那筆 remember
  const events = new Map(); // 時間點 id → [{ needs: [要看過的操作 id], insert?: 插入的內容 }]，依發生順序
  const event = (point, e) => { if (!events.has(point)) events.set(point, []); events.get(point).push(e); };
  const episodeMaker = new Map(); // 紀錄 id → 把它寫出來的那筆 log_episode
  const writes = new Map(); // 事實 id → 到目前為止（依排序）寫過這個 id 的各種內容（測試自己比內容，不讀 created_sig）
  const contentOf = (o) => J([o.space, Object.keys(o.data).sort().map((k) => [k, o.data[k]])]);
  // 歷史版本 1 的整份覆寫（舊語意可以讓區間倒置）實際造成倒置的事實：只豁免這些；之後的操作新造成的倒置照樣要紅（第三輪 4）
  const legacyInverted = new Set();
  const invertedS1 = () => {
    const list = listOf('s1');
    return new Set(db.prepare("SELECT id, valid_from AS a, valid_to AS b FROM live_facts WHERE space = 's1' AND valid_from IS NOT NULL AND valid_to IS NOT NULL").all()
      .filter((f) => list.indexOf(f.a) > list.indexOf(f.b)).map((f) => f.id));
  };
  let usedIncremental = false; // s1 有沒有生效過時間點的增量操作（之後的整份清單不再重建節點）
  const axisOf = (space) => one('SELECT time_axis FROM spaces WHERE id = ?', space)?.time_axis;
  // 單位的建立身分：只看操作內容（空間、id、kind、title、上層與上層帶的建立身分）。這個產生器的單位都直接建在基底的作品底下。
  const identU = (o) => J([o.space, o.data.unitId, o.data.kind, o.data.title, o.data.parent, o.data.parentGen]);
  const insertSig = (o) => J([o.data.id, o.data.label ?? o.data.id, o.data.after ?? null]);

  const checkUnit = (op, id, gen, what, saw) => {
    stats.unitRefs++;
    const eff = unitMaker.get(id);
    assert.ok(eff && eff.space === op.space, `${op.id}：${what}（單位 ${id}）不在這個空間，事實卻生效了`);
    const g = typeof gen === 'string' ? byId.get(gen) : undefined;
    assert.ok(g && g.type === 'create_unit' && g.data.unitId === id, `${op.id} 生效了，但${what}沒帶單位 ${id} 的建立身分，或帶的不是建立它的操作`);
    assert.equal(identU(g), identU(eff), `${op.id} 生效了，但${what}指的那筆建立（${g.id}）跟單位 ${id} 目前生效的建立（${eff.id}）不是同一個身分`);
    if (saw) {
      assert.ok([...saw].some((x) => { const o = byId.get(x); return o.type === 'create_unit' && o.data.unitId === id && identU(o) === identU(eff); }),
        `${op.id} 生效了，但寫它的裝置看到的單位 ${id} 不是目前生效的那一個`);
    }
  };
  const checkFactRef = (op, id, gen, saw) => {
    stats.factRefs++;
    const eff = factMaker.get(id);
    assert.ok(eff && eff.space === op.space, `${op.id}：客體（事實 ${id}）不在這個空間，事實卻生效了`);
    assert.equal(gen, eff.id, `${op.id} 生效了，但它帶的身分不是寫出事實 ${id} 的那筆操作（${eff.id}）`);
    if (saw) assert.ok(saw.has(eff.id) || !seen.has(eff.id), `${op.id} 生效了，但寫它的裝置沒看過寫出事實 ${id} 的那筆操作`);
  };
  const checkPoint = (op, id, saw, before) => {
    stats.pointRefs++;
    assert.ok(before.includes(id), `${op.id} 生效了，但它引用的時間點 ${id} 不在清單裡`);
    if (!saw) return; // 作者選了改採後到者：重新擺放過可以放行
    const mine = events.get(id) ?? [];
    if (!mine.length) return;
    stats.pointAfterEvent++;
    const last = mine.at(-1);
    const known = last.needs.every((x) => saw.has(x))
      || (last.insert && [...saw].some((x) => { const o = byId.get(x); return o.type === 'insert_time_point' && insertSig(o) === last.insert; }));
    assert.ok(known, `${op.id} 生效了，但寫它的裝置沒看過時間點 ${id} 目前這次擺放（${last.needs.join('、')}）`);
  };
  // 這筆 remember 寫出了事實：內容與每個引用的身分。saw 為 null 表示是作者選了改採後到者才生效的。
  // viaDouble：作者對 double_supersede 選了改採後到者（7b 第二輪 I4）。這時取代的效果由決議決定（撤下先到者、或接在它後面），
  // 不照「還沒失效才改」的舊語意；快取與事件一致由 events.property.test.mjs 的 cacheProblems 檢查，這裡只查身分。
  const checkApplied = (op, saw, before, olds, viaDouble = false) => {
    const d = op.data;
    const row = one('SELECT * FROM live_facts WHERE id = ?', d.factId);
    assert.deepEqual([row.predicate, row.audience, row.author, row.confidence, row.source_episode, row.superseded_by],
      [d.predicate, d.audience, d.author ?? null, d.confidence ?? 1, d.sourceEpisode ?? null, null], `${op.id} 生效了，謂語、可見範圍、作者、信心或來源紀錄卻不是它寫的`);
    // 取代：被取代的那條要是寫的人看過的那一條（建立身分對得上），效果照舊語意（還沒失效的才改）
    (d.supersedes ?? []).forEach((oldId, i) => {
      stats.supersedes++;
      const eff = factMaker.get(oldId);
      assert.ok(eff && eff.space === op.space, `${op.id}：要取代的事實 ${oldId} 不在這個空間，這筆卻生效了`);
      assert.equal(d.supersedesGen?.[i], eff.id, `${op.id} 生效了，但它要取代的 ${oldId} 帶的身分不是寫出那條事實的操作（${eff.id}）：取代到別人的事實上`);
      if (saw) assert.ok(saw.has(eff.id) || !seen.has(eff.id), `${op.id} 生效了，但寫它的裝置沒看過寫出事實 ${oldId} 的那筆操作`);
      const was = olds.get(oldId);
      const now = one('SELECT valid_to, superseded_by FROM live_facts WHERE id = ?', oldId);
      if (viaDouble) return;
      if (was.valid_to == null || was.valid_to === '') {
        stats.supersedeEffects++;
        assert.deepEqual([now.valid_to, now.superseded_by], [d.validFrom ?? null, d.factId], `${op.id} 生效了，被取代的 ${oldId} 卻沒有照它寫的結束`);
      } else {
        assert.deepEqual([now.valid_to, now.superseded_by], [was.valid_to, was.superseded_by], `${op.id}：已經失效的 ${oldId} 不該再被改`);
      }
    });
    const o = d.object;
    assert.deepEqual([row.space, row.subject_kind, row.subject_id, row.object_kind, row.object_ref, row.object_text, row.valid_from, row.valid_to, row.hlc],
      [op.space, d.subjectKind ?? 'entity', d.subjectId, o.kind, o.kind === 'text' ? null : o.id, o.kind === 'text' ? o.text : null,
        d.validFrom ?? null, d.validTo ?? null, op.hlc], `${op.id} 生效了，資料列卻不是它寫的內容`);
    assert.deepEqual([row.object_entity, row.object_fact], [o.kind === 'entity' ? o.id : null, o.kind === 'fact' ? o.id : null], `${op.id}：舊欄位沒有照種類回填`);
    assert.equal(row.created_op, op.id, `${op.id} 寫出的事實，created_op 不是它`);
    if ((d.subjectKind ?? 'entity') === 'unit') checkUnit(op, d.subjectId, d.subjectGen, '主體', saw);
    else assert.ok(one('SELECT 1 AS x FROM entities WHERE id = ? AND space = ?', d.subjectId, op.space), `${op.id}：主體實體不在這個空間`);
    if (o.kind === 'unit') checkUnit(op, o.id, d.objectGen, '客體', saw);
    if (o.kind === 'fact') checkFactRef(op, o.id, d.objectGen, saw);
    if (o.kind === 'time_point') checkPoint(op, o.id, saw, before);
    if (o.kind === 'entity') assert.ok(one('SELECT 1 AS x FROM entities WHERE id = ? AND space = ?', o.id, op.space), `${op.id}：客體實體不在這個空間`);
    if (op.space === 's1') {
      // 起訖：在清單裡，而且這個點目前這次擺放是寫的人看過的（作者改採後到者時可以放行）
      for (const t of [d.validFrom, d.validTo]) if (t != null) { stats.timeGenRefs++; stats.pointRefs--; checkPoint(op, t, saw, before); }
    }
    if (d.sourceEpisode != null) {
      stats.sourceRefs++;
      const eff = episodeMaker.get(d.sourceEpisode);
      assert.ok(eff && eff.space === op.space, `${op.id}：來源紀錄 ${d.sourceEpisode} 不在這個空間，事實卻生效了`);
      assert.equal(d.sourceEpisodeGen, eff.id, `${op.id} 生效了，但它帶的身分不是寫出紀錄 ${d.sourceEpisode} 的那筆操作（${eff.id}）`);
      if (saw) assert.ok(saw.has(eff.id) || !seen.has(eff.id), `${op.id} 生效了，但寫它的裝置沒看過寫出紀錄 ${d.sourceEpisode} 的那筆操作`);
    }
    if (op.space === 's1' && d.validFrom != null && d.validTo != null) {
      stats.timeChecks++;
      assert.ok(before.indexOf(d.validFrom) <= before.indexOf(d.validTo), `${op.id} 生效了，但開始晚於結束`);
    }
    factMaker.set(d.factId, op);
  };
  // 每套用一筆之後都要成立
  const inSpaceOf = (space, table, id) => !!one(`SELECT 1 AS x FROM ${table} WHERE id = ? AND space = ?`, id, space);
  const invariants = (where) => {
    for (const e of db.prepare('SELECT * FROM episodes').all()) {
      if (axisOf(e.space) === 'chapter' && e.at != null) assert.ok(listOf(e.space).includes(e.at), `${where}：紀錄 ${e.id} 的時間 ${e.at} 不在清單裡（懸空）`);
      assert.equal(episodeMaker.get(e.id)?.id, e.created_op, `${where}：紀錄 ${e.id} 的 created_op 不是測試記下寫出它的那筆操作`);
    }
    assertFtsConsistent(db, `${where}：`);
    // 豁免的事實恢復成不倒置就解除（第四輪 Minor）：之後再倒置是新的倒置，照樣要紅
    if (legacyInverted.size) { const now = invertedS1(); for (const id of [...legacyInverted]) if (!now.has(id)) legacyInverted.delete(id); }
    for (const f of db.prepare('SELECT * FROM live_facts').all()) {
      const list = listOf(f.space);
      const chapter = axisOf(f.space) === 'chapter';
      if (f.source_episode != null) assert.ok(inSpaceOf(f.space, 'episodes', f.source_episode), `${where}：事實 ${f.id} 的 source_episode ${f.source_episode} 不存在或不在同一個空間（懸空）`);
      const inSpace = (table, id) => !!one(`SELECT 1 AS x FROM ${table} WHERE id = ? AND space = ?`, id, f.space);
      if (f.subject_kind === 'unit') assert.ok(inSpace('units', f.subject_id), `${where}：事實 ${f.id} 的主體單位不在同一個空間`);
      else assert.ok(inSpace('entities', f.subject_id), `${where}：事實 ${f.id} 的主體實體不在同一個空間`);
      if (f.object_kind === 'unit') assert.ok(inSpace('units', f.object_ref), `${where}：事實 ${f.id} 的客體單位不在同一個空間`);
      if (f.object_kind === 'entity') assert.ok(inSpace('entities', f.object_ref), `${where}：事實 ${f.id} 的客體實體不在同一個空間`);
      if (f.object_kind === 'fact') assert.ok(inSpace('facts', f.object_ref), `${where}：事實 ${f.id} 的客體事實 ${f.object_ref} 不存在或不在同一個空間（懸空）`);
      if (f.object_fact != null) assert.ok(inSpace('facts', f.object_fact), `${where}：事實 ${f.id} 的 object_fact ${f.object_fact} 不存在（懸空）`);
      if (f.superseded_by != null) assert.ok(inSpace('facts', f.superseded_by), `${where}：事實 ${f.id} 的 superseded_by ${f.superseded_by} 不存在（懸空）`);
      if (f.object_kind === 'time_point') assert.ok(list.includes(f.object_ref), `${where}：事實 ${f.id} 引用的時間點 ${f.object_ref} 不在清單裡`);
      if (chapter) for (const t of [f.valid_from, f.valid_to]) if (t != null) assert.ok(list.includes(t), `${where}：事實 ${f.id} 的時間 ${t} 不在清單裡`);
      if (f.valid_from != null && f.valid_to != null) {
        if (!(chapter && f.space === 's1' && legacyInverted.has(f.id))) {
          assert.ok(chapter ? list.indexOf(f.valid_from) <= list.indexOf(f.valid_to) : f.valid_from <= f.valid_to, `${where}：事實 ${f.id} 的開始晚於結束`);
        }
      }
      assert.equal(factMaker.get(f.id)?.id, f.created_op, `${where}：事實 ${f.id} 的 created_op 不是測試記下寫出它的那筆操作`);
    }
  };

  // 被決定不採用的操作：測試自己從操作紀錄算（有一筆保留先到者指著它、同一個空間、排在它之後）
  const declined = new Set();
  for (const r of ops) {
    if (r.type !== 'resolve_conflict' || r.data.choice !== 'keep_first') continue;
    const x = byId.get(r.data.conflictId);
    if (x && !['create_space', 'resolve_conflict'].includes(x.type) && x.space === r.space && compareOps(x, r) < 0) declined.add(x.id);
  }
  let warned = [];
  const quiet = console.warn; console.warn = (m) => { warned.push(String(m)); };
  try {
    for (const op of ops.slice().sort(compareOps)) {
      warned = [];
      const d = op.data;
      const before = listOf('s1');
      const isRem = op.type === 'remember';
      const existed = isRem ? !!one('SELECT 1 AS x FROM live_facts WHERE id = ?', d.factId) : false;
      const unitExisted = op.type === 'create_unit' ? !!one('SELECT 1 AS x FROM units WHERE id = ?', d.unitId) : false;
      const pendingBefore = op.type === 'resolve_conflict' ? one("SELECT held_json FROM conflicts WHERE id = ? AND status = 'pending'", d.conflictId) : undefined;
      const held = pendingBefore ? JSON.parse(pendingBefore.held_json) : null;
      const heldFactExisted = held?.type === 'remember' ? !!one('SELECT 1 AS x FROM live_facts WHERE id = ?', held.data.factId) : false;
      // 套用前的事實（被取代的那幾條改之前的樣子；被擱置或被拒絕的操作不得改到任何事實）
      const factsBefore = new Map(db.prepare('SELECT id, valid_to, superseded_by FROM live_facts').all().map((f) => [f.id, f]));
      const factsDump = isRem ? J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()) : null;
      const heldUnitExisted = held?.type === 'create_unit' ? !!one('SELECT 1 AS x FROM units WHERE id = ?', held.data.unitId) : false;
      const epExisted = op.type === 'log_episode' ? !!one('SELECT 1 AS x FROM episodes WHERE id = ?', d.episodeId) : false;
      const heldEpExisted = held?.type === 'log_episode' ? !!one('SELECT 1 AS x FROM episodes WHERE id = ?', held.data.episodeId) : false;
      const allFactsBefore = ['invalidate', 'set_chapters', 'log_episode'].includes(op.type) ? J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()) : null;
      const invBefore = op.type === 'set_chapters' && op.space === 's1' && op.v !== 2 ? invertedS1() : null;
      const epsBefore = op.type === 'log_episode' ? J(db.prepare('SELECT * FROM episodes ORDER BY id').all()) : null;
      // 版本 1 的引用只憑 id：到這筆為止，它引用的每個 id 被寫過幾種內容（版本 2 的寫入一律算各自一種）
      const kinds = (id) => writes.get(id)?.size ?? 0;
      const v1RefIds = op.v !== 2 && isRem ? [d.objectFact, ...(d.supersedes ?? [])].filter((x) => x != null)
        : op.v !== 2 && op.type === 'invalidate' ? [d.factId, d.by].filter((x) => x != null) : [];
      replayOp(db, op, { declined });
      const after = listOf('s1');
      const conflict = one('SELECT kind, status FROM conflicts WHERE id = ?', op.id);
      const rejected = warned.some((m) => m.includes(`略過無法套用的操作 ${op.id}（`));
      // 測試自己的帳：單位與時間點
      if (op.type === 'create_unit' && !unitExisted && one('SELECT 1 AS x FROM units WHERE id = ?', d.unitId)) unitMaker.set(d.unitId, op);
      if (held?.type === 'create_unit' && !heldUnitExisted && one('SELECT 1 AS x FROM units WHERE id = ?', held.data.unitId)) unitMaker.set(held.data.unitId, byId.get(held.id));
      if (op.space === 's1' && ['move_time_point', 'remove_time_point', 'insert_time_point'].includes(op.type) && !conflict && !rejected) {
        const was = before.includes(d.id);
        const is = after.includes(d.id);
        if (op.type === 'move_time_point' || was !== is) event(d.id, { needs: [op.id], insert: op.type === 'insert_time_point' ? insertSig(op) : undefined });
      }
      if (held && ['move_time_point', 'remove_time_point', 'insert_time_point'].includes(held.type) && held.space === 's1'
        && one("SELECT 1 AS x FROM conflicts WHERE id = ? AND status = 'resolved' AND resolution != 'keep_first'", held.id)) {
        // 作者選了改採後到者：點照被擱置那筆寫的擺。看過被擱置的那筆（包括寫它的那台自己）就算看過這次擺放，
        // 不必看過解決操作（跟時間點性質測試的規格一致；實作比的是節點，被擱置那筆重試生效時節點就是它自己的）
        event(held.data.id, { needs: [held.id] });
      }
      if (isRem && op.v !== 2 && !existed && one('SELECT 1 AS x FROM live_facts WHERE id = ?', d.factId)) factMaker.set(d.factId, op);
      if (isRem && !rejected) {
        if (!writes.has(d.factId)) writes.set(d.factId, new Set());
        writes.get(d.factId).add(op.v === 2 ? op.id : contentOf(op));
      }
      if (op.type === 'log_episode' && !epExisted && one('SELECT 1 AS x FROM episodes WHERE id = ?', d.episodeId)) episodeMaker.set(d.episodeId, op);
      if (held?.type === 'log_episode' && !heldEpExisted && one('SELECT 1 AS x FROM episodes WHERE id = ?', held.data.episodeId)) {
        assert.ok(!declined.has(held.id), `${held.id} 被決定不採用，卻因為較早的改採後到者而生效`);
        episodeMaker.set(held.data.episodeId, byId.get(held.id));
      }
      // 版本 1 的引用生效（沒被擱置、沒被拒絕）：它引用的每個 id 到這筆為止只能有一種內容的寫入，不然認不出指的是哪一條
      if (v1RefIds.length && !conflict && !rejected) {
        for (const id of v1RefIds) assert.ok(kinds(id) <= 1, `${op.id}（版本 1）生效了，但它引用的 ${id} 被寫過 ${kinds(id)} 種內容`);
      }
      // 紀錄
      if (op.type === 'log_episode' && seen.has(op.id) && op.space === 's1') {
        stats.episodes++;
        const mine = !epExisted && one('SELECT created_op FROM episodes WHERE id = ?', d.episodeId)?.created_op === op.id;
        assert.equal((mine ? 1 : 0) + (conflict ? 1 : 0) + (rejected ? 1 : 0), 1, `${op.id}（${J(d)}）的結局要恰好是生效、擱置、明確拒絕其中一種`);
        assert.equal(rejected, invalid.has(op.id), `${op.id}：拒絕與否跟產生器的無效輸入標記不一致`);
        if (mine) { stats.episodeApplied++; checkPoint(op, d.at, seen.get(op.id), before); }
        else {
          if (conflict) stats.episodeHeld++;
          assert.equal(J(db.prepare('SELECT * FROM episodes ORDER BY id').all()), epsBefore, `${op.id} 沒生效卻改了紀錄`);
        }
        if (epExisted) assert.ok(conflict, `${op.id}：紀錄 ${d.episodeId} 已經存在，這筆卻沒有留下衝突紀錄`);
        assert.equal(J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()), allFactsBefore, `${op.id}：寫紀錄改到了事實`);
      }
      // 失效
      if (op.type === 'invalidate' && seen.has(op.id)) {
        const nowF = J(db.prepare('SELECT * FROM live_facts ORDER BY id').all());
        if (op.v === 2) {
          stats.invalidates++;
          assert.ok(!(conflict && rejected), `${op.id} 同時被擱置又被拒絕`);
          assert.equal(rejected, invalid.has(op.id), `${op.id}（${J(d)}）：拒絕與否跟產生器的無效輸入標記不一致`);
          if (conflict) stats.invalidateHeld++;
          else if (!rejected) {
            stats.invalidateApplied++;
            // 生效：目標與 by 都是寫的人看過、目前生效的那一條；at 是寫的人看過的那次擺放
            const saw = seen.get(op.id);
            for (const [id, gen] of [[d.factId, d.factGen], [d.by, d.byGen]]) {
              if (id == null) continue;
              const eff = factMaker.get(id);
              assert.ok(eff && eff.space === op.space, `${op.id}：${id} 不在這個空間，失效卻生效了`);
              assert.equal(gen, eff.id, `${op.id} 生效了，但 ${id} 帶的身分不是寫出它的那筆操作`);
              assert.ok(saw.has(eff.id) || !seen.has(eff.id), `${op.id} 生效了，但寫它的裝置沒看過 ${id}`);
            }
            checkPoint(op, d.at, saw, before);
            if (nowF !== allFactsBefore) {
              stats.invalidateEffects++;
              const row = one('SELECT valid_to, superseded_by FROM live_facts WHERE id = ?', d.factId);
              assert.deepEqual([row.valid_to, row.superseded_by], [d.at, d.by ?? JSON.parse(allFactsBefore).find((x) => x.id === d.factId).superseded_by],
                `${op.id} 生效了，目標的結束或取代者卻不是它寫的`);
            }
          }
        } else {
          stats.v1Invalidates++;
          if (conflict) stats.v1InvalidateHeld++;
          assert.ok(!rejected, `${op.id}（版本 1 的失效）被拒絕了：版本 1 應該照舊略過或擱置`);
        }
        if (conflict || rejected) assert.equal(nowF, allFactsBefore, `${op.id} 被擱置或拒絕卻改了事實`);
      }
      // 整份清單覆寫：不改事實（被引用的點不能被拿掉，拿掉的話整筆擱置）
      if (op.type === 'set_chapters' && op.space === 's1') {
        if (invBefore && !conflict && !rejected) for (const id of invertedS1()) if (!invBefore.has(id)) legacyInverted.add(id);
        stats.lists++;
        if (!conflict && !rejected) stats.listApplied++;
        assert.equal(J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()), allFactsBefore, `${op.id}：整份清單覆寫改到了事實`);
      }
      // 社交空間：同 id 的版本 1 寫入
      if (isRem && op.space === 'c') {
        stats.social++;
        if (existed) {
          const first = factMaker.get(d.factId);
          const same = first && contentOf(first) === contentOf(op) && (first.v ?? 1) === (op.v ?? 1);
          if (same) { stats.socialSame++; assert.ok(!conflict, `${op.id}：跟先到者內容相同，卻被擱置`); }
          else { stats.socialClash++; assert.ok(conflict, `${op.id}：同 id ${d.factId} 已經有內容不同的一條，這筆卻沒有衝突紀錄`); }
          assert.equal(J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()), factsDump, `${op.id}：同 id 的後到者改了事實`);
        }
        if (d.objectFact || d.supersedes) { stats.socialRefs++; if (conflict) stats.socialRefHeld++; }
      }
      // 作者選了改採後到者，被擱置的 remember 生效
      if (held?.type === 'remember' && !heldFactExisted && one('SELECT 1 AS x FROM live_facts WHERE id = ?', held.data.factId)) {
        assert.ok(!declined.has(held.id), `${held.id} 被決定不採用，卻因為較早的改採後到者而生效`);
        if (held.v === 2) {
          stats.viaResolve++;
          const kind = one('SELECT kind FROM conflicts WHERE id = ?', held.id)?.kind;
          checkApplied(byId.get(held.id), null, before, factsBefore, kind === 'double_supersede');
        }
        else factMaker.set(held.data.factId, byId.get(held.id));
      }
      // 被決定不採用的操作：不得生效，而且留著衝突紀錄
      if (declined.has(op.id) && !rejected) {
        stats.declinedOps++;
        assert.ok(conflict, `${op.id} 被決定不採用，卻沒有衝突紀錄`);
        if (conflict.kind === 'declined') stats.declinedWouldApply++;
        if (isRem) assert.equal(one('SELECT 1 AS x FROM live_facts WHERE created_op = ?', op.id), undefined, `${op.id} 被決定不採用，卻寫出了事實`);
        if (isRem) assert.equal(J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()), factsDump, `${op.id} 被決定不採用，卻改了事實`);
      }
      // 版本 1 的引用（不帶身分）：結局只能是生效或擱置；生效的話它指的事實要在（下面 invariants 逐列查，不得懸空）
      if (isRem && op.v !== 2 && seen.has(op.id) && (d.objectFact || d.supersedes)) {
        stats.v1Refs++;
        if (conflict) {
          stats.v1Held++;
          assert.equal(J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()), factsDump, `${op.id}（版本 1）被擱置卻改了事實`);
        } else assert.ok(!existed && one('SELECT 1 AS x FROM live_facts WHERE created_op = ?', op.id), `${op.id}（版本 1 的引用）沒生效也沒擱置`);
      }
      if (isRem && op.v === 2 && seen.has(op.id)) {
        stats.remembers++;
        const mine = !existed && !!one('SELECT 1 AS x FROM live_facts WHERE id = ?', d.factId);
        assert.equal((mine ? 1 : 0) + (conflict ? 1 : 0) + (rejected ? 1 : 0), 1,
          `${op.id}（${J(d)}）的結局要恰好是生效、擱置、明確拒絕其中一種：生效 ${mine}、擱置 ${J(conflict ?? null)}、拒絕 ${rejected}`);
        assert.equal(rejected, invalid.has(op.id), `${op.id}（${J(d)}）${rejected ? '被當成無效輸入略過，但它不是產生器故意產的無效輸入' : '是故意的無效輸入，卻沒有被拒絕'}`);
        if (mine) {
          stats.applied++;
          checkApplied(op, seen.get(op.id), before, factsBefore);
        } else if (conflict) {
          stats.held++;
          stats.byKind[conflict.kind] = (stats.byKind[conflict.kind] ?? 0) + 1;
          const o = d.object ?? {};
          if (conflict.kind === 'fact_clash') stats.clash++;
          if (conflict.kind === 'fact_ref_held' && ((d.subjectKind === 'unit') || o.kind === 'unit')) stats.unitHeld++;
          if (conflict.kind === 'fact_ref_held' && o.kind === 'fact') stats.factHeld++;
          if (conflict.kind === 'fact_time_moved' || (conflict.kind === 'fact_time_missing' && o.kind === 'time_point')) stats.pointHeld++;
          if (conflict.kind === 'fact_time_missing' || conflict.kind === 'fact_time_inverted') stats.timeHeld++;
          if ((d.subjectKind === 'unit' && d.subjectGen === undefined) || (['unit', 'fact', 'time_point'].includes(o.kind) && d.objectGen === undefined)) stats.noGenHeld++;
          if (d.supersedes) stats.supersedeHeld++;
          assert.equal(J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()), factsDump, `${op.id} 被擱置卻改了事實（寫出新的，或取代了舊的）`);
        } else {
          stats.rejected++;
          assert.equal(J(db.prepare('SELECT * FROM live_facts ORDER BY id').all()), factsDump, `${op.id} 被拒絕卻改了事實`);
        }
      }
      invariants(op.id);
    }
  } finally { console.warn = quiet; db.close(); }
  return stats;
}

test(`引用種類性質測試：${FULL} 組到達順序＋${FULL + SPEC_ONLY} 組逐筆結局與規格斷言（種子 ${SEED}）`, (t) => {
  t.mock.method(console, 'warn', () => {});
  const total = newStats();
  for (let i = 0; i < FULL + SPEC_ONLY; i++) {
    const g = generate(SEED + i);
    let stats;
    try {
      stats = stepCheck(g);
      if (i < FULL) {
        const late = g.ops.slice(g.baseCount).filter(() => g.r.next() < 0.3).map((o) => o.id);
        assertThreeWay(g.ops, { late });
      }
    } catch (e) {
      e.message = `種子 ${SEED + i}：${e.message}\n操作：\n${g.ops.slice().sort(compareOps).map((o) => J(o)).join('\n')}`;
      throw e;
    }
    for (const k of Object.keys(total)) {
      if (k === 'byKind') for (const [kind, c] of Object.entries(stats.byKind)) total.byKind[kind] = (total.byKind[kind] ?? 0) + c;
      else total[k] += stats[k];
    }
  }
  if (process.env.REFS_PROP_STATS) console.log(J(total));
  // 產生器要真的走到這幾條路，不然上面的斷言是空的
  enough(total.applied > 800 && total.held > 250 && total.rejected > 150, `結局有的太少：${J(total)}`);
  enough(total.unitRefs > 300 && total.unitHeld > 40, `單位引用的斷言或擱置太少：${J(total)}`);
  enough(total.pointRefs > 100 && total.pointHeld > 30 && total.pointAfterEvent > 15, `時間點引用的斷言或擱置太少：${J(total)}`);
  // Task 7 前置加了紀錄、失效、整份清單、社交空間幾條分支，舊分支分到的比例變小，門檻跟著降（factRefs 150→100、timeHeld 15→8）
  enough(total.factRefs > 100 && total.factHeld > 15 && total.clash > 30, `事實引用的斷言、擱置或撞 id 太少：${J(total)}`);
  enough(total.timeChecks > 60 && total.timeHeld > 8, `時間範圍的斷言或擱置太少：${J(total)}`);
  enough(total.episodeApplied > 100 && total.episodeHeld > 20 && total.sourceRefs > 80 && total.timeGenRefs > 150, `紀錄、來源紀錄、起訖節點的斷言太少：${J(total)}`);
  enough(total.invalidateApplied > 100 && total.invalidateHeld > 40 && total.invalidateEffects > 80 && total.v1Invalidates > 50 && total.v1InvalidateHeld > 5,
    `失效的斷言或擱置太少：${J(total)}`);
  enough(total.lists > 100 && total.listApplied > 40, `整份清單覆寫太少：${J(total)}`);
  enough(total.socialClash > 25 && total.socialSame > 3 && total.socialRefs > 40 && total.socialRefHeld > 8, `社交空間同 id 的寫入、引用太少：${J(total)}`);
  enough(total.viaResolve > 20 && total.noGenHeld > 20, `改採後到者而生效、沒帶身分而擱置的太少：${J(total)}`);
  enough(total.supersedes > 150 && total.supersedeEffects > 80 && total.supersedeHeld > 60, `取代的斷言或擱置太少：${J(total)}`);
  // 「被決定不採用、但自己已經不會被擱置」（declinedWouldApply）產生器幾乎產不出來，由 refs.test 的定向測試負責
  enough(total.v1Refs > 150 && total.v1Held > 15 && total.declinedOps > 30, `版本 1 的引用、被決定不採用的操作太少：${J(total)}`);
  for (const kind of ['fact_ref_held', 'fact_time_moved', 'fact_time_missing', 'fact_time_inverted', 'fact_clash']) {
    enough((total.byKind[kind] ?? 0) > 0, `沒有產出 ${kind}：${J(total)}`);
  }
});

// 第三輪 4：歷史版本 1 的清單只豁免它自己造成的倒置。先送一筆順序沒變的版本 1 清單、再送會倒置的版本 2 清單：
// 版本 2 那筆要被擱置；若套用層漏了這道防線，stepCheck 要紅（負控制：拿掉 applyList 的 newlyInverted）。
test('性質測試的倒置豁免只涵蓋歷史版本 1 清單實際造成的倒置（定向序列）', (t) => {
  t.mock.method(console, 'warn', () => {});
  const g = generate(SEED);
  const base = g.ops.slice(0, g.baseCount);
  const mk = (type, data, k, v) => ({ id: `op-Z-${String(k).padStart(4, '0')}-0000`, dev: 'Z', hlc: `${String(1000 + k).padStart(13, '0')}-0000-Z`,
    type, space: 's1', data, ...(v ? { v } : {}) });
  const ops = [...base,
    mk('remember', { factId: 'fz', subjectId: 'e1', predicate: '住在', audience: 'public', objectText: '海邊', validFrom: 't1', validTo: 't2' }, 20),
    mk('set_chapters', { chapters: BASE_POINTS }, 21),
    mk('set_chapters', { chapters: ['t0', 't2', 't1', 't3', 't4', 't5'] }, 22, 2)];
  stepCheck({ ops, seen: new Map(), invalid: new Set() });
});

// 第四輪 Minor：豁免在恢復正常時解除。v1 倒序（豁免）、v1 恢復正序（解除）、v2 再倒序：v2 那筆要擱置；
// 套用層漏了這道防線時 stepCheck 要紅（負控制：拿掉 applyList 的 newlyInverted）。
test('性質測試的倒置豁免在事實恢復正常後解除（定向序列）', (t) => {
  t.mock.method(console, 'warn', () => {});
  const g = generate(SEED);
  const base = g.ops.slice(0, g.baseCount);
  const mk = (type, data, k, v) => ({ id: `op-Y-${String(k).padStart(4, '0')}-0000`, dev: 'Y', hlc: `${String(1000 + k).padStart(13, '0')}-0000-Y`,
    type, space: 's1', data, ...(v ? { v } : {}) });
  const flipped = ['t0', 't2', 't1', 't3', 't4', 't5'];
  const ops = [...base,
    mk('remember', { factId: 'fy', subjectId: 'e1', predicate: '住在', audience: 'public', objectText: '海邊', validFrom: 't1', validTo: 't2' }, 20),
    mk('set_chapters', { chapters: flipped }, 21),
    mk('set_chapters', { chapters: BASE_POINTS }, 22),
    mk('set_chapters', { chapters: flipped }, 23, 2)];
  stepCheck({ ops, seen: new Map(), invalid: new Set() });
});
