// 從 git 歷史取出某個提交的 core/ 整份，寫進暫存資料夾再載入（混用程式版本、舊庫升級的測試用）。
// 只有拿不到那個提交（淺層複製、沒有 git）才回 null，呼叫端略過（不算通過）。提交在、卻取不出 core/ 或載入失敗就丟錯，
// 不會變成略過（7a 第七輪）。old-core.test.mjs 另外斷言本 repo 拿得到用到的提交。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkTmp } from './tmp.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const cache = new Map();

const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

// 這個提交在不在本機的 git 裡
export function hasRev(rev) {
  try { git('cat-file', '-e', `${rev}^{commit}`); return true; } catch { return false; }
}

export async function oldCore(rev) {
  if (cache.has(rev)) return cache.get(rev);
  if (!hasRev(rev)) { cache.set(rev, null); return null; }
  const dir = path.join(mkTmp(`oldcore-${rev}-`), 'core');
  fs.mkdirSync(dir);
  const files = git('ls-tree', '--name-only', `${rev}:core`).split('\n').filter(Boolean);
  for (const f of files) fs.writeFileSync(path.join(dir, f), git('show', `${rev}:core/${f}`));
  const load = (f) => import(pathToFileURL(path.join(dir, f)).href);
  const out = { ...(await load('sqlite.mjs')), ...(await load('apply.mjs')), ...(await load('store.mjs')) };
  cache.set(rev, out);
  return out;
}
