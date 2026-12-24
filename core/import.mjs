// Task 12：import_story 整批匯入（設計第七節）。讀一份 JSONL，整批驗證後用一筆批次操作（Store.emitBatch）寫入；任何一行有錯就整批不寫，回報行號。
//
// 每行：{ "type": <操作類型>, "data": <該操作的 data>, "authorDecided"?: true }。空行與 # 開頭的行略過。
// 區域代號：@ 開頭的字串。出現在定義欄位（該行自己建立的紀錄的 id：entityId、unitId、factId、aliasId、episodeId，
//   supersede／correct 的 fact.factId）就是定義，換成新的 ulid()；出現在其他欄位就是引用，必須在前面的行定義過。
//   文字欄位（name、summary、title、label、alias、body、predicate、objectText、reason、quote、locator、path、source、object.text）裡的 @ 不處理。
//   定義欄位省略時自動補 ulid()。
//
// 匯入器替每行補上 Store 方法寫入時會補的欄位（作者寫 JSONL 時不用、也不能自己給）：
//   - 建立身分（名稱以 Gen 結尾的欄位）：依序模擬套用前面的行，取寫入當下看到的身分，跟 Store 的單筆寫入帶的一樣；
//   - 小說空間的等級 canon 缺省 proposed；取代、更正的新事實沒給作品時沿用舊事實的作品；
//   - 敘事單位沒給排序鍵（ord）時排在同一層最後；
//   - 小說空間的事實客體一律寫成 object（版本 2 的形狀），社交空間寫成舊欄位（版本 1，與 Store 相同）。
// 匯入寫不出 decided：標了 authorDecided 的事實照它的等級（source 或 proposed）寫入，另外列在 pendingDecide，由作者走 decide。
//
// 可見範圍：重複判斷只看同一個可見範圍的事實（findBySource 帶這一行的 audience，而且 audience 要相同）。
// 預設（MCP）不能取代、更正、失效既有的事實：Store 的 supersede、correct、invalidate 寫入前會檢查可見範圍與變寬，
// 批次的試跑沒有這些檢查。只能改同一份檔案裡新建的事實；改既有事實走各自的工具，或作者在本機用命令列匯入（author: true）。
import { ulid } from './ids.mjs';
import { checkSourceRef } from './sources.mjs';
import { HANDLERS, expandSub } from './apply.mjs';
import { REF_KINDS } from './refs.mjs';
import { opVersion } from './registry.mjs';
import { keyBetween, isOrdKey } from './ordkey.mjs';
import { workMismatchWhy, divergeCopy } from './canon.mjs';
import { workChain, workIdOf } from './units.mjs';
import { routeRow } from './routes.mjs';
import { inheritStance, isBelief, BELIEF_WORD } from './beliefs.mjs';

export const IMPORT_TYPES = ['insert_time_point', 'update_time_point', 'create_unit', 'update_unit', 'create_route', 'create_entity', 'add_alias',
  'log_episode', 'remember', 'supersede', 'diverge', 'correct', 'invalidate'];
const ALLOWED = new Set(IMPORT_TYPES);
// 每種操作的定義欄位：[巢狀物件的鍵（null 是 data 本身）, 欄位]
const DEF = { create_entity: [null, 'entityId'], create_unit: [null, 'unitId'], create_route: [null, 'routeId'], remember: [null, 'factId'], add_alias: [null, 'aliasId'],
  log_episode: [null, 'episodeId'], supersede: ['fact', 'factId'], diverge: ['fact', 'factId'], correct: ['fact', 'factId'] };
const TEXT_KEYS = new Set(['name', 'summary', 'title', 'label', 'alias', 'body', 'predicate', 'objectText', 'reason', 'quote', 'locator', 'path', 'source', 'condition']);
const TOP_KEYS = new Set(['type', 'data', 'authorDecided']);
const GEN_KEY = /Gen$|^fromNode$|^fromPlaced$/;
const DECIDED = '匯入不能直接定案，請標 authorDecided';
const NOT_OWN = '從 MCP 匯入只能取代、更正、失效同一份檔案裡新建的事實；既有的事實請用 supersede、correct、invalidate 工具（會檢查可見範圍），'
  + '或由作者在本機用命令列 mycelium import 匯入';

// 取代的作品跟舊事實不同時的指引（跟 store.mjs 的 WORK_ADVICE 同一句）
const WORK_ADVICE = '較寬會讓新事實出現在舊事實看不到的作品，較窄會截斷其他作品的時間線。要在續作另走，請先在續作範圍更正（correct 給 work）舊事實，再取代那條更正後的新事實；diverge 會一次做完這兩步';
// 可見範圍標籤的格式（同 apply.mjs、network.mjs）
const AUDIENCE_RE = /^(public|(person|group|role):.+)$/u;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCode = (v) => typeof v === 'string' && v.startsWith('@');
const filled = (v) => v != null && v !== '';
class LineError extends Error {}

// 逐行錯誤組成一個 Error：訊息每行一筆「第 n 行：…」，.errors 是 [{ line, message }]。
function lineErrors(errors) {
  const text = errors.map((e) => (e.line != null ? `第 ${e.line} 行：${e.message}` : e.message)).join('\n');
  return Object.assign(new Error(text), { errors });
}

// 解析 JSONL：換掉區域代號、檢查先定義後引用。不讀資料庫。
// 回 { subs: [{ type, data, line }], decide: [事實 id], errors: [{ line, message }], codes: Map(代號 → id) }。
export function parseStory(text) {
  const subs = [];
  const decide = [];
  const errors = [];
  const codes = new Map(); // 代號 → { id, line }
  String(text ?? '').split(/\r?\n/).forEach((raw, idx) => {
    const line = idx + 1;
    const t = raw.trim();
    if (t === '' || t.startsWith('#')) return;
    try {
      let row;
      try { row = JSON.parse(t); } catch (e) { throw new LineError(`JSON 解析失敗：${e.message}`); }
      if (!isObj(row)) throw new LineError('每行要是一個 JSON 物件');
      for (const k of Object.keys(row)) if (!TOP_KEYS.has(k)) throw new LineError(`不認得的欄位 ${k}（每行只能有 type、data、authorDecided）`);
      if (!ALLOWED.has(row.type)) throw new LineError(`類型 ${JSON.stringify(row.type)} 不能匯入（可以用：${IMPORT_TYPES.join('、')}）`);
      const d = row.data;
      if (!isObj(d)) throw new LineError('data 要是物件');
      if (row.authorDecided !== undefined && row.authorDecided !== true) throw new LineError('authorDecided 只能是 true');
      const parts = [d, isObj(d.fact) ? d.fact : null].filter(Boolean);
      if (parts.some((o) => o.canon === 'decided')) throw new LineError(DECIDED);
      for (const o of parts) {
        const g = Object.keys(o).find((k) => GEN_KEY.test(k));
        if (g) throw new LineError(`建立身分欄位 ${g} 由匯入器自動補，不能自己給`);
        if (o.sourceRef != null) {
          try { checkSourceRef(o.sourceRef); } catch (e) { throw new LineError(e.message); }
        }
      }
      const [holderKey, defKey] = DEF[row.type] ?? [null, null];
      const holder = defKey == null ? null : holderKey == null ? d : isObj(d[holderKey]) ? d[holderKey] : null;
      if (row.authorDecided && !(['remember', 'supersede', 'diverge', 'correct'].includes(row.type) && holder)) {
        throw new LineError('authorDecided 只能標在會建立事實的行（remember，或帶 fact 的 supersede、diverge、correct）');
      }
      // 先換引用（同一行自己定義的代號還不算定義過），再處理定義
      const walk = (v, key, parentKey) => {
        if (typeof v === 'string') {
          if (!isCode(v) || TEXT_KEYS.has(key) || (key === 'text' && parentKey === 'object')) return v;
          const c = codes.get(v);
          if (!c) throw new LineError(`代號 ${v} 尚未定義（要先在前面的行定義）`);
          return c.id;
        }
        if (Array.isArray(v)) return v.map((x) => walk(x, key, parentKey));
        if (isObj(v)) {
          for (const k of Object.keys(v)) {
            if (v === holder && k === defKey) continue;
            v[k] = walk(v[k], k, key);
          }
        }
        return v;
      };
      walk(d, null, null);
      if (holder) {
        const v = holder[defKey];
        if (v === undefined) holder[defKey] = ulid();
        else if (isCode(v)) {
          if (codes.has(v)) throw new LineError(`代號 ${v} 重複定義（第 ${codes.get(v).line} 行已定義）`);
          const id = ulid();
          codes.set(v, { id, line });
          holder[defKey] = id;
        }
        if (row.authorDecided) decide.push(holder[defKey]);
      }
      subs.push({ type: row.type, data: d, line });
    } catch (e) {
      if (!(e instanceof LineError)) throw e;
      errors.push({ line, message: e.message });
    }
  });
  return { subs, decide, errors, codes: new Map([...codes].map(([k, v]) => [k, v.id])) };
}

// remember 形狀的事實：subject 換成 subjectId（＋subjectKind）；客體在 objectForm 時寫成 object，否則寫成舊欄位（社交空間）。
function normalizeFact(f, objectForm) {
  if (isObj(f.subject)) {
    if (f.subjectId != null) throw new LineError('subject 與 subjectId 擇一，不能同時給');
    f.subjectId = f.subject.id;
    if (f.subject.kind !== 'entity') f.subjectKind = f.subject.kind;
    delete f.subject;
  }
  const legacy = [['entity', 'objectEntity'], ['fact', 'objectFact'], ['text', 'objectText']].filter(([, k]) => f[k] != null);
  if (legacy.length && f.object != null) throw new LineError('object 與 objectEntity、objectText、objectFact 擇一，不能同時給');
  if (legacy.length > 1) throw new LineError('客體只能給一個（objectEntity、objectText、objectFact、object 擇一）');
  if (objectForm && legacy.length) {
    const [kind, k] = legacy[0];
    f.object = kind === 'text' ? { kind, text: f[k] } : { kind, id: f[k] };
    delete f[k];
  } else if (!objectForm && isObj(f.object) && ['entity', 'fact', 'text'].includes(f.object.kind)) {
    const o = f.object;
    if (o.kind === 'text') f.objectText = o.text;
    else f[o.kind === 'entity' ? 'objectEntity' : 'objectFact'] = o.id;
    delete f.object;
  }
}

// 事實列的主體、客體，跟匯入行比較用：[種類, 值]
const subjectOf = (row) => [row.subject_kind ?? 'entity', row.subject_id];
function objectOfRow(r) {
  if (r.object_text != null) return ['text', r.object_text];
  if (r.object_entity != null) return ['entity', r.object_entity];
  if (r.object_fact != null) return ['fact', r.object_fact];
  if (r.object_kind != null) return [r.object_kind, r.object_ref];
  return [null, null];
}
function objectOfData(d) {
  if (isObj(d.object)) return d.object.kind === 'text' ? ['text', d.object.text] : [d.object.kind, d.object.id];
  if (d.objectText != null) return ['text', d.objectText];
  if (d.objectEntity != null) return ['entity', d.objectEntity];
  if (d.objectFact != null) return ['fact', d.objectFact];
  return [null, null];
}
const same = (a, b) => a[0] === b[0] && a[1] === b[1];

// 把 from 這個 id 換成 to（只換非文字欄位裡完全相等的字串）。
function replaceId(v, from, to, key = null, parentKey = null) {
  if (typeof v === 'string') return v === from && !TEXT_KEYS.has(key) && !(key === 'text' && parentKey === 'object') ? to : v;
  if (Array.isArray(v)) return v.map((x) => replaceId(x, from, to, key, parentKey));
  if (isObj(v)) for (const k of Object.keys(v)) v[k] = replaceId(v[k], from, to, k, key);
  return v;
}

// 整批匯入。author：作者本機的入口（命令列）才給 true，可以取代、更正、失效既有的事實。
// 回 { batchId, written, skipped, pendingDecide }；written、skipped 是檔案裡的行數（自動補的作品不算）。
export function importStory(store, space, text, { label, author = false } = {}) {
  const parsed = parseStory(text);
  if (parsed.errors.length) throw lineErrors(parsed.errors);
  return store.locked(() => {
    const db = store.db;
    const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(space ?? null);
    if (!sp) throw new Error(`找不到空間：${space}`);
    const story = sp.kind === 'story';
    const subs = parsed.subs;
    const errors = [];

    // 1. 補成 Store 會寫的形狀
    for (const s of subs) {
      try {
        const d = s.data;
        if (s.type === 'remember') {
          normalizeFact(d, story);
          if (isBelief(d.stance)) d.predicate ??= BELIEF_WORD[d.stance];
          if (story) d.canon ??= 'proposed';
        } else if (s.type === 'supersede' || s.type === 'diverge' || s.type === 'correct') {
          if (s.type === 'diverge' && !isObj(d.fact)) throw new LineError('diverge 要帶新事實（fact）');
          if (isObj(d.fact)) {
            normalizeFact(d.fact, true);
            if (story) d.fact.canon ??= 'proposed';
          } else if (s.type === 'correct' && story && d.fact == null) d.canon ??= 'proposed';
        } else if (s.type === 'create_unit') {
          if (d.parent === undefined) d.parent = null;
        } else if (s.type === 'invalidate' && d.audience !== undefined) {
          // 這次根據的資訊範圍（同 Store.invalidate 的 audience 參數）：只用來做根據範圍檢查，不寫進操作
          if (typeof d.audience !== 'string' || !AUDIENCE_RE.test(d.audience)) throw new LineError(`未知的可見範圍：${d.audience}`);
          s.basis = d.audience;
          delete d.audience;
        }
      } catch (e) {
        if (!(e instanceof LineError)) throw e;
        errors.push({ line: s.line, message: e.message });
      }
    }
    if (errors.length) throw lineErrors(errors);

    // 2. 重複：帶出處的 remember，同一個可見範圍裡已有出處、主體、謂語、客體都相同的事實就略過，代號對應到既有的事實
    const remap = new Map();
    const kept = [];
    let skipped = 0;
    for (const s of subs) {
      for (const [from, to] of remap) replaceId(s.data, from, to);
      const d = s.data;
      if (s.type === 'remember' && isObj(d.sourceRef) && typeof d.audience === 'string') {
        let hits = [];
        try {
          hits = store.findBySource(space, d.sourceRef.path, d.sourceRef.quote_hash, { audiences: [d.audience] });
        } catch { hits = []; } // 可見範圍標籤不合法等：不判重複，交給 emitBatch 報錯（帶行號）
        const hit = hits.find((f) => f.audience === d.audience && same(subjectOf(f), [d.subjectKind ?? 'entity', d.subjectId])
          && f.predicate === d.predicate && same(objectOfRow(f), objectOfData(d)));
        if (hit) {
          remap.set(d.factId, hit.id);
          skipped++;
          continue;
        }
      }
      kept.push(s);
    }
    // 3. 預設（MCP）只能改這一批真正新建的事實：只算建立事實的行（remember、帶 fact 的 supersede／correct），
    //    而且在重複判斷之後算（略過的那行的代號已經對到既有事實，不算新建）。第二輪 M1、M2。
    if (!author) {
      const madeFacts = new Set(kept.map((s) => (s.type === 'remember' ? s.data.factId
        : (s.type === 'supersede' || s.type === 'diverge' || s.type === 'correct') && isObj(s.data.fact) ? s.data.fact.factId : null)).filter(filled));
      for (const s of kept) {
        const d = s.data;
        const targets = s.type === 'invalidate' ? [d.factId] : s.type === 'supersede' || s.type === 'diverge' || s.type === 'correct' ? [d.oldFactId]
          : s.type === 'remember' && Array.isArray(d.supersedes) ? d.supersedes : [];
        if (targets.some((id) => !madeFacts.has(id))) errors.push({ line: s.line, message: NOT_OWN });
      }
      if (errors.length) throw lineErrors(errors);
    }
    let pendingDecide = parsed.decide.map((id) => remap.get(id) ?? id);
    pendingDecide = pendingDecide.filter((id) => db.prepare('SELECT canon FROM facts WHERE id = ?').get(id)?.canon !== 'decided');
    if (!kept.length) return { batchId: null, written: 0, skipped, pendingDecide };

    const madeUnits = new Set(kept.filter((s) => s.type === 'create_unit').map((s) => s.data.unitId).filter(filled));
    // 4. 敘事單位的排序鍵：沒給就排在同一層最後（既有的單位＋檔案裡前面的單位）
    const last = new Map();
    const lastOf = (parent) => {
      if (!last.has(parent)) {
        let sibs = [];
        if (parent === null || !madeUnits.has(parent)) {
          try { sibs = store.listUnits(space, { parent }); } catch { sibs = []; } // 上層不存在：交給 emitBatch 報錯
        }
        last.set(parent, sibs.length ? sibs[sibs.length - 1].ord : null);
      }
      return last.get(parent);
    };
    const units = [];
    for (const s of kept) {
      if (s.type !== 'create_unit') continue;
      units.push(s.data);
      const parent = s.data.parent ?? null;
      if (typeof parent !== 'string' && parent !== null) continue;
      const prev = lastOf(parent);
      if (s.data.ord === undefined) {
        s.data.ord = keyBetween(prev, null);
        last.set(parent, s.data.ord);
      } else if (isOrdKey(s.data.ord) && (prev == null || s.data.ord > prev)) last.set(parent, s.data.ord);
    }

    // 5. 小說空間沒有任何作品、檔案裡也沒有：最前面補一部（標題取空間名稱）
    if (story && !units.some((u) => u.kind === 'work') && store.listUnits(space, { parent: null }).length === 0) {
      kept.unshift({ type: 'create_unit', data: { unitId: ulid(), parent: null, kind: 'work', title: sp.name ?? space, ord: keyBetween(null, null) }, line: null });
    }

    // 6. 建立身分：依序模擬套用（跟 emitBatch 的試跑同一套處理函式、同一個批次 id），每筆取寫入當下看到的身分
    const batchId = ulid();
    const bad = fillGens(store, sp, kept, batchId);
    if (bad) {
      let msg = bad.message;
      for (const [code, id] of parsed.codes) msg = msg.split(id).join(code);
      throw lineErrors([{ line: kept[bad.index].line, message: msg }]);
    }

    try {
      store.emitBatch(space, kept.map(({ type, data }) => ({ type, data })), { label: label ?? '匯入', id: batchId });
    } catch (e) {
      if (e.index === undefined) throw e;
      const s = kept[e.index];
      let msg = e.message.replace(/^第 \d+ 筆：/u, '');
      for (const [code, id] of parsed.codes) msg = msg.split(id).join(code);
      throw lineErrors([{ line: s.line, message: s.line == null ? `自動補上的作品：${msg}` : msg }]);
    }
    return { batchId, written: kept.filter((s) => s.line != null && !s.extra).length, skipped, pendingDecide };
  });
}

// 依序模擬套用 subs（SAVEPOINT 內，最後一律回滾），每筆套用前補上 Store 單筆寫入會帶的建立身分欄位，
// 以及取代、更正的新事實沿用的作品。某筆套用失敗就停（emitBatch 試跑會在同一筆或更前面報錯）。
// 第二輪：套用前也做 Store 單筆寫入才做、套用層不做的檢查與沿用（看的是寫入當下的狀態，含同批前面的行）：
//   remember.supersedes 沒給作品時沿用舊事實的作品，並檢查作品一致（store.mjs remember）；
//   來源紀錄要在這個空間；correct 的新事實沿用舊事實的主詞、謂詞、客體、可見範圍，做變寬檢查與範圍檢查（store.mjs correct）。
// 不通過回 { index, message }（呼叫端換成行號），通過回 null。
function fillGens(store, sp, subs, batchId) {
  const db = store.db;
  const space = sp.id;
  const story = sp.kind === 'story';
  const chapter = sp.time_axis === 'chapter';
  const set = (o, k, v) => { if (v != null) o[k] = v; };
  const gen = (kind, id) => {
    if (!filled(id) || typeof id !== 'string') return null;
    if (kind === 'episode') return db.prepare('SELECT created_op FROM episodes WHERE id = ? AND space IS ?').get(id, space)?.created_op ?? null;
    if (kind === 'time_point' && !chapter) return null;
    return REF_KINDS[kind]?.gen?.(db, space, id) ?? null;
  };
  const tp = (id) => gen('time_point', id);
  const oldFact = (id) => (typeof id === 'string' ? db.prepare('SELECT * FROM facts WHERE id = ? AND space = ?').get(id, space) : null);
  const factGens = (f) => {
    set(f, 'subjectGen', gen(f.subjectKind ?? 'entity', f.subjectId));
    if (isObj(f.object) && f.object.kind !== 'text') set(f, 'objectGen', gen(f.object.kind, f.object.id));
    if (filled(f.contradicts)) set(f, 'contradictsGen', gen('fact', f.contradicts));
    set(f, 'validFromGen', tp(f.validFrom));
    set(f, 'validToGen', tp(f.validTo));
    set(f, 'sourceEpisodeGen', gen('episode', f.sourceEpisode));
    if (story) set(f, 'workGen', gen('unit', f.work));
  };
  const checkEp = (f) => {
    if (!isObj(f) || !filled(f.sourceEpisode)) return;
    const ok = typeof f.sourceEpisode === 'string' && db.prepare('SELECT 1 AS x FROM episodes WHERE id = ? AND space IS ?').get(f.sourceEpisode, space);
    if (!ok) throw new LineError(`找不到來源紀錄，或它不在這個空間：${f.sourceEpisode}`);
  };
  // 根據的資訊範圍不能比要改的事實更私下（跟 store.mjs 的 checkWidthOf 同樣的規則與文字）
  const checkWidth = (aud, old) => {
    if (!old || typeof aud !== 'string' || aud === 'public' || aud === old.audience) return;
    if (aud.startsWith('person:') && old.audience.startsWith('person:')) throw new LineError(`不能用另一人的私下資訊改動這條事實：${old.id}（${old.audience}）`);
    throw new LineError(`不能用較私下的資訊改動較公開的事實：${old.id}（${old.audience}）`);
  };
  // 新事實沒給的主詞、謂詞（withObject 時連客體）沿用舊事實，做跟 store.mjs 的 checkNotWider 同樣的變寬檢查。
  const inherit = (f, old, withObject) => {
    if (!isObj(f) || !old) return;
    const inherited = f.subjectId == null || f.predicate == null || (withObject && f.object == null);
    if (f.subjectId == null) {
      f.subjectId = old.subject_id;
      if (old.subject_kind != null && old.subject_kind !== 'entity') f.subjectKind = old.subject_kind;
    }
    f.predicate ??= inheritStance({ stance: f.stance }, old).predicate ?? old.predicate;
    if (withObject && f.object == null && old.object_kind != null) {
      f.object = old.object_kind === 'text' ? { kind: 'text', text: old.object_text } : { kind: old.object_kind, id: old.object_ref };
    }
    if (inherited && old.audience !== 'public' && f.audience !== old.audience) {
      throw new LineError(`新事實的可見範圍（${f.audience}）比要改的事實 ${old.id} 寬：新事實沿用了它的主詞、謂詞或受詞，可見範圍要跟它相同`);
    }
  };
  // diverge 行換成兩筆：續作範圍照抄的更正，加上從 at 起的取代（同 Store.diverge）。extra：不另算一行。
  const expandDiverge = ({ data: d, line }) => {
    const old = oldFact(d.oldFactId);
    if (!old) throw new LineError(`找不到事實：${d.oldFactId}`);
    const audience = d.fact.audience ?? 'public';
    checkWidth(audience, old);
    let copy;
    try { copy = divergeCopy(db, old, d.work); } catch (e) { throw new LineError(e.message); }
    const copyId = ulid();
    return [
      { type: 'correct', line, extra: true, data: { oldFactId: d.oldFactId, work: d.work, reason: d.reason ?? copy.reason, audience, fact: { factId: copyId, ...copy.fact } } },
      { type: 'supersede', line, data: { oldFactId: copyId, at: d.at, fact: { ...d.fact, work: d.work } } },
    ];
  };
  const check = ({ type, data: d, basis }) => {
    if (type === 'remember') {
      checkEp(d);
      if (story && Array.isArray(d.supersedes) && d.supersedes.length) {
        const olds = d.supersedes.map(oldFact).filter(Boolean);
        if (d.work == null) {
          const ws = [...new Set(olds.map((o) => o.work ?? null))];
          if (ws.length === 1 && filled(ws[0])) d.work = ws[0];
        }
        for (const o of olds) {
          const ww = workMismatchWhy(o.work, d.work ?? null);
          if (ww) throw new LineError(`${ww}：${WORK_ADVICE}`);
        }
      }
    } else if (type === 'supersede') {
      const old = oldFact(d.oldFactId);
      checkWidth(d.fact?.audience, old); // 第二輪補充：同 Store.supersede 的 checkWidth（作者入口也做）
      inherit(d.fact, old, false); // 同 Store.supersede：沒給的主詞、謂詞沿用舊事實，客體不沿用
      checkEp(d.fact);
    } else if (type === 'invalidate') {
      checkWidth(basis ?? 'public', oldFact(d.factId)); // 同 Store.invalidate：沒給根據範圍就是 public
    } else if (type === 'correct') {
      const old = oldFact(d.oldFactId);
      checkWidth(d.audience, old);
      if (story && old && filled(old.work) && d.work != null && !workChain(db, d.work).includes(old.work)) {
        throw new LineError(`更正的範圍（作品 ${d.work}）要是舊事實的作品或以它為本的作品：不然新事實會出現在舊事實本來看不到的作品`);
      }
      const f = d.fact;
      if (isObj(f) && old) {
        f.audience ??= old.audience;
        inherit(f, old, true);
      }
      checkEp(f);
    }
  };
  const fill = ({ type, data: d }) => {
    const routeGen = (id) => (filled(id) ? routeRow(db, space, id)?.created_op ?? null : null);
    if (story) set(d, 'routeGen', routeGen(d.route));
    switch (type) {
      case 'log_episode': if (story) set(d, 'atGen', tp(d.at)); break;
      case 'remember':
        if (!story) break;
        factGens(d);
        if (Array.isArray(d.supersedes) && d.supersedes.length) {
          const g = d.supersedes.map((id) => gen('fact', id));
          if (g.every((x) => x != null)) d.supersedesGen = g;
        }
        break;
      case 'supersede': {
        set(d, 'oldFactGen', gen('fact', d.oldFactId));
        set(d, 'atGen', tp(d.at));
        if (isObj(d.fact)) {
          const old = oldFact(d.oldFactId);
          if (story && d.fact.work === undefined && filled(old?.work)) d.fact.work = old.work;
          factGens(d.fact);
        }
        break;
      }
      case 'correct': {
        set(d, 'oldFactGen', gen('fact', d.oldFactId));
        if (story) set(d, 'workGen', gen('unit', d.work));
        if (isObj(d.fact)) {
          const old = oldFact(d.oldFactId);
          if (story && d.fact.work === undefined) {
            const w = d.work ?? old?.work;
            if (filled(w)) d.fact.work = w;
          }
          factGens(d.fact);
        }
        break;
      }
      case 'invalidate':
        if (!story) break;
        set(d, 'factGen', gen('fact', d.factId));
        set(d, 'atGen', tp(d.at));
        set(d, 'byGen', gen('fact', d.by));
        break;
      case 'create_unit':
        set(d, 'parentGen', gen('unit', d.parent));
        set(d, 'basedOnGen', gen('unit', d.basedOn));
        set(d, 'afterUnitGen', gen('unit', d.afterUnit));
        break;
      case 'create_route':
        set(d, 'parentGen', routeGen(d.parent));
        set(d, 'forkAtGen', tp(d.forkAt));
        set(d, 'forkUnitGen', gen('unit', d.forkUnit));
        break;
      case 'update_unit': set(d, 'unitGen', gen('unit', d.unitId)); break;
      default: break;
    }
  };
  const probe = { id: batchId, dev: store.device, hlc: store.hlc.now(), space };
  db.exec('SAVEPOINT import_gens');
  try {
    for (let i = 0; i < subs.length; i++) {
      try {
        if (story) {
          try {
            for (const o of [subs[i].data, subs[i].data.fact]) if (isObj(o) && o.work != null) o.work = workIdOf(db, space, o.work);
          } catch (e) { throw new LineError(e.message); }
        }
        if (subs[i].type === 'diverge') subs.splice(i, 1, ...expandDiverge(subs[i]));
        check(subs[i]);
      } catch (e) {
        if (!(e instanceof LineError)) throw e;
        return { index: i, message: e.message };
      }
      fill(subs[i]);
      const v = opVersion(subs[i].type, subs[i].data);
      try {
        HANDLERS[subs[i].type](db, expandSub(probe, { type: subs[i].type, data: subs[i].data, ...(v >= 2 ? { v } : {}) }, i), {});
      } catch {
        break;
      }
    }
    return null;
  } finally {
    db.exec('ROLLBACK TO import_gens');
    db.exec('RELEASE import_gens');
  }
}
