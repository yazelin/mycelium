// 測試用的暫存資料夾：建在 os.tmpdir() 底下，程序結束時全部刪掉（負控制一輪跑上百次全套，不清會塞滿硬碟）。
// 會開子程序讀同一個資料夾的測試，子程序都在測試裡等到結束（spawnSync 或 await），程序結束時已經沒有人在用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const made = [];
let hooked = false;

export function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  if (!hooked) {
    hooked = true;
    process.on('exit', () => {
      for (const d of made) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 刪不掉就算了，不影響測試結果 */ }
      }
    });
  }
  return dir;
}
