// 敘事單位與作品：書裡的先後、逐欄位較晚者勝、移動的擱置規則、時間引用。
// 牽涉重播的行為一律用 assertThreeWay（換序到達、重開、整份重建三者相同）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, DERIVED } from '../../core/sqlite.mjs';
import { applyOp } from '../../core/apply.mjs';
import { opVersion } from '../../core/registry.mjs';
import { openStore, rebuildAll, catchUp, TABLES } from '../../core/store.mjs';
import { pointRefs } from '../../core/timepoints.mjs';
import { unitOrder, workOf, workChain } from '../../core/units.mjs';
import { mkOp, baseOps, assertThreeWay, dumpDb } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { everyone } from './helpers/everyone.mjs';

const mkdirs = () => {
  const root = mkTmp('units-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};
const opId = (k, dev = 'A') => `op-${dev}-${String(k).padStart(4, '0')}`;
// 建立身分（gen）：讓單位生效的那筆 create_unit 的操作 id。之後指向這個單位的操作都要帶它（Store 會自動帶）。
// 測試的輔助函式記下每個 id 最近一次 cu() 產生的操作 id，後面的 cu／uu／mu 自動填；要指定別的就用 extra 或參數蓋掉。
const GEN = {};
const cu = (unitId, parent, kind, ord, k, extra = {}, dev = 'A', space = 's1') => {
  const data = { unitId, parent, kind, title: unitId, ord, ...extra };
  if (parent != null && data.parentGen === undefined) data.parentGen = GEN[parent];
  if (data.basedOn != null && data.basedOnGen === undefined) data.basedOnGen = GEN[data.basedOn];
  const op = mkOp('create_unit', data, k, { dev, v: 2, space });
  GEN[unitId] = op.id;
  return op;
};
const uu = (unitId, field, value, k, dev = 'A', gen = GEN[unitId], space = 's1') => mkOp('update_unit', { unitId, unitGen: gen, field, value }, k, { dev, v: 2, space });
// fromPlaced：寫入當下這個單位是誰擺的：還沒移動過是建立它的操作 id（這裡寫 'create' 代表），否則是上一筆生效的移動操作的 id。
const mu = (unitId, parent, fromParent, fromPlaced, ord, k, dev = 'A', gen = GEN[unitId]) => mkOp('move_unit',
  { unitId, unitGen: gen, parent, ...(parent != null ? { parentGen: GEN[parent] } : {}), fromParent, fromPlaced: fromPlaced === 'create' ? gen : fromPlaced, ord }, k, { dev, v: 2 });
const pick = (id, choice, k) => mkOp('resolve_conflict', { conflictId: id, choice }, k, { v: 2 });
const rm = (id, fromNode, k, dev = 'A') => mkOp('remove_time_point', { id, fromNode }, k, { dev, v: 2 });
const mvp = (id, after, fromNode, k, dev = 'A') => mkOp('move_time_point', { id, after, fromNode }, k, { dev, v: 2 });
const seedNode = (i) => `op-A-0001:${i}`; // baseOps 清單裡 t<i> 的節點
const kinds = (d) => d.conflicts.map((c) => [c.id, c.kind, c.status]);
const unit = (d, id) => d.units.find((u) => u.id === id);
const ids = (d) => d.units.map((u) => u.id).sort();
const order = (ops) => { const db = openDb(':memory:'); rebuildAll(db, ops); const out = unitOrder(db, 's1'); db.close(); return out; };
const quiet = (t) => t.mock.method(console, 'warn', () => {});
// 一部作品 w、兩卷 x 與 y
const tree = () => [...baseOps(), cu('w', null, 'work', 'a', 10), cu('x', 'w', '卷', 'g', 11), cu('y', 'w', '卷', 'n', 12)];

// 到達排列：base 先到，tail 的每一種到達順序都一筆一筆補套（catchUp：晚到的較早操作會觸發整份重建），
// 每一種的結果都要跟整份依排序重播相同。回傳那份結果與排列數。
function assertEveryArrival(base, tail) {
  const mem = openDb(':memory:'); rebuildAll(mem, [...base, ...tail]);
  const want = dumpDb(mem); mem.close();
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms(xs.filter((_, j) => j !== i)).map((p) => [x, ...p])));
  const all = perms(tail);
  for (const order of all) {
    const db = openDb(':memory:');
    const have = base.slice();
    rebuildAll(db, have);
    for (const op of order) { have.push(op); catchUp({ db, oplog: { readAll: () => have }, hlc: { observe() {} } }); }
    assert.deepEqual(dumpDb(db), want, `到達順序 ${order.map((o) => o.id).join('、')}`);
    db.close();
  }
  return { d: want, count: all.length };
}

// ---- 計畫指定的測試 ----
test('倒敘：書裡的先後跟故事時間無關', () => {
  const ops = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c2', 'w', '章', 'n', 11, { timeFrom: 't1', timeTo: 't1' }),
    cu('c1', 'w', '章', 'g', 12, { timeFrom: 't9', timeTo: 't9' })];
  assertThreeWay(ops);
  const db = openDb(':memory:'); rebuildAll(db, ops);
  assert.deepEqual(unitOrder(db, 's1'), ['w', 'c1', 'c2']);
});

test('兩台各自移動，合起來成環：後到者擱置，兩個單位都還在', () => {
  const ops = [...tree(),
    mu('x', 'y', 'w', 'create', 'g', 20, 'A'),
    mu('y', 'x', 'w', 'create', 'g', 21, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.equal(d.conflicts.length, 1);
  assert.equal(d.conflicts[0].kind, 'unit_cycle');
  assert.equal(d.conflicts[0].id, ops.at(-1).id);
  assert.equal(unit(d, 'y').parent, 'w');
  assert.equal(unit(d, 'x').parent, 'y');
  assert.deepEqual(order(ops), ['w', 'y', 'x']);
  // 改採後到者：環還在，維持待決定
  const again = [...ops, pick(ops.at(-1).id, 'take_second', 30)];
  const d2 = assertThreeWay(again);
  assert.deepEqual(kinds(d2), [[ops.at(-1).id, 'unit_cycle', 'pending']]);
  assert.equal(unit(d2, 'y').parent, 'w');
});

test('三個單位各自合法的移動合成較長的環（x→y、y→z、z→x）：最後一筆擱置', () => {
  const ops = [...tree(), cu('z', 'w', '卷', 't', 13),
    mu('x', 'y', 'w', 'create', 'g', 20, 'A'), mu('y', 'z', 'w', 'create', 'g', 21, 'B'), mu('z', 'x', 'w', 'create', 'g', 22, 'C')];
  for (const late of [[ops.at(-3).id], [ops.at(-2).id], [ops.at(-1).id]]) {
    const d = assertThreeWay(ops, { late });
    assert.deepEqual(kinds(d), [[opId(22, 'C'), 'unit_cycle', 'pending']]);
    assert.deepEqual([unit(d, 'x').parent, unit(d, 'y').parent, unit(d, 'z').parent], ['y', 'z', 'w']);
  }
});

test('title 較晚者勝並記 overwrites；present 整份較晚者勝；時間戳相同比 JSON 字串', () => {
  const tie = uu('c1', 'status', '乙稿', 31, 'A', opId(11));
  tie.hlc = uu('c1', 'status', '甲稿', 30).hlc; // 同一個 hlc、id 較大而值較小（乙的字碼小於甲）：不能因為後套用就贏
  const ops = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c1', 'w', '章', 'g', 11, { present: ['e1'] }),
    uu('c1', 'title', '甲版', 20, 'A'), uu('c1', 'title', '乙版', 21, 'B'),
    uu('c1', 'present', ['e1', 'e2'], 22, 'A'), uu('c1', 'present', ['e3'], 23, 'B'),
    uu('c1', 'status', '甲稿', 30), tie,
    uu('c1', 'source', '第一卷第三章', 32), uu('c1', 'kind', '場', 33)];
  for (const late of [[], [opId(20)], [opId(22)], [opId(21, 'B'), opId(23, 'B')]]) {
    const d = assertThreeWay(ops, { late });
    const c1 = unit(d, 'c1');
    assert.equal(c1.title, '乙版');
    assert.equal(c1.present_json, '["e3"]');
    assert.equal(c1.status, '甲稿');
    assert.deepEqual([c1.source, c1.kind, c1.ord], ['第一卷第三章', '場', 'g']);
    const ow = d.overwrites.filter((o) => o.entity_id === 'c1').map((o) => [o.field, o.old_value, o.new_value]);
    assert.deepEqual(ow.filter((o) => o[0] === 'unit.title'), [['unit.title', 'c1', '甲版'], ['unit.title', '甲版', '乙版']]);
    assert.deepEqual(ow.filter((o) => o[0] === 'unit.present'), [['unit.present', '["e1"]', '["e1","e2"]'], ['unit.present', '["e1","e2"]', '["e3"]']]);
    assert.deepEqual(ow.filter((o) => o[0] === 'unit.status'), [['unit.status', '乙稿', '甲稿']]);
    assert.deepEqual(d.unit_fields.filter((f) => f.field === 'title').map((f) => f.hlc), [ops[8].hlc]);
    assert.deepEqual(d.conflicts, []);
  }
});

test('最上層不是 work、非最上層是 work、route 非空、time_from 晚於 time_to：Store 丟錯；直接重播同樣的操作被略過並警告（倒置的那筆擱置）', (t) => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2'] });
  const w = s.createUnit('s1', { kind: 'work', title: '示範作品' });
  const n = s.oplog.readAll().length;
  assert.throws(() => s.createUnit('s1', { kind: '卷', title: '第一卷' }), /最上層.*work/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: 'work', title: '作品裡的作品' }), /work.*最上層/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '支線章', route: 'r1' }), /路線在第 2 步才開放/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '倒著的章', timeFrom: 't2', timeTo: 't1' }), /時間範圍不對.*晚於/);
  assert.equal(s.oplog.readAll().length, n);
  assert.deepEqual(s.listUnits('s1').map((u) => u.id), [w]);
  s.close();

  const warn = quiet(t);
  const bad = [cu('v', null, '卷', 'g', 11), cu('w2', 'w', 'work', 'g', 12), cu('c', 'w', '章', 'g', 13, { route: 'r1' })];
  const ops = [...baseOps(), cu('w', null, 'work', 'a', 10), ...bad, cu('c9', 'w', '章', 'n', 14, { timeFrom: 't2', timeTo: 't1' })];
  const d = assertThreeWay(ops);
  assert.deepEqual(ids(d), ['w']);
  const msgs = warn.mock.calls.map((c) => String(c.arguments[0]));
  for (const [op, re] of [[bad[0], /最上層/], [bad[1], /最上層/], [bad[2], /路線在第 2 步才開放/]]) {
    assert.ok(msgs.some((m) => m.includes(`略過無法套用的操作 ${op.id}`) && re.test(m)), `${op.id} 應該被略過並警告`);
  }
  // 倒置：設計沒有規定套用層怎麼處理，先擱置成待決定衝突（資料留著，作者決定）
  assert.deepEqual(kinds(d), [[opId(14), 'unit_time_inverted', 'pending']]);
});

test('被單位引用的時間點不能移除', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2', 't3'] });
  s.insertTimePoint('s1', { id: 'x', after: 't1' });
  const w = s.createUnit('s1', { kind: 'work', title: '示範作品' });
  s.createUnit('s1', { parent: w, kind: '章', title: '第一章', timeFrom: 'x', timeTo: 't2' });
  assert.equal(pointRefs(s.db, 's1', 'x'), 1);
  const n = s.oplog.readAll().length;
  assert.throws(() => s.removeTimePoint('s1', 'x'), /這個時間點已被引用，不能移除：x/);
  assert.throws(() => s.removeTimePoint('s1', 't2'), /這個時間點已被引用，不能移除：t2/);
  assert.throws(() => s.moveTimePoint('s1', 'x', { after: 't2' }), /敘事單位.*晚於/);
  assert.equal(s.oplog.readAll().length, n);
  s.removeTimePoint('s1', 't3');
  s.close();

  // 重播版本：一台建立引用 t3 的單位，另一台沒看到就移除 t3，移除排在後面：擱置
  const ops = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c1', 'w', '章', 'g', 11, { timeFrom: 't3', timeTo: 't4' }, 'A'),
    rm('t3', seedNode(3), 12, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.deepEqual(kinds(d), [[opId(12, 'B'), 'time_point_violation', 'pending']]);
  assert.ok(JSON.parse(d.spaces[0].chapters_json).includes('t3'));
  // 只引用在 time_to 也算
  const ops2 = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c1', 'w', '章', 'g', 11, { timeTo: 't4' }), rm('t4', seedNode(4), 12, 'B')];
  assert.deepEqual(kinds(assertThreeWay(ops2)), [[opId(12, 'B'), 'time_point_violation', 'pending']]);
});

test('workChain：W2 based_on W1 得 [W2, W1]', () => {
  const ops = [...baseOps(), cu('W1', null, 'work', 'a', 10), cu('W2', null, 'work', 'g', 11, { basedOn: 'W1' }),
    cu('W3', null, 'work', 'n', 12, { basedOn: 'W2' }), cu('卷', 'W2', '卷', 'g', 13), cu('章', '卷', '章', 'g', 14)];
  const d = assertThreeWay(ops);
  assert.equal(unit(d, 'W2').based_on, 'W1');
  const db = openDb(':memory:'); rebuildAll(db, ops);
  assert.deepEqual(workChain(db, 'W2'), ['W2', 'W1']);
  assert.deepEqual(workChain(db, 'W3'), ['W3', 'W2', 'W1']);
  assert.deepEqual(workChain(db, 'W1'), ['W1']);
  assert.deepEqual(workChain(db, '沒有'), []);
  assert.equal(workOf(db, '章'), 'W2');
  assert.equal(workOf(db, 'W2'), 'W2');
  assert.equal(workOf(db, '沒有'), null);
  // 資料表被直接寫壞成互指：遇到重複就停，不會跑不完
  db.exec("UPDATE units SET based_on = 'W3' WHERE id = 'W1'");
  assert.deepEqual(workChain(db, 'W2'), ['W2', 'W1', 'W3']);
  db.exec("UPDATE units SET parent = '章' WHERE id = 'W2'");
  assert.equal(workOf(db, '章'), null);
  db.close();
});

// ---- 書裡的先後 ----
test('unitOrder：前序走訪，同層依 ord、再依 id；多部作品、多層', () => {
  const ops = [...baseOps(), cu('w2', null, 'work', 'n', 10), cu('w1', null, 'work', 'g', 11),
    cu('b', 'w1', '卷', 'n', 12), cu('a', 'w1', '卷', 'g', 13), cu('a2', 'a', '章', 'n', 14), cu('a1', 'a', '章', 'g', 15),
    cu('同鍵乙', 'w2', '章', 'g', 16, {}, 'B'), cu('同鍵甲', 'w2', '章', 'g', 17, {}, 'A'), cu('s1', 'a1', '場', 'g', 18)];
  assert.deepEqual(order(ops), ['w1', 'a', 'a1', 's1', 'a2', 'b', 'w2', '同鍵乙', '同鍵甲']); // 乙（U+4E59）的字碼小於甲（U+7532）
  const db = openDb(':memory:'); rebuildAll(db, ops);
  assert.deepEqual(unitOrder(db, '別的空間'), []);
  db.close();
});

// ---- 移動 ----
test('兩台各自把同一個單位移到不同上層：後到者擱置成 unit_moved；改採後到者就照它移', () => {
  const ops = [...tree(), cu('c', 'w', '章', 't', 13),
    mu('c', 'x', 'w', 'create', 'g', 20, 'A'), mu('c', 'y', 'w', 'create', 'g', 21, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.deepEqual(kinds(d), [[opId(21, 'B'), 'unit_moved', 'pending']]);
  assert.equal(d.conflicts[0].against, opId(20));
  assert.equal(unit(d, 'c').parent, 'x');
  const d2 = assertThreeWay([...ops, pick(opId(21, 'B'), 'take_second', 30)]);
  assert.deepEqual(kinds(d2), [[opId(21, 'B'), 'unit_moved', 'resolved']]);
  assert.deepEqual([unit(d2, 'c').parent, unit(d2, 'c').placed_op], ['y', opId(21, 'B')]);
  const d3 = assertThreeWay([...ops, pick(opId(21, 'B'), 'keep_first', 30)]);
  assert.equal(unit(d3, 'c').parent, 'x');
  assert.deepEqual(kinds(d3), [[opId(21, 'B'), 'unit_moved', 'resolved']]);
});

test('一台把單位移走又移回原來的上層，另一台從原處移走：後到者擱置（比的是哪一筆操作擺的，不只比上層）', () => {
  const ops = [...tree(), cu('c', 'w', '章', 't', 13),
    mu('c', 'x', 'w', 'create', 'g', 20, 'A'), mu('c', 'w', 'x', opId(20), 'k', 21, 'A'),
    mu('c', 'y', 'w', 'create', 'g', 22, 'B')];
  const d = assertThreeWay(ops, { late: [opId(20), opId(21)] });
  assert.deepEqual(kinds(d), [[opId(22, 'B'), 'unit_moved', 'pending']]);
  assert.deepEqual([unit(d, 'c').parent, unit(d, 'c').ord], ['w', 'k']);
});

test('同一個上層裡調順序也是移動：兩台各自調同一個單位，後到者擱置；沒帶 fromPlaced 的移動擱置', () => {
  const ops = [...tree(), mu('x', 'w', 'w', 'create', 't', 20, 'A'), mu('x', 'w', 'w', 'create', 'c', 21, 'B'),
    mkOp('move_unit', { unitId: 'y', unitGen: opId(12), parent: 'x', parentGen: opId(11), fromParent: 'w', ord: 'g' }, 22, { v: 2 })];
  const d = assertThreeWay(ops, { late: [opId(20)] });
  assert.deepEqual(kinds(d), [[opId(22), 'unit_moved', 'pending'], [opId(21, 'B'), 'unit_moved', 'pending']]);
  assert.equal(unit(d, 'x').ord, 't');
  assert.deepEqual(order(ops), ['w', 'y', 'x']);
  // fromPlaced 對、fromParent 不對（寫的人看到的上層不是現在的上層）：一樣擱置
  const wrong = [...tree(), mu('x', 'y', '別的上層', 'create', 'g', 20)];
  assert.deepEqual(kinds(assertThreeWay(wrong)), [[opId(20), 'unit_moved', 'pending']]);
});

test('同一台連續移動同一個單位：帶上一筆的識別，全部生效', () => {
  const ops = [...tree(), mu('x', 'y', 'w', 'create', 'g', 20), mu('x', 'w', 'y', opId(20), 'c', 21), mu('x', 'w', 'w', opId(21), 't', 22)];
  const d = assertThreeWay(ops);
  assert.deepEqual(d.conflicts, []);
  assert.deepEqual(order(ops), ['w', 'y', 'x']);
});

test('移動的資料有誤：對象或新上層不存在、移到自己底下、把作品移到別人底下、移到最上層、排序鍵不合法，略過並警告', (t) => {
  const warn = quiet(t);
  const bad = [mu('沒有', 'w', 'w', 'create', 'g', 20), mu('x', '沒有', 'w', 'create', 'g', 21), mu('x', 'x', 'w', 'create', 'g', 22),
    mu('w', 'x', null, 'create', 'g', 23), mu('x', null, 'w', 'create', 'g', 24), mu('x', 'y', 'w', 'create', 'a0', 25),
    mu('x', 'y', 'w', 'create', 'G', 26)];
  const ops = [...tree(), ...bad];
  const d = assertThreeWay(ops);
  assert.deepEqual(d.conflicts, []);
  assert.deepEqual([unit(d, 'x').parent, unit(d, 'w').parent], ['w', null]);
  assert.equal(warn.mock.calls.filter((c) => /略過無法套用的操作/.test(String(c.arguments[0]))).length >= bad.length, true);
});

// ---- 建立 ----
test('同一個 id 被兩台各自建立：內容相同視為同一筆；不同則後到者擱置，而且只能保留先到者', () => {
  const same = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c', 'w', '章', 'g', 11, { timeFrom: 't1' }, 'A'), cu('c', 'w', '章', 'g', 12, { timeFrom: 't1' }, 'B')];
  const d = assertThreeWay(same, { late: [opId(11)] });
  assert.deepEqual(d.conflicts, []);
  assert.deepEqual([unit(d, 'c').placed_op, unit(d, 'c').created_op], [opId(11), opId(11)]);
  assert.deepEqual(d.unit_alias, [{ alias: opId(12, 'B'), unit_id: 'c' }]);
  // B 之後移動、更新它、在它底下建單位（帶的都是 B 自己那筆建立的 id）：內容相同的建立是同一個單位，都生效
  const after = [...same, mu('c', 'w', 'w', 'create', 't', 20, 'B'), uu('c', 'title', '第一章', 21, 'B'), cu('s', 'c', '場', 'g', 22, {}, 'B')];
  for (const late of [[opId(11)], [opId(12, 'B')], [opId(20, 'B'), opId(21, 'B')]]) {
    const moved = assertThreeWay(after, { late });
    assert.deepEqual(moved.conflicts, []);
    assert.deepEqual([unit(moved, 'c').ord, unit(moved, 'c').title, unit(moved, 's').parent], ['t', '第一章', 'c']);
  }
  const diff = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c', 'w', '章', 'g', 11, {}, 'A'),
    mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: opId(10), kind: '章', title: '另一個標題', ord: 'g' }, 12, { dev: 'B', v: 2 })];
  const d2 = assertThreeWay(diff, { late: [opId(11)] });
  assert.deepEqual(kinds(d2), [[opId(12, 'B'), 'unit_clash', 'pending']]);
  assert.equal(unit(d2, 'c').title, 'c');
  const d3 = assertThreeWay([...diff, pick(opId(12, 'B'), 'take_second', 20)]);
  assert.deepEqual(kinds(d3), [[opId(12, 'B'), 'unit_clash', 'pending']]);
  assert.equal(unit(d3, 'c').title, 'c');
  const d4 = assertThreeWay([...diff, pick(opId(12, 'B'), 'keep_first', 20)]);
  assert.deepEqual(kinds(d4), [[opId(12, 'B'), 'unit_clash', 'resolved']]);
});

test('建立的資料有誤：上層不存在、上層在別的空間、basedOn 用在非作品或指向非作品或自己、present 不是陣列或有不存在的實體、排序鍵不合法、社交空間，略過並警告', (t) => {
  quiet(t);
  const other = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] }, 6, { space: 's2' });
  const social = mkOp('create_space', { name: '聊天', kind: 'social', timeAxis: 'date' }, 7, { space: 's3' });
  const ops = [...baseOps(), other, social, cu('w', null, 'work', 'a', 10),
    cu('w別', null, 'work', 'a', 11, { title: '別的空間的作品' }, 'A', 's2'),
    cu('n1', 'w', '卷', 'c', 12),
    cu('c1', '沒有', '章', 'g', 20), cu('c2', 'w別', '章', 'g', 21), cu('c3', 'w', '章', 'g', 22, { basedOn: 'w' }),
    cu('w3', null, 'work', 'g', 23, { basedOn: 'n1' }), cu('w4', null, 'work', 'g', 24, { basedOn: 'w4' }), cu('w5', null, 'work', 'g', 25, { basedOn: '沒有' }),
    cu('c4', 'w', '章', 'g', 26, { present: 'e1' }), cu('c5', 'w', '章', 'g', 27, { present: ['e1', '沒有這個人'] }), cu('c6', 'w', '章', 'g', 28, { present: ['e1', 'e1'] }),
    cu('c7', 'w', '章', 'a0', 29), cu('c8', 'w', '章', '', 30), cu('c9', 'c9', '章', 'g', 31), cu('', 'w', '章', 'g', 32),
    cu('w6', null, 'work', 'g', 33, { basedOn: 'w別' }), cu('c10', 'w', '', 'g', 34), cu('c11', 'w', '章', 'g', 35, { timeFrom: 7 }),
    mkOp('create_unit', { unitId: 'w社', parent: null, kind: 'work', title: '社交空間的作品', ord: 'a' }, 36, { space: 's3', v: 2 }),
    mkOp('create_unit', { unitId: 'w無', parent: null, kind: 'work', title: '不存在的空間', ord: 'a' }, 37, { space: '沒有這個空間', v: 2 }),
    cu('x', 'w', '卷', 'g', 40)];
  const d = assertThreeWay(ops);
  assert.deepEqual(ids(d), ['n1', 'w', 'w別', 'x']);
  assert.deepEqual(d.conflicts, []);
});

// ---- 建立身分：同一個 id 被不同內容建立之後，後續操作不得認錯單位 ----
test('同 id 不同內容：後到那台接著對「自己那個」做的移動、更新、建子單位，都擱置，不套到先到的單位上', () => {
  const mk = (follow) => {
    const ops = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('x', 'w', '章', 'g', 11)];
    const a = mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: opId(10), kind: '章', title: '甲章', ord: 'i' }, 20, { dev: 'A', v: 2 });
    const b = mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: opId(10), kind: '章', title: '乙章', ord: 'i' }, 21, { dev: 'B', v: 2 });
    GEN.c = b.id; // B 看到的是自己那筆
    return [...ops, a, b, ...follow()];
  };
  const cases = {
    移動: () => [mu('c', 'x', 'w', 'create', 'n', 22, 'B')],
    更新: () => [uu('c', 'source', '乙章的出處', 22, 'B')],
    建子單位: () => [cu('s', 'c', '場', 'g', 22, {}, 'B')],
  };
  for (const [name, follow] of Object.entries(cases)) {
    const ops = mk(follow);
    for (const late of [[], [opId(20)], [opId(21, 'B')], [opId(22, 'B')], [opId(20), opId(21, 'B')]]) {
      const d = assertThreeWay(ops, { late });
      const c = unit(d, 'c');
      assert.deepEqual([c.title, c.parent, c.ord, c.source, c.created_op], ['甲章', 'w', 'i', null, opId(20)], name);
      assert.equal(unit(d, 's'), undefined, name);
      assert.deepEqual(kinds(d), [[opId(21, 'B'), 'unit_clash', 'pending'], [opId(22, 'B'), 'unit_ref_held', 'pending']], name);
      assert.equal(d.conflicts[1].against, opId(21, 'B'), name);
    }
  }
  // A 自己對甲章的操作照常生效；B 的那筆改採後到者也不會套上去；決定不建立乙章之後才到的子單位照樣留紀錄
  const ops = mk(() => [uu('c', 'source', '乙章的出處', 22, 'B')]);
  const d = assertThreeWay([...ops, uu('c', 'source', '甲章的出處', 23, 'A', opId(20)), pick(opId(22, 'B'), 'take_second', 30),
    pick(opId(21, 'B'), 'keep_first', 31), cu('s9', 'c', '場', 'g', 40, { parentGen: opId(21, 'B') }, 'B')]);
  assert.equal(unit(d, 'c').source, '甲章的出處');
  assert.equal(unit(d, 's9'), undefined);
  assert.deepEqual(kinds(d), [[opId(21, 'B'), 'unit_clash', 'resolved'], [opId(22, 'B'), 'unit_ref_held', 'pending'], [opId(40, 'B'), 'unit_ref_held', 'pending']]);
});

test('跨空間撞 id：後到那筆建立擱置，它底下的建立、對它的更新、決定不建立之後才到的子單位，都留下待決定紀錄', () => {
  const s2 = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] }, 6, { space: 's2' });
  const a = cu('w', null, 'work', 'a', 10, { title: '甲的作品' }, 'A', 's1');
  const b = cu('w', null, 'work', 'a', 11, { title: '乙的作品' }, 'B', 's2');
  const ops = [...baseOps(), s2, a, b, cu('章', 'w', '章', 'g', 12, {}, 'B', 's2'), uu('w', 'title', '乙的作品（改）', 13, 'B', b.id, 's2'),
    mkOp('resolve_conflict', { conflictId: b.id, choice: 'keep_first' }, 20, { v: 2, space: 's2' }),
    cu('晚到的章', 'w', '章', 'n', 30, { parentGen: b.id }, 'B', 's2')];
  for (const late of [[], [a.id], [opId(30, 'B')], [opId(12, 'B'), opId(13, 'B')], [b.id]]) {
    const d = assertThreeWay(ops, { late });
    assert.deepEqual(d.units.map((u) => [u.id, u.space, u.title]), [['w', 's1', '甲的作品']]);
    assert.deepEqual(kinds(d), [[b.id, 'unit_clash', 'resolved'], [opId(12, 'B'), 'unit_ref_held', 'pending'],
      [opId(13, 'B'), 'unit_ref_held', 'pending'], [opId(30, 'B'), 'unit_ref_held', 'pending']]);
    assert.ok(d.conflicts.every((c) => c.space === 's2'));
  }
});

test('重複的建立也要核對上層的建立身分：撞 id 的上層底下各自建內容相同的子單位，後到那台的子單位與對它的更新都擱置（120 種到達順序）', (t) => {
  quiet(t);
  const base = [...baseOps(), cu('w', null, 'work', 'a', 10)];
  const W = opId(10);
  const mk = (k, dev, data) => mkOp('create_unit', { kind: '章', ord: 'i', ...data }, k, { dev, v: 2 });
  const a20 = mk(20, 'A', { unitId: 'p', parent: 'w', parentGen: W, title: '甲' });
  const b21 = mk(21, 'B', { unitId: 'p', parent: 'w', parentGen: W, title: '乙' });
  const a22 = mk(22, 'A', { unitId: 'c', parent: 'p', parentGen: a20.id, title: 'child' });
  const b23 = mk(23, 'B', { unitId: 'c', parent: 'p', parentGen: b21.id, title: 'child' });
  const b24 = uu('c', 'source', '乙的出處', 24, 'B', b23.id);
  const { d, count } = assertEveryArrival(base, [a20, b21, a22, b23, b24]);
  assert.equal(count, 120);
  assert.deepEqual([unit(d, 'p').title, unit(d, 'c').created_op, unit(d, 'c').source], ['甲', a22.id, null]);
  assert.deepEqual(d.unit_alias, []);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[b21.id, 'unit_clash', 'pending', a20.id],
    [b23.id, 'unit_ref_held', 'pending', b21.id], [b24.id, 'unit_ref_held', 'pending', b23.id]]);
  assertThreeWay([...base, a20, b21, a22, b23, b24], { late: [a20.id, a22.id] });
  // 重複的建立沒帶 parentGen：一樣擱置，不成別名
  const noGen = mk(23, 'B', { unitId: 'c', parent: 'p', title: 'child' });
  const d2 = assertThreeWay([...base, a20, a22, noGen], { late: [a22.id] });
  assert.deepEqual(d2.unit_alias, []);
  assert.deepEqual(kinds(d2), [[noGen.id, 'unit_ref_held', 'pending']]);
  // 作品的重複建立，basedOnGen 對不上：一樣擱置
  const w1b = mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '另一個 w', ord: 'a' }, 11, { dev: 'B', v: 2 });
  const w2a = mkOp('create_unit', { unitId: 'w2', parent: null, kind: 'work', title: 'w2', ord: 'n', basedOn: 'w', basedOnGen: W }, 30, { dev: 'A', v: 2 });
  const w2b = mkOp('create_unit', { unitId: 'w2', parent: null, kind: 'work', title: 'w2', ord: 'n', basedOn: 'w', basedOnGen: w1b.id }, 31, { dev: 'B', v: 2 });
  const w2c = mkOp('create_unit', { unitId: 'w2', parent: null, kind: 'work', title: 'w2', ord: 'n', basedOn: 'w' }, 32, { dev: 'C', v: 2 });
  const d3 = assertThreeWay([...base, w1b, w2a, w2b, w2c], { late: [w2a.id] });
  assert.deepEqual(d3.unit_alias, []);
  assert.deepEqual(d3.conflicts.map((c) => [c.id, c.kind, c.against]), [[w1b.id, 'unit_clash', W], [w2b.id, 'unit_ref_held', w1b.id], [w2c.id, 'unit_ref_held', W]]);
  // 對照：上層帶的是別名（內容相同的重複建立），子單位的重複建立照樣併成同一筆
  const a21 = mk(21, 'B', { unitId: 'p', parent: 'w', parentGen: W, title: '甲' });
  const c23 = mk(23, 'B', { unitId: 'c', parent: 'p', parentGen: a21.id, title: 'child' });
  const d4 = assertThreeWay([...base, a20, a21, a22, c23, uu('c', 'source', '乙的出處', 24, 'B', c23.id)], { late: [a20.id] });
  assert.deepEqual(d4.conflicts, []);
  assert.deepEqual(d4.unit_alias, [{ alias: a21.id, unit_id: 'p' }, { alias: c23.id, unit_id: 'c' }]);
  assert.equal(unit(d4, 'c').source, '乙的出處');
});

test('是不是同一筆建立，比的是建立當時寫的內容，不看單位後來被改成什麼樣（24 種到達順序）', (t) => {
  quiet(t);
  const base = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('x', 'w', '卷', 'g', 11)];
  const W = opId(10);
  const mk = (k, dev, data) => mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: W, kind: '章', title: 'same', ord: 'i', ...data }, k, { dev, v: 2 });
  // 漏報的方向：原始內容不同，被另一台改到碰巧相同。後到的建立擱置，它之後的更新跟著擱置
  const a20 = mk(20, 'A', { source: '甲' });
  const c21 = uu('c', 'source', '乙', 21, 'C', a20.id);
  const b22 = mk(22, 'B', { source: '乙' });
  const b23 = uu('c', 'title', '乙改的標題', 23, 'B', b22.id);
  const { d, count } = assertEveryArrival(base, [a20, c21, b22, b23]);
  assert.equal(count, 24);
  assert.deepEqual([unit(d, 'c').title, unit(d, 'c').source, unit(d, 'c').created_op], ['same', '乙', a20.id]);
  assert.deepEqual(d.unit_alias, []);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status, c.against]), [[b22.id, 'unit_clash', 'pending', a20.id], [b23.id, 'unit_ref_held', 'pending', b22.id]]);
  assertThreeWay([...base, a20, c21, b22, b23], { late: [a20.id, c21.id] });
  // 誤報的方向：原始內容相同，先到的已經被改過、被移動過。後到的建立照樣是同一筆，它之後的更新生效
  const same = mk(22, 'B', { source: '甲' });
  const moved = mkOp('move_unit', { unitId: 'c', unitGen: a20.id, parent: 'x', parentGen: opId(11), fromParent: 'w', fromPlaced: a20.id, ord: 'i' }, 21, { dev: 'A', v: 2 });
  const upd = uu('c', 'title', '乙改的標題', 23, 'B', same.id);
  const r2 = assertEveryArrival(base, [a20, c21, moved, same, upd]);
  assert.deepEqual(r2.d.conflicts, []);
  assert.deepEqual(r2.d.unit_alias, [{ alias: same.id, unit_id: 'c' }]);
  assert.deepEqual([unit(r2.d, 'c').title, unit(r2.d, 'c').source, unit(r2.d, 'c').parent], ['乙改的標題', '乙', 'x']);
  // 每個建立欄位都算進去：任何一個不同就不是同一筆
  const full = { source: '甲', status: '草稿', timeFrom: 't1', timeTo: 't2', present: ['e1', 'e2'] };
  const first = mk(20, 'A', full);
  for (const [name, change] of Object.entries({ title: { title: '別的' }, kind: { kind: '場' }, source: { source: '丙' }, status: { status: '定稿' },
    timeFrom: { timeFrom: 't0' }, timeTo: { timeTo: 't3' }, present: { present: ['e1'] }, present的順序: { present: ['e2', 'e1'] }, parent: { parent: 'x', parentGen: opId(11) } })) {
    const other = mk(21, 'B', { ...full, ...change });
    const dd = assertThreeWay([...base, first, other], { late: [first.id] });
    assert.deepEqual(kinds(dd), [[other.id, 'unit_clash', 'pending']], name);
    assert.deepEqual(dd.unit_alias, [], name);
  }
  // 排序鍵不算：其餘相同就是同一筆，位置以先到者為準
  const ordOnly = mk(21, 'B', { ...full, ord: 'q' });
  const d5 = assertThreeWay([...base, first, ordOnly], { late: [first.id] });
  assert.deepEqual(d5.conflicts, []);
  assert.deepEqual([d5.unit_alias, unit(d5, 'c').ord], [[{ alias: ordOnly.id, unit_id: 'c' }], 'i']);
  // basedOn 也算：一筆有、一筆沒有，不是同一筆
  const v1 = mkOp('create_unit', { unitId: 'v', parent: null, kind: 'work', title: 'v', ord: 'n', basedOn: 'w', basedOnGen: W }, 20, { dev: 'A', v: 2 });
  const v2 = mkOp('create_unit', { unitId: 'v', parent: null, kind: 'work', title: 'v', ord: 'n' }, 21, { dev: 'B', v: 2 });
  assert.deepEqual(kinds(assertThreeWay([...base, v1, v2], { late: [v1.id] })), [[v2.id, 'unit_clash', 'pending']]);
  // 空間也算：另一個空間用同一個 id 建內容一模一樣的作品，不是同一筆
  const s2 = mkOp('create_space', { name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] }, 6, { space: 's2' });
  const z1 = mkOp('create_unit', { unitId: 'z', parent: null, kind: 'work', title: 'z', ord: 'n' }, 20, { dev: 'A', v: 2 });
  const z2 = mkOp('create_unit', { unitId: 'z', parent: null, kind: 'work', title: 'z', ord: 'n' }, 21, { dev: 'B', v: 2, space: 's2' });
  const d6 = assertThreeWay([...base, s2, z1, z2], { late: [z1.id] });
  assert.deepEqual([kinds(d6), d6.unit_alias, unit(d6, 'z').space], [[[z2.id, 'unit_clash', 'pending']], [], 's1']);
});

test('兩筆建立只差在排序鍵：併成同一筆、位置採先到者的，後到者想要的位置在 overwrites 留一筆（每一種到達順序都一樣）', (t) => {
  quiet(t);
  const base = tree(); // w 底下 x（g）、y（n）
  const W = opId(10);
  const mk = (k, dev, ord) => mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: W, kind: '章', title: 'c', ord }, k, { dev, v: 2 });
  const a = mk(20, 'A', 'i'); // 甲：排在 x 與 y 之間
  const b = mk(21, 'B', 'q'); // 乙：排在 y 之後
  const note = { id: `${b.id}:unit:create_ord`, entity_id: 'c', field: 'unit.create_ord', old_value: JSON.stringify({ op: b.id, ord: 'q' }),
    new_value: JSON.stringify({ op: a.id, ord: 'i' }), hlc: b.hlc };
  const r1 = assertEveryArrival(base, [a, b]);
  assert.deepEqual([r1.count, r1.d.conflicts, r1.d.unit_alias, r1.d.overwrites], [2, [], [{ alias: b.id, unit_id: 'c' }], [note]]);
  assert.deepEqual(order([...base, a, b]), ['w', 'x', 'c', 'y']);
  assertThreeWay([...base, a, b], { late: [a.id] });
  // 先到的那筆之後被移動過：比的還是兩筆建立寫的排序鍵；乙之後用自己的建立身分更新照常生效
  const moved = mkOp('move_unit', { unitId: 'c', unitGen: a.id, parent: 'x', parentGen: opId(11), fromParent: 'w', fromPlaced: a.id, ord: 'q' }, 22, { dev: 'A', v: 2 });
  const upd = uu('c', 'status', '草稿', 23, 'B', b.id);
  const r2 = assertEveryArrival(base, [a, b, moved, upd]);
  assert.deepEqual([r2.count, r2.d.conflicts, r2.d.overwrites], [24, [], [note]]);
  assert.deepEqual([unit(r2.d, 'c').parent, unit(r2.d, 'c').ord, unit(r2.d, 'c').status], ['x', 'q', '草稿']);
  // 移動比乙的建立早（依排序）：乙寫的排序鍵碰巧等於移動後的，還是記一筆（先到那筆建立寫的是 i）
  const early = mkOp('move_unit', { ...moved.data }, 20, { dev: 'C', v: 2 }); // hlc 介於 a 與 b 之間（同一個序號，裝置 C 排在 A 之後）
  const r3 = assertEveryArrival(base, [a, early, b]);
  assert.deepEqual([r3.d.conflicts, r3.d.overwrites, unit(r3.d, 'c').ord], [[], [note], 'q']);
  // 排序鍵相同：不記；三台各建、兩台不同：各記各的
  const same = assertEveryArrival(base, [a, mk(21, 'B', 'i')]);
  assert.deepEqual([same.d.overwrites, same.d.unit_alias.length], [[], 1]);
  const c3 = mk(22, 'C', 'i');
  const three = assertEveryArrival(base, [a, b, c3]);
  assert.deepEqual([three.d.overwrites, three.d.unit_alias.map((x) => x.alias)], [[note], [b.id, c3.id]]);
});

test('沒帶建立身分、或帶錯的操作：不套用，擱置成 unit_ref_held（改採後到者也不套）', () => {
  const ops = [...tree(), mkOp('update_unit', { unitId: 'x', field: 'title', value: '沒帶身分' }, 20, { v: 2 }),
    uu('x', 'title', '帶錯身分', 21, 'A', '不是這筆'), mkOp('create_unit', { unitId: 'c', parent: 'x', kind: '章', title: 'c', ord: 'g' }, 22, { v: 2 }),
    mkOp('move_unit', { unitId: 'y', parent: 'x', parentGen: opId(11), fromParent: 'w', fromPlaced: opId(12), ord: 'g' }, 23, { v: 2 }),
    mkOp('move_unit', { unitId: 'y', unitGen: opId(12), parent: 'x', fromParent: 'w', fromPlaced: opId(12), ord: 'g' }, 24, { v: 2 }),
    mkOp('create_unit', { unitId: 'w2', parent: null, kind: 'work', title: 'w2', ord: 'n', basedOn: 'w' }, 25, { v: 2 }),
    // 指向「建立被擱置、所以不存在」的單位，又沒帶建立身分：一樣留紀錄
    cu('倒', 'w', '章', 'n', 26, { timeFrom: 't5', timeTo: 't1' }), mkOp('update_unit', { unitId: '倒', field: 'title', value: '沒帶身分' }, 27, { v: 2 }),
    pick(opId(20), 'take_second', 30)];
  const d = assertThreeWay(ops);
  assert.deepEqual(ids(d), ['w', 'x', 'y']);
  assert.deepEqual([unit(d, 'x').title, unit(d, 'y').parent], ['x', 'w']);
  assert.deepEqual(kinds(d), [...[20, 21, 22, 23, 24, 25].map((k) => [opId(k), 'unit_ref_held', 'pending']),
    [opId(26), 'unit_time_inverted', 'pending'], [opId(27), 'unit_ref_held', 'pending']]);
});

test('作品可以在最上層調順序（move_unit 的 parent 維持空值），不能換到別人底下', () => {
  const ops = [...baseOps(), cu('w1', null, 'work', 'g', 10), cu('w2', null, 'work', 'n', 11),
    mkOp('move_unit', { unitId: 'w2', unitGen: opId(11), parent: null, fromParent: null, fromPlaced: opId(11), ord: 'c' }, 20, { dev: 'A', v: 2 }),
    mkOp('move_unit', { unitId: 'w2', unitGen: opId(11), parent: null, fromParent: null, fromPlaced: opId(11), ord: 't' }, 21, { dev: 'B', v: 2 })];
  const d = assertThreeWay(ops, { late: [opId(20)] });
  assert.deepEqual(order(ops), ['w2', 'w1']);
  assert.deepEqual(kinds(d), [[opId(21, 'B'), 'unit_moved', 'pending']]);
  assert.equal(unit(d, 'w2').parent, null);
});

// ---- 更新 ----
test('更新的資料有誤：單位不存在、未知欄位（含 ord）、把作品改成別種、把章改成 work、型別不對，略過並警告；合法的 kind 更新照做', (t) => {
  const warn = quiet(t);
  const ops = [...tree(), uu('沒有', 'title', '甲', 20), uu('x', 'parent', 'y', 21), uu('x', 'route', 'r1', 22), uu('x', 'based_on', 'w', 23),
    uu('w', 'kind', '卷', 24), uu('y', 'kind', 'work', 25), uu('x', 'title', 7, 26), uu('x', 'present', ['沒有這個人'], 27), uu('x', 'present', 'e1', 28),
    uu('x', 'ord', 'k', 29), uu('x', 'kind', '', 30), uu('x', 'kind', null, 31), uu('x', 'time_from', 7, 32),
    uu('x', 'kind', '幕', 40), uu('x', 'present', null, 42), uu('x', 'title', null, 43)];
  const d = assertThreeWay(ops);
  assert.deepEqual(d.conflicts, []);
  assert.deepEqual([unit(d, 'x').kind, unit(d, 'w').kind, unit(d, 'y').kind, unit(d, 'x').parent, unit(d, 'x').title, unit(d, 'x').present_json, unit(d, 'x').time_from, unit(d, 'x').ord],
    ['幕', 'work', '卷', 'w', null, null, null, 'g']);
  // 調順序不能用 update_unit：不帶上層的排序鍵會在另一台換過的上層裡靜默生效
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes(opId(29)) && /未知的敘事單位欄位：ord/.test(String(c.arguments[0]))));
});

// ---- 時間引用 ----
test('時間引用：引用的點已被另一台移除，不略過，擱置成 unit_time_missing；底下的單位跟著擱置',(t) => {
  quiet(t); // 晚到的那一輪，選擇先於衝突出現，會有「找不到待決定的衝突」的警告
  // A 移除 t3；B 沒看到，建立 [t3, t4] 的章、它底下的場，並把 y 的結束改成 t3、開始改成 t2
  const ops = [...tree(), rm('t3', seedNode(3), 20, 'A'),
    cu('c1', 'x', '章', 'g', 21, { timeFrom: 't3', timeTo: 't4' }, 'B'), cu('s1', 'c1', '場', 'g', 22, {}, 'B'),
    uu('y', 'time_to', 't3', 23, 'B'), uu('y', 'time_from', 't2', 24, 'B')];
  const d = assertThreeWay(ops, { late: [opId(20)] });
  assert.deepEqual(ids(d), ['w', 'x', 'y']);
  assert.deepEqual(kinds(d), [[opId(21, 'B'), 'unit_time_missing', 'pending'], [opId(22, 'B'), 'unit_ref_held', 'pending'],
    [opId(23, 'B'), 'unit_time_missing', 'pending']]);
  assert.match(d.conflicts[0].detail, /引用的時間點不在清單裡：t3/);
  assert.equal(d.conflicts[1].against, opId(21, 'B'));
  assert.deepEqual([unit(d, 'y').time_from, unit(d, 'y').time_to], ['t2', null]);

  // 改採後到者：建立照做，不在清單裡的那一端留空（另一端照寫）；底下的場再選一次就補回來
  const take = [...ops, pick(opId(21, 'B'), 'take_second', 30), pick(opId(22, 'B'), 'take_second', 31)];
  const d2 = assertThreeWay(take, { late: [opId(20)] });
  assert.deepEqual(ids(d2), ['c1', 's1', 'w', 'x', 'y']);
  assert.deepEqual([unit(d2, 'c1').time_from, unit(d2, 'c1').time_to, unit(d2, 's1').parent], [null, 't4', 'c1']);
  assert.deepEqual(d2.conflicts.map((c) => c.status), ['resolved', 'resolved', 'pending']);
  // 更新的改採後到者：點還是不在清單，維持待決定，現有的值不動
  const d3 = assertThreeWay([...ops, pick(opId(23, 'B'), 'take_second', 30)]);
  assert.equal(d3.conflicts.find((c) => c.id === opId(23, 'B')).status, 'pending');
  assert.equal(unit(d3, 'y').time_to, null);
  // 作者把點加回來之後再選：建立帶完整的時間範圍，更新也生效
  const back = [...ops, mkOp('insert_time_point', { id: 't3', label: 't3', after: 't2' }, 30, { v: 2 }),
    pick(opId(21, 'B'), 'take_second', 31), pick(opId(23, 'B'), 'take_second', 32)];
  const d4 = assertThreeWay(back);
  assert.deepEqual([unit(d4, 'c1').time_from, unit(d4, 'c1').time_to, unit(d4, 'y').time_to], ['t3', 't4', 't3']);
  // 保留先到者：單位不建立；之後才到、掛在它底下的操作照樣留下紀錄，不會無聲消失
  const keep = [...ops, pick(opId(21, 'B'), 'keep_first', 30), cu('s2', 'c1', '場', 'n', 40, {}, 'C'), uu('c1', 'title', '第一章', 41, 'C')];
  const d5 = assertThreeWay(keep, { late: [opId(40, 'C')] });
  assert.deepEqual(ids(d5), ['w', 'x', 'y']);
  assert.deepEqual(kinds(d5).filter((c) => c[0] !== opId(23, 'B')), [[opId(40, 'C'), 'unit_ref_held', 'pending'], [opId(41, 'C'), 'unit_ref_held', 'pending'],
    [opId(21, 'B'), 'unit_time_missing', 'resolved'], [opId(22, 'B'), 'unit_ref_held', 'pending']].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
});

test('被擱置的操作重試時換了理由被擋：衝突紀錄換成新的理由（上層建好了，但自己的時間點不在清單）', () => {
  // A 把 t3 移到 t6 之後、移除 t7；B 建立倒置的章 c1 與它底下引用 t7 的場 s1
  const ops = [...tree(), mvp('t3', 't6', seedNode(3), 20, 'A'), rm('t7', seedNode(7), 21, 'A'),
    cu('c1', 'x', '章', 'g', 22, { timeFrom: 't3', timeTo: 't5' }, 'B'), cu('s1', 'c1', '場', 'g', 23, { timeFrom: 't7', timeTo: 't8' }, 'B'),
    mvp('t3', 't2', `${opId(20)}:0`, 30), pick(opId(22, 'B'), 'take_second', 31), pick(opId(23, 'B'), 'take_second', 32)];
  const d = assertThreeWay(ops);
  assert.deepEqual(kinds(d), [[opId(22, 'B'), 'unit_time_inverted', 'resolved'], [opId(23, 'B'), 'unit_time_missing', 'pending']]);
  assert.match(d.conflicts[1].detail, /t7/);
  const d2 = assertThreeWay([...ops, pick(opId(23, 'B'), 'take_second', 33)]);
  assert.deepEqual([unit(d2, 's1').time_from, unit(d2, 's1').time_to], [null, 't8']);
  assert.deepEqual(d2.conflicts.map((c) => c.status), ['resolved', 'resolved']);
});

test('時間引用：兩台各改一端、合起來倒置，後到者擱置；另一台移動時間點讓新單位倒置，建立擱置，底下的單位跟著擱置', () => {
  const ops = [...tree(), uu('x', 'time_from', 't2', 20), uu('x', 'time_to', 't4', 21),
    uu('x', 'time_from', 't3', 30, 'A'), uu('x', 'time_to', 't2', 31, 'B')];
  const d = assertThreeWay(ops, { late: [opId(30)] });
  assert.deepEqual(kinds(d), [[opId(31, 'B'), 'unit_time_inverted', 'pending']]);
  assert.deepEqual([unit(d, 'x').time_from, unit(d, 'x').time_to], ['t3', 't4']);
  // 作者把開始改回去之後，改採後到者就生效；欄位時間戳是被擱置那筆的
  const d2 = assertThreeWay([...ops, uu('x', 'time_from', 't1', 40), pick(opId(31, 'B'), 'take_second', 41)]);
  assert.deepEqual(kinds(d2), [[opId(31, 'B'), 'unit_time_inverted', 'resolved']]);
  assert.deepEqual([unit(d2, 'x').time_from, unit(d2, 'x').time_to], ['t1', 't2']);
  assert.equal(d2.unit_fields.find((f) => f.unit_id === 'x' && f.field === 'time_to').hlc, ops.at(-1).hlc);

  // A 把 t3 移到 t6 之後；B 沒看到，建立 [t3, t5] 的章與它底下的場，再改場的標題、移動場
  const ops3 = [...tree(), mvp('t3', 't6', seedNode(3), 20, 'A'),
    cu('c1', 'x', '章', 'g', 21, { timeFrom: 't3', timeTo: 't5' }, 'B'), cu('s1', 'c1', '場', 'g', 22, {}, 'B'),
    uu('s1', 'title', '第一場', 23, 'B'), uu('c1', 'title', '第一章', 24, 'B'), mu('y', 'c1', 'w', 'create', 'g', 25, 'B'),
    cu('w9', null, 'work', 'z', 26, {}, 'B')];
  const d3 = assertThreeWay(ops3, { late: [opId(20)] });
  assert.deepEqual(ids(d3), ['w', 'w9', 'x', 'y']);
  assert.deepEqual(kinds(d3), [[opId(21, 'B'), 'unit_time_inverted', 'pending'], [opId(22, 'B'), 'unit_ref_held', 'pending'],
    [opId(23, 'B'), 'unit_ref_held', 'pending'], [opId(24, 'B'), 'unit_ref_held', 'pending'], [opId(25, 'B'), 'unit_ref_held', 'pending']]);
  // 作者把 t3 移回去，再依序改採後到者：全部補回來
  const fix = [...ops3, mvp('t3', 't2', `${opId(20)}:0`, 40), pick(opId(21, 'B'), 'take_second', 41), pick(opId(22, 'B'), 'take_second', 42),
    pick(opId(23, 'B'), 'take_second', 43), pick(opId(24, 'B'), 'take_second', 44), pick(opId(25, 'B'), 'take_second', 45)];
  const d4 = assertThreeWay(fix);
  assert.deepEqual(d4.conflicts.map((c) => c.status), ['resolved', 'resolved', 'resolved', 'resolved', 'resolved']);
  assert.deepEqual(ids(d4), ['c1', 's1', 'w', 'w9', 'x', 'y']);
  assert.deepEqual([unit(d4, 'c1').title, unit(d4, 's1').title, unit(d4, 'y').parent], ['第一章', '第一場', 'c1']);
  // 上層的建立還沒解決就先選底下的：維持待決定
  const early = assertThreeWay([...ops3, pick(opId(22, 'B'), 'take_second', 41)]);
  assert.equal(early.conflicts.find((c) => c.id === opId(22, 'B')).status, 'pending');
});

test('移動時間點會讓單位的開始晚於結束：擱置成 time_point_violation；整份清單少了被單位引用的點：擱置', () => {
  const ops = [...tree(), uu('x', 'time_from', 't2', 20), uu('x', 'time_to', 't4', 21), mvp('t2', 't5', seedNode(2), 30, 'B')];
  const d = assertThreeWay(ops, { late: [opId(20), opId(21)] });
  assert.deepEqual(kinds(d), [[opId(30, 'B'), 'time_point_violation', 'pending']]);
  assert.match(d.conflicts[0].detail, /敘事單位 x/);
  const ops2 = [...tree(), uu('x', 'time_from', 't2', 20), mkOp('set_chapters', { chapters: ['t0', 't1'] }, 30, { dev: 'B' })];
  assert.deepEqual(kinds(assertThreeWay(ops2, { late: [opId(20)] })), [[opId(30, 'B'), 'time_list_overwrite', 'pending']]);
});

// ---- Store ----
test('Store：建立、排順序、列出；寫出的操作都帶 v: 2（帶 afterUnit 的是 3）', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2', 't3'] });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲' }).entityId;
  const 乙 = s.upsertEntity('s1', { type: 'person', name: '乙' }).entityId;
  const w = s.createUnit('s1', { kind: 'work', title: '示範作品' });
  assert.match(w, /^[0-9A-Z]{26}$/);
  assert.equal(s.createUnit('s1', { id: '卷二', parent: w, kind: '卷', title: '第二卷' }), '卷二');
  s.createUnit('s1', { id: '卷一', parent: w, kind: '卷', title: '第一卷', after: null }); // null：排在同層最前
  s.createUnit('s1', { id: '卷三', parent: w, kind: '卷', title: '第三卷' }); // 省略：排在同層最後
  s.createUnit('s1', { id: '卷一半', parent: w, kind: '卷', title: '第一卷半', after: '卷一' });
  s.createUnit('s1', { id: '章一', parent: '卷一', kind: '章', title: '第一章', timeFrom: 't1', timeTo: 't2', status: '草稿', source: '原作第一卷', present: [甲, 乙] });
  assert.deepEqual(s.listUnits('s1').map((u) => u.id), [w, '卷一', '章一', '卷一半', '卷二', '卷三']);
  assert.deepEqual(s.listUnits('s1', { parent: w }).map((u) => u.id), ['卷一', '卷一半', '卷二', '卷三']);
  assert.deepEqual(s.listUnits('s1', { parent: null }).map((u) => u.id), [w]);
  assert.deepEqual(s.listUnits('s1', { parent: '卷二' }), []);
  const 章一 = s.listUnits('s1', { parent: '卷一' })[0];
  assert.deepEqual({ ...章一, ord: null }, { id: '章一', parent: '卷一', kind: '章', title: '第一章', ord: null, timeFrom: 't1', timeTo: 't2',
    route: null, status: '草稿', source: '原作第一卷', present: [甲, 乙], basedOn: null });
  assert.deepEqual(s.listUnits('s1', { parent: w })[0].present, []);
  const w2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: w });
  assert.equal(s.listUnits('s1', { parent: null }).find((u) => u.id === w2).basedOn, w);
  const written = s.oplog.readAll().filter((o) => o.type === 'create_unit');
  assert.equal(written.length, 7);
  assert.ok(written.every((o) => o.v === (o.data.afterUnit !== undefined ? 3 : 2) && /^[0-9a-z]*[1-9a-z]$/.test(o.data.ord)));
  assert.ok(written.some((o) => o.v === 3) && written.some((o) => o.v === 2));
  assert.equal(opVersion('create_unit', { afterUnit: 'x', afterUnitGen: 'g' }), 3);
  assert.equal(opVersion('create_unit', {}), 2);
  assert.equal(opVersion('update_unit', {}), 2);
  assert.equal(opVersion('move_unit', {}), 2);

  // 寫入前檢查：都丟錯，操作檔沒有新行
  s.createSpace({ id: 's2', name: '另一個故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] });
  const 丙 = s.upsertEntity('s2', { type: 'person', name: '丙' }).entityId;
  const w別 = s.createUnit('s2', { kind: 'work', title: '別的故事的作品' });
  s.createSpace({ id: 's3', name: '聊天', kind: 'social', timeAxis: 'date' });
  const n = s.oplog.readAll().length;
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '甲', present: [丙] }), /在場者.*不在這個空間/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '甲', present: ['沒有這個人'] }), /在場者.*不在這個空間/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '甲', present: 甲 }), /present 要是/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '甲', timeFrom: 't9' }), /未知的章節：t9/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '甲', timeTo: 't9' }), /未知的章節：t9/);
  assert.throws(() => s.createUnit('s1', { parent: '沒有', kind: '章', title: '甲' }), /找不到敘事單位：沒有/);
  assert.throws(() => s.createUnit('s1', { parent: w別, kind: '章', title: '甲' }), /找不到敘事單位/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '甲', after: '章一' }), /同層/);
  assert.throws(() => s.createUnit('s1', { id: '卷一', parent: w, kind: '卷', title: '重複' }), /已經存在/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '甲', basedOn: w }), /basedOn/);
  assert.throws(() => s.createUnit('s1', { kind: 'work', title: '甲', basedOn: '卷一' }), /basedOn/);
  assert.throws(() => s.createUnit('s1', { kind: 'work', title: '甲', basedOn: w別 }), /basedOn/);
  assert.throws(() => s.createUnit('s1', { parent: w, title: '沒給種類' }), /kind/);
  assert.throws(() => s.createUnit('s3', { kind: 'work', title: '社交空間的作品' }), /小說空間/);
  assert.throws(() => s.createUnit('沒有', { kind: 'work', title: '甲' }), /找不到空間/);
  assert.throws(() => s.listUnits('沒有'), /找不到空間/);
  assert.throws(() => s.listUnits('s1', { parent: '沒有' }), /找不到敘事單位/);
  assert.equal(s.oplog.readAll().length, n);
  s.close();
});

test('Store：updateUnit 只寫有變的欄位；兩端一起改時中間不會倒置；不合法的都在寫入前丟錯', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2', 't3', 't4', 't5', 't6'] });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲' }).entityId;
  const w = s.createUnit('s1', { kind: 'work', title: '示範作品' });
  const c = s.createUnit('s1', { parent: w, kind: '章', title: '第一章', timeFrom: 't1', timeTo: 't2' });
  const count = () => s.oplog.readAll().filter((o) => o.type === 'update_unit').length;
  s.updateUnit('s1', c, { title: '第一章', timeFrom: 't1' });
  assert.equal(count(), 0);
  s.updateUnit('s1', c, { title: '第一章（改）', status: '完稿', source: '原作第一卷', present: [甲], kind: '場' });
  assert.equal(count(), 5);
  s.updateUnit('s1', c, { timeFrom: 't5', timeTo: 't6' }); // 先改結束再改開始
  s.updateUnit('s1', c, { timeFrom: 't0', timeTo: 't1' }); // 先改開始再改結束
  s.updateUnit('s1', c, { timeFrom: null, timeTo: null });
  s.updateUnit('s1', c, { timeFrom: 't3', timeTo: 't3', present: [] });
  const u = s.listUnits('s1', { parent: w })[0];
  assert.deepEqual([u.title, u.kind, u.status, u.source, u.present, u.timeFrom, u.timeTo], ['第一章（改）', '場', '完稿', '原作第一卷', [], 't3', 't3']);
  assert.ok(s.oplog.readAll().filter((o) => o.type === 'update_unit').every((o) => o.v === 2));
  assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }), []);
  const n = s.oplog.readAll().length;
  assert.throws(() => s.updateUnit('s1', c, { timeFrom: 't4' }), /時間範圍不對.*晚於/);
  assert.throws(() => s.updateUnit('s1', c, { timeTo: 't2' }), /時間範圍不對.*晚於/);
  assert.throws(() => s.updateUnit('s1', c, { timeTo: 't9' }), /未知的章節：t9/);
  assert.throws(() => s.updateUnit('s1', c, { kind: 'work' }), /work/);
  assert.throws(() => s.updateUnit('s1', w, { kind: '卷' }), /work/);
  assert.throws(() => s.updateUnit('s1', c, { present: ['沒有這個人'] }), /在場者/);
  assert.throws(() => s.updateUnit('s1', c, { ord: 'a' }), /moveUnit|move_unit/);
  assert.throws(() => s.updateUnit('s1', c, { route: 'r1' }), /路線在第 2 步才開放/);
  assert.throws(() => s.updateUnit('s1', c, { parent: w }), /不能用 updateUnit 改/);
  assert.throws(() => s.updateUnit('s1', '沒有', { title: '甲' }), /找不到敘事單位/);
  assert.throws(() => s.updateUnit('s1', c, { title: 7 }), /title/);
  assert.throws(() => s.updateUnit('s1', c, { title: '好的標題', kind: 'work' }), /work/); // 有一欄不合法就整個不寫
  assert.equal(s.oplog.readAll().length, n);
  s.close();
});

test('Store：moveUnit 換上層、調順序；成環、移動作品、不存在的對象都在寫入前丟錯；位置沒變不寫操作', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] });
  const w = s.createUnit('s1', { id: 'w', kind: 'work', title: '示範作品' });
  for (const id of ['甲卷', '乙卷', '丙卷']) s.createUnit('s1', { id, parent: w, kind: '卷', title: id });
  s.createUnit('s1', { id: '章', parent: '甲卷', kind: '章', title: '章' });
  const tops = () => s.listUnits('s1', { parent: w }).map((u) => u.id);
  s.moveUnit('s1', '丙卷', { after: null });
  assert.deepEqual(tops(), ['丙卷', '甲卷', '乙卷']);
  s.moveUnit('s1', '丙卷', { after: '甲卷' });
  assert.deepEqual(tops(), ['甲卷', '丙卷', '乙卷']);
  s.moveUnit('s1', '丙卷', { parent: w }); // 沒給 after：排到最後
  assert.deepEqual(tops(), ['甲卷', '乙卷', '丙卷']);
  s.moveUnit('s1', '章', { parent: '乙卷' });
  s.moveUnit('s1', '丙卷', { parent: '乙卷', after: null });
  assert.deepEqual(s.listUnits('s1').map((u) => u.id), ['w', '甲卷', '乙卷', '丙卷', '章']);
  const moves = s.oplog.readAll().filter((o) => o.type === 'move_unit');
  assert.equal(moves.length, 5);
  assert.ok(moves.every((o) => o.v === (o.data.afterUnit !== undefined ? 3 : 2) && typeof o.data.fromPlaced === 'string'));
  assert.deepEqual(moves.map((o) => [o.data.parent, o.data.fromParent]), [['w', 'w'], ['w', 'w'], ['w', 'w'], ['乙卷', '甲卷'], ['乙卷', 'w']]);
  assert.equal(moves[1].data.fromPlaced, moves[0].id);
  assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }), []);
  const n = s.oplog.readAll().length;
  s.moveUnit('s1', '丙卷', { after: null }); // 已經在乙卷底下最前
  s.moveUnit('s1', '章', { after: '丙卷' }); // 已經緊接在丙卷之後
  s.moveUnit('s1', '章', {}); // 已經在最後
  assert.equal(s.oplog.readAll().length, n);
  assert.throws(() => s.moveUnit('s1', '乙卷', { parent: '丙卷' }), /移到自己或自己底下/);
  assert.throws(() => s.moveUnit('s1', '乙卷', { parent: '乙卷' }), /移到自己或自己底下/);
  assert.throws(() => s.moveUnit('s1', w, { parent: '甲卷' }), /作品/);
  assert.throws(() => s.moveUnit('s1', '甲卷', { parent: null }), /最上層/);
  assert.throws(() => s.moveUnit('s1', '沒有', { parent: w }), /找不到敘事單位/);
  assert.throws(() => s.moveUnit('s1', '甲卷', { parent: '沒有' }), /找不到敘事單位/);
  assert.throws(() => s.moveUnit('s1', '甲卷', { after: '章' }), /同層/);
  assert.throws(() => s.moveUnit('s1', '甲卷', { after: '甲卷' }), /自己/);
  assert.equal(s.oplog.readAll().length, n);
  const w2 = s.createUnit('s1', { id: 'w2', kind: 'work', title: '第二部' });
  s.moveUnit('s1', w2, { after: null }); // 作品在最上層調順序
  assert.deepEqual(s.listUnits('s1', { parent: null }).map((u) => u.id), ['w2', 'w']);
  s.moveUnit('s1', w2, { parent: null, after: 'w' });
  assert.deepEqual(s.listUnits('s1', { parent: null }).map((u) => u.id), ['w', 'w2']);
  const n2 = s.oplog.readAll().length;
  s.moveUnit('s1', w2, {}); // 已經在最後
  assert.equal(s.oplog.readAll().length, n2);
  assert.throws(() => s.moveUnit('s1', w2, { parent: w }), /作品/);
  assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }), []);
  s.close();
});

test('Store：兩台各自在同一個位置插入，鍵相同時依 id 排；之後在其中一個後面插入會排到同鍵的那一組之後', () => {
  const ops = [...tree(), cu('n2', 'w', '卷', 'j', 20, {}, 'B'), cu('n1', 'w', '卷', 'j', 21, {}, 'A')];
  const cfg = mkdirs();
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'first.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  const s = openStore(cfg);
  assert.deepEqual(s.listUnits('s1', { parent: 'w' }).map((u) => u.id), ['x', 'n1', 'n2', 'y']);
  s.createUnit('s1', { id: 'n3', parent: 'w', kind: '卷', title: 'n3', after: 'n1' });
  assert.deepEqual(s.listUnits('s1', { parent: 'w' }).map((u) => u.id), ['x', 'n1', 'n2', 'n3', 'y']);
  s.moveUnit('s1', 'n2', { after: 'n3' }); // 作者再調：把 n2 移到 n3 之後，n3 就在 n1 與 n2 之間
  assert.deepEqual(s.listUnits('s1', { parent: 'w' }).map((u) => u.id), ['x', 'n1', 'n3', 'n2', 'y']);
  s.close();
});

test('Store：單位引用的時間點，整份清單覆寫時不能拿掉', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2'] });
  const w = s.createUnit('s1', { kind: 'work', title: '示範作品' });
  s.createUnit('s1', { parent: w, kind: '章', title: '第一章', timeFrom: 't2' });
  assert.throws(() => s.setChapters('s1', ['t0', 't1']), /t2/);
  s.setChapters('s1', ['t0', 't2']);
  s.close();
});

test('Store：日期軸的小說空間，時間範圍要是 ISO 日期而且開始不晚於結束', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'date' });
  const w = s.createUnit('s1', { kind: 'work', title: '示範作品' });
  s.createUnit('s1', { id: '章', parent: w, kind: '章', title: '第一章', timeFrom: '2026-01-01', timeTo: '2026-01-02' });
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '倒著的章', timeFrom: '2026-01-02', timeTo: '2026-01-01' }), /時間範圍不對.*晚於/);
  assert.throws(() => s.createUnit('s1', { parent: w, kind: '章', title: '格式不對', timeFrom: '一月' }), /日期格式/);
  assert.throws(() => s.updateUnit('s1', '章', { timeTo: '2025-12-31' }), /時間範圍不對.*晚於/);
  assert.equal(s.listUnits('s1').length, 2);
  s.close();
});

test('直接套用：被擱置的操作回 held，Store 寫入時遇到 held 不寫進操作檔', () => {
  const db = openDb(':memory:');
  for (const o of tree()) applyOp(db, o);
  assert.equal(applyOp(db, mu('x', 'y', 'w', 'create', 'g', 20)), undefined);
  assert.equal(applyOp(db, mu('y', 'x', 'w', 'create', 'g', 21)), 'held');
  assert.equal(applyOp(db, mu('x', 'w', 'w', 'create', 'g', 22)), 'held');
  assert.equal(applyOp(db, cu('c', 'w', '章', 'g', 23, { timeFrom: 't5', timeTo: 't1' })), 'held');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM applied WHERE op_id IN (?,?,?)').get(opId(21), opId(22), opId(23)).n, 3);
  db.close();
});

// ---- 衍生表 ----
test('units、unit_fields、unit_alias 是衍生表：在清空與重建清單裡；庫檔少了其中一張，重開會整份重播補回來', (t) => {
  for (const name of ['units', 'unit_fields', 'unit_alias']) assert.ok(DERIVED.includes(name) && TABLES.includes(name), name);
  quiet(t);
  for (const name of ['units', 'unit_fields', 'unit_alias']) {
    const cfg = mkdirs();
    const s = openStore(cfg);
    s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0'] });
    const w = s.createUnit('s1', { kind: 'work', title: '示範作品' });
    s.updateUnit('s1', w, { title: '示範作品（改）' });
    s.close();
    const raw = new DatabaseSync(cfg.dbPath);
    raw.exec(`DROP TABLE ${name}`);
    raw.close();
    const again = openStore(cfg);
    assert.deepEqual(again.listUnits('s1').map((u) => u.title), ['示範作品（改）']);
    assert.equal(again.db.prepare('SELECT COUNT(*) AS n FROM unit_fields').get().n, 1);
    again.close();
  }
});
