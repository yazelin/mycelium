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
import { V4_FIELDS, V4_WHEN, HELD_TARGET, TIME_REF_OPS, RESOLVERS, addRelatedFacts, nul } from './registry.mjs';
import { factDependents, refreshCache, activeSupersedes } from './events.mjs';
import { workChain } from './units.mjs';
import { checkSourceRef as checkRefShape } from './sources.mjs';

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

// 出處位置：形狀與雜湊格式照 sources.mjs 的 checkSourceRef（Task 9）。社交空間不接受。
export function checkSourceRef(spaceRow, ref) {
  if (ref == null) return;
  if (!canonRulesOn(spaceRow)) throw new Error('社交空間的事實沒有出處位置（sourceRef），不能給');
  checkRefShape(ref);
}
// Task 9：待修復紀錄。docSync 只接受 'pending'（事實改了、文件還沒跟著改），只用在小說空間。
export function checkDocSync(spaceRow, v) {
  if (v === undefined || v === null) return;
  if (!canonRulesOn(spaceRow)) throw new Error('社交空間的事實沒有待修復紀錄（docSync），不能給');
  if (v !== 'pending') throw new Error(`docSync 只能是 'pending'：${JSON.stringify(v)}`);
}
// Task 9：等級是 source（原作明文）或 derived（從明文推算）的事實一定要帶出處位置。Store 與套用層（remember、supersede 與 correct 的新事實）共用。
export function needSourceRef(spaceRow, canon, ref) {
  if (canonRulesOn(spaceRow) && (canon === 'source' || canon === 'derived') && ref == null) {
    throw new Error(`等級 ${canon} 的事實要帶出處位置（sourceRef）；沒有原文可指的請用 proposed`);
  }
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
V4_FIELDS.remember = ['canon', 'work', 'workGen', 'sourceRef', 'docSync'];
const NEW_FACT_V4 = ['canon', 'work', 'workGen', 'sourceRef', 'docSync'];
// Task 9：mark_doc_synced 是小說空間才有的新操作，跟版本 4 一起（只懂到版本 3 的程式本來就看不懂這個類型）
V4_WHEN.mark_doc_synced = () => true;
V4_WHEN.supersede = (d) => !!(d?.fact && typeof d.fact === 'object' && NEW_FACT_V4.some((f) => d.fact[f] !== undefined));
V4_WHEN.correct = () => true;

// correct（Task 8）：被擱置時，它要建立的新事實（只撤回的沒有）是連鎖擱置的對象；新事實帶時間點的引用（validFrom、validTo）。
HELD_TARGET.correct = (d) => ['fact', d.fact?.factId];
TIME_REF_OPS.add('correct');

// ---- 已被更正的對象（Task 8 第二輪 C1，衝突種類 corrected_target）----
// 不分作品的生效更正：那條事實在每部作品都不再呈現，之後對它的取代、失效沒有意義（查不到它、新事實不會跟著變）。
export function globalCorrect(db, factId) {
  return db.prepare(`SELECT * FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND work IS NULL
    ORDER BY hlc, id LIMIT 1`).get(nul(factId)) ?? null;
}
// 更正這條事實的新事實（一路往下，含更正的更正）有沒有自己生效的取代：有的話再取代舊事實，新事實沿用的終止跟它自己的取代
// 會同時接上兩條後續，某些時間點就有兩種說法。回那筆取代事件與它的事實，或 null。
export function heirSupersede(db, factId, seen = new Set()) {
  // 第四輪 I-a：只看不分作品的更正（作品範圍的新事實自己有取代時不沿用，原作照常往下走）
  for (const e of db.prepare(`SELECT by_fact FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND by_fact IS NOT NULL
      AND work IS NULL ORDER BY hlc, id`).all(nul(factId))) {
    if (seen.has(e.by_fact)) continue;
    seen.add(e.by_fact);
    const sup = activeSupersedes(db, e.by_fact)[0];
    if (sup) return { event: sup, fact: e.by_fact };
    const deeper = heirSupersede(db, e.by_fact, seen);
    if (deeper) return deeper;
  }
  return null;
}
// 第四輪、第五輪 C-1（主控 12-09 裁定）：取代的新事實的作品要等於舊事實的作品（不分作品就都不分作品）。
// 較寬：新事實會出現在舊事實本來看不到的作品；較窄：舊事實的 valid_to 是全域的，會把較寬那幾部作品的時間線截斷。
// 要在續作另走時間線，先在續作範圍更正舊事實，再取代那條新事實。回說明（不行）或 null。
export function workMismatchWhy(oldWork, newWork) {
  const o = oldWork == null || oldWork === '' ? null : oldWork;
  const n = newWork == null || newWork === '' ? null : newWork;
  if (o === n) return null;
  return `取代的新事實的作品（${n ?? '不分作品'}）要等於舊事實的作品（${o ?? '不分作品'}）`;
}

// 取代、失效、remember.supersedes 指向 factId 時要不要擱置成 corrected_target。回 [種類, 對象, 說明] 或 null。
//   不分作品已被更正：擱置；作者選改採後到者（opts.acceptCorrected）時放行（新事實沿用這次的終止）。
//   取代類（ends = 'supersede'）：更正它的新事實自己已被取代，放行也不行（會有兩種說法）。
export function correctedTargetWhy(db, factId, opts, { what, ends }) {
  const g = globalCorrect(db, factId);
  if (g && !opts?.acceptCorrected) {
    return ['corrected_target', g.id, `${what}的事實 ${factId} 已經被更正（事件 ${g.id}${g.by_fact ? `，新事實 ${g.by_fact}` : '，只撤回'}），`
      + '對它的取代或失效查不到效果；這筆擱置。改採後到者會把這筆套到被更正的事實上（新事實沿用這次的終止）'];
  }
  if (ends === 'supersede') {
    const h = heirSupersede(db, factId);
    if (h) {
      return ['corrected_target', h.event.id, `${what}的事實 ${factId} 被更正成新事實 ${h.fact}，而新事實已經被取代（事件 ${h.event.id}）；`
        + '再取代舊事實會讓之後的時間點有兩種說法，這筆擱置'];
    }
  }
  return null;
}

// ---- 決議（計畫 Task 8「7b 之後的更新」第 5 點；決議限制表與 tests/core/resolution-limits.test.mjs）----
// 兩種都在 SAVEPOINT 裡整筆重查，不過就退回、維持待決並更新說明（回 false）；keep_both 不適用（回 false）。
const get = (db, sql, ...p) => db.prepare(sql).get(...p);
const run = (db, sql, ...p) => db.prepare(sql).run(...p);
const sameScope = (db, factId, work, exceptOp) => get(db, `SELECT * FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active'
  AND work IS ? AND op_id IS NOT ? ORDER BY hlc, id LIMIT 1`, factId, nul(work), exceptOp) ?? null;

function correctResolver(name, body) {
  return (db, row, choice) => {
    if (choice !== 'take_second') return false;
    const note = (msg) => {
      run(db, 'UPDATE conflicts SET detail = ? WHERE id = ?', msg, row.id);
      return false;
    };
    const held = JSON.parse(row.held_json);
    const opId = String(held.id);
    const second = get(db, "SELECT * FROM fact_events WHERE id = ? AND kind = 'correct' AND status = 'held'", opId);
    if (!second) return note('被擱置的更正沒有事件可以改（資料有誤），這次選擇不生效');
    const sp = get(db, 'SELECT * FROM spaces WHERE id = ?', second.space);
    db.exec(`SAVEPOINT ${name}`);
    const fail = (msg, related = []) => {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      if (related.length) addRelatedFacts(db, row.id, related);
      return note(msg);
    };
    const why = body(db, { row, second, sp, opId, held, fail });
    if (why !== null) return why;
    // 共同的重查與啟用：舊事實還生效、同範圍沒有別的生效更正、新事實還在
    const old = get(db, 'SELECT * FROM facts WHERE id = ?', second.fact_id);
    if (!old || old.status !== 'active') return fail(`要更正的事實 ${second.fact_id} 目前沒有生效${old ? `（${old.status}）` : ''}，這次選擇不生效（維持待決）`);
    const other = sameScope(db, old.id, second.work, opId);
    if (other) return fail(`事實 ${old.id} 在這個範圍已經有生效的更正（事件 ${other.id}），這次選擇不生效（維持待決）`);
    if (second.by_fact != null) {
      const nf = get(db, 'SELECT status FROM facts WHERE id = ?', second.by_fact);
      if (!nf) return fail(`更正的新事實 ${second.by_fact} 不存在（資料有誤），這次選擇不生效（維持待決）`);
      run(db, "UPDATE facts SET status = 'active', held_by = NULL WHERE id = ?", second.by_fact);
    }
    run(db, "UPDATE fact_events SET status = 'active' WHERE id = ?", second.id);
    if (second.work == null) run(db, 'UPDATE facts SET corrected_by = ? WHERE id = ?', second.id, old.id);
    if (second.by_fact != null) refreshCache(db, second.by_fact); // 新事實沿用舊事實的終止（C1）
    db.exec(`RELEASE ${name}`);
    return true;
  };
}

// canon_downgrade：take_second 是作者接受這筆較低等級的更正（不再比等級），其餘照共同重查。
RESOLVERS.canon_downgrade = correctResolver('cd_resolve', () => null);

// double_correct：先到者是決議當下同一事實、同一個 work 值生效的那筆更正（不憑 against 猜，更早的操作可能晚到）。
//   它的新事實被引用（factDependents，除了先到那筆事件本身，其餘都算，含這筆自己的事件）就維持待決、依賴寫回相關事實；
//   否則撤下（事件 ignored、新事實 held、held_by 填這筆衝突；不帶作品的清掉 corrected_by），再查等級（後到者不能低於舊事實），
//   最後照共同重查啟用後到者。
RESOLVERS.double_correct = correctResolver('dc_resolve', (db, { row, second, sp, opId, held, fail }) => {
  const first = sameScope(db, second.fact_id, second.work, opId);
  if (first) {
    if (first.by_fact != null) {
      const deps = factDependents(db, first.by_fact, first.id); // 不算要撤下的那筆事件本身；後到這筆的事件照算
      if (deps.length) {
        const depFacts = deps.flatMap((x) => {
          if (x.kind === 'fact') return [x.id];
          const e = get(db, 'SELECT fact_id, by_fact FROM fact_events WHERE id = ?', x.id);
          return e ? [e.fact_id, e.by_fact] : [];
        });
        return fail(`改採後到者要撤下先到的更正（事件 ${first.id}）的新事實 ${first.by_fact}，但它已經被 ${deps.map((x) => `${x.kind === 'fact' ? '事實' : '事件'} ${x.id}`).join('、')} 引用；`
          + '撤下會讓這些引用失去依據，這次選擇不生效（維持待決）。可以保留先到者，或先處理那些引用', [first.by_fact, ...depFacts]);
      }
      run(db, "UPDATE facts SET status = 'held', held_by = ? WHERE id = ?", row.id, first.by_fact);
    }
    run(db, "UPDATE fact_events SET status = 'ignored' WHERE id = ?", first.id);
    if (first.work == null) run(db, 'UPDATE facts SET corrected_by = NULL WHERE id = ? AND corrected_by = ?', first.fact_id, first.id);
    if (first.by_fact != null) refreshCache(db, first.by_fact); // 撤下的新事實不再沿用（C1）
  }
  const old = get(db, 'SELECT canon FROM facts WHERE id = ?', second.fact_id);
  if (canonRulesOn(sp) && old) {
    const mine = held.data?.fact ? held.data.fact.canon : held.data?.canon;
    if (rankOf(mine) < rankOf(old.canon)) {
      return fail(`撤下先到者之後重查：這筆更正的等級（${mine ?? '未分級'}）低於事實 ${second.fact_id} 目前的等級（${old.canon}）。`
        + '要讓它生效，請先保留先到者，再另寫一筆同等或更高等級的更正（作者直接接受較低等級的更正要等 Task 10 的 decide）；這次選擇不生效（維持待決）');
    }
  }
  return null;
});

// ---- 續作從某個時間點另走（Store.diverge、匯入的 diverge 行共用）----
// 作法是一批兩筆：先在續作範圍更正舊事實（內容照抄，讓續作有自己的時間線），再從 at 起取代那條照抄的事實。不需要新的操作類型。
// 回照抄那筆更正要帶的 { reason, fact }（不含 factId）；不能這樣做就丟錯。看得到舊事實才呼叫（呼叫端先查可見範圍）。
export function divergeCopy(db, old, work) {
  const blank = (v) => v == null || v === '';
  if (blank(work)) throw new Error('另走時間線要給作品（work）');
  if (!blank(old.work) && old.work === work) throw new Error('這條事實本來就屬於這部作品，直接用 supersede 取代就好');
  if (!blank(old.work) && !workChain(db, work).includes(old.work)) {
    throw new Error(`作品 ${work} 不是以這條事實的作品（${old.work}）為本，查不到這條事實，沒有時間線可以另走`);
  }
  const prev = db.prepare("SELECT by_fact FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active' AND work IS ?").get(old.id, work);
  if (prev) {
    throw new Error(prev.by_fact ? `這條事實在這部作品已經另有說法（${prev.by_fact}），請直接用 supersede 取代那一條`
      : '這條事實在這部作品已經撤回，沒有時間線可以另走');
  }
  if (old.canon === 'decided') {
    throw new Error('這條事實已經定案，續作要另走請先在續作範圍更正並由作者定案，再取代那一條');
  }
  const fact = { audience: old.audience };
  if (!blank(old.canon)) fact.canon = old.canon;
  if (!blank(old.source_ref_json)) fact.sourceRef = JSON.parse(old.source_ref_json);
  for (const [k, v] of [['sourceEpisode', old.source_episode], ['confidence', old.confidence], ['author', old.author]]) if (!blank(v)) fact[k] = v;
  return { reason: '內容照舊；這部作品從之後的時間點起另走', fact };
}
