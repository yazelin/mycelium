// 信念與說詞（設計 5.4）：facts 的 stance、content_only、contradicts。只用在小說空間；寫出的操作是版本 5。
//   stance：fact（缺省，作品世界裡的真事）｜claim（不保證為真的命題，只作為被引用的內容）｜known、believed、suspects、unaware（信念，主體對客體那條事實的狀態）。
//   content_only：這條信念只是別人信念或說詞裡的內容，不代表主體真的處於這個狀態。
//   contradicts：claim 指向它否定的那條 fact；判斷「誤信相反的說法」「說詞與事實不符」只看這一欄，不比對文字。
// claim 與 content_only 的紀錄（framed）在任何查詢都不單獨出現，只跟著引用它的紀錄，以「某人以為／說（……）」的形式出現。
// 信念的改變用 supersede（舊信念結束、新信念從 at 起成立），不另設操作類型。處理函式不讀系統時間、亂數、檔案系統。
import { V5_WHEN, opVersion } from './registry.mjs';
import { checkRef } from './refs.mjs';
import { rankFor, cmpAt } from './events.mjs';
import { routeCtx, factSeenOn, endOn } from './routes.mjs';

export const BELIEF_WORD = { known: '知道', believed: '以為', suspects: '懷疑', unaware: '不知道' };
const STANCES = new Set(['fact', 'claim', ...Object.keys(BELIEF_WORD)]);
export const isBelief = (stance) => Object.hasOwn(BELIEF_WORD, stance ?? '');
export const framed = (f) => f.stance === 'claim' || !!f.content_only;
export const MAX_BELIEF_DEPTH = 3;
// 普通事實裡，只有這幾個謂詞可以引用 framed 的紀錄：它們表示有人說過、有東西支持或反駁、某一場寫給讀者看，都不表示內容為真。
export const FRAME_PREDICATES = new Set(['說', '支持', '反駁', '揭露']);

const FIELDS = ['stance', 'contentOnly', 'contradicts', 'contradictsGen'];
const uses = (d) => !!d && typeof d === 'object' && FIELDS.some((k) => d[k] !== undefined);
V5_WHEN.remember = uses;
V5_WHEN.supersede = (d) => uses(d?.fact);
V5_WHEN.correct = (d) => uses(d?.fact);
V5_WHEN.batch = (d) => Array.isArray(d?.ops) && d.ops.some((o) => o && o.type !== 'batch' && opVersion(o.type, o.data) >= 5);

const blank = (v) => v == null || v === '';
const factOf = (db, id) => (typeof id === 'string' ? db.prepare('SELECT * FROM facts WHERE id = ?').get(id) : undefined);

// 新事實沒寫的 stance 等欄位沿用舊事實（取代、更正；Store、匯入、套用層共用）。明寫 stance 就照寫的。回新物件。
// 謂詞只在呼叫端沒給時處理：信念的謂詞跟著 stance，不沿用舊的字。
export function inheritStance(fd, old, { correct = false } = {}) {
  const out = { ...fd };
  if (out.stance === undefined && old?.stance && old.stance !== 'fact') {
    out.stance = old.stance;
    if (out.contentOnly === undefined && old.content_only) out.contentOnly = true;
  }
  if (correct && out.stance === 'claim' && out.contradicts === undefined && old && !blank(old.contradicts)) out.contradicts = old.contradicts;
  if (out.contradicts === null) delete out.contradicts;
  if (isBelief(out.stance) && out.predicate == null) out.predicate = BELIEF_WORD[out.stance];
  return out;
}

// 新事實的檢查（套用層的 factV2Check 用；Store 寫入時經過套用層，錯誤訊息相同）。d 是新事實，obj 是整理過的客體。
// 格式或語意不對丟錯；引用對不上回要擱置的理由，沒問題回 null。
export function stanceWhy(db, sp, d, obj, subjectKind) {
  const stance = d.stance ?? 'fact';
  if (!STANCES.has(stance)) throw new Error(`stance 要是 ${[...STANCES].join('、')} 其中之一：${JSON.stringify(d.stance)}`);
  if (uses(d) && sp.kind !== 'story') throw new Error('說詞與信念（stance、contentOnly、contradicts）只能用在小說空間');
  if (d.contentOnly !== undefined && typeof d.contentOnly !== 'boolean') throw new Error('contentOnly 要是 true 或 false');
  const inner = obj?.kind === 'fact' ? factOf(db, obj.ref) : null;
  if (isBelief(stance)) {
    if (subjectKind !== 'entity') throw new Error('信念的主詞要是人物或組織');
    if (obj?.kind !== 'fact') throw new Error('信念的受詞要是一條事實、說法或另一條信念（objectFact）');
    if (d.predicate !== BELIEF_WORD[stance]) throw new Error(`stance 是 ${stance} 時謂詞固定是「${BELIEF_WORD[stance]}」，可以不寫`);
    if (stance === 'known' && inner && framed(inner)) {
      throw new Error('「知道」的內容要是真的：受詞是未證實的說法（claim）或只是別人心裡的內容（contentOnly）時，用 believed 或 suspects');
    }
    let depth = 1;
    const seen = new Set();
    for (let g = inner; g && !seen.has(g.id); g = factOf(db, g.object_fact)) {
      seen.add(g.id);
      if (isBelief(g.stance)) depth++;
    }
    if (depth > MAX_BELIEF_DEPTH) throw new Error(`信念最多包 ${MAX_BELIEF_DEPTH} 層（某人以為某人知道……）`);
  } else {
    if (d.contentOnly) throw new Error('contentOnly 只用在信念（known、believed、suspects、unaware）');
    if (stance === 'fact' && inner && framed(inner) && !FRAME_PREDICATES.has(d.predicate)) {
      throw new Error(`引用未證實的說法時，謂詞要是${[...FRAME_PREDICATES].map((p) => `「${p}」`).join('')}其中之一，或改記成信念（stance）；`
        + `「${d.predicate}」會讓它看起來像真的`);
    }
  }
  if (blank(d.contradicts)) return null;
  if (stance !== 'claim') throw new Error('contradicts 只用在 claim（未證實的說法）上，指向它否定的那條事實');
  const why = checkRef(db, sp, 'fact', d.contradicts, d.contradictsGen, '否定的事實');
  const x = factOf(db, d.contradicts);
  if (!why && x && x.stance !== 'fact') throw new Error('contradicts 要指向一條真的事實（stance 是 fact）');
  return why;
}

// 取代只能在同一類之間：真事由真事取代，信念由信念取代，說法由說法取代。不然真事會被一句說詞「結束」掉。
const CLASS = (f) => (f.stance === 'claim' ? '未證實的說法' : isBelief(f.stance) ? (f.content_only || f.contentOnly ? '引用裡的信念' : '信念') : '事實');
export function checkSameClass(old, fd) {
  const [a, b] = [CLASS(old), CLASS(fd)];
  if (a !== b) throw new Error(`${a}不能由${b}取代：${a === '事實' ? '某人的想法或說詞另外記一條，不影響事實本身' : '說法證實了或記錯了用 correct，其餘另記一條'}`);
}

// 同一個人對同一件事，同一段時間只能有一種狀態（寫入前檢查；remember 與匯入共用）。只比公開的與同一可見範圍的。
export function beliefClash(db, space, d) {
  if (!isBelief(d.stance) || d.contentOnly) return null;
  const root = (id) => {
    const seen = new Set();
    for (let cur = id; ;) {
      const next = db.prepare('SELECT merged_into AS m FROM entities WHERE id = ?').get(cur ?? null)?.m;
      if (!next || seen.has(cur)) return cur;
      seen.add(cur);
      cur = next;
    }
  };
  const objId = d.object?.kind === 'fact' ? d.object.id : d.objectFact;
  if (typeof objId !== 'string') return null;
  const me = root(d.subjectId);
  const rank = rankFor(db, space);
  const before = (a, b) => cmpAt(rank, a, b) < 0;
  // 知道 X，就不能同時以為 X 的相反（claim 的 contradicts 是 X）；懷疑可以同時有好幾個方向，不在此限
  const denies = (stance, id) => (stance === 'believed' ? factOf(db, id)?.contradicts ?? null : null);
  // 支線：只跟這條路線看得到的信念比，結束時間也照這條路線算；寫主線時不比支線專屬的
  const ctx = blank(d.route) ? null : routeCtx(db, space, d.route);
  for (const row of db.prepare(`SELECT * FROM facts WHERE space = ? AND stance <> 'fact' AND stance IN ('known','believed','suspects','unaware') AND content_only = 0
      AND status = 'active' AND corrected_by IS NULL`).all(space ?? null)) {
    if (ctx ? !factSeenOn(ctx, row) : !blank(row.route)) continue;
    const f = ctx ? { ...row, valid_to: endOn(ctx, row).at } : row;
    if (f.audience !== 'public' && f.audience !== d.audience) continue;
    if ((f.work ?? null) !== (d.work ?? null) || root(f.subject_id) !== me) continue;
    const same = f.object_fact === objId
      || (d.stance === 'believed' && f.stance === 'known' && denies('believed', objId) === f.object_fact)
      || (d.stance === 'known' && denies(f.stance, f.object_fact) === objId);
    if (!same || (d.supersedes ?? []).includes(f.id)) continue;
    if (!blank(f.valid_to) && !blank(d.validFrom) && !before(d.validFrom, f.valid_to)) continue;
    if (!blank(d.validTo) && !blank(f.valid_from) && !before(f.valid_from, d.validTo)) continue;
    return f;
  }
  return null;
}
export function checkBeliefClash(db, space, d) {
  const f = beliefClash(db, space, d);
  if (f) throw new Error(`這個人對這件事已經有一筆「${BELIEF_WORD[f.stance]}」（${f.id}），同一段時間不能有兩種狀態；想法變了請用 supersede 取代那一筆`);
}
