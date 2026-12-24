// 引用種類（設計 5.10）：事實的主體可以是敘事單位，客體可以是實體、敘事單位、時間點、另一條事實或文字。
// 牽涉重播的行為一律用 assertThreeWay（換序到達、重開、整份重建三者相同）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../../core/sqlite.mjs';
import { opVersion, TIME_REF_OPS, V2_FIELDS, V4_FIELDS } from '../../core/registry.mjs';
import { openStore, rebuildAll, catchUp } from '../../core/store.mjs';
import { REF_KINDS } from '../../core/query.mjs';
import { pointRefs } from '../../core/timepoints.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival, dumpDb } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { everyone } from './helpers/everyone.mjs';

const mkdirs = () => {
  const root = mkTmp('refs-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
// openStore；空間 s1（小說、章節軸 t0–t10）、作品 w、章 c1（標題「第一章」）、實體甲。
// 實體的名稱用兩個字的「甲某」：recall 用名稱找人時，一個字的名稱不比對。
function story() {
  const cfg = mkdirs();
  const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const w = s.createUnit('s1', { kind: 'work', title: '示範作品' });
  const c1 = s.createUnit('s1', { parent: w, kind: '章', title: '第一章' });
  return { s, 甲, w, c1, cfg };
}
const lines = (s) => s.oplog.readAll().length;
const lastOp = (s) => s.oplog.readAll().sort((a, b) => (a.hlc < b.hlc ? -1 : 1)).at(-1);
const quiet = (t) => t.mock.method(console, 'warn', () => {});
const opId = (k, dev = 'A') => `op-${dev}-${String(k).padStart(4, '0')}`;
const seedNode = (i) => `op-A-0001:${i}`; // baseOps 清單裡 t<i> 的節點
const kinds = (d) => d.conflicts.map((c) => [c.id, c.kind, c.status]);
const fact = (d, id) => d.facts.find((f) => f.id === id);
const factIds = (d) => d.facts.map((f) => f.id).sort();

// 手寫操作的輔助。GEN 記每個單位 id 最近一次 cu() 的操作 id（建立身分）。
const GEN = {};
const cu = (unitId, parent, kind, ord, k, extra = {}, dev = 'A', space = 's1') => {
  const data = { unitId, parent, kind, title: unitId, ord, ...extra };
  if (parent != null && data.parentGen === undefined) data.parentGen = GEN[parent];
  const op = mkOp('create_unit', data, k, { dev, v: 2, space });
  GEN[unitId] = op.id;
  return op;
};
// 版本 2 的 remember。主體預設是實體 e1；extra 蓋掉或補上欄位。
// 起訖時間點預設帶基底清單裡的節點（寫的人看到的是還沒被動過的清單）；要測沒帶或帶別的節點就在 extra 明寫（null 表示不帶）。
const rf = (factId, k, extra = {}, dev = 'A', space = 's1') => {
  const data = { factId, subjectId: 'e1', predicate: '相關', audience: 'public', author: '測', ...extra };
  for (const [f, g] of [['validFrom', 'validFromGen'], ['validTo', 'validToGen']]) {
    if (data[g] === null) delete data[g];
    else if (data[g] === undefined && /^t\d+$/.test(data[f] ?? '')) data[g] = seedNode(Number(data[f].slice(1)));
  }
  return mkOp('remember', data, k, { dev, v: 2, space });
};
// 版本 1 的 remember（不帶 v）
const v1 = (factId, k, extra = {}, dev = 'A') => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '住在', audience: 'public', author: '測', ...extra }, k, { dev });
const pick = (id, choice, k) => mkOp('resolve_conflict', { conflictId: id, choice }, k, { v: 2 });
const rm = (id, fromNode, k, dev = 'A') => mkOp('remove_time_point', { id, fromNode }, k, { dev, v: 2 });
const mvp = (id, after, fromNode, k, dev = 'A') => mkOp('move_time_point', { id, after, fromNode }, k, { dev, v: 2 });
const ins = (id, after, k, dev = 'A') => mkOp('insert_time_point', { id, label: id, after }, k, { dev, v: 2 });
// 一部作品 w、兩章 c1 與 c2
const tree = () => [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c1', 'w', '章', 'g', 11), cu('c2', 'w', '章', 'n', 12)];

// ---- 計畫指定的測試 ----
test('主體是敘事單位、客體是事實（揭露）：能寫、getUnit 讀得到、文字用單位標題', () => {
  const { s, 甲, w, c1 } = story();
  const f = s.remember('s1', { subjectId: 甲, predicate: '持有', objectText: '鑰匙', validFrom: 't2', audience: 'public', author: 't' }).factId;
  const r = s.remember('s1', { subject: { kind: 'unit', id: c1 }, predicate: '揭露', object: { kind: 'fact', id: f }, audience: 'public', author: 't' });
  const u = s.getUnit('s1', c1, { audiences: ['public'] });
  assert.equal(u.facts.length, 1);
  assert.equal(u.facts[0].object_kind, 'fact');
  assert.deepEqual([u.facts[0].id, u.facts[0].subject_kind, u.facts[0].subject_id, u.facts[0].object_ref, u.facts[0].object_fact],
    [r.factId, 'unit', c1, f, f]);
  assert.deepEqual([u.unit.id, u.unit.title, u.unit.parent], [c1, '第一章', w]);
  // 寫出的操作：版本 4（Task 8 起小說空間帶 canon），帶單位與事實的建立身分
  const op = lastOp(s);
  assert.equal(op.v, 4);
  assert.deepEqual(op.data, { factId: r.factId, subjectId: c1, predicate: '揭露', audience: 'public', author: 't',
    subjectKind: 'unit', subjectGen: s.db.prepare('SELECT created_op FROM units WHERE id = ?').get(c1).created_op,
    object: { kind: 'fact', id: f }, objectGen: s.db.prepare('SELECT created_op FROM facts WHERE id = ?').get(f).created_op, canon: 'proposed' });
  // 以這條揭露為客體的事實，文字裡主體用單位的標題
  s.remember('s1', { subjectId: 甲, predicate: '聽說', object: { kind: 'fact', id: r.factId }, audience: 'public', author: 't' });
  const text = s.recall('s1', { names: ['甲某'], audiences: ['public'] }).text;
  assert.ok(text.includes('聽說：「第一章揭露「甲某持有鑰匙」」'), text);
  // 被揭露的事實看不到時，揭露那條整條不呈現
  const hidden = s.remember('s1', { subjectId: 甲, predicate: '藏著', objectText: '信', audience: 'person:甲', author: 't' }).factId;
  s.remember('s1', { subject: { kind: 'unit', id: c1 }, predicate: '揭露', object: { kind: 'fact', id: hidden }, audience: 'public', author: 't' });
  assert.equal(s.getUnit('s1', c1, { audiences: ['public'] }).facts.length, 1);
  assert.equal(s.getUnit('s1', c1, { audiences: ['public', 'person:甲'] }).facts.length, 2);
  s.close();
});

test('客體是時間點：呈現用 label；被引用的時間點不能移除', () => {
  const { s, 甲 } = story();
  s.updateTimePoint('s1', 't3', { label: '成年禮' });
  const n0 = pointRefs(s.db, 's1', 't3');
  s.remember('s1', { subjectId: 甲, predicate: '預計收於', object: { kind: 'time_point', id: 't3' }, audience: 'public', author: 't' });
  assert.ok(s.recall('s1', { names: ['甲某'], audiences: ['public'] }).text.includes('預計收於：成年禮'));
  assert.equal(pointRefs(s.db, 's1', 't3'), n0 + 1);
  const n = lines(s);
  assert.throws(() => s.removeTimePoint('s1', 't3'), /已被引用/);
  assert.throws(() => s.setChapters('s1', POINTS.filter((p) => p !== 't3')), /t3/);
  assert.equal(lines(s), n);
  // 操作帶著寫入當下這個點所在的節點
  const op = s.oplog.readAll().find((o) => o.type === 'remember');
  assert.deepEqual([op.v, op.data.object, op.data.objectGen],
    [4, { kind: 'time_point', id: 't3' }, s.db.prepare("SELECT node FROM time_points WHERE space = 's1' AND id = 't3' AND vacated = 0").get().node]);
  // 移動不受影響（單純的引用沒有先後條件）
  s.moveTimePoint('s1', 't3', { after: 't5' });
  assert.ok(s.recall('s1', { names: ['甲某'], audiences: ['public'] }).text.includes('預計收於：成年禮'));
  s.close();
});

test('引用不存在的單位、別的空間的實體：Store 丟錯且操作檔沒有新行', () => {
  const { s, 甲, c1 } = story();
  s.createSpace({ id: 's2', name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] });
  const 乙 = s.upsertEntity('s2', { type: 'person', name: '乙某' }).entityId;
  const w2 = s.createUnit('s2', { kind: 'work', title: '另一部作品' });
  const f2 = s.remember('s2', { subjectId: 乙, predicate: '住在', objectText: '城裡', audience: 'public', author: 't' }).factId;
  const n = lines(s);
  const base = { predicate: '相關', audience: 'public', author: 't' };
  const bad = [
    [{ subject: { kind: 'unit', id: '沒有這個單位' }, objectText: '甲' }, /找不到.*沒有這個單位/],
    [{ subjectId: 甲, object: { kind: 'unit', id: '沒有這個單位' } }, /找不到.*沒有這個單位/],
    [{ subjectId: 甲, object: { kind: 'entity', id: 乙 } }, /找不到|不在這個空間/],
    [{ subjectId: 甲, object: { kind: 'unit', id: w2 } }, /找不到|不在這個空間/],
    [{ subject: { kind: 'unit', id: w2 }, objectText: '甲' }, /找不到|不在這個空間/],
    [{ subjectId: 甲, object: { kind: 'fact', id: f2 } }, /找不到|不在這個空間/],
    [{ subjectId: 甲, object: { kind: 'time_point', id: '沒有這個點' } }, /找不到|不在清單/],
    [{ subject: { kind: 'entity', id: 乙 }, object: { kind: 'unit', id: c1 } }, /找不到|不在這個空間/],
    // 兩種寫法同時給
    [{ subjectId: 甲, subject: { kind: 'entity', id: 甲 }, objectText: '甲' }, /subject 與 subjectId/],
    [{ subjectId: 甲, object: { kind: 'unit', id: c1 }, objectText: '甲' }, /object 與/],
    [{ subjectId: 甲, object: { kind: 'unit', id: c1 }, objectEntity: 甲 }, /object 與/],
    [{ subjectId: 甲, object: { kind: 'unit', id: c1 }, objectFact: 'f' }, /object 與/],
    // 格式不對
    [{ subject: { kind: 'time_point', id: 't1' }, objectText: '甲' }, /不能當主體/],
    [{ subject: { kind: 'fact', id: 'f' }, objectText: '甲' }, /不能當主體/],
    [{ subjectId: 甲, object: { kind: '沒有這一種', id: 'x' } }, /未知的引用種類/],
    [{ subject: { kind: '沒有這一種', id: 'x' }, objectText: '甲' }, /未知的引用種類/],
    [{ subjectId: 甲, object: { kind: 'unit' } }, /id/],
    [{ subjectId: 甲, object: { kind: 'text' } }, /text/],
    [{ subjectId: 甲, object: 'c1' }, /object/],
    [{ subject: 'c1', objectText: '甲' }, /subject/],
  ];
  for (const [args, re] of bad) assert.throws(() => s.remember('s1', { ...base, ...args }), re, JSON.stringify(args));
  assert.equal(lines(s), n);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, 1);
  s.close();
});

test('重播一筆引用不存在對象的版本 2 remember：略過並警告，三向相同', (t) => {
  const warn = quiet(t);
  const other = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] }, 6, { space: 's2' });
  const far = mkOp('create_entity', { entityId: '遠方的人', type: 'person', name: '丁某' }, 7, { space: 's2' });
  const wFar = cu('遠方的作品', null, 'work', 'a', 8, {}, 'A', 's2');
  const fFar = rf('遠方的事實', 9, { subjectId: '遠方的人', object: { kind: 'text', text: '海邊' } }, 'A', 's2');
  const base = [...tree(), other, far, wFar, fFar];
  const bad = [
    rf('b1', 20, { object: { kind: 'entity', id: '沒有這個人' } }),
    rf('b2', 21, { object: { kind: 'entity', id: '遠方的人' } }),
    rf('b3', 22, { subjectId: '沒有這個人', object: { kind: 'text', text: '甲' } }),
    rf('b4', 23, { subjectKind: 'unit', subjectId: '沒有這個單位', subjectGen: 'op-沒有', object: { kind: 'text', text: '甲' } }),
    rf('b5', 24, { object: { kind: 'unit', id: '沒有這個單位' }, objectGen: 'op-沒有' }),
    rf('b6', 25, { object: { kind: 'unit', id: '遠方的作品' }, objectGen: wFar.id }),
    rf('b7', 26, { object: { kind: 'fact', id: '沒有這條' }, objectGen: 'op-沒有' }),
    rf('b8', 27, { object: { kind: 'fact', id: '遠方的事實' }, objectGen: fFar.id }),
    rf('b9', 28, { subjectKind: 'time_point', subjectId: 't1', object: { kind: 'text', text: '甲' } }),
    rf('b10', 29, { object: { kind: 'text' } }),
    rf('b11', 30, { object: { kind: 'unit' } }),
    rf('b12', 31, { object: { kind: 'unit', id: 'c1' }, objectGen: GEN.c1, objectText: '兩種都給' }),
    rf('b13', 32, { object: 'c1' }),
    rf('', 33, { object: { kind: 'text', text: '沒有 id' } }),
    rf('b15', 34, { object: { kind: 'text', text: '甲' }, validFrom: 7 }),
    rf('b16', 35, { object: { kind: 'text', text: '甲' }, audience: '不是可見範圍' }),
    rf('b17', 36, { object: { kind: 'text', text: '甲' }, supersedes: ['沒有這條'] }),
    mkOp('remember', { factId: 'b18', subjectId: 'e1', predicate: '相關', audience: 'public', object: { kind: 'text', text: '甲' } }, 37, { space: '沒有這個空間', v: 2 }),
  ];
  const good = rf('ok', 40, { object: { kind: 'entity', id: 'e2' } });
  const ops = [...base, ...bad, good];
  const d = assertThreeWay(ops, { late: [bad[0].id, bad[4].id] });
  assert.deepEqual(factIds(d), ['ok', '遠方的事實']);
  assert.deepEqual(d.conflicts, []);
  const msgs = warn.mock.calls.map((c) => String(c.arguments[0]));
  for (const b of bad) assert.ok(msgs.some((m) => m.includes(`略過無法套用的操作 ${b.id}（remember）`)), `${b.id}（${b.data.factId}）應該被略過並警告`);
});

test('版本 1 的 remember 重播後 object_kind 由舊欄位推出', () => {
  const ops = [...baseOps(), v1('f1', 10, { objectEntity: 'e2' }), v1('f2', 11, { objectFact: 'f1' }), v1('f3', 12, { objectText: '城裡' }),
    v1('f4', 13, {}), v1('f5', 14, { objectText: '' }),
    // 舊程式寫得出同時帶幾欄的操作：依 entity、fact、text 的順序取第一個非空的
    v1('f6', 15, { objectEntity: 'e2', objectText: '城裡' }), v1('f7', 16, { objectFact: 'f1', objectText: '城裡' }), v1('f10', 19, { objectEntity: 'e2', objectFact: 'f1' }),
    // 舊格式不檢查引用存不存在，照舊寫入
    v1('f8', 17, { objectEntity: '沒有這個人' }),
    // 不帶 v 的操作帶了新欄位（舊程式不認得、照舊忽略）：新欄位不生效
    v1('f9', 18, { objectText: '城裡', object: { kind: 'unit', id: '沒有' }, subjectKind: 'unit' })];
  const d = assertThreeWay(ops, { late: [opId(10)] });
  const got = Object.fromEntries(d.facts.map((f) => [f.id, [f.subject_kind, f.object_kind, f.object_ref, f.object_entity, f.object_fact, f.object_text, f.created_op]]));
  assert.deepEqual(got, {
    f1: ['entity', 'entity', 'e2', 'e2', null, null, opId(10)],
    f2: ['entity', 'fact', 'f1', null, 'f1', null, opId(11)],
    f3: ['entity', 'text', null, null, null, '城裡', opId(12)],
    f4: ['entity', null, null, null, null, null, opId(13)],
    f5: ['entity', null, null, null, null, '', opId(14)],
    f6: ['entity', 'entity', 'e2', 'e2', null, '城裡', opId(15)],
    f7: ['entity', 'fact', 'f1', null, 'f1', '城裡', opId(16)],
    f8: ['entity', 'entity', '沒有這個人', '沒有這個人', null, null, opId(17)],
    f9: ['entity', 'text', null, null, null, '城裡', opId(18)],
    f10: ['entity', 'entity', 'e2', 'e2', 'f1', null, opId(19)],
  });
});

test('只用舊欄位寫入：社交空間的操作不帶 v；小說空間（Task 8 起）一律帶 canon、寫版本 4、客體換成 object', () => {
  const { s, 甲, c1 } = story();
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙某' }).entityId;
  const f = s.remember('s1', { subjectId: 甲, predicate: '認識', objectEntity: 乙, audience: 'public', confidence: 0.5, author: 't' }).factId;
  let op = lastOp(s);
  assert.equal(op.v, 4);
  assert.equal(JSON.stringify(op.data), JSON.stringify({ factId: f, subjectId: 甲, predicate: '認識', audience: 'public', author: 't',
    confidence: 0.5, object: { kind: 'entity', id: 乙 }, canon: 'proposed' }));
  // 帶故事時間（章節軸）：起訖各帶寫入當下所在的節點，客體換成 object
  s.remember('s1', { subjectId: 甲, predicate: '認識', objectEntity: 乙, validFrom: 't1', validTo: 't4', audience: 'public', author: 't' });
  op = lastOp(s);
  const node = (id) => s.db.prepare("SELECT node FROM time_points WHERE space = 's1' AND id = ? AND vacated = 0").get(id).node;
  assert.deepEqual([op.v, op.data.object, op.data.validFromGen, op.data.validToGen, 'objectEntity' in op.data],
    [4, { kind: 'entity', id: 乙 }, node('t1'), node('t4'), false]);
  // 引用另一條事實：帶那條事實的建立身分（舊欄位也是）
  s.remember('s1', { subjectId: 甲, predicate: '知道', objectFact: f, audience: 'public', author: 't' });
  op = lastOp(s);
  assert.deepEqual([op.v, op.data.object, op.data.objectGen, 'objectFact' in op.data],
    [4, { kind: 'fact', id: f }, s.db.prepare('SELECT created_op FROM facts WHERE id = ?').get(f).created_op, false]);
  s.remember('s1', { subjectId: 甲, predicate: '出現在', object: { kind: 'unit', id: c1 }, audience: 'public', author: 't' });
  assert.equal(lastOp(s).v, 4);
  // 社交空間：只用舊欄位（主體用新寫法但是實體也算）寫出的是版本 1，欄位跟以前相同
  s.createSpace({ id: 'so', name: '聊天', kind: 'social', timeAxis: 'date' });
  const 丙 = s.upsertEntity('so', { type: 'person', name: '丙某' }).entityId;
  const g0 = s.remember('so', { subjectId: 丙, predicate: '認識', objectText: '乙某', audience: 'public', confidence: 0.5, author: 't' }).factId;
  op = lastOp(s);
  assert.equal('v' in op, false);
  assert.equal(JSON.stringify(op.data), JSON.stringify({ factId: g0, subjectId: 丙, predicate: '認識', audience: 'public', author: 't',
    objectText: '乙某', confidence: 0.5 }));
  s.remember('so', { subjectId: 丙, predicate: '住在', objectText: '城裡', audience: 'public', author: 't', supersedes: [] });
  assert.equal('v' in lastOp(s), false);
  const g = s.remember('so', { subject: { kind: 'entity', id: 丙 }, predicate: '喜歡', objectText: '茶', audience: 'public', author: 't' }).factId;
  op = lastOp(s);
  assert.equal('v' in op, false);
  assert.equal(JSON.stringify(op.data), JSON.stringify({ factId: g, subjectId: 丙, predicate: '喜歡', audience: 'public', author: 't', objectText: '茶' }));
  assert.equal(opVersion('remember', { subjectId: 'e1', objectText: '城裡' }), 1);
  assert.equal(opVersion('remember', { subjectId: 'c1', subjectKind: 'unit' }), 2);
  assert.equal(opVersion('remember', { subjectId: 'e1', object: { kind: 'text', text: '城裡' } }), 2);
  assert.equal(opVersion('remember', { subjectId: 'e1', object: { kind: 'text', text: '城裡' }, canon: 'proposed' }), 4);
  s.close();
});

test('引用種類可擴充：測試裡臨時登記一種 demo 種類，remember 能寫入並用它的 label 呈現；拿掉登記後同樣的寫入丟「未知的引用種類」', (t) => {
  quiet(t);
  const { s, 甲, cfg } = story();
  const args = { subjectId: 甲, predicate: '定稿圖是', object: { kind: 'demo', id: '圖一' }, audience: 'public', author: 't' };
  assert.throws(() => s.remember('s1', args), /未知的引用種類：demo/);
  const n = lines(s);
  REF_KINDS.demo = { exists: (db, space, id) => space === 's1' && id === '圖一', label: (db, id) => `示範圖（${id}）`, asSubject: false };
  try {
    const f = s.remember('s1', args).factId;
    assert.equal(lines(s), n + 1);
    const row = s.db.prepare('SELECT object_kind, object_ref, object_entity, object_text, object_fact FROM facts WHERE id = ?').get(f);
    assert.deepEqual({ ...row }, { object_kind: 'demo', object_ref: '圖一', object_entity: null, object_text: null, object_fact: null });
    assert.ok(s.recall('s1', { names: ['甲某'], audiences: ['public'] }).text.includes('定稿圖是：示範圖（圖一）'));
    // 登記的種類自己說不存在：Store 拒絕
    assert.throws(() => s.remember('s1', { ...args, object: { kind: 'demo', id: '圖二' } }), /找不到|不存在/);
    // 沒有登記成可以當主體的種類不能當主體
    assert.throws(() => s.remember('s1', { ...args, subjectId: undefined, subject: { kind: 'demo', id: '圖一' } }), /不能當主體/);
    assert.equal(lines(s), n + 1);
    // 重開、整份重建都還在
    s.close();
    const s2 = openStore(cfg);
    assert.equal(s2.db.prepare("SELECT COUNT(*) AS n FROM facts WHERE object_kind = 'demo'").get().n, 1);
    rebuildAll(s2.db, s2.oplog.readAll());
    assert.equal(s2.db.prepare("SELECT COUNT(*) AS n FROM facts WHERE object_kind = 'demo'").get().n, 1);
    delete REF_KINDS.demo;
    assert.throws(() => s2.remember('s1', args), /未知的引用種類：demo/);
    assert.equal(lines(s2), n + 1);
    s2.close();
  } finally { delete REF_KINDS.demo; }
});

// 操作裡出現這個程式沒登記的引用種類（較新版的程式寫的，或打錯字）：不略過、也不讓 Store 開不起來，整筆擱置。
test('不認得的引用種類：開庫正常、其他操作不受影響、整筆擱置成 fact_kind_unknown；之後登記了那個種類，重開就重播生效', (t) => {
  quiet(t);
  const asObj = rf('f1', 20, { predicate: '定稿圖是', object: { kind: 'demo', id: '圖一' } }, 'B');
  const asSub = rf('f2', 21, { subjectKind: 'demo', subjectId: '圖一', object: { kind: 'text', text: '甲的立繪' } }, 'B');
  const typo = rf('f3', 22, { object: { kind: 'tiem_point', id: 't2' }, objectGen: seedNode(2) }, 'B');
  const dep = rf('f4', 23, { predicate: '知道', object: { kind: 'fact', id: 'f1' }, objectGen: asObj.id }, 'B');
  const other = rf('f5', 24, { object: { kind: 'entity', id: 'e2' } }, 'A');
  const sup = rf('f6', 25, { object: { kind: 'text', text: '乙' }, supersedes: ['f1'], supersedesGen: [asObj.id] }, 'B');
  const tail = [asObj, asSub, typo, dep, other, sup];
  const { d, count } = assertEveryArrival([...baseOps(), other], tail.filter((o) => o !== other));
  assert.equal(count, 120);
  assert.deepEqual(factIds(d), ['f5']);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[asObj.id, 'fact_kind_unknown', 'pending', null],
    [asSub.id, 'fact_kind_unknown', 'pending', null], [typo.id, 'fact_kind_unknown', 'pending', null],
    [dep.id, 'fact_ref_held', 'pending', asObj.id], [sup.id, 'fact_ref_held', 'pending', asObj.id]]);
  assert.deepEqual(JSON.parse(d.conflicts[0].held_json), asObj); // 完整的操作留著
  assertThreeWay([...baseOps(), ...tail], { late: [asObj.id, other.id] });
  // 改採後到者：種類還是不認得，維持待決定；保留先到者：結案（打錯字的就這樣處理）
  const d2 = assertThreeWay([...baseOps(), ...tail, pick(asObj.id, 'take_second', 30), pick(typo.id, 'keep_first', 31)]);
  assert.deepEqual(kinds(d2).filter((k) => [asObj.id, typo.id].includes(k[0])), [[asObj.id, 'fact_kind_unknown', 'pending'], [typo.id, 'fact_kind_unknown', 'resolved']]);
  // 沒帶身分的引用：那條事實不存在，但它的寫入被擱置著，跟著擱置（不當成從來不存在而略過）
  const bare = rf('f7', 26, { predicate: '知道', object: { kind: 'fact', id: 'f1' } }, 'C');
  const d3 = assertThreeWay([...baseOps(), ...tail, bare], { late: [asObj.id] });
  assert.deepEqual(d3.conflicts.filter((c) => c.id === bare.id).map((c) => [c.kind, c.status, c.against]), [['fact_ref_held', 'pending', asObj.id]]);
  // 真的 Store：開得起來、照常讀寫；之後這個程式登記了 demo，重開時重播
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), [...baseOps(), ...tail].map((o) => JSON.stringify(o)).join('\n') + '\n');
  let s = openStore(cfg);
  assert.deepEqual(s.listConflicts('s1', { status: 'pending', audiences: everyone(s) }).map((c) => c.kind),
    ['fact_kind_unknown', 'fact_kind_unknown', 'fact_kind_unknown', 'fact_ref_held', 'fact_ref_held']);
  const mine = s.remember('s1', { subjectId: 'e1', predicate: '住在', objectText: '城裡', audience: 'public', author: 't' }).factId;
  assert.equal(s.getEntity('s1', 'e1', { audiences: ['public'] }).activeFacts.length, 2);
  s.close();
  REF_KINDS.demo = { exists: () => true, label: (db, id) => `示範圖（${id}）`, asSubject: true };
  try {
    s = openStore(cfg);
    // 重播時那兩筆照常生效，原本跟著擱置的（引用它、取代它的）也在同一次重播裡照常生效；打錯字的還在待決定
    assert.deepEqual(s.db.prepare('SELECT id FROM facts ORDER BY id').all().map((r) => r.id).sort(), ['f1', 'f2', 'f4', 'f5', 'f6', mine].sort());
    assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }).map((c) => [c.conflictId, c.kind, c.status]), [[typo.id, 'fact_kind_unknown', 'pending']]);
    assert.deepEqual(s.db.prepare("SELECT subject_kind, object_kind, object_ref, superseded_by FROM facts WHERE id IN ('f1', 'f2', 'f4') ORDER BY id").all().map((r) => Object.values(r)),
      [['entity', 'demo', '圖一', 'f6'], ['demo', 'text', null, null], ['entity', 'fact', 'f1', null]]);
    const again = dumpDb(s.db);
    s.close();
    s = openStore(cfg); // 種類清單沒再變：不重播，內容相同
    assert.deepEqual(dumpDb(s.db), again);
    rebuildAll(s.db, s.oplog.readAll());
    assert.deepEqual(dumpDb(s.db), again);
    s.close();
  } finally { delete REF_KINDS.demo; }
  // 登記拿掉（等於換回舊版程式）：重開又重播，那兩筆回到待決定，其他資料還在
  s = openStore(cfg);
  assert.deepEqual(s.db.prepare('SELECT id FROM facts ORDER BY id').all().map((r) => r.id).sort(), ['f5', mine].sort());
  assert.equal(s.listConflicts('s1', { status: 'pending', audiences: everyone(s) }).length, 5);
  s.close();
});

// ---- 建立身分：只憑 id 會認錯對象 ----
test('同 id 不同內容的單位：後到那台對「自己那個」寫的事實（主體、客體）都擱置，不掛到先到的單位上；沒帶身分的也擱置', () => {
  const base = [...baseOps(), cu('w', null, 'work', 'a', 10)];
  const W = GEN.w;
  const mk = (k, dev, title) => mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: W, kind: '章', title, ord: 'i' }, k, { dev, v: 2 });
  const a = mk(20, 'A', '甲章');
  const b = mk(21, 'B', '乙章');
  const fa = rf('fa', 22, { subjectKind: 'unit', subjectId: 'c', subjectGen: a.id, predicate: '揭露', object: { kind: 'text', text: '甲章的事' } }, 'A');
  const fb = rf('fb', 23, { subjectKind: 'unit', subjectId: 'c', subjectGen: b.id, predicate: '揭露', object: { kind: 'text', text: '乙章的事' } }, 'B');
  const gb = rf('gb', 24, { predicate: '出現在', object: { kind: 'unit', id: 'c' }, objectGen: b.id }, 'B');
  const { d, count } = assertEveryArrival(base, [a, b, fa, fb, gb]);
  assert.equal(count, 120);
  assert.deepEqual(factIds(d), ['fa']);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[b.id, 'unit_clash', 'pending', a.id],
    [fb.id, 'fact_ref_held', 'pending', b.id], [gb.id, 'fact_ref_held', 'pending', b.id]]);
  // 被擱置的事實不在全文索引裡
  const db = openDb(':memory:'); rebuildAll(db, [...base, a, b, fa, fb, gb]);
  assert.deepEqual(db.prepare("SELECT ref_id FROM fts WHERE kind = 'fact' ORDER BY ref_id").all().map((r) => r.ref_id), ['fa']);
  db.close();
  // 沒帶建立身分：認不出指的是哪一次建立的單位，擱置（對象是目前生效的那筆建立）
  const noSub = rf('ns', 25, { subjectKind: 'unit', subjectId: 'c', object: { kind: 'text', text: '沒帶' } }, 'C');
  const noObj = rf('no', 26, { object: { kind: 'unit', id: 'c' } }, 'C');
  const ga = rf('ga', 27, { object: { kind: 'unit', id: 'c' }, objectGen: a.id }, 'A');
  const d2 = assertThreeWay([...base, a, b, fa, fb, gb, noSub, noObj, ga], { late: [a.id, fa.id] });
  assert.deepEqual(factIds(d2), ['fa', 'ga']);
  assert.deepEqual(d2.conflicts.filter((c) => c.id.startsWith('op-C')).map((c) => [c.kind, c.against]), [['fact_ref_held', a.id], ['fact_ref_held', a.id]]);
  // 作者的選擇：改採後到者也不套（同一個 id 現在是別人的單位），維持待決定；保留先到者才結案
  const d3 = assertThreeWay([...base, a, b, fa, fb, gb, pick(fb.id, 'take_second', 30), pick(gb.id, 'keep_first', 31)]);
  assert.deepEqual(factIds(d3), ['fa']);
  assert.deepEqual(kinds(d3), [[b.id, 'unit_clash', 'pending'], [fb.id, 'fact_ref_held', 'pending'], [gb.id, 'fact_ref_held', 'resolved']]);
  // 對照：兩台建立的內容相同（同一個身分），兩台各自帶自己那筆的事實都生效
  const same = mk(21, 'B', '甲章');
  const fs2 = rf('fb', 23, { subjectKind: 'unit', subjectId: 'c', subjectGen: same.id, object: { kind: 'text', text: '乙寫的' } }, 'B');
  const r = assertEveryArrival(base, [a, same, fa, fs2]);
  assert.deepEqual(r.d.conflicts, []);
  assert.deepEqual(factIds(r.d), ['fa', 'fb']);
});

test('引用的單位，它的建立被擱置：事實跟著擱置；上面那筆解決之後，事實要自己再選一次才生效', () => {
  const base = [...baseOps(), cu('w', null, 'work', 'a', 10)];
  const gone = rm('t9', seedNode(9), 20, 'A');
  const c = cu('c', 'w', '章', 'g', 21, { timeFrom: 't9' }, 'B'); // B 沒看到 t9 被移除
  const f = rf('f1', 22, { subjectKind: 'unit', subjectId: 'c', subjectGen: c.id, predicate: '揭露', object: { kind: 'text', text: '乙章的事' } }, 'B');
  const g = rf('g1', 23, { predicate: '知道', object: { kind: 'fact', id: 'f1' }, objectGen: f.id }, 'B');
  const { d } = assertEveryArrival(base, [gone, c, f, g]);
  assert.deepEqual(d.facts, []);
  assert.deepEqual(d.conflicts.map((x) => [x.id, x.kind, x.status, x.against]), [[c.id, 'unit_time_missing', 'pending', null],
    [f.id, 'fact_ref_held', 'pending', c.id], [g.id, 'fact_ref_held', 'pending', f.id]]);
  // 只解決單位那筆：事實還在待決定
  const ops = [...base, gone, c, f, g, pick(c.id, 'take_second', 30)];
  const d2 = assertThreeWay(ops);
  assert.deepEqual(d2.units.map((u) => u.id).sort(), ['c', 'w']);
  assert.deepEqual(d2.facts, []);
  // 一筆一筆選：先選引用那筆（它引用的事實還沒寫入，維持待決定），再照順序選
  const d3 = assertThreeWay([...ops, pick(g.id, 'take_second', 31), pick(f.id, 'take_second', 32), pick(g.id, 'take_second', 33)], { late: [gone.id] });
  assert.deepEqual(d3.conflicts.map((x) => [x.id, x.status]), [[c.id, 'resolved'], [f.id, 'resolved'], [g.id, 'resolved']]);
  assert.deepEqual(d3.facts.map((x) => [x.id, x.subject_kind, x.subject_id, x.created_op, x.hlc, x.object_kind, x.object_ref]),
    [['f1', 'unit', 'c', f.id, f.hlc, 'text', null], ['g1', 'entity', 'e1', g.id, g.hlc, 'fact', 'f1']]);
  // 作者決定不建立那個單位：事實不會因此自己消失，也不會自己生效
  const d4 = assertThreeWay([...base, gone, c, f, pick(c.id, 'keep_first', 30), pick(f.id, 'take_second', 31)]);
  assert.deepEqual(d4.facts, []);
  assert.deepEqual(kinds(d4), [[c.id, 'unit_time_missing', 'resolved'], [f.id, 'fact_ref_held', 'pending']]);
});

// ---- 時間點 ----
const tpFact = (id, point, node, k, dev = 'B') => rf(id, k, { predicate: '預計收於', object: { kind: 'time_point', id: point },
  ...(node === undefined ? {} : { objectGen: node }) }, dev);

test('客體是時間點，另一台並行移除了它（移除排在前）：事實擱置成 fact_time_missing，不略過', () => {
  const gone = rm('t3', seedNode(3), 20, 'A');
  const f = tpFact('f1', 't3', seedNode(3), 21);
  const { d, count } = assertEveryArrival(baseOps(), [gone, f]);
  assert.equal(count, 2);
  assert.deepEqual(d.facts, []);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status]), [[f.id, 'fact_time_missing', 'pending']]);
  assert.ok(!JSON.parse(d.spaces[0].chapters_json).includes('t3'));
  // 點還是不在：改採後到者也維持待決定
  const d2 = assertThreeWay([...baseOps(), gone, f, pick(f.id, 'take_second', 30)]);
  assert.deepEqual([d2.facts, kinds(d2)], [[], [[f.id, 'fact_time_missing', 'pending']]]);
  // 把點加回來（新的一個同名的點）再選改採後到者：生效
  const back = ins('t3', 't2', 31);
  const d3 = assertThreeWay([...baseOps(), gone, f, back, pick(f.id, 'take_second', 32)], { late: [gone.id] });
  assert.deepEqual(d3.facts.map((x) => [x.id, x.object_kind, x.object_ref, x.created_op]), [['f1', 'time_point', 't3', f.id]]);
  assert.deepEqual(kinds(d3), [[f.id, 'fact_time_missing', 'resolved']]);
});

test('客體是時間點，移除排在事實之後：移除被擱置（已被引用），事實照常', () => {
  const f = tpFact('f1', 't3', seedNode(3), 20);
  const gone = rm('t3', seedNode(3), 21, 'A');
  const { d } = assertEveryArrival(baseOps(), [f, gone]);
  assert.deepEqual(factIds(d), ['f1']);
  assert.deepEqual(kinds(d), [[gone.id, 'time_point_violation', 'pending']]);
  assert.ok(JSON.parse(d.spaces[0].chapters_json).includes('t3'));
  // 整份清單少了它：一樣擱置
  const list = mkOp('set_chapters', { chapters: POINTS.filter((p) => p !== 't3') }, 21, { dev: 'B' });
  const d2 = assertThreeWay([...baseOps(), f, list], { late: [f.id] });
  assert.deepEqual(kinds(d2), [[list.id, 'time_list_overwrite', 'pending']]);
  assert.ok(JSON.parse(d2.spaces[0].chapters_json).includes('t3'));
});

test('客體是時間點，它被另一台重新擺放過（移動、移除後再插入同名的點、沒帶節點）：擱置成 fact_time_moved；改採後到者就生效', () => {
  const moved = mvp('t3', 't5', seedNode(3), 20, 'A');
  const f = tpFact('f1', 't3', seedNode(3), 21);
  const { d } = assertEveryArrival(baseOps(), [moved, f]);
  assert.deepEqual(d.facts, []);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[f.id, 'fact_time_moved', 'pending', moved.id]]);
  const d2 = assertThreeWay([...baseOps(), moved, f, pick(f.id, 'take_second', 30)], { late: [moved.id] });
  assert.deepEqual([factIds(d2), kinds(d2)], [['f1'], [[f.id, 'fact_time_moved', 'resolved']]]);
  const d3 = assertThreeWay([...baseOps(), moved, f, pick(f.id, 'keep_first', 30)]);
  assert.deepEqual([factIds(d3), kinds(d3)], [[], [[f.id, 'fact_time_moved', 'resolved']]]);
  // 移除後再插入同名的點：是另一個點，寫的人沒看過
  const gone = rm('t3', seedNode(3), 20, 'A');
  const again = ins('t3', 't7', 21, 'A');
  const f2 = tpFact('f1', 't3', seedNode(3), 22);
  const r = assertEveryArrival(baseOps(), [gone, again, f2]);
  assert.deepEqual(r.d.conflicts.map((c) => [c.id, c.kind, c.against]), [[f2.id, 'fact_time_moved', again.id]]);
  // 沒帶節點
  const bare = tpFact('f1', 't3', undefined, 20);
  assert.deepEqual(kinds(assertThreeWay([...baseOps(), bare])), [[bare.id, 'fact_time_moved', 'pending']]);
  // 看過那次移動的人帶的是新節點：生效
  const seen = tpFact('f1', 't3', `${moved.id}:0`, 21);
  const d4 = assertThreeWay([...baseOps(), moved, seen], { late: [moved.id] });
  assert.deepEqual([factIds(d4), d4.conflicts], [['f1'], []]);
  // 事實先到、移動在後：單純的引用沒有先後條件，移動照常生效，事實照常
  const later = mvp('t3', 't5', seedNode(3), 22, 'A');
  const d5 = assertThreeWay([...baseOps(), tpFact('f1', 't3', seedNode(3), 21), later], { late: [later.id] });
  assert.deepEqual([factIds(d5), d5.conflicts], [['f1'], []]);
  const got = JSON.parse(d5.spaces[0].chapters_json);
  assert.equal(got.indexOf('t3'), got.indexOf('t5') + 1);
});

test('日期軸的空間不能引用時間點：略過並警告', (t) => {
  const warn = quiet(t);
  const sp = mkOp('create_space', { name: '聊天', kind: 'social', timeAxis: 'date' }, 6, { space: 's3' });
  const e = mkOp('create_entity', { entityId: 'p1', type: 'person', name: '丙某' }, 7, { space: 's3' });
  const f = mkOp('remember', { factId: 'f1', subjectId: 'p1', predicate: '相關', audience: 'public', object: { kind: 'time_point', id: 't1' }, objectGen: 'x' }, 8, { space: 's3', v: 2 });
  const ok = mkOp('remember', { factId: 'f2', subjectId: 'p1', predicate: '認識', audience: 'public', object: { kind: 'entity', id: 'p1' }, validFrom: '2026-01-02', validTo: '2026-01-01' }, 9, { space: 's3', v: 2 });
  const d = assertThreeWay([...baseOps(), sp, e, f, ok]);
  assert.deepEqual(d.facts, []);
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes(`略過無法套用的操作 ${f.id}`) && /不是章節軸/.test(String(c.arguments[0]))));
  // 日期軸的開始晚於結束：擱置（跟章節軸同一條規則）
  assert.deepEqual(kinds(d), [[ok.id, 'fact_time_inverted', 'pending']]);
});

test('版本 2 的 remember 的 validFrom、validTo：點被另一台移除就擱置；區間倒置也擱置。版本 1 的照舊不檢查', () => {
  const gone = rm('t3', seedNode(3), 20, 'A');
  const f = rf('f1', 21, { object: { kind: 'text', text: '城裡' }, validFrom: 't3', validTo: 't5' }, 'B');
  const g = rf('g1', 22, { object: { kind: 'text', text: '山上' }, validFrom: 't1', validTo: 't3' }, 'B');
  const old = v1('h1', 23, { objectText: '船上', validFrom: 't3' }, 'B');
  const { d } = assertEveryArrival(baseOps(), [gone, f, g, old]);
  assert.deepEqual(factIds(d), ['h1']); // 舊格式照舊寫入（時間引用的缺口留給之後的事件表）
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.detail]), [
    [f.id, 'fact_time_missing', 'pending', '事實 f1：引用的時間點不在清單裡：t3'],
    [g.id, 'fact_time_missing', 'pending', '事實 g1：引用的時間點不在清單裡：t3']]);
  // 另一台的移動排在前面，讓區間變成開始晚於結束
  const moved = mvp('t3', 't8', seedNode(3), 20, 'A');
  const r = assertEveryArrival(baseOps(), [moved, f]);
  assert.deepEqual(r.d.facts, []);
  assert.deepEqual(r.d.conflicts.map((c) => [c.id, c.kind, c.status]), [[f.id, 'fact_time_inverted', 'pending']]);
  // 改採後到者：還是倒置就維持待決定；移回去之後再選才生效
  const d2 = assertThreeWay([...baseOps(), moved, f, pick(f.id, 'take_second', 30)]);
  assert.deepEqual([d2.facts, kinds(d2)], [[], [[f.id, 'fact_time_inverted', 'pending']]]);
  const back = mvp('t3', 't2', `${moved.id}:0`, 31, 'A');
  const d3 = assertThreeWay([...baseOps(), moved, f, back, pick(f.id, 'take_second', 32)], { late: [moved.id, back.id] });
  assert.deepEqual([factIds(d3), kinds(d3)], [['f1'], [[f.id, 'fact_time_inverted', 'resolved']]]);
  // 事實先到、移動在後：移動會讓這條事實倒置，移動被擱置（既有的先後檢查）
  const mv2 = mvp('t3', 't8', seedNode(3), 22, 'A');
  const d4 = assertThreeWay([...baseOps(), f, mv2], { late: [f.id] });
  assert.deepEqual([factIds(d4), kinds(d4)], [['f1'], [[mv2.id, 'time_point_violation', 'pending']]]);
});

// ---- 客體是事實 ----
test('同一個事實 id 被寫入兩次：後到的擱置成 fact_clash（不合併、只能保留先到者）；引用時帶的身分對不上就擱置', () => {
  const a = rf('f1', 20, { object: { kind: 'text', text: '城裡' } }, 'A');
  const b = rf('f1', 21, { object: { kind: 'text', text: '山上' } }, 'B');
  const ra = rf('ra', 22, { predicate: '知道', object: { kind: 'fact', id: 'f1' }, objectGen: a.id }, 'A');
  const rb = rf('rb', 23, { predicate: '知道', object: { kind: 'fact', id: 'f1' }, objectGen: b.id }, 'B');
  const rn = rf('rn', 24, { predicate: '知道', object: { kind: 'fact', id: 'f1' } }, 'C');
  const { d, count } = assertEveryArrival(baseOps(), [a, b, ra, rb, rn]);
  assert.equal(count, 120);
  assert.deepEqual(d.facts.map((f) => [f.id, f.object_text, f.object_fact, f.created_op]), [['f1', '城裡', null, a.id], ['ra', null, 'f1', a.id && ra.id]]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[b.id, 'fact_clash', 'pending', a.id],
    [rb.id, 'fact_ref_held', 'pending', b.id], [rn.id, 'fact_ref_held', 'pending', a.id]]);
  // 全文索引留的是先到那筆的文字
  const db = openDb(':memory:'); rebuildAll(db, [...baseOps(), a, b]);
  assert.deepEqual(db.prepare("SELECT text FROM fts WHERE kind = 'fact'").all().map((r) => r.text), ['相關 城裡']);
  db.close();
  const d2 = assertThreeWay([...baseOps(), a, b, pick(b.id, 'take_second', 30)]);
  assert.deepEqual(kinds(d2), [[b.id, 'fact_clash', 'pending']]);
  assert.deepEqual(kinds(assertThreeWay([...baseOps(), a, b, pick(b.id, 'keep_first', 30)])), [[b.id, 'fact_clash', 'resolved']]);
  // 內容一模一樣的兩筆也擱置（不做「內容相同就合併」）
  const twin = rf('f1', 21, { object: { kind: 'text', text: '城裡' } }, 'B');
  assert.deepEqual(kinds(assertThreeWay([...baseOps(), a, twin], { late: [a.id] })), [[twin.id, 'fact_clash', 'pending']]);
  // 先到的是舊格式的事實：版本 2 的同 id 寫入一樣擱置；引用舊格式的事實帶它的操作 id
  const old = v1('f1', 20, { objectText: '城裡' });
  const ro = rf('ro', 22, { predicate: '知道', object: { kind: 'fact', id: 'f1' }, objectGen: old.id });
  const d3 = assertThreeWay([...baseOps(), old, b, ro], { late: [old.id] });
  assert.deepEqual([factIds(d3), kinds(d3)], [['f1', 'ro'], [[b.id, 'fact_clash', 'pending']]]);
});

test('版本 2 的 remember 帶 supersedes：舊事實在就照舊語意取代；舊事實的寫入被擱置，這筆跟著擱置', () => {
  const old = rf('f0', 20, { predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't1' });
  const next = rf('f1', 21, { predicate: '住在', object: { kind: 'text', text: '山上' }, validFrom: 't4', supersedes: ['f0'], supersedesGen: [old.id] });
  const d = assertThreeWay([...baseOps(), old, next], { late: [old.id] });
  assert.deepEqual(d.facts.map((f) => [f.id, f.valid_to, f.superseded_by]), [['f0', 't4', 'f1'], ['f1', null, null]]);
  const gone = rm('t1', seedNode(1), 19, 'B');
  const r = assertEveryArrival(baseOps(), [gone, old, next]);
  assert.deepEqual(r.d.facts, []);
  assert.deepEqual(r.d.conflicts.map((c) => [c.id, c.kind, c.against]), [[old.id, 'fact_time_missing', null], [next.id, 'fact_ref_held', old.id]]);
});

test('版本 2 的 supersedes 核對建立身分：同 id 的事實被兩台各自寫入，後到那台接著取代「自己那條」，不得取代到先到的那條', () => {
  const a = rf('f0', 20, { predicate: '住在', object: { kind: 'text', text: '城裡' } }, 'A');
  const b = rf('f0', 21, { predicate: '住在', object: { kind: 'text', text: '山上' } }, 'B');
  const b1 = rf('f1', 22, { predicate: '住在', object: { kind: 'text', text: '船上' }, validFrom: 't3', supersedes: ['f0'], supersedesGen: [b.id] }, 'B');
  const { d, count } = assertEveryArrival(baseOps(), [a, b, b1]);
  assert.equal(count, 6);
  assert.deepEqual(d.facts.map((f) => [f.id, f.object_text, f.valid_to, f.superseded_by]), [['f0', '城裡', null, null]]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[b.id, 'fact_clash', 'pending', a.id], [b1.id, 'fact_ref_held', 'pending', b.id]]);
  // 沒帶身分、身分數目對不上的一筆、帶別人的身分：都不取代
  const bare = rf('f1', 22, { object: { kind: 'text', text: '船上' }, validFrom: 't3', supersedes: ['f0'] }, 'B');
  const d2 = assertThreeWay([...baseOps(), a, bare], { late: [a.id] });
  assert.deepEqual([fact(d2, 'f0').valid_to, kinds(d2)], [null, [[bare.id, 'fact_ref_held', 'pending']]]);
  // 改採後到者：身分還是對不上，維持待決定，先到的那條不動
  const d3 = assertThreeWay([...baseOps(), a, b, b1, pick(b1.id, 'take_second', 30)]);
  assert.deepEqual([fact(d3, 'f0').valid_to, d3.conflicts.find((c) => c.id === b1.id).status], [null, 'pending']);
  // 對照：A 取代自己那條（身分對得上）照常生效；一次取代兩條，其中一條對不上就整筆擱置、兩條都不動
  const a1 = rf('f1', 22, { object: { kind: 'text', text: '船上' }, validFrom: 't3', supersedes: ['f0'], supersedesGen: [a.id] }, 'A');
  const d4 = assertThreeWay([...baseOps(), a, b, a1], { late: [a.id] });
  assert.deepEqual([fact(d4, 'f0').valid_to, fact(d4, 'f0').superseded_by], ['t3', 'f1']);
  const g = rf('g0', 19, { object: { kind: 'text', text: '另一條' } }, 'A');
  const both = rf('f1', 22, { object: { kind: 'text', text: '船上' }, validFrom: 't3', supersedes: ['g0', 'f0'], supersedesGen: [g.id, b.id] }, 'B');
  const d5 = assertThreeWay([...baseOps(), g, a, b, both], { late: [g.id] });
  assert.deepEqual([fact(d5, 'g0').valid_to, fact(d5, 'f0').valid_to, factIds(d5)], [null, null, ['f0', 'g0']]);
});

test('取代不得讓舊事實變成開始晚於結束：Store 寫入時直接拒絕；重播時擱置成 fact_time_inverted（對象是被取代的那條）', (t) => {
  quiet(t);
  // 單機：兩種寫法都在寫入前擋下，操作檔沒有新行
  const { s, 甲, c1 } = story();
  const f0 = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't5', audience: 'public', author: 't' }).factId;
  const n = lines(s);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't2', audience: 'public', author: 't', supersedes: [f0] }), /時間先後會矛盾.*t5.*t2/);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', object: { kind: 'unit', id: c1 }, validFrom: 't2', audience: 'public', author: 't', supersedes: [f0] }), /時間先後會矛盾/);
  assert.equal(lines(s), n);
  // 同一個時間點、較晚的時間點可以；版本 2 的操作帶著被取代那條的建立身分
  const f1 = s.remember('s1', { subjectId: 甲, predicate: '住在', object: { kind: 'unit', id: c1 }, validFrom: 't5', audience: 'public', author: 't', supersedes: [f0] }).factId;
  assert.deepEqual(lastOp(s).data.supersedesGen, [s.db.prepare('SELECT created_op FROM facts WHERE id = ?').get(f0).created_op]);
  assert.deepEqual({ ...s.db.prepare('SELECT valid_to, superseded_by FROM facts WHERE id = ?').get(f0) }, { valid_to: 't5', superseded_by: f1 });
  // 只用舊欄位寫、但帶了 supersedes：小說空間一樣寫成新格式（Task 8 起版本 4）、帶建立身分（版本 1 帶不了，會取代到別台同 id 的事實）
  s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '山上', validFrom: 't6', audience: 'public', author: 't', supersedes: [f1] });
  assert.deepEqual([lastOp(s).v, lastOp(s).data.object, lastOp(s).data.supersedesGen],
    [4, { kind: 'text', text: '山上' }, [s.db.prepare('SELECT created_op FROM facts WHERE id = ?').get(f1).created_op]]);
  assert.equal(s.db.prepare('SELECT valid_to FROM facts WHERE id = ?').get(f1).valid_to, 't6');
  s.close();
  // 重播：手寫的操作（或別台並行移動了時間點）
  const old = rf('f0', 20, { predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't5' });
  const next = rf('f1', 21, { predicate: '住在', object: { kind: 'text', text: '山上' }, validFrom: 't2', supersedes: ['f0'], supersedesGen: [old.id] });
  const { d } = assertEveryArrival(baseOps(), [old, next]);
  assert.deepEqual(d.facts.map((f) => [f.id, f.valid_from, f.valid_to, f.superseded_by]), [['f0', 't5', null, null]]);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[next.id, 'fact_time_inverted', 'pending', 'f0']]);
  // 並行：B 寫的時候 t2 在 t5 之後（A 的移動 B 沒看到……反過來：A 把 t2 移到 t5 之前，B 當時看到的合法取代合併後會倒置）
  const mv = mvp('t5', 't8', seedNode(5), 19, 'A'); // t5 移到 t8 之後
  const o6 = rf('f0', 20, { object: { kind: 'text', text: '城裡' }, validFrom: 't5' }, 'B');
  const n7 = rf('f1', 21, { object: { kind: 'text', text: '山上' }, validFrom: 't7', supersedes: ['f0'], supersedesGen: [o6.id] }, 'B');
  // B 沒看過那次移動：f0 的開始（帶的是移動前的節點）先被擱置成 fact_time_moved，取代它的 f1 連鎖擱置
  let r = assertEveryArrival(baseOps(), [mv, o6, n7]);
  assert.deepEqual(r.d.conflicts.map((c) => [c.id, c.kind, c.against]), [[o6.id, 'fact_time_moved', mv.id], [n7.id, 'fact_ref_held', o6.id]]);
  assert.deepEqual(r.d.facts, []);
  // 作者對兩筆都選改採後到者：f0 生效（從移動後的 t5 起）；f1 的取代會讓 f0 倒置，改擱置成 fact_time_inverted
  r = assertEveryArrival(baseOps(), [mv, o6, n7, pick(o6.id, 'take_second', 30), pick(n7.id, 'take_second', 31)]);
  assert.deepEqual(r.d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[o6.id, 'fact_time_moved', 'resolved', mv.id], [n7.id, 'fact_time_inverted', 'pending', 'f0']]);
  assert.deepEqual(fact(r.d, 'f0').valid_to, null);
  // 已經失效的舊事實不會被改，不算倒置
  const ended = rf('f0', 20, { object: { kind: 'text', text: '城裡' }, validFrom: 't5', validTo: 't6' });
  const d2 = assertThreeWay([...baseOps(), ended, rf('f1', 21, { object: { kind: 'text', text: '山上' }, validFrom: 't2', supersedes: ['f0'], supersedesGen: [ended.id] })]);
  assert.deepEqual([d2.conflicts, fact(d2, 'f0').valid_to, factIds(d2)], [[], 't6', ['f0', 'f1']]);
});

// 真的 Store 寫出的取代操作（不是手寫的）同步到另一台：這台看到的 f0 是 B 寫的那條，合併後先到的是 A 寫的同 id 那條。
test('Store 在小說空間寫的取代一律是新格式（Task 8 起版本 4）、帶建立身分：同步出去後不會取代到別台同 id 的事實（各種客體寫法）', (t) => {
  quiet(t);
  const a = rf('f0', 20, { predicate: '住在', object: { kind: 'text', text: '城裡' } }, 'A');
  const b = rf('f0', 21, { predicate: '住在', object: { kind: 'text', text: '山上' } }, 'B');
  const g = rf('g0', 19, { predicate: '知道', object: { kind: 'text', text: '另一件事' } }, 'A');
  const base = [...baseOps(), g];
  const variants = {
    沒給客體: {},
    舊欄位文字: { objectText: '船上' },
    舊欄位實體: { objectEntity: 'e2' },
    舊欄位事實: { objectFact: 'g0' },
    object寫法: { object: { kind: 'text', text: '船上' } },
  };
  for (const [name, extra] of Object.entries(variants)) {
    // B 這台：只看過自己的 f0
    const cfg = mkdirs();
    fs.mkdirSync(cfg.opsDir, { recursive: true });
    fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), [...base, b].map((o) => JSON.stringify(o)).join('\n') + '\n');
    const s = openStore(cfg);
    const made = s.remember('s1', { subjectId: 'e1', predicate: '健在', validFrom: 't3', audience: 'public', author: 't', supersedes: ['f0'], ...extra }).factId;
    const op = lastOp(s);
    assert.deepEqual([op.type, op.v, op.data.supersedes, op.data.supersedesGen], ['remember', 4, ['f0'], [b.id]], name);
    assert.equal(s.db.prepare("SELECT superseded_by FROM facts WHERE id = 'f0'").get().superseded_by, made, name);
    s.close();
    // 同步：A 的 f0 排在前面。三筆的每一種到達順序結果相同，A 的 f0 沒被動到，這筆取代等作者決定
    const { d, count } = assertEveryArrival(base, [a, b, op]);
    assert.equal(count, 6);
    assert.deepEqual([fact(d, 'f0').object_text, fact(d, 'f0').valid_to, fact(d, 'f0').superseded_by, factIds(d)], ['城裡', null, null, ['f0', 'g0']], name);
    assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]).sort((x, y) => (x[1] < y[1] ? -1 : 1)),
      [[b.id, 'fact_clash', 'pending', a.id], [op.id, 'fact_ref_held', 'pending', b.id]], name);
  }
  // 寫入端的不變條件：操作帶了建立身分欄位卻不是版本 2，Store 不寫（這裡把版本登記暫時改回只看 subjectKind、object，並拿掉版本 4 的 canon）
  const { s, 甲 } = story();
  const f0 = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't1', audience: 'public', author: 't' }).factId;
  const n = lines(s);
  const saved = V2_FIELDS.remember;
  const saved4 = V4_FIELDS.remember;
  V2_FIELDS.remember = ['subjectKind', 'object'];
  V4_FIELDS.remember = [];
  try {
    assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '健在', validFrom: 't3', audience: 'public', author: 't', supersedes: [f0] }),
      /內部錯誤.*supersedesGen.*不是版本 2/);
  } finally { V2_FIELDS.remember = saved; V4_FIELDS.remember = saved4; }
  assert.equal(lines(s), n);
  assert.equal(s.db.prepare('SELECT valid_to FROM facts WHERE id = ?').get(f0).valid_to, null);
  for (const f of ['subjectGen', 'objectGen', 'supersedesGen']) assert.equal(opVersion('remember', { [f]: 'x' }), 2, f);
  s.close();
});

// ---- 保留先到者是永久的決議 ----
test('保留先到者跨重播有效：不認得的種類被決定不採用，之後登記了種類重開，它不生效、舊事實不變、衝突紀錄還在', (t) => {
  quiet(t);
  const f0 = rf('f0', 20, { predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't1' });
  const f1 = rf('f1', 21, { predicate: '定稿圖是', object: { kind: 'demo', id: '圖一' }, validFrom: 't3', supersedes: ['f0'], supersedesGen: [f0.id] }, 'B');
  const keep = pick(f1.id, 'keep_first', 30);
  const dep = rf('f2', 31, { predicate: '知道', object: { kind: 'fact', id: 'f1' }, objectGen: f1.id }, 'B'); // 引用被決定不採用的那條
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), [...baseOps(), f0, f1].map((o) => JSON.stringify(o)).join('\n') + '\n');
  let s = openStore(cfg);
  s.resolveConflict('s1', f1.id, 'keep_first'); // 真的 Store 寫的決議
  const decision = lastOp(s);
  const state = () => [s.db.prepare('SELECT id, valid_to, superseded_by FROM facts ORDER BY id').all().map((r) => Object.values(r)),
    s.listConflicts('s1', { audiences: everyone(s) }).map((c) => [c.conflictId, c.kind, c.status, c.resolution])];
  assert.deepEqual(state(), [[['f0', null, null]], [[f1.id, 'fact_kind_unknown', 'resolved', 'keep_first']]]);
  s.close();
  REF_KINDS.demo = { exists: () => true, label: (db, id) => `示範圖（${id}）`, asSubject: true };
  try {
    s = openStore(cfg); // 種類清單變了，整份重播
    // 種類改成通用的 declined：重播時它自己已經不會被擱置，原本的種類無從得知
    assert.deepEqual(state(), [[['f0', null, null]], [[f1.id, 'declined', 'resolved', 'keep_first']]]);
    const again = dumpDb(s.db);
    rebuildAll(s.db, s.oplog.readAll());
    assert.deepEqual(dumpDb(s.db), again);
    s.close();
    // 種類登記之後：決議先到、後到的每一種到達順序都一樣；引用它的後續操作跟著擱置
    const { d, count } = assertEveryArrival([...baseOps(), f0], [f1, keep, dep]);
    assert.equal(count, 6);
    assert.deepEqual([d.facts.map((f) => [f.id, f.valid_to, f.superseded_by]), d.conflicts.map((c) => [c.id, c.kind, c.status, c.resolution, c.against])],
      [[['f0', null, null]], [[f1.id, 'declined', 'resolved', 'keep_first', null], [dep.id, 'fact_ref_held', 'pending', null, f1.id]]]);
    // 沒帶身分的引用：那條事實不存在，但它的寫入被決定不採用，跟著擱置（不當成從來不存在而略過）
    const bare = rf('f3', 32, { predicate: '知道', object: { kind: 'fact', id: 'f1' } }, 'C');
    const d3 = assertThreeWay([...baseOps(), f0, f1, keep, bare], { late: [f1.id] });
    assert.deepEqual(d3.conflicts.filter((c) => c.id === bare.id).map((c) => [c.kind, c.status, c.against]), [['fact_ref_held', 'pending', f1.id]]);
    assertThreeWay([...baseOps(), f0, f1, decision], { late: [decision.id] });
    assertThreeWay([...baseOps(), f0, f1, decision], { late: [f1.id] });
    // 對照：沒有決議時，登記後它照常生效
    const free = assertThreeWay([...baseOps(), f0, f1]);
    assert.deepEqual(free.facts.map((f) => [f.id, f.valid_to]), [['f0', 't3'], ['f1', null]]);
  } finally { delete REF_KINDS.demo; }
  // 決議的條件：同一個空間、排在那筆操作之後、選的是保留先到者。不符合的不算
  const early = mkOp('resolve_conflict', { conflictId: f0.id, choice: 'keep_first' }, 19, { v: 2 }); // 排在 f0 之前
  const elsewhere = mkOp('resolve_conflict', { conflictId: f0.id, choice: 'keep_first' }, 40, { v: 2, space: 's2' });
  const taken = pick(f0.id, 'take_second', 41);
  const d2 = assertThreeWay([...baseOps(), mkOp('create_space', { name: '另一個', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] }, 6, { space: 's2' }), f0, early, elsewhere, taken]);
  assert.deepEqual([factIds(d2), d2.conflicts], [['f0'], []]);
});

test('保留先到者跨重播有效（敘事單位、時間點各一種衝突）：決議後怎麼到達、怎麼重建結果都不變；別台同時選了改採後到者也不採用', (t) => {
  quiet(t);
  // 敘事單位：兩台建立同 id、內容不同的章，後到的被擱置，作者決定不採用
  const ua = cu('c9', 'w', '章', 'r', 20, { title: '甲版' }, 'A');
  const ub = cu('c9', 'w', '章', 'r', 21, { title: '乙版' }, 'B');
  const r1 = assertEveryArrival(tree(), [ua, ub, pick(ub.id, 'keep_first', 30)]);
  assert.deepEqual([r1.d.units.filter((u) => u.id === 'c9').map((u) => [u.title, u.created_op]), r1.d.conflicts.map((c) => [c.id, c.kind, c.status, c.resolution])],
    [[['甲版', ua.id]], [[ub.id, 'unit_clash', 'resolved', 'keep_first']]]);
  // 先到的那筆建立之後才從操作紀錄裡出現（晚到）或根本沒到：乙版自己不會被擱置了，決議照舊有效，c9 不建立
  const r2 = assertEveryArrival(tree(), [ub, pick(ub.id, 'keep_first', 30)]);
  assert.deepEqual([r2.d.units.filter((u) => u.id === 'c9'), r2.d.conflicts.map((c) => [c.id, c.kind, c.status, c.resolution])],
    [[], [[ub.id, 'declined', 'resolved', 'keep_first']]]);
  // 沒帶上層身分、掛在被決定不採用的 c9 底下的場：跟著擱置
  const kid = cu('s9', 'c9', '場', 'a', 31, { parentGen: null }, 'C');
  const d2 = assertThreeWay([...tree(), ub, pick(ub.id, 'keep_first', 30), kid], { late: [ub.id] });
  assert.deepEqual(d2.conflicts.filter((c) => c.id === kid.id).map((c) => [c.kind, c.status, c.against]), [['unit_ref_held', 'pending', ub.id]]);
  // 時間點：移除帶的是舊節點（另一台移動過），被擱置。一台選改採後到者（會生效）、另一台選保留先到者：不採用
  const mv = mvp('t2', 't5', seedNode(2), 20, 'A');
  const del = rm('t2', seedNode(2), 21, 'B');
  const take = mkOp('resolve_conflict', { conflictId: del.id, choice: 'take_second' }, 30, { dev: 'A', v: 2 });
  const keep = mkOp('resolve_conflict', { conflictId: del.id, choice: 'keep_first' }, 31, { dev: 'B', v: 2 });
  const r3 = assertEveryArrival(baseOps(), [mv, del, take, keep]);
  assert.equal(r3.count, 24);
  assert.deepEqual([r3.d.time_points.filter((p) => p.id === 't2').length, r3.d.conflicts.map((c) => [c.id, c.kind, c.status, c.resolution])],
    [1, [[del.id, 'time_point_moved', 'resolved', 'keep_first']]]);
  // 對照：只有改採後到者，照舊生效（語意不變）
  const r4 = assertEveryArrival(baseOps(), [mv, del, take]);
  assert.deepEqual([r4.d.time_points.filter((p) => p.id === 't2').length, r4.d.conflicts.map((c) => [c.status, c.resolution])], [0, [['resolved', 'take_second']]]);
  // 移動沒到（移除自己不會被擱置）＋決議：一樣不採用
  const r5 = assertEveryArrival(baseOps(), [del, keep]);
  assert.deepEqual([r5.d.time_points.filter((p) => p.id === 't2').length, r5.d.conflicts.map((c) => [c.kind, c.status])], [1, [['declined', 'resolved']]]);
});

// 引用的事實被擱置或被決定不採用：不管用哪種格式引用，都跟著擱置，不留下指向不存在事實的資料。
test('依賴鏈：被決定不採用的事實，用舊欄位引用它的（版本 1）、再引用那一筆的，都各自擱置；兩台實際 Store、決議先到後到都一樣', (t) => {
  quiet(t);
  // f1 的客體是 demo 種類：A 這台的程式不認得（擱置），B 這台認得（生效）
  const f1 = rf('f1', 20, { predicate: '定稿圖是', object: { kind: 'demo', id: '圖一' } }, 'C');
  // 較早版本的程式寫的版本 1 引用（現在的 Store 在小說空間會寫版本 2）
  const f2old = v1('f2old', 21, { predicate: '知道', objectFact: 'f1' }, 'B');
  const supOld = v1('f4old', 22, { predicate: '住在', objectText: '山上', validFrom: 't3', supersedes: ['f1'] }, 'B');
  const base = [...baseOps(), f1, f2old, supOld];
  const seed = (cfg) => {
    fs.mkdirSync(cfg.opsDir, { recursive: true });
    fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), base.map((o) => JSON.stringify(o)).join('\n') + '\n');
  };
  const demo = { exists: () => true, label: (db, id) => `示範圖（${id}）`, asSubject: true };
  // B：認得 demo。f1 生效，接著用 Store 寫引用 f1 的 f2、引用 f2 的 f3、引用舊格式 f2old 的 f3old
  const cfgB = mkdirs(); seed(cfgB);
  REF_KINDS.demo = demo;
  let written;
  let ids;
  try {
    const b = openStore(cfgB);
    const n = lines(b);
    const f2 = b.remember('s1', { subjectId: 'e1', predicate: '知道', objectFact: 'f1', audience: 'public', author: 't' }).factId;
    const f3 = b.remember('s1', { subjectId: 'e2', predicate: '聽說', object: { kind: 'fact', id: f2 }, audience: 'public', author: 't' }).factId;
    const f3old = b.remember('s1', { subjectId: 'e2', predicate: '聽說', object: { kind: 'fact', id: 'f2old' }, audience: 'public', author: 't' }).factId;
    assert.equal(b.getEntity('s1', 'e1', { audiences: ['public'] }).activeFacts.length, 3); // f2old、f4old、f2 都查得到（f1 被 f4old 取代了）
    // 撤回之前 search 查得到（跟下面撤回之後查不到的斷言成對）
    assert.deepEqual(b.search('s1', '知道', { audiences: ['public'] }).filter((h) => h.kind === 'fact').map((h) => h.id).sort(), ['f2old', f2].sort());
    written = b.oplog.readAll().sort((x, y) => (x.hlc < y.hlc ? -1 : 1)).slice(n);
    ids = { f2, f3, f3old };
    assert.deepEqual(written.map((o) => o.v), [4, 4, 4]);
    b.close();
  } finally { delete REF_KINDS.demo; }
  // A：不認得 demo。f1 被擱置，作者決定不採用（真的 Store 寫的決議，時間在 B 的寫入之後）
  const cfgA = mkdirs(); seed(cfgA);
  const a = openStore(cfgA);
  a.resolveConflict('s1', f1.id, 'keep_first');
  const decision = lastOp(a);
  a.close();
  const heldIds = [f2old.id, supOld.id, ...written.map((o) => o.id)].sort();
  const expectAll = (d, f1Kind, tag) => {
    assert.deepEqual(d.facts, [], tag); // 沒有任何事實留下，更沒有指向不存在事實的
    assert.deepEqual(d.conflicts.filter((c) => c.id === f1.id).map((c) => [c.kind, c.status, c.resolution]), [[f1Kind, 'resolved', 'keep_first']], tag);
    assert.deepEqual(d.conflicts.filter((c) => c.id !== f1.id).map((c) => [c.id, c.kind, c.status]).sort(),
      heldIds.map((id) => [id, 'fact_ref_held', 'pending']), tag);
  };
  // A 的程式（不認得 demo）：B 的三筆與決議的每一種到達順序
  const tail = [...written, decision];
  const ra = assertEveryArrival(base, tail);
  assert.equal(ra.count, 24);
  expectAll(ra.d, 'fact_kind_unknown', 'A');
  // B 的程式（認得 demo）：f1 本來生效，決議晚到把它撤回；先到後到都一樣
  REF_KINDS.demo = demo;
  try {
    const rb = assertEveryArrival(base, tail);
    expectAll(rb.d, 'declined', 'B');
    assertThreeWay([...base, ...tail], { late: [decision.id] });
    assertThreeWay([...base, ...tail], { late: [f1.id, written[0].id] });
    // 真的 B：決議同步進來後重開，查不到這些事實，待決定清單看得到每一筆
    fs.writeFileSync(path.join(cfgB.opsDir, 'from-a.jsonl'), JSON.stringify(decision) + '\n');
    const b = openStore(cfgB);
    for (const e of ['e1', 'e2']) assert.deepEqual(b.getEntity('s1', e, { audiences: ['public'] }).activeFacts, []);
    // search 回傳的是陣列（每筆有 kind、id）：撤回之後一筆都不該有（對照：撤回之前查得到 f2，見上面）
    assert.deepEqual(b.search('s1', '知道', { audiences: ['public'] }), []);
    assert.deepEqual(b.listConflicts('s1', { status: 'pending', audiences: everyone(b) }).map((c) => c.conflictId).sort(), heldIds);
    assert.equal(b.db.prepare("SELECT COUNT(*) AS n FROM facts f WHERE f.object_kind = 'fact' AND NOT EXISTS (SELECT 1 FROM facts g WHERE g.id = f.object_ref)").get().n, 0);
    b.close();
    // 對照：沒有決議時（B 的程式），整條鏈照常生效，一筆衝突都沒有
    const free = assertThreeWay([...base, ...written]);
    assert.deepEqual([factIds(free), free.conflicts], [['f1', 'f2old', 'f4old', ids.f2, ids.f3, ids.f3old].sort(), []]);
  } finally { delete REF_KINDS.demo; }
  // 決議之後才寫的版本 1 引用（排在決議後面）：上游已經結案成不採用，一樣跟著擱置
  const after = v1('f5old', 9000000, { predicate: '知道', objectFact: 'f1' }, 'B');
  after.hlc = `${String(Date.now() + 60000).padStart(13, '0')}-0000-B`;
  const d5 = assertThreeWay([...base, decision, after], { late: [after.id] });
  assert.deepEqual([d5.facts, d5.conflicts.find((c) => c.id === after.id)?.kind, d5.conflicts.find((c) => c.id === after.id)?.against], [[], 'fact_ref_held', f1.id]);
  // 版本 1 引用的事實從來不存在：照舊寫入、不擱置（歷史語意不變）
  const d0 = assertThreeWay([...baseOps(), v1('g1', 20, { predicate: '知道', objectFact: '沒有這條' }), v1('g2', 21, { objectText: '城裡', validFrom: 't1', supersedes: ['也沒有'] })]);
  assert.deepEqual([factIds(d0), d0.conflicts], [['g1', 'g2'], []]);
  // 還在待決定（沒下決議）也一樣跟著擱置；改採後到者：上游還沒生效就維持待決定
  const d1 = assertThreeWay([...base, pick(f2old.id, 'take_second', 40)], { late: [f1.id] });
  assert.deepEqual(d1.conflicts.map((c) => [c.id, c.kind, c.status, c.against]).sort((x, y) => (x[0] < y[0] ? -1 : 1)),
    [[f2old.id, 'fact_ref_held', 'pending', f1.id], [supOld.id, 'fact_ref_held', 'pending', f1.id], [f1.id, 'fact_kind_unknown', 'pending', null]]);
});

// ---- Store ----
test('Store：社交空間的操作維持版本 1（object 是實體、事實、文字時換成舊欄位），敘事單位與時間點不接受', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 'chat', name: '聊天', kind: 'social', timeAxis: 'date' });
  const 甲 = s.upsertEntity('chat', { type: 'person', name: '甲某' }).entityId;
  const 乙 = s.upsertEntity('chat', { type: 'person', name: '乙某' }).entityId;
  const base = { validFrom: '2026-01-01', audience: 'public', author: 't' };
  const f = s.remember('chat', { ...base, subject: { kind: 'entity', id: 甲 }, predicate: '認識', object: { kind: 'entity', id: 乙 } }).factId;
  assert.equal(JSON.stringify(lastOp(s)), JSON.stringify({ id: lastOp(s).id, dev: s.device, hlc: lastOp(s).hlc, type: 'remember', space: 'chat',
    data: { factId: f, subjectId: 甲, predicate: '認識', validFrom: '2026-01-01', audience: 'public', author: 't', objectEntity: 乙 } }));
  const g = s.remember('chat', { ...base, subjectId: 乙, predicate: '知道', object: { kind: 'fact', id: f } }).factId;
  assert.deepEqual([lastOp(s).v, lastOp(s).data.objectFact, lastOp(s).data.object], [undefined, f, undefined]);
  s.remember('chat', { ...base, subjectId: 乙, predicate: '喜歡', object: { kind: 'text', text: '茶' } });
  assert.deepEqual([lastOp(s).v, lastOp(s).data.objectText], [undefined, '茶']);
  assert.ok(s.oplog.readAll().every((o) => !('v' in o)));
  const rows = s.db.prepare('SELECT id, subject_kind, object_kind, object_ref FROM facts ORDER BY hlc').all().map((r) => Object.values(r));
  assert.deepEqual(rows.slice(0, 2), [[f, 'entity', 'entity', 乙], [g, 'entity', 'fact', f]]);
  const n = lines(s);
  assert.throws(() => s.remember('chat', { ...base, subjectId: 甲, predicate: '預計收於', object: { kind: 'time_point', id: 't1' } }), /找不到|小說空間/);
  assert.throws(() => s.remember('chat', { ...base, subject: { kind: 'unit', id: 'c1' }, predicate: '揭露', objectText: '甲' }), /找不到|小說空間/);
  assert.throws(() => s.remember('chat', { ...base, subjectId: 甲, predicate: '認識', object: { kind: 'entity', id: '沒有這個人' } }), /找不到/);
  assert.throws(() => s.remember('沒有這個空間', { ...base, subjectId: 甲, predicate: '認識', object: { kind: 'text', text: '甲' } }), /找不到空間/);
  assert.equal(lines(s), n);
  s.close();
});

test('Store：主體是單位、客體用舊欄位給，寫出的操作一律用 object；時間倒置在寫入前就拒絕；同類事實只比同一個單位', () => {
  const { s, 甲, c1 } = story();
  // 單位的 id 跟實體的 id 相同也不會混在一起
  const twin = s.createUnit('s1', { id: 甲, parent: s.listUnits('s1', { parent: null })[0].id, kind: '章', title: '跟甲同 id 的章' });
  const fe = s.remember('s1', { subjectId: 甲, predicate: '狀態', objectText: '人物的事', audience: 'public', author: 't' }).factId;
  const r1 = s.remember('s1', { subject: { kind: 'unit', id: twin }, predicate: '狀態', objectText: '初稿', audience: 'public', author: 't' });
  assert.deepEqual(r1.sameKindActive, []);
  assert.deepEqual(lastOp(s).data.object, { kind: 'text', text: '初稿' });
  assert.equal('objectText' in lastOp(s).data, false);
  const r2 = s.remember('s1', { subject: { kind: 'unit', id: twin }, predicate: '狀態', objectEntity: 甲, audience: 'public', author: 't' });
  assert.deepEqual(r2.sameKindActive, [{ factId: r1.factId, predicate: '狀態', object: '初稿' }]);
  assert.deepEqual(lastOp(s).data.object, { kind: 'entity', id: 甲 });
  const r3 = s.remember('s1', { subjectId: 甲, predicate: '狀態', object: { kind: 'unit', id: c1 }, audience: 'public', author: 't' });
  assert.deepEqual(r3.sameKindActive, [{ factId: fe, predicate: '狀態', object: '人物的事' }]);
  // 人物的查詢不含主體是單位的事實；單位的查詢不含人物的
  const mine = s.getEntity('s1', 甲, { audiences: ['public'] }).activeFacts.map((f) => f.id).sort();
  assert.deepEqual(mine, [fe, r3.factId].sort());
  assert.deepEqual(s.getUnit('s1', twin, { audiences: ['public'] }).facts.map((f) => f.id), [r1.factId, r2.factId]);
  assert.deepEqual(s.timeline('s1', { entityId: 甲, audiences: ['public'] }).map((f) => f.id).sort(), [fe, r2.factId, r3.factId].sort());
  const hit = s.search('s1', '初稿', { audiences: ['public'] });
  assert.deepEqual(hit.map((h) => [h.kind, h.id, h.entityId]), [['fact', r1.factId, null]]);
  assert.ok(!s.recall('s1', { names: ['甲某'], audiences: ['public'] }).text.includes('初稿'));
  const n = lines(s);
  assert.throws(() => s.remember('s1', { subjectId: 甲, predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't5', validTo: 't2', audience: 'public', author: 't' }), /時間範圍不對/);
  assert.throws(() => s.remember('s1', { subject: { kind: 'unit', id: c1 }, predicate: '狀態', objectText: '甲', objectEntity: 甲, audience: 'public', author: 't' }), /只能給一個/);
  assert.equal(lines(s), n);
  s.close();
});

test('getUnit：在場者附名稱、work 篩選、at 與可見範圍篩選；找不到或在別的空間回 null', () => {
  const { s, 甲, w, c1 } = story();
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙某' }).entityId;
  s.updateUnit('s1', c1, { present: [甲, 乙] });
  const w2 = s.createUnit('s1', { kind: 'work', title: '另一部作品' });
  s.createSpace({ id: 's2', name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] });
  const far = s.createUnit('s2', { kind: 'work', title: '別的空間的作品' });
  const f1 = s.remember('s1', { subjectId: 甲, predicate: '出現在', object: { kind: 'unit', id: c1 }, validFrom: 't2', validTo: 't5', audience: 'public', author: 't' }).factId;
  const f2 = s.remember('s1', { subject: { kind: 'unit', id: c1 }, predicate: '適用於', object: { kind: 'entity', id: 乙 }, validFrom: 't4', audience: 'person:乙', author: 't' }).factId;
  const got = (opts) => s.getUnit('s1', c1, opts);
  assert.deepEqual(got({ audiences: ['public'] }).present, [{ id: 甲, name: '甲某' }, { id: 乙, name: '乙某' }]);
  assert.deepEqual(got({ audiences: ['public'] }).facts.map((f) => f.id), []); // 現在：f1 已失效、f2 看不到
  assert.deepEqual(got({ audiences: ['public'], at: 't3' }).facts.map((f) => f.id), [f1]);
  assert.deepEqual(got({ audiences: ['public', 'person:乙'], at: 't4' }).facts.map((f) => f.id), [f1, f2]);
  assert.deepEqual(got({ audiences: ['public', 'person:乙'], at: 't1' }).facts.map((f) => f.id), []);
  assert.deepEqual(got({ audiences: ['public', 'person:乙'] }).facts.map((f) => f.id), [f2]);
  assert.equal(got({ audiences: ['public'], work: w }).unit.id, c1);
  assert.equal(got({ audiences: ['public'], work: w2 }), null);
  assert.equal(s.getUnit('s1', w, { audiences: ['public'], work: w }).unit.kind, 'work');
  assert.equal(s.getUnit('s1', far, { audiences: ['public'] }), null);
  assert.equal(s.getUnit('s1', '沒有這個單位', { audiences: ['public'] }), null);
  assert.equal(s.getUnit('s2', far, { audiences: ['public'] }).unit.title, '別的空間的作品');
  assert.throws(() => s.getUnit('s1', c1, {}), /getUnit 要指定能看哪些可見範圍/);
  assert.throws(() => s.getUnit('沒有這個空間', c1, { audiences: ['public'] }), /找不到空間/);
  s.close();
});

// ---- 時間引用的入口清單 ----
// TIME_REF_OPS 列出所有會寫時間引用的版本 2 操作類型。清單裡每一種都要有「引用的點已被另一台移除，套用時擱置、不略過」的案例；
// 新增一種卻沒在這裡補案例，這個測試會失敗。
test('時間引用的入口清單：每一種版本 2 操作引用的點被另一台移除時都擱置成待決定衝突', () => {
  const gone = rm('t3', seedNode(3), 20, 'A');
  const withUnit = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c', 'w', '章', 'g', 11)];
  const CASES = {
    create_route: () => [baseOps(), [['forkAt', mkOp('create_route', { routeId: 'r1', name: '乙線', forkAt: 't3', forkAtGen: seedNode(3) }, 21, { dev: 'B', v: 6 })]]],
    create_unit: () => [[...baseOps(), cu('w', null, 'work', 'a', 10)], [
      ['timeFrom', cu('x', 'w', '章', 'g', 21, { timeFrom: 't3' }, 'B')], ['timeTo', cu('x', 'w', '章', 'g', 21, { timeTo: 't3' }, 'B')]]],
    update_unit: () => [withUnit, ['time_from', 'time_to'].map((field) => [field,
      mkOp('update_unit', { unitId: 'c', unitGen: GEN.c, field, value: 't3' }, 21, { dev: 'B', v: 2 })])],
    remember: () => [baseOps(), [
      ['validFrom', rf('f1', 21, { object: { kind: 'text', text: '城裡' }, validFrom: 't3' }, 'B')],
      ['validTo', rf('f1', 21, { object: { kind: 'text', text: '城裡' }, validTo: 't3' }, 'B')],
      ['客體', tpFact('f1', 't3', seedNode(3), 21)]]],
    log_episode: () => [baseOps(), [['at', mkOp('log_episode', { episodeId: 'ep1', at: 't3', atGen: seedNode(3), source: '對話', audience: 'public', body: '甲說了一段話' }, 21, { dev: 'B', v: 2 })]]],
    invalidate: () => { const f = rf('f1', 15, { object: { kind: 'text', text: '城裡' } }); return [[...baseOps(), f], [['at', mkOp('invalidate', { factId: 'f1', factGen: f.id, at: 't3', atGen: seedNode(3) }, 21, { dev: 'B', v: 2 })]]]; },
    // 7b：supersede 的 at、新事實的 validTo
    supersede: () => {
      const f = rf('f1', 15, { object: { kind: 'text', text: '城裡' } });
      const sup = (at, extra) => mkOp('supersede', { oldFactId: 'f1', oldFactGen: f.id, at, atGen: seedNode(Number(at.slice(1))), route: null,
        fact: { factId: 'f2', subjectId: 'e1', predicate: '相關', object: { kind: 'text', text: '山上' }, audience: 'public', ...extra } }, 21, { dev: 'B', v: 2 });
      return [[...baseOps(), f], [['at', sup('t3')], ['新事實的 validTo', sup('t2', { validTo: 't3', validToGen: seedNode(3) })]]];
    },
    // Task 8：correct 的新事實的 validFrom（明給）、validTo
    correct: () => {
      const f = rf('f1', 15, { object: { kind: 'text', text: '城裡' } });
      const c = (extra) => mkOp('correct', { oldFactId: 'f1', oldFactGen: f.id, reason: '寫錯', audience: 'public',
        fact: { factId: 'f2', subjectId: 'e1', predicate: '相關', object: { kind: 'text', text: '山上' }, audience: 'public', canon: 'proposed', ...extra } }, 21, { dev: 'B', v: 4 });
      return [[...baseOps(), f], [['新事實的 validFrom', c({ validFrom: 't3', validFromGen: seedNode(3) })], ['新事實的 validTo', c({ validTo: 't3', validToGen: seedNode(3) })]]];
    },
  };
  assert.deepEqual(Object.keys(CASES).sort(), [...TIME_REF_OPS].sort());
  for (const [type, make] of Object.entries(CASES)) {
    const [base, variants] = make();
    for (const [name, op] of variants) {
      assert.equal(op.type, type);
      const d = assertThreeWay([...base, gone, op], { late: [gone.id] });
      assert.deepEqual(d.conflicts.map((c) => [c.id, c.status]), [[op.id, 'pending']], `${type} 的 ${name}`);
      assert.match(d.conflicts[0].kind, /time_missing$/, `${type} 的 ${name}`);
    }
  }
});

// ---- 資料表 ----
test('facts 的新欄位與索引：object_kind 不設 CHECK；結構指紋變了的舊庫會重播出新欄位', () => {
  const { s, 甲, c1, cfg } = story();
  s.remember('s1', { subjectId: 甲, predicate: '出現在', object: { kind: 'unit', id: c1 }, audience: 'public', author: 't' });
  const cols = s.db.prepare('PRAGMA table_info(facts)').all().map((c) => [c.name, c.dflt_value]);
  for (const want of [['subject_kind', "'entity'"], ['object_kind', null], ['object_ref', null], ['created_op', null]]) {
    assert.ok(cols.some((c) => c[0] === want[0] && c[1] === want[1]), want[0]);
  }
  assert.deepEqual(s.db.prepare("PRAGMA index_info('facts_object')").all().map((c) => c.name), ['object_kind', 'object_ref']);
  assert.ok(!/CHECK/i.test(s.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'facts'").get().sql));
  // 模擬加欄之前的開發中版本建的庫：facts 沒有新欄位、指紋是舊的。重開後清空重播，新欄位有值，向量還在。
  s.db.prepare('INSERT INTO vectors(ref_id, kind, model, dim, vec) VALUES (?,?,?,?,?)').run('e1', 'entity', '示範模型', 2, new Uint8Array([1, 2]));
  s.db.exec('DROP INDEX facts_object');
  for (const c of ['subject_kind', 'object_kind', 'object_ref', 'created_op']) s.db.exec(`ALTER TABLE facts DROP COLUMN ${c}`);
  s.db.prepare("UPDATE meta SET value = '加欄之前的指紋' WHERE key = 'schema'").run();
  s.close();
  const quietWarn = console.warn; console.warn = () => {};
  let s2;
  try { s2 = openStore(cfg); } finally { console.warn = quietWarn; }
  assert.deepEqual(s2.db.prepare('SELECT subject_kind, object_kind, object_ref FROM facts').all().map((r) => Object.values(r)), [['entity', 'unit', c1]]);
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 1);
  assert.equal(s2.getUnit('s1', c1, { audiences: ['public'] }).facts.length, 1);
  s2.close();
});
