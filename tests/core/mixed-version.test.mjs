// 混用程式版本（第五輪 I2）：新版寫出、帶新引用欄位（before、afterUnit、afterUnitGen）的操作，舊程式讀到要停下，不能忽略欄位照套。
// 舊程式取自 git 歷史裡的 f045fce（第三輪結束、OP_VERSION 2、還不認得這些欄位）：用 git show 把 core/ 整份寫進暫存資料夾再載入。
// 拿不到那個提交（淺層複製、沒有 git）就略過，不算通過。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore } from '../../core/store.mjs';
import { OP_VERSION } from '../../core/apply.mjs';
import { mkOp, baseOps } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const OLD = 'f045fce';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 把 OLD 的 core/ 寫進暫存資料夾，回傳它的 store.mjs、apply.mjs；拿不到就回 null
let oldCache;
async function oldCore() {
  if (oldCache !== undefined) return oldCache;
  try {
    const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const dir = path.join(mkTmp('oldcore-'), 'core');
    fs.mkdirSync(dir);
    for (const f of git('ls-tree', '--name-only', `${OLD}:core`).split('\n').filter(Boolean)) {
      fs.writeFileSync(path.join(dir, f), git('show', `${OLD}:core/${f}`));
    }
    const store = await import(pathToFileURL(path.join(dir, 'store.mjs')).href);
    const apply = await import(pathToFileURL(path.join(dir, 'apply.mjs')).href);
    oldCache = { ...store, ...apply };
  } catch {
    oldCache = null;
  }
  return oldCache;
}

const mkdirs = () => {
  const root = mkTmp('mixed-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
function cfgWith(ops) {
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return cfg;
}

test('新版支援版本 3；舊程式（f045fce）只到版本 2', async (t) => {
  const old = await oldCore();
  if (!old) return t.skip(`拿不到 ${OLD}`);
  assert.equal(OP_VERSION, 3);
  assert.equal(old.OP_VERSION, 2);
});

test('新版 Store 寫出帶 before、afterUnit 的操作是版本 3；舊程式開啟時停在那筆，不套用', async (t) => {
  const old = await oldCore();
  if (!old) return t.skip(`拿不到 ${OLD}`);
  const cfg = mkdirs();
  const s = openStore(cfg);
  const sp = 's1';
  s.createSpace({ id: sp, name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['甲', '乙'] });
  s.insertTimePoint(sp, { id: '甲乙之間', before: '乙' });
  const w = s.createUnit(sp, { kind: 'work', title: '作品' });
  const c1 = s.createUnit(sp, { kind: '章', title: '一', parent: w });
  s.createUnit(sp, { kind: '章', title: '零', parent: w, after: null });
  s.createUnit(sp, { kind: '章', title: '二', parent: w, after: c1 });
  const ops = s.oplog.readAll();
  s.close();
  const v3 = ops.filter((o) => o.v === 3);
  assert.deepEqual(v3.map((o) => o.type).sort(), ['create_unit', 'insert_time_point']);
  assert.ok(ops.filter((o) => o.v !== 3).every((o) => o.data.before === undefined && o.data.afterUnit === undefined));
  // 舊程式：開啟就停下，停在第一筆版本 3 的操作
  const first = ops.filter((o) => o.v === 3).sort((a, b) => (a.hlc < b.hlc ? -1 : 1))[0];
  assert.throws(() => old.openStore(cfgWith(ops)), (e) => e instanceof old.UnsupportedOpError && e.opId === first.id && e.opV === 3);
});

test('codex 重現：before 指向被擱置的插入。新版擱置 q；舊程式遇到版本 3 停下（對照：寫成版本 2 時舊程式會照 after 建立 q）', async (t) => {
  const old = await oldCore();
  if (!old) return t.skip(`拿不到 ${OLD}`);
  const ins = (id, after, k, dev, extra = {}, v = 2) => mkOp('insert_time_point', { id, label: id, after, ...extra }, k, { dev, v });
  const xA = ins('x', 't0', 20, 'A');
  const xB = ins('x', 't5', 22, 'B');
  const q3 = ins('q', 't5', 23, 'B', { before: 'x' }, 3);
  // 新版：q 連鎖擱置
  const s = openStore(cfgWith([...baseOps(), xA, xB, q3]));
  assert.deepEqual(s.listConflicts('s1').map((c) => [c.conflictId, c.kind]).sort(), [[xB.id, 'time_point_clash'], [q3.id, 'time_point_ref_held']]);
  assert.equal(s.listTimePoints('s1').some((p) => p.id === 'q'), false);
  s.close();
  // 舊程式：停下
  assert.throws(() => old.openStore(cfgWith([...baseOps(), xA, xB, q3])), (e) => e instanceof old.UnsupportedOpError && e.opId === q3.id);
  // 對照：同一筆寫成版本 2，舊程式忽略 before、照 after 建立 q（這就是要寫版本 3 的原因）
  const o = old.openStore(cfgWith([...baseOps(), xA, xB, { ...q3, v: 2 }]));
  assert.equal(o.listTimePoints('s1').some((p) => p.id === 'q'), true);
  o.close();
});

test('codex 重現：afterUnit 指向被擱置的單位建立。新版擱置；舊程式遇到版本 3 停下', async (t) => {
  const old = await oldCore();
  if (!old) return t.skip(`拿不到 ${OLD}`);
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const uA = mkOp('create_unit', { unitId: 'u', parent: 'w', parentGen: w.id, kind: '章', title: '甲', ord: 'm' }, 20, { dev: 'A', v: 2 });
  const uB = mkOp('create_unit', { unitId: 'u', parent: 'w', parentGen: w.id, kind: '章', title: '乙', ord: 'n' }, 21, { dev: 'B', v: 2 });
  const v = mkOp('create_unit', { unitId: 'v', parent: 'w', parentGen: w.id, kind: '章', title: '丙', ord: 'h', afterUnit: 'u', afterUnitGen: uB.id }, 22, { dev: 'B', v: 3 });
  const ops = [...baseOps(), w, uA, uB, v];
  const s = openStore(cfgWith(ops));
  assert.deepEqual(s.listConflicts('s1').map((c) => [c.conflictId, c.kind]).sort(), [[uB.id, 'unit_clash'], [v.id, 'unit_ref_held']].sort());
  s.close();
  assert.throws(() => old.openStore(cfgWith(ops)), (e) => e instanceof old.UnsupportedOpError && e.opId === v.id);
});
