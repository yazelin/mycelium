// 公開內容檢查：擋住示範資料以外的作品內容進 repo。
// 命令列：node scripts/check-public-content.mjs（在 repo 根目錄跑）
//   檔案清單取 git ls-files；有違規逐筆印出，狀態碼 1。
//   私人詞清單：環境變數 MYCELIUM_PRIVATE_TERMS 指向的檔案，一行一個詞，
//   空行與 # 開頭的行略過；沒設就跳過這條規則。清單放在 repo 外面。
//   白名單：scripts/content-allowlist.txt，一行一筆 <路徑>:<雜湊>，# 開頭是註解。
// 規則：
//   private-term：任何被追蹤的文字檔出現私人詞（不分大小寫）。
//   long-prose：core/、scripts/、tests/、bin/ 底下（tests/core/fixtures/ 除外），
//     同一行連續 80 個以上的中日韓文字與全形標點。
// 白名單的雜湊：該行去掉頭尾空白後的 sha256，取前 16 個十六進位字元。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROSE_MIN = 80;
export const EXCERPT_MAX = 20;
const PROSE_DIRS = ['core/', 'scripts/', 'tests/', 'bin/'];
const PROSE_EXEMPT = ['tests/core/fixtures/'];
// 文字用 Script_Extensions，才含日文長音符「ー」這類共用字元。
const CJK_LETTERS = '\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}';
// 全形標點：中日韓符號與標點，加上全形區塊裡英數以外的符號。
const CJK_PUNCT = '\\u3000-\\u303F\\uFF01-\\uFF0F\\uFF1A-\\uFF20\\uFF3B-\\uFF40\\uFF5B-\\uFF65\\uFFE0-\\uFFE6';
const CJK = CJK_LETTERS + CJK_PUNCT;
const PROSE_RE = new RegExp(`[${CJK}]{${PROSE_MIN},}`, 'u');

export function lineKey(file, line) {
  const h = createHash('sha256').update(line.trim()).digest('hex').slice(0, 16);
  return `${file}:${h}`;
}

const cut = (s) => [...s].slice(0, EXCERPT_MAX).join('');

function proseApplies(file) {
  return PROSE_DIRS.some((d) => file.startsWith(d)) && !PROSE_EXEMPT.some((d) => file.startsWith(d));
}

export function scanFiles(files, { privateTerms = [], allow = new Set() } = {}) {
  const terms = privateTerms.map((t) => t.trim()).filter(Boolean).map((t) => [t, t.toLowerCase()]);
  const out = [];
  for (const { path: file, text } of files) {
    const prose = proseApplies(file);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\r$/, '');
      const hits = [];
      if (terms.length) {
        const low = line.toLowerCase();
        for (const [t, tl] of terms) {
          if (low.includes(tl)) hits.push({ rule: 'private-term', excerpt: cut(t) });
        }
      }
      if (prose) {
        const m = PROSE_RE.exec(line);
        if (m) hits.push({ rule: 'long-prose', excerpt: cut(m[0]) });
      }
      if (!hits.length || allow.has(lineKey(file, line))) continue;
      for (const h of hits) out.push({ path: file, line: i + 1, ...h });
    }
  }
  return out;
}

function readList(file) {
  return fs.readFileSync(file, 'utf8').split('\n').map((s) => s.replace(/\r$/, '').trim())
    .filter((s) => s && !s.startsWith('#'));
}

function main() {
  const root = process.cwd();
  let privateTerms = [];
  const termsFile = process.env.MYCELIUM_PRIVATE_TERMS;
  if (termsFile) {
    try {
      privateTerms = readList(termsFile);
    } catch (e) {
      console.error(`讀不到 MYCELIUM_PRIVATE_TERMS 指定的檔案：${e.message}`);
      process.exit(2);
    }
  } else {
    console.error('沒設 MYCELIUM_PRIVATE_TERMS，跳過私人詞檢查。');
  }
  const allowFile = path.join(root, 'scripts', 'content-allowlist.txt');
  const allow = new Set(fs.existsSync(allowFile) ? readList(allowFile) : []);
  const names = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\0').filter(Boolean);
  const files = [];
  for (const name of names) {
    let buf;
    try { buf = fs.readFileSync(path.join(root, name)); } catch { continue; }
    if (buf.includes(0)) continue;
    files.push({ path: name, text: buf.toString('utf8') });
  }
  const found = scanFiles(files, { privateTerms, allow });
  for (const f of found) console.log(`${f.path}:${f.line}  ${f.rule}  ${f.excerpt}`);
  if (found.length) {
    console.error(`公開內容檢查：${found.length} 筆違規。確定是程式需要的內容，才把 <路徑>:<雜湊> 加進 scripts/content-allowlist.txt。`);
    for (const f of found) {
      const line = fs.readFileSync(path.join(root, f.path), 'utf8').split('\n')[f.line - 1].replace(/\r$/, '');
      console.error(`  ${lineKey(f.path, line)}`);
    }
    process.exit(1);
  }
  console.error(`公開內容檢查：${files.length} 個檔案，沒有違規。`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
