// 混用程式版本（第五輪 I2）：新版寫出、帶新引用欄位（before、afterUnit、afterUnitGen）的操作，舊程式讀到要停下，不能忽略欄位照套。
// 舊程式取自 git 歷史裡的 f045fce（第三輪結束、OP_VERSION 2、還不認得這些欄位）：用 git show 把 core/ 整份寫進暫存資料夾再載入。
// 拿不到那個提交（淺層複製、沒有 git）就略過，不算通過。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { OP_VERSION } from '../../core/apply.mjs';
import { mkOp, baseOps } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { oldCore as loadOld } from './helpers/old-core.mjs';
import { everyone } from './helpers/everyone.mjs';
import { REF } from './helpers/ref.mjs';

const OLD = 'f045fce';
const oldCore = () => loadOld(OLD);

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

test('新版支援到版本 5（說詞與信念）；舊程式（f045fce）只到版本 2', async (t) => {
  const old = await oldCore();
  if (!old) return t.skip(`拿不到 ${OLD}`);
  assert.equal(OP_VERSION, 6);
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
  assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }).map((c) => [c.conflictId, c.kind]).sort(), [[xB.id, 'time_point_clash'], [q3.id, 'time_point_ref_held']]);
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
  assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }).map((c) => [c.conflictId, c.kind]).sort(), [[uB.id, 'unit_clash'], [v.id, 'unit_ref_held']].sort());
  s.close();
  assert.throws(() => old.openStore(cfgWith(ops)), (e) => e instanceof old.UnsupportedOpError && e.opId === v.id);
});

// ---- 7b：supersede 是新的操作種類（v: 2）。7a 結束時的程式（8065cb8）不認得，遇到要停下，不能略過照套 ----
// Task 8 起小說空間的 remember 是版本 4（8065cb8 會先停在那筆），這裡用社交空間：remember 維持版本 1，supersede 是版本 2
test('7b：新版 Store 寫出的 supersede；7a 的程式（8065cb8）開啟時停在那筆，不寫資料庫', async (t) => {
  const old = await loadOld('8065cb8');
  if (!old) return t.skip('拿不到 8065cb8');
  const cfg = mkdirs();
  const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範', kind: 'social', timeAxis: 'date' });
  const e = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const f = s.remember('s1', { subjectId: e, predicate: '住在', objectText: '城裡', validFrom: '2026-01-01', audience: 'public', author: '測' }).factId;
  s.supersede('s1', f, { at: '2026-02-01', objectText: '山上', audience: 'public', author: '測' });
  assert.equal('v' in s.oplog.readAll().find((o) => o.type === 'remember'), false);
  const ops = s.oplog.readAll();
  s.close();
  const sup = ops.find((o) => o.type === 'supersede');
  assert.equal(sup.v, 2);
  const c = cfgWith(ops);
  assert.throws(() => old.openStore(c), (err) => err instanceof old.UnsupportedOpError && err.opId === sup.id);
  // 不寫資料庫：就算檔案被建立，也沒有任何事實寫進去
  if (fs.existsSync(c.dbPath)) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(c.dbPath);
    const has = db.prepare("SELECT name FROM sqlite_master WHERE name = 'facts'").get();
    if (has) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, 0);
    db.close();
  }
});

// ---- Task 8：版本 4。7b 結束時的程式（a69eff0，OP_VERSION 3）與 7a 的程式（8065cb8）遇到版本 4 的 remember、supersede 與 correct 都要停下 ----
test('Task 8：新版 Store 寫出的版本 4 remember、supersede、correct；a69eff0、8065cb8 開啟時停在第一筆版本 4，不套用', async (t) => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: ['甲', '乙', '丙'] });
  const e = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const w = s.createUnit('s1', { kind: 'work', title: '作品' });
  const f = s.remember('s1', { subjectId: e, predicate: '住在', objectText: '城裡', validFrom: '甲', audience: 'public', author: '測', canon: 'source', sourceRef: REF, work: w }).factId;
  s.supersede('s1', f, { at: '乙', objectText: '山上', audience: 'public', author: '測' });
  const g = s.remember('s1', { subjectId: e, predicate: '有', objectText: '刀', validFrom: '甲', audience: 'public', author: '測' }).factId;
  s.correct('s1', g, { fact: { objectText: '劍' }, reason: '寫錯', audience: 'public' });
  const ops = s.oplog.readAll();
  s.close();
  const v4 = ops.filter((o) => o.v === 4).sort((a, b) => (a.hlc < b.hlc ? -1 : 1));
  assert.deepEqual(v4.map((o) => o.type), ['remember', 'supersede', 'remember', 'correct']);
  for (const rev of ['a69eff0', '8065cb8']) {
    const old = await loadOld(rev);
    if (!old) { t.diagnostic(`拿不到 ${rev}`); continue; }
    assert.ok(old.OP_VERSION < 4, rev);
    assert.throws(() => old.openStore(cfgWith(ops)), (err) => err instanceof old.UnsupportedOpError && err.opId === v4[0].id && err.opV === 4, rev);
    // 只有 correct 這一筆（強制寫成版本 3）也停：舊程式不認得這種操作
    const onlyCorrect = ops.filter((o) => o.v !== 4 || o.type === 'correct').map((o) => (o.type === 'correct' ? { ...o, v: 3 } : o));
    assert.throws(() => old.openStore(cfgWith(onlyCorrect)), (err) => err instanceof old.UnsupportedOpError && err.opType === 'correct', rev);
  }
});

test('Task 8 對照：同一筆帶 canon、work 的 remember 寫成版本 3，a69eff0 會照套並把等級與作品範圍丟掉（這就是要寫版本 4 的原因）', async (t) => {
  const old = await loadOld('a69eff0');
  if (!old) return t.skip('拿不到 a69eff0');
  const w = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 8, { v: 2 });
  const r = mkOp('remember', { factId: 'f1', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', canon: 'source', sourceRef: REF, work: 'w', workGen: w.id }, 20, { v: 4 });
  // 新版：等級與作品範圍都在
  const s = openStore(cfgWith([...baseOps(), w, r]));
  assert.deepEqual({ ...s.db.prepare("SELECT canon, work FROM facts WHERE id = 'f1'").get() }, { canon: 'source', work: 'w' });
  s.close();
  // 舊程式：版本 4 停下；改寫成版本 3 就照套，事實沒有等級與作品範圍（舊表根本沒有這些欄位）
  assert.throws(() => old.openStore(cfgWith([...baseOps(), w, r])), (e) => e instanceof old.UnsupportedOpError && e.opId === r.id);
  const o = old.openStore(cfgWith([...baseOps(), w, { ...r, v: 3 }]));
  const row = o.db.prepare("SELECT * FROM facts WHERE id = 'f1'").get();
  assert.equal(row.object_text, '城裡');
  assert.equal('canon' in row || 'work' in row, false);
  o.close();
});

// ---- 版本 5：說詞與信念。只懂到版本 4 的程式會把未證實的說法當成真事實，所以要停下 ----
test('版本 5：d9fa151（支援到版本 4）遇到說法就停下，包在批次裡也一樣；沒用到說法與信念的紀錄照常開啟', async (t) => {
  const old = await loadOld('d9fa151');
  if (!old) return t.skip('拿不到 d9fa151');
  assert.equal(old.OP_VERSION, 4);
  const plain = mkOp('remember', { factId: 'f1', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', canon: 'proposed' }, 20, { v: 4 });
  const claim = mkOp('remember', { factId: 'f2', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, audience: 'public', canon: 'proposed', stance: 'claim' }, 21, { v: 5 });
  old.openStore(cfgWith([...baseOps(), plain])).close();
  assert.throws(() => old.openStore(cfgWith([...baseOps(), plain, claim])), (e) => e instanceof old.UnsupportedOpError && e.opV === 5);
  const batch = mkOp('batch', { label: '', ops: [{ type: 'remember', v: 5, data: claim.data }] }, 22, { v: 5 });
  assert.throws(() => old.openStore(cfgWith([...baseOps(), batch])), (e) => e instanceof old.UnsupportedOpError);
  const s = openStore(cfgWith([...baseOps(), plain, claim]));
  assert.equal(s.db.prepare("SELECT stance FROM facts WHERE id = 'f2'").get().stance, 'claim');
  s.close();
});

// ---- 版本 6：路線。只懂到版本 5 的程式會把支線的事當成主線的，所以要停下 ----
test('版本 6：67b7d4b（支援到版本 5）遇到路線就停下，包在批次裡也一樣；沒用到路線的紀錄照常開啟', async (t) => {
  const old = await loadOld('67b7d4b');
  if (!old) return t.skip('拿不到 67b7d4b');
  assert.equal(old.OP_VERSION, 5);
  const plain = mkOp('remember', { factId: 'f1', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public', canon: 'proposed' }, 20, { v: 4 });
  const { opVersion } = await import('../../core/registry.mjs');
  const route = { routeId: 'r1', name: '乙線', forkAt: 't1' };
  assert.equal(opVersion('create_route', route), 6);
  assert.equal(opVersion('remember', { route: 'r1' }), 6);
  assert.equal(opVersion('remember', { predicate: '住在', canon: 'proposed' }), 4);
  const data = { label: '', ops: [{ type: 'create_route', v: 6, data: route }] };
  assert.equal(opVersion('batch', data), 6);
  old.openStore(cfgWith([...baseOps(), plain])).close();
  for (const op of [mkOp('create_route', route, 21, { v: 6 }), mkOp('batch', data, 22, { v: 6 })]) {
    assert.throws(() => old.openStore(cfgWith([...baseOps(), plain, op])), (e) => e instanceof old.UnsupportedOpError && e.opV === 6);
  }
});
