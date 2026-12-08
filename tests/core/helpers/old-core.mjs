// 從 git 歷史取出某個提交的 core/ 整份，寫進暫存資料夾再載入（混用程式版本、舊庫升級的測試用）。
// 拿不到那個提交（淺層複製、沒有 git）回 null，呼叫端要略過（不算通過）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkTmp } from './tmp.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const cache = new Map();

export async function oldCore(rev) {
  if (cache.has(rev)) return cache.get(rev);
  let out = null;
  try {
    const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const dir = path.join(mkTmp(`oldcore-${rev}-`), 'core');
    fs.mkdirSync(dir);
    for (const f of git('ls-tree', '--name-only', `${rev}:core`).split('\n').filter(Boolean)) {
      fs.writeFileSync(path.join(dir, f), git('show', `${rev}:core/${f}`));
    }
    const load = (f) => import(pathToFileURL(path.join(dir, f)).href);
    out = { ...(await load('sqlite.mjs')), ...(await load('apply.mjs')), ...(await load('store.mjs')) };
  } catch {
    out = null;
  }
  cache.set(rev, out);
  return out;
}
