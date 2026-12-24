// 定案、退回、重開（Task 10，設計 5.5、5.9）。
// 定案是獨立的操作，一定要帶確認來源（confirmation）：一般的寫入與匯入寫不出 decided（canon.mjs 的 checkCanon）。
//   confirmation = { channel, ref, by, at, quote? }；channel 是 review_page（本機審閱頁）、cli（終端機互動確認）、
//   commit（設定文件裡標「作者定」的提交）、conversation（作者在對話裡說了算，由 agent 轉述；quote 必填，是作者的原話）。
//   MCP 只收 conversation。對話轉述的定案另外標成「轉述」（relayed = 1），審閱清單列出供事後覆核。
//   核心保證的範圍：每一條 decided 都有可以回頭查核的確認來源。有終端機權限的 agent 仍可能偽造提交或終端輸入，核心擋不住。
//
// 操作（版本 4，只有小說空間）：
//   decide { factId, factGen, confirmation }：等級升為 decided（第一次定案記下原本的等級 prior_canon），記下確認來源。
//   reject { factId, factGen, confirmation }：status = rejected，之後任何查詢都不回傳。
//   reopen { factId, factGen }：撤銷定案或退回，回到原本的等級、status = active。
//   factGen 是事實的建立身分，用 refFact 核對（對不上、沒帶、寫入被擱置、事實被擱置就擱置成 fact_ref_held）；
//   退回的事實照樣認得（reopen、互斥判斷要用）。
// 套用層（重播也會經過）：
//   確認來源不合格：丟錯，重播略過並警告（等級不變、不產生衝突）。
//   decide 的對象有生效的更正：擱置成 decide_on_corrected（against 是那筆更正事件）。
//   decide 的對象已被退回、reject 的對象已定案（中間沒有 reopen）：擱置成 decide_reject（against 是先到的那筆操作）。
//   reject 的對象取代或結束了別條事實（有生效的 end、supersede 事件以它為 by_fact）：丟錯，重播略過並警告（第二輪裁定 4）。
// 處理函式不讀系統時間、亂數、檔案系統；verifyCommit 只給 Store 寫入前用，不在套用路徑上。
import { execFileSync } from 'node:child_process';
import { nul, V4_WHEN, RESOLVERS, addRelatedFacts } from './registry.mjs';
import { refFact } from './refs.mjs';
import { hold } from './units.mjs';
import { canonRulesOn } from './canon.mjs';
import { factDependents, refreshCache } from './events.mjs';
import { locate } from './sources.mjs';

export const CHANNELS = ['review_page', 'cli', 'commit', 'conversation'];

// 確認來源的格式。丟錯的條件（計畫 Task 10）：不是物件；channel 不在四種之內；ref 不是非空字串；
// channel = conversation 而 quote 不是非空字串；via = 'mcp' 而 channel 不是 conversation。
export function checkConfirmation(c, { via } = {}) {
  const bad = (why) => { throw new Error(`確認來源${why}：${JSON.stringify(c)}`); };
  if (c == null || typeof c !== 'object' || Array.isArray(c)) bad('要是物件 { channel, ref, by, at, quote? }');
  if (!CHANNELS.includes(c.channel)) bad(`的 channel 要是 ${CHANNELS.join('、')} 其中一種`);
  if (typeof c.ref !== 'string' || c.ref.trim() === '') bad('的 ref 要是非空字串');
  if (c.channel === 'conversation' && (typeof c.quote !== 'string' || c.quote.trim() === '')) bad('是對話轉述時 quote 必填（作者的原話）');
  if (via === 'mcp' && c.channel !== 'conversation') bad('：MCP 只接受對話來源（channel = conversation，附作者原話）；其他來源要作者在本機操作');
}

// 定案、退回、重開的對象：refFact 核對身分；已被退回的事實（status = rejected）身分對得上也算找到。
function targetOf(db, sp, d, what) {
  if (typeof d.factId !== 'string' || d.factId === '') throw new Error(`${what}的 factId 要是非空字串：${JSON.stringify(d.factId)}`);
  const f = db.prepare('SELECT * FROM facts WHERE id = ?').get(d.factId);
  if (f && f.status === 'rejected' && typeof d.factGen === 'string' && d.factGen === f.created_op) {
    if (f.space !== sp.id) throw new Error(`${what}的事實不在這個空間：${d.factId}`);
    return { f };
  }
  return refFact(db, sp, d.factId, d.factGen, `${what}的事實`);
}

function storySpace(db, op, what) {
  if (!(Number(op.v) >= 4)) throw new Error(`${what}是版本 4 的操作（沒有 v 或版本較舊的是資料有誤）`);
  const sp = db.prepare('SELECT * FROM spaces WHERE id = ?').get(nul(op.space));
  if (!sp) throw new Error(`找不到空間：${op.space}`);
  if (!canonRulesOn(sp)) throw new Error(`只有小說空間的事實能${what}`);
  return sp;
}

// 對象目前生效的更正（任何範圍），依寫入先後。
export const activeCorrections = (db, factId) => db.prepare(`SELECT * FROM fact_events WHERE fact_id = ? AND kind = 'correct' AND status = 'active'
  ORDER BY hlc, id`).all(nul(factId));

function decide(db, op) {
  const d = op.data ?? {};
  const sp = storySpace(db, op, '定案（decide）');
  checkConfirmation(d.confirmation);
  const t = targetOf(db, sp, d, '定案（decide）');
  if (t.why) return hold(db, op, ...t.why);
  const f = t.f;
  const cor = activeCorrections(db, f.id)[0];
  if (cor) {
    return hold(db, op, 'decide_on_corrected', cor.id, `事實 ${f.id} 已經被更正（事件 ${cor.id}${cor.by_fact ? `，新事實 ${cor.by_fact}` : '，只撤回'}${cor.work ? `，作品 ${cor.work} 的範圍` : ''}）；`
      + '這次定案擱置。改採後到者會撤下對它的更正（更正的新事實不生效）再定案');
  }
  if (f.status === 'rejected') {
    return hold(db, op, 'decide_reject', f.decision_op ?? null, `事實 ${f.id} 已經被退回（操作 ${f.decision_op ?? '不明'}），中間沒有重開；這次定案擱置。改採後到者會先重開再定案`);
  }
  const relayed = d.confirmation.channel === 'conversation' ? 1 : 0;
  db.prepare(`UPDATE facts SET prior_canon = CASE WHEN canon = 'decided' THEN prior_canon ELSE canon END, canon = 'decided',
    decision_json = ?, decision_op = ?, relayed = ? WHERE id = ?`).run(JSON.stringify(d.confirmation), String(op.id), relayed, f.id);
  return undefined;
}

// 第二輪（裁定 4）：這條事實帶來的生效取代、結束（事件的 by_fact 是它）。有的話不准退回：
// 退回只讓它自己不生效，被它取代、結束的舊事實不會跟著還原。要作者先處理那些取代、結束。
export const endsByFact = (db, factId) => db.prepare(`SELECT * FROM fact_events WHERE by_fact = ? AND status = 'active' AND kind IN ('end', 'supersede')
  ORDER BY hlc, id`).all(nul(factId));

function reject(db, op) {
  const d = op.data ?? {};
  const sp = storySpace(db, op, '退回（reject）');
  checkConfirmation(d.confirmation);
  const t = targetOf(db, sp, d, '退回（reject）');
  if (t.why) return hold(db, op, ...t.why);
  const f = t.f;
  const ends = endsByFact(db, f.id);
  if (ends.length) {
    throw new Error(`事實 ${f.id} 取代、結束了別條事實（事件 ${ends.map((e) => e.id).join('、')}），不能退回：退回不會還原被它取代、結束的事實`);
  }
  if (f.canon === 'decided') {
    return hold(db, op, 'decide_reject', f.decision_op ?? null, `事實 ${f.id} 已經定案（操作 ${f.decision_op ?? '不明'}），中間沒有重開；這次退回擱置。改採後到者會先重開再退回`);
  }
  db.prepare("UPDATE facts SET status = 'rejected', decision_json = ?, decision_op = ?, relayed = 0 WHERE id = ?")
    .run(JSON.stringify(d.confirmation), String(op.id), f.id);
  return undefined;
}

// 撤銷定案或退回：等級回到 prior_canon（有的話），status 回到 active，確認來源與轉述標記清空。沒定案也沒退回的照舊（不算錯）。
function reopenEffect(db, factId) {
  db.prepare(`UPDATE facts SET canon = CASE WHEN canon = 'decided' THEN COALESCE(prior_canon, canon) ELSE canon END,
    status = CASE WHEN status = 'rejected' THEN 'active' ELSE status END,
    decision_json = NULL, decision_op = NULL, prior_canon = NULL, relayed = 0 WHERE id = ?`).run(factId);
}

function reopen(db, op) {
  const d = op.data ?? {};
  const sp = storySpace(db, op, '重開（reopen）');
  const t = targetOf(db, sp, d, '重開（reopen）');
  if (t.why) return hold(db, op, ...t.why);
  reopenEffect(db, t.f.id);
  return undefined;
}

export const decideHandlers = { decide, reject, reopen };

// 一律版本 4：OP_VERSION 3 以前的程式看不懂這三種類型，本來就會停下；跟 Task 8、9 同版發布。
for (const type of Object.keys(decideHandlers)) V4_WHEN[type] = () => true;

// ---- 決議（登記在 Task 7 的決議限制表、tests/core/resolution-limits.test.mjs）----
// 兩種都在 SAVEPOINT 裡做，重套被擱置的那筆又被擱置（任何理由）或資料有誤就整個退回、維持待決並把理由寫進說明。keep_both 不適用。
function retryHeld(db, row, name, prepare) {
  const held = JSON.parse(row.held_json);
  const note = (msg) => {
    db.prepare('UPDATE conflicts SET detail = ? WHERE id = ?').run(msg, row.id);
    return false;
  };
  db.exec(`SAVEPOINT ${name}`);
  const back = (msg, related = []) => {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    if (related.length) addRelatedFacts(db, row.id, related);
    return note(msg);
  };
  const why = prepare(held, back);
  if (why !== null) return why;
  // 重套時又被擱置的理由要讀得到：hold 只在種類不同時改寫說明，先把種類換成暫時值（退回或成功後都還原）
  db.prepare("UPDATE conflicts SET kind = '_retry' WHERE id = ?").run(row.id);
  let r;
  try {
    r = decideHandlers[held.type](db, held, { retry: true });
  } catch (e) {
    return back(`重查時發現資料有誤（${e.message}），這次選擇不生效（維持待決）`);
  }
  if (r === 'held') {
    const c = db.prepare('SELECT kind, detail FROM conflicts WHERE id = ?').get(row.id);
    return back(`重查沒過（${c?.kind}）：${c?.detail ?? ''}；這次選擇不生效（維持待決）`);
  }
  db.prepare('UPDATE conflicts SET kind = ? WHERE id = ?').run(row.kind, row.id);
  db.exec(`RELEASE ${name}`);
  return true;
}

// decide_on_corrected：take_second 是作者選定案、不要對它的更正。決議當下重新認出對象生效的更正（不憑 against，更早的操作可能晚到），
//   逐筆撤下：更正的新事實被引用（factDependents，除了那筆更正事件本身都算）就維持待決、依賴寫回相關事實；否則事件 ignored、
//   新事實 held（held_by 是這筆衝突）、清掉它寫的 corrected_by、重算新事實沿用的終止。之後重套這筆定案（所有檢查照常）。
RESOLVERS.decide_on_corrected = (db, row, choice) => {
  if (choice !== 'take_second') return false;
  return retryHeld(db, row, 'doc_resolve', (held, back) => {
    for (const e of activeCorrections(db, held.data?.factId)) {
      if (e.by_fact != null) {
        const deps = factDependents(db, e.by_fact, e.id);
        if (deps.length) {
          return back(`改採後到者要撤下對事實 ${e.fact_id} 的更正（事件 ${e.id}），但它的新事實 ${e.by_fact} 已經被 `
            + `${deps.map((x) => `${x.kind === 'fact' ? '事實' : '事件'} ${x.id}`).join('、')} 引用；撤下會讓這些引用失去依據，這次選擇不生效（維持待決）。`
            + '可以保留先到者，或先處理那些引用', [e.by_fact, ...deps.filter((x) => x.kind === 'fact').map((x) => x.id)]);
        }
        db.prepare("UPDATE facts SET status = 'held', held_by = ? WHERE id = ?").run(row.id, e.by_fact);
      }
      db.prepare("UPDATE fact_events SET status = 'ignored' WHERE id = ?").run(e.id);
      db.prepare('UPDATE facts SET corrected_by = NULL WHERE id = ? AND corrected_by = ?').run(e.fact_id, e.id);
      if (e.by_fact != null) refreshCache(db, e.by_fact);
    }
    return null;
  });
};

// decide_reject：take_second 是依後到者。先套用一次重開的效果，再重套被擱置的那筆（所有檢查照常）。
RESOLVERS.decide_reject = (db, row, choice) => {
  if (choice !== 'take_second') return false;
  return retryHeld(db, row, 'dr_resolve', (held) => {
    const f = db.prepare('SELECT id FROM facts WHERE id = ?').get(nul(held.data?.factId));
    if (f) reopenEffect(db, f.id);
    return null;
  });
};

// ---- commit 來源的寫入前檢查（Store 用）----
// 作者定的標記：「作者定」「作者選定」「作者拍板」「作者確認」「作者更正」，中間可以夾日期（「作者 2026-01-02 定」）。
// 還沒定的不算（待作者定、等作者確認、不是作者定），「作者定義」「作者定期」這類別的詞也不算。
const DATE = String.raw`(?:(?:\d{4}[-/.年])?\d{1,2}[-/.月]\d{1,2}日?)`;
export const AUTHOR_MARK = new RegExp(String.raw`(?<!待|未經|等|請|需|須|由|非|不是|沒有)作者(?:本人)?\s*${DATE}?\s*(?:已)?(?:定(?!義|期|位|時|價|前)|(?:選定|拍板|確認|更正)(?!前))`, 'u');

// 第 i 行（從 0 起算）所在的那一段，回 [起, 迄]。以空行、標題為界；表格一列自成一段，清單一項（含它的續行，不含下層的項目）自成一段：
// 整張表、整串清單常常沒有空行，一起算的話，別列的標記會讓沒標的那一列也過關。
const ROW = /^\s*\|/u;
const ITEM = /^\s*(?:[-*+]|\d+[.)、])\s+/u;
const HEAD = /^#{1,6}\s/u;
export function blockAt(lines, i) {
  const wall = (l) => l === undefined || l.trim() === '' || ROW.test(l) || HEAD.test(l);
  if (wall(lines[i])) return [i, i];
  let a = i;
  let b = i;
  while (!ITEM.test(lines[a]) && !wall(lines[a - 1])) a--;
  while (!wall(lines[b + 1]) && !ITEM.test(lines[b + 1])) b++;
  return [a, b];
}

// 要有 repoDir；提交存在；事實有出處位置；那個提交裡出處檔案的內容用 locate 找得到引用文字（match 或 moved，同一個檔），
// 而且引用文字所在的那一段（blockAt）標了作者定（AUTHOR_MARK）。任一項不成立就丟錯並說明是哪一項。
export function verifyCommit({ repoDir, ref, sourceRefJson }) {
  if (typeof repoDir !== 'string' || repoDir === '') throw new Error('確認來源是 commit 時要給 repoDir（設定文件所在的 git repo）');
  if (typeof ref !== 'string' || !/^[0-9a-f]{4,64}$/i.test(ref)) throw new Error(`commit 來源的 ref 要是提交雜湊：${JSON.stringify(ref)}`);
  try {
    execFileSync('git', ['-C', repoDir, 'cat-file', '-e', `${ref}^{commit}`], { stdio: 'ignore' });
  } catch {
    throw new Error(`找不到提交 ${ref}（${repoDir}）`);
  }
  if (sourceRefJson == null) throw new Error('commit 來源要核對出處：這條事實沒有出處位置（sourceRef）');
  const sref = JSON.parse(sourceRefJson);
  let text;
  try {
    text = execFileSync('git', ['-C', repoDir, 'show', `${ref}:${sref.path}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    throw new Error(`提交 ${ref} 裡沒有出處的檔案 ${sref.path}`);
  }
  const at = locate(sref, (p) => (p === sref.path ? text : null), () => [sref.path]);
  if ((at.state !== 'match' && at.state !== 'moved') || at.path !== sref.path || at.line == null) {
    throw new Error(`提交 ${ref} 的 ${sref.path} 裡找不到引用的文字（${at.state}）`);
  }
  const lines = text.split(/\r\n|\n|\r/u);
  const [a, b] = blockAt(lines, at.line - 1);
  if (!AUTHOR_MARK.test(lines.slice(a, b + 1).join('\n'))) {
    throw new Error(`提交 ${ref} 的 ${sref.path} 第 ${a + 1} 到 ${b + 1} 行（引用文字所在的那一段）沒有標「作者定」`);
  }
}
