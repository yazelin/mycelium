// 出處位置（Task 9，設計 5.6）：事實引用的原文在哪個檔、哪一行，帶引用文字的雜湊與前後文指紋。
// 文件改了之後用 locate 判斷四種類別：match（原處還在）、moved（搬到別行或別的檔）、rewritten（原處被改寫）、missing（找不到）。
//
// 釘死的值（計畫 Task 9）：
// - 正規化：text.normalize('NFKC') 之後去掉所有空白（\s）。
// - quote_len：正規化後的碼位數；quote_hash = 'sha256:' + sha256(正規化後的引用文字) 的十六進位。
// - 前後文：正規化後檔案內容裡引用文字前 16 個碼位與後 16 個碼位（靠近檔頭檔尾就有多少取多少）；
//   context_hash = 'sha256:' + sha256(前段) 的前 32 個十六進位字元 + sha256(後段) 的前 32 個。
// - locator 以 L 加行號開頭（例 L42）時可以驗位置，其他寫法當自由文字。
//
// normalizeQuote、hashQuote、makeSourceRef、checkSourceRef、locate 是純函式（不讀檔案系統）；
// checkSources 讀 root 底下的 .md 檔（給命令列與 MCP 用，不在重播路徑上）。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CONTEXT = 16;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const KEYS = new Set(['path', 'locator', 'quote_len', 'quote_hash', 'context_hash', 'commit']);
const sha = (s) => createHash('sha256').update(s).digest('hex');

export function normalizeQuote(text) {
  return String(text).normalize('NFKC').replace(/\s/gu, '');
}

export function hashQuote(text) {
  return `sha256:${sha(normalizeQuote(text))}`;
}

// 檔案內容逐行正規化，攤成碼位陣列，各帶原本的行號（從 1 起）。
function flatten(fileText) {
  const cps = [];
  const lines = [];
  String(fileText).split(/\r\n|\n|\r/u).forEach((line, i) => {
    for (const c of normalizeQuote(line)) { cps.push(c); lines.push(i + 1); }
  });
  return { cps, lines };
}

const join = (cps, a, b) => cps.slice(Math.max(0, a), Math.max(0, b)).join('');
const before = (cps, at) => join(cps, at - CONTEXT, at);
const after = (cps, end) => join(cps, end, end + CONTEXT);
const half = (s) => sha(s).slice(0, 32);
const contextOf = (cps, at, len) => `sha256:${half(before(cps, at))}${half(after(cps, at + len))}`;
const lineOfLocator = (locator) => {
  const m = /^L(\d+)/u.exec(String(locator ?? ''));
  return m ? Number(m[1]) : null;
};

// 正規化後的檔案內容裡，長度 len、雜湊等於 hash 的每一處開頭位置
// only(i)：只試這些位置（省掉的位置不算雜湊）
function occurrences(cps, len, hash, only = null) {
  const out = [];
  for (let i = 0; i + len <= cps.length; i++) {
    if (only && !only(i)) continue;
    if (`sha256:${sha(join(cps, i, i + len))}` === hash) out.push(i);
  }
  return out;
}

// 第二輪 M1：建立 sourceRef 時去掉路徑裡的 . 片段（./a.md、設定/./a.md），存下來的 path 跟 check_sources 列出的檔名寫法一致。
// 直接給的 sourceRef（Store、重播）含 . 片段一律拒絕，不在比對時才正規化：同一個檔只有一種寫法。
const cleanPath = (p) => (typeof p === 'string' ? p.split('/').filter((seg) => seg !== '.').join('/') : p);

export function makeSourceRef({ path: p, locator, fileText, quote, commit }) {
  const q = normalizeQuote(quote ?? '');
  if (q === '') throw new Error('引用的文字是空的（正規化後沒有任何字）');
  const { cps, lines } = flatten(fileText ?? '');
  const len = [...q].length;
  const hash = `sha256:${sha(q)}`;
  const chars = [...q];
  // 手上有引用的原文，先比字，字都對才算雜湊
  const hits = occurrences(cps, len, hash, (i) => chars.every((c, k) => cps[i + k] === c));
  if (!hits.length) throw new Error(`引用的文字不在 ${p} 裡`);
  // 同一段文字出現好幾次：前後文取行號那一處（沒有就取第一處）
  const want = lineOfLocator(locator);
  const at = hits.find((i) => lines[i] === want) ?? hits[0];
  const ref = { path: cleanPath(p), locator, quote_len: len, quote_hash: hash, context_hash: contextOf(cps, at, len) };
  if (commit != null) ref.commit = commit;
  checkSourceRef(ref);
  return ref;
}

// 形狀不對丟錯。path 要是相對路徑、用 / 分隔、不能往上走（check_sources 只在 root 底下找）。
export function checkSourceRef(ref) {
  const bad = (why) => { throw new Error(`sourceRef ${why}：${JSON.stringify(ref)}`); };
  if (ref == null || typeof ref !== 'object' || Array.isArray(ref)) bad('要是物件');
  for (const k of Object.keys(ref)) if (!KEYS.has(k)) bad(`有不認得的欄位 ${k}`);
  if (typeof ref.path !== 'string' || ref.path === '') bad('的 path 要是非空字串');
  if (ref.path.includes('\\') || ref.path.startsWith('/') || /^[A-Za-z]:/u.test(ref.path) || ref.path.split('/').some((s) => s === '..' || s === '')) {
    bad('的 path 要是 / 分隔的相對路徑，不能往上一層');
  }
  if (ref.path.split('/').some((seg) => seg === '.')) bad('的 path 不能有 . 片段（makeSourceRef 會自動去掉）');
  if (typeof ref.locator !== 'string') bad('的 locator 要是字串');
  if (!Number.isInteger(ref.quote_len) || ref.quote_len < 1) bad('的 quote_len 要是正整數');
  if (typeof ref.quote_hash !== 'string' || !HASH_RE.test(ref.quote_hash)) bad('的 quote_hash 要是 sha256: 加 64 個小寫十六進位字元');
  if (typeof ref.context_hash !== 'string' || !HASH_RE.test(ref.context_hash)) bad('的 context_hash 要是 sha256: 加 64 個小寫十六進位字元');
  if (ref.commit !== undefined && typeof ref.commit !== 'string') bad('的 commit 要是字串');
}

// 判定順序照計畫 Task 9：原檔裡的同一段 → 別的檔裡的同一段 → 前後段指紋（相距不超過 quote_len 的四倍）→ 找不到。
export function locate(ref, readFile, listFiles) {
  const len = ref.quote_len;
  const want = lineOfLocator(ref.locator);
  const [preHalf, postHalf] = [ref.context_hash.slice(7, 39), ref.context_hash.slice(39)];
  const load = (f) => {
    const text = readFile(f);
    return text == null ? null : flatten(text);
  };
  const own = load(ref.path);
  // 1. 原檔
  if (own) {
    // 多半還在原本那一行：先只看那一行，在就不用掃整份檔案
    if (want != null && occurrences(own.cps, len, ref.quote_hash, (i) => own.lines[i] === want).length) return { state: 'match', path: ref.path, line: want };
    const hits = occurrences(own.cps, len, ref.quote_hash);
    if (hits.length) {
      if (want != null) {
        const here = hits.find((i) => own.lines[i] === want);
        return here != null ? { state: 'match', path: ref.path, line: want } : { state: 'moved', path: ref.path, line: own.lines[hits[0]] };
      }
      const same = hits.find((i) => half(before(own.cps, i)) === preHalf && half(after(own.cps, i + len)) === postHalf);
      return same != null ? { state: 'match', path: ref.path, line: own.lines[same] } : { state: 'moved', path: ref.path, line: own.lines[hits[0]] };
    }
  }
  // 2. 別的檔（原檔找不到才列：文件資料夾可能很大、在網路磁碟上）
  const others = [...new Set(listFiles())].sort().filter((f) => f !== ref.path);
  const loaded = new Map(own ? [[ref.path, own]] : []);
  for (const f of others) {
    const t = load(f);
    if (!t) continue;
    loaded.set(f, t);
    const hits = occurrences(t.cps, len, ref.quote_hash);
    if (hits.length) return { state: 'moved', path: f, line: t.lines[hits[0]] };
  }
  // 3. 前後段指紋：前段結束在 p、後段從 s 開始，p <= s <= p + 4 * quote_len（原檔優先）
  for (const f of [ref.path, ...others]) {
    const t = loaded.get(f);
    if (!t) continue;
    const n = t.cps.length;
    const ends = [];
    for (let p = 0; p <= n; p++) if (half(before(t.cps, p)) === preHalf) ends.push(p);
    if (!ends.length) continue;
    const starts = [];
    for (let s = 0; s <= n; s++) if (half(after(t.cps, s)) === postHalf) starts.push(s);
    for (const p of ends) {
      if (starts.some((s) => s >= p && s - p <= 4 * len)) {
        const line = p < n ? t.lines[p] : (t.lines[n - 1] ?? 1);
        return { state: 'rewritten', path: f, line };
      }
    }
  }
  // 4.
  return { state: 'missing' };
}

// root 底下的 .md 檔（略過 .git 與 node_modules），路徑用 / 分隔、相對於 root。
function mdFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile() && e.name.endsWith('.md')) out.push(r);
    }
  };
  walk(root, '');
  return out.sort();
}

// 讀資料一律走 Store 的受保護入口（sourceFacts、authorSourceFacts：庫比程式新、遇過看不懂的操作都會丟錯；第二輪 I3），
// 命令列與 MCP 共用。
// 這個空間每條生效、帶出處位置、看得到的事實，回 [{ factId, state, path?, line? }]（依事實 id 排序）。
// missing 的 path 是原本記的檔案（沒有行號），方便找。audiences 必填，可見範圍規則同 listRepairs（第二輪 C1、I1）。
export function checkSources(store, space, { root, audiences } = {}) {
  checkRoot(root);
  return runChecks(store.sourceFacts(space, { audiences }), root);
}

// 作者本機的全量檢查（命令列 check-sources 用）：不分可見範圍，列出每條生效、帶出處的事實。不接 MCP。
export function checkSourcesAsAuthor(store, space, { root } = {}) {
  checkRoot(root);
  return runChecks(store.authorSourceFacts(space), root);
}

function checkRoot(root) {
  if (typeof root !== 'string' || root === '' || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`找不到文件資料夾（root）：${root}`);
}

// 這個檔會不會被 mdFiles 列出來（規則相同：.md 檔、不在 .git 與 node_modules 裡、路上沒有符號連結），不必走整個資料夾。
function isDocFile(root, rel) {
  const segs = rel.split('/');
  if (!rel.endsWith('.md') || segs.some((s) => s === '.git' || s === 'node_modules')) return false;
  let at = root;
  return segs.every((s, i) => {
    at = path.join(at, s);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    return !!st && (i === segs.length - 1 ? st.isFile() : st.isDirectory());
  });
}

function runChecks(facts, root) {
  let files = null;
  const listFiles = () => (files ??= mdFiles(root));
  const cache = new Map();
  const readFile = (p) => {
    // 只讀 root 底下算文件的檔
    if (!cache.has(p)) cache.set(p, isDocFile(root, p) ? fs.readFileSync(path.join(root, ...p.split('/')), 'utf8') : null);
    return cache.get(p);
  };
  return facts.map(({ id, sourceRef: ref }) => {
    const at = locate(ref, readFile, listFiles);
    return { factId: id, ...at, ...(at.state === 'missing' ? { path: ref.path } : {}) };
  });
}
