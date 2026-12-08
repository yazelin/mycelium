// 出處等級與作品範圍（Task 8，設計 5.5）。
// 等級 canon：decided（作者拍板）> source（原作明文）> derived（從明文推算）> proposed（AI 補的、作者還沒看）。空值是未分級（舊資料），排在最低。
// 等級只掛在 correct 上（同一個命題、同一個時間點的兩種說法哪一種算數）；invalidate、supersede 是世界在之後的改變，不做等級檢查。
// 空間的 canon_rules 不另存欄位：小說空間（kind = 'story'）開啟，社交空間關閉（事實的 canon 留空，等級規則一律不適用）。
// 一般的寫入（remember、supersede、correct）與匯入寫不出 decided：定案是獨立的操作（Task 10 的 decide）。
//
// 作品範圍 work：事實的 work 空白表示各作品共用；填了就只屬於那部作品（作品是最上層的敘事單位，kind = 'work'）。
// 查詢帶作品 W 時看得到：work 空白的、work 是 W 的、work 在 W 的 based_on 鏈上的（units.mjs 的 workChain）。
// work 是引用：操作帶作品的建立身分（workGen），套用層用 REF_KINDS.unit.check 核對。
//
// 處理函式不讀系統時間、亂數、檔案系統。
import { REF_KINDS } from './refs.mjs';
import { V4_FIELDS, V4_WHEN, HELD_TARGET, TIME_REF_OPS } from './registry.mjs';

export const CANON_RANK = { decided: 4, source: 3, derived: 2, proposed: 1 };
// 一般寫入可以給的等級（decided 只能經由定案）
export const WRITABLE_CANON = ['source', 'derived', 'proposed'];

export function rankOf(canon) {
  return canon == null || canon === '' ? 0 : CANON_RANK[canon] ?? 0;
}

export function canonRulesOn(spaceRow) {
  return spaceRow?.kind === 'story';
}

// 一般寫入的等級值：空值照舊；decided 丟「定案要用 decide」；其他不認得的值丟錯；社交空間給了就丟錯。Store 與套用層共用。
export function checkCanon(spaceRow, canon) {
  if (canon == null) return;
  if (!canonRulesOn(spaceRow)) throw new Error(`社交空間的事實沒有等級（canon），不能給：${JSON.stringify(canon)}`);
  if (canon === 'decided') throw new Error('定案要用 decide（一般寫入不能直接寫出 decided）');
  if (!WRITABLE_CANON.includes(canon)) throw new Error(`未知的等級：${JSON.stringify(canon)}（可以給 ${WRITABLE_CANON.join('、')}）`);
}

// 出處位置：Task 8 只接受並原樣存下（物件）；形狀與雜湊的驗證在 Task 9。社交空間不接受。
export function checkSourceRef(spaceRow, ref) {
  if (ref == null) return;
  if (!canonRulesOn(spaceRow)) throw new Error('社交空間的事實沒有出處位置（sourceRef），不能給');
  if (typeof ref !== 'object' || Array.isArray(ref)) throw new Error(`sourceRef 要是物件：${JSON.stringify(ref)}`);
}

// 套用層：作品範圍的引用。回 null（沒問題）或 [衝突種類, 對象, 說明]（要擱置）；指到的不是作品、或不存在、在別的空間就丟錯。
export function workWhy(db, sp, work, gen, what = '作品範圍') {
  if (work == null) return null;
  if (typeof work !== 'string' || work === '') throw new Error(`${what}要是作品的 id：${JSON.stringify(work)}`);
  if (!canonRulesOn(sp)) throw new Error(`社交空間沒有作品範圍（work），不能給：${work}`);
  const why = REF_KINDS.unit.check(db, sp, work, gen, what, {});
  if (why) return why;
  const u = db.prepare('SELECT kind FROM units WHERE id = ?').get(work);
  if (u?.kind !== 'work') throw new Error(`${what}要指向作品（kind = work）：${work}`);
  return null;
}

// 版本 4 的欄位登記（registry.mjs 的說明）：remember 直接帶；supersede、correct 的新事實（data.fact）帶了也算；correct 一律版本 4。
V4_FIELDS.remember = ['canon', 'work', 'workGen', 'sourceRef'];
const NEW_FACT_V4 = ['canon', 'work', 'workGen', 'sourceRef'];
V4_WHEN.supersede = (d) => !!(d?.fact && typeof d.fact === 'object' && NEW_FACT_V4.some((f) => d.fact[f] !== undefined));
V4_WHEN.correct = () => true;

// correct（Task 8）：被擱置時，它要建立的新事實（只撤回的沒有）是連鎖擱置的對象；新事實帶時間點的引用（validFrom、validTo）。
HELD_TARGET.correct = (d) => ['fact', d.fact?.factId];
TIME_REF_OPS.add('correct');
