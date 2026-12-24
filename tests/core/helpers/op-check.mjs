// 盤點表核對（第三輪 3）：一筆操作的類型、每個欄位、格式版本、該帶的身分欄位，逐「操作類型＋欄位」對盤點表。
// 用在兩個地方：
//   1. op-check-hook.mjs 在測試程序裡把它掛到 Store 的 emit（globalThis.__myceliumOpCheck），全套測試每筆實際寫出的操作都過一次；
//   2. ref-inventory.test.mjs 的固定 exercise。
// 欄位只認「這一種操作」登記的欄位，借用別種操作登記的欄位名也會丟錯。
import { INVENTORY } from './ref-inventory.mjs';

const blank = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);

// 這個引用欄位在這筆操作裡有沒有「要帶身分」的值
function needsGen(field, r, d) {
  if (blank(d[field])) return false;
  if (r.genWhen === 'subjectKind') return d.subjectKind != null && d.subjectKind !== 'entity';
  if (r.genWhen === 'objectRef') return ['unit', 'time_point', 'fact'].includes(d.object?.kind);
  return true;
}

const V5_FIELDS = ['stance', 'contentOnly', 'contradicts', 'contradictsGen'];
function usesStance(type, d) {
  const has = (o) => o != null && typeof o === 'object' && V5_FIELDS.some((k) => o[k] !== undefined);
  if (type === 'batch') return (d.ops ?? []).some((o) => usesStance(o.type, o.data ?? {}));
  return type === 'remember' ? has(d) : (type === 'supersede' || type === 'correct') && has(d.fact);
}

// 版本 6：帶了路線（route）的寫入，或批次裡任一筆子操作用到路線
function usesRoute(type, d) {
  if (type === 'batch') return (d.ops ?? []).some((o) => /_route$/.test(o.type) || usesRoute(o.type, o.data ?? {}));
  return !blank(d.route);
}

export function knownFields(type) {
  const e = INVENTORY[type];
  const known = new Set([...Object.keys(e.creates).filter((k) => k !== 'open'), ...Object.keys(e.refs), ...e.plain,
    ...Object.values(e.refs).map((r) => r.gen).filter(Boolean)]);
  if (type === 'create_space') known.delete('space');
  return known;
}

// kind：'story' 或 'social'（空間種類不是 story 的都算 social）。axis：空間的時間軸；指向時間點的引用只在章節軸要帶身分
// （日期軸的時間是日期字串，沒有時間點可核對）。不合盤點表就丟錯。
export function checkOp(op, kind, axis = 'chapter') {
  const e = INVENTORY[op.type];
  if (!e) throw new Error(`盤點表沒登記的操作類型：${op.type}`);
  const d = op.data ?? {};
  const known = knownFields(op.type);
  for (const k of Object.keys(d)) {
    if (!known.has(k)) throw new Error(`${op.type} 寫出了盤點表沒登記的欄位：${k}（${JSON.stringify(d)}）`);
  }
  const declared = e.v[kind];
  if (declared === undefined) throw new Error(`${op.type} 不該出現在 ${kind} 空間（盤點表沒登記）`);
  const gens = Object.values(e.refs).map((r) => r.gen).filter(Boolean);
  const want = declared === 'refs' ? ([...gens, ...(e.v2Fields ?? [])].some((k) => d[k] !== undefined) ? 2 : 1)
    : declared === 'list' ? ((d.chapters ?? []).some((c) => c !== null && typeof c === 'object') ? 2 : 1)
      : declared === 'chapters' ? (d.chapters != null ? 2 : 1) : declared;
  // 版本 3（第五輪 I2）：盤點表 v3Fields 裡的欄位有值就要寫版本 3
  const want3 = (e.v3Fields ?? []).some((k) => d[k] !== undefined) ? 3 : want;
  // 版本 4（Task 8）：盤點表 v4Fields 裡的欄位有值就要寫版本 4
  const want4 = (e.v4Fields ?? []).some((k) => d[k] !== undefined) ? 4 : want3;
  // 版本 5：說詞與信念的欄位（新事實在 data、supersede／correct 的 data.fact，或批次裡任一筆子操作）有值就要寫版本 5
  const want5 = usesStance(op.type, d) ? 5 : want4;
  const want6 = usesRoute(op.type, d) ? 6 : want5;
  if ((op.v ?? 1) !== want6) throw new Error(`${op.type}（${kind} 空間）的格式版本不是盤點表寫的（要 ${want6}）：${JSON.stringify(op)}`);
  if (op.type === 'supersede') checkSupersedeFact(op, axis);
  if (op.type === 'correct' && op.data?.fact !== undefined) checkSupersedeFact(op, axis, COR_FACT_FIELDS);
  for (const [f, r] of Object.entries(e.refs)) {
    if (!r.gen || r.gap || r.socialOnly) continue;
    if (!(r.genIn ?? ['story']).includes(kind)) continue;
    if (r.to === 'time_point' && axis !== 'chapter') continue;
    if (!needsGen(f, r, d)) continue;
    if (!(op.v >= 2)) throw new Error(`${op.type}.${f} 指向 ${r.to}，操作卻不是版本 2：${JSON.stringify(op)}`);
    if (d[r.gen] === undefined) throw new Error(`${op.type}.${f} 指向 ${r.to}，操作沒帶 ${r.gen}：${JSON.stringify(op)}`);
  }
}

// 7b：supersede 的新事實（data.fact）是 remember 形狀的巢狀物件，盤點表的欄位核對看不到裡面。這裡逐項核對：
// 欄位只能是版本 2 remember 的欄位（不能另給 validFrom、supersedes）；指向單位、時間點、事實、紀錄的引用一定帶身分。
const SUP_FACT_FIELDS = new Set(['factId', 'subjectId', 'subjectKind', 'subjectGen', 'predicate', 'object', 'objectGen', 'validTo', 'validToGen',
  'audience', 'sourceEpisode', 'sourceEpisodeGen', 'confidence', 'author', 'canon', 'work', 'workGen', 'sourceRef', 'docSync',
  'stance', 'contentOnly', 'contradicts', 'contradictsGen']);
// Task 8：correct 的新事實（可省略）多了 validFrom（明給時；沒給沿用舊事實的開始），不能帶 supersedes。
const COR_FACT_FIELDS = new Set([...SUP_FACT_FIELDS, 'validFrom', 'validFromGen']);
function checkSupersedeFact(op, axis, fields = SUP_FACT_FIELDS) {
  const f = op.data?.fact;
  if (f === null || typeof f !== 'object') throw new Error(`${op.type} 沒帶新事實：${JSON.stringify(op)}`);
  for (const k of Object.keys(f)) if (!fields.has(k)) throw new Error(`${op.type} 的新事實寫出了沒登記的欄位：${k}（${JSON.stringify(f)}）`);
  const need = [];
  if (f.subjectKind != null && f.subjectKind !== 'entity') need.push('subjectGen');
  const ok = f.object?.kind;
  if (ok === 'unit' || ok === 'fact' || (ok === 'time_point' && axis === 'chapter')) need.push('objectGen');
  if (!blank(f.validTo) && axis === 'chapter') need.push('validToGen');
  if (!blank(f.validFrom) && axis === 'chapter') need.push('validFromGen');
  if (!blank(f.sourceEpisode)) need.push('sourceEpisodeGen');
  if (!blank(f.work)) need.push('workGen');
  if (!blank(f.contradicts)) need.push('contradictsGen');
  for (const k of need) if (f[k] === undefined) throw new Error(`${op.type} 的新事實沒帶 ${k}：${JSON.stringify(f)}`);
}

export const spaceKind = (k) => (k === 'story' ? 'story' : 'social');
