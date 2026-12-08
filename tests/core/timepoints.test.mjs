// 故事時間點：節點樹、四種增量操作、set_chapters 的限制。
// 牽涉重播的行為一律用 assertThreeWay（換序到達、重開、整份重建三者相同）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../../core/sqlite.mjs';
import { applyOp } from '../../core/apply.mjs';
import { opVersion } from '../../core/registry.mjs';
import { openStore } from '../../core/store.mjs';
import { rankOf, cmpTime } from '../../core/time.mjs';
import { orderedIds, pointRefs, timeRefProblem, REF_COUNTERS, ORDER_CHECKS } from '../../core/timepoints.mjs';
import { mkOp, baseOps, assertThreeWay } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { everyone } from './helpers/everyone.mjs';

const mkdirs = () => {
  const root = mkTmp('timepoints-');
  return { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
};

// baseOps 的變體：章節清單換成指定的清單（預設 ['a', 'b']）。
const ab = (chapters = ['a', 'b']) => {
  const ops = baseOps();
  ops[0] = mkOp('create_space', { ...ops[0].data, chapters }, 1, chapters.some((c) => typeof c !== 'string') ? { v: 2 } : {});
  return ops;
};
const ins = (id, after, k, dev = 'A') => mkOp('insert_time_point', { id, label: id, after }, k, { dev, v: 2 });
// fromNode：寫入當下這個點所在的節點。清單裡原有的點是 `op-A-0001:<序號>`，插入或移動產生的是 `<那筆操作的 id>:0`。
const mv = (id, after, fromNode, k, dev = 'A') => mkOp('move_time_point', { id, after, fromNode }, k, { dev, v: 2 });
const seedNode = (i) => `op-A-0001:${i}`;
// 移除跟移動一樣帶 fromNode（寫入當下這個點所在的節點）
const rm = (id, fromNode, k, dev = 'A') => mkOp('remove_time_point', { id, fromNode }, k, { dev, v: 2 });
const up = (id, label, k, dev = 'A') => mkOp('update_time_point', { id, label }, k, { dev, v: 2 });
const sc = (chapters, k, dev = 'A') => mkOp('set_chapters', { chapters }, k, chapters.some((c) => typeof c !== 'string') ? { dev, v: 2 } : { dev });
const fact = (factId, validFrom, validTo, k, dev = 'A') => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom, ...(validTo ? { validTo } : {}), audience: 'public' }, k, { dev });
const pick = (id, choice, k) => mkOp('resolve_conflict', { conflictId: id, choice }, k, { v: 2 });
// 測試這邊照定義另外算一次清單：同一個 after_node 底下依 (c_hlc, c_dev, c_op, c_idx) 由大到小，前序走訪，vacated 不輸出。
function walk(dump, space = 's1') {
  const rows = dump.time_points.filter((p) => p.space === space);
  const key = (p) => [p.c_hlc, p.c_dev, p.c_op, p.c_idx];
  const later = (x, y) => { const a = key(x); const b = key(y); for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] > b[i] ? -1 : 1; return 0; };
  const out = [];
  const visit = (parent) => {
    for (const p of rows.filter((x) => x.after_node === parent).sort(later)) {
      if (!p.vacated) out.push(p.id);
      visit(p.node);
    }
  };
  visit(null);
  return out;
}
// 清單快取；用過增量操作的空間順便確認它等於照定義走訪節點樹的結果。
const list = (dump) => {
  const cached = JSON.parse(dump.spaces[0].chapters_json);
  if (dump.spaces[0].tp_incremental) assert.deepEqual(cached, walk(dump), 'chapters_json 與節點樹走訪不同');
  return cached;
};
const kinds = (dump) => dump.conflicts.map((c) => [c.kind, c.status]);
const labels = (dump) => Object.fromEntries(dump.time_points.filter((p) => !p.vacated).map((p) => [p.id, p.label]));

// ---- 計畫指定的測試 ----
test('同一台先後在 a 之後插入 x、y：得到 [a, y, x, b]', () => {
  assert.deepEqual(list(assertThreeWay([...ab(), ins('x', 'a', 10), ins('y', 'a', 11)])), ['a', 'y', 'x', 'b']);
});

test('兩台各自在 a 之後插入：換序、重開、重建都相同', () => {
  const ops = [...ab(), ins('x', 'a', 10, 'A'), ins('y', 'a', 10, 'B')];
  // 同 hlc 數字，B 的裝置字串較大，排較晚，緊貼錨點
  assert.deepEqual(list(assertThreeWay(ops, { late: [ops.at(-2).id] })), ['a', 'y', 'x', 'b']);
  assert.deepEqual(list(assertThreeWay(ops, { late: [ops.at(-1).id] })), ['a', 'y', 'x', 'b']);
  assert.deepEqual(assertThreeWay(ops).conflicts, []);
});

test('用過增量操作後的 set_chapters：超集合且保序才生效', () => {
  const base = [...ab(), ins('x', 'a', 10)];
  assert.deepEqual(list(assertThreeWay([...base, sc(['a', 'x', 'b', 'c'], 20)])), ['a', 'x', 'b', 'c']);
  for (const bad of [['a', 'b'], ['x', 'a', 'b']]) {
    const d = assertThreeWay([...base, sc(bad, 20)]);
    assert.deepEqual(list(d), ['a', 'x', 'b']);
    assert.equal(d.conflicts[0].kind, 'time_list_overwrite');
  }
});

test('另一台的舊清單不會刪掉已被引用的點', () => {
  const ops = [...ab(), sc(['a', 'b', 'c'], 10), fact('f1', 'c', null, 11), sc(['a', 'b'], 12, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-1).id] });
  assert.deepEqual(list(d), ['a', 'b', 'c']);
  assert.equal(d.conflicts.length, 1);
  assert.equal(d.conflicts[0].kind, 'time_list_overwrite');
  assert.equal(d.conflicts[0].held_op, ops.at(-1).id);
});

test('Review Focus 2：錨點被移除後才到的插入', () => {
  const ops = [...ab(), ins('x', 'a', 10), rm('x', 'op-A-0010:0', 20), ins('y', 'x', 21, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-1).id] });
  assert.deepEqual(list(d), ['a', 'b']);
  assert.equal(d.conflicts[0].kind, 'time_point_violation');
  const d2 = assertThreeWay([...ops, pick(ops.at(-1).id, 'take_second', 30)]);
  assert.equal(d2.conflicts[0].status, 'pending');
  assert.deepEqual(list(d2), ['a', 'b']);
});

test('兩台各自移動同一點：後到者擱置；改採後到者就照它移', () => {
  const ops = [...ab(), ins('x', 'a', 10), mv('x', 'b', 'op-A-0010:0', 20, 'A'), mv('x', null, 'op-A-0010:0', 20, 'B')];
  for (const late of [[ops.at(-1).id], [ops.at(-2).id], []]) {
    const d = assertThreeWay(ops, { late });
    assert.deepEqual(list(d), ['a', 'b', 'x']);
    assert.deepEqual(kinds(d), [['time_point_moved', 'pending']]);
    assert.equal(d.conflicts[0].held_op, ops.at(-1).id);
    assert.equal(d.conflicts[0].against, ops.at(-2).id);
  }
  const d2 = assertThreeWay([...ops, pick(ops.at(-1).id, 'take_second', 30)]);
  assert.deepEqual(list(d2), ['x', 'a', 'b']);
  assert.deepEqual(kinds(d2), [['time_point_moved', 'resolved']]);
  const d3 = assertThreeWay([...ops, pick(ops.at(-1).id, 'keep_first', 30)]);
  assert.deepEqual(list(d3), ['a', 'b', 'x']);
});

// 審查給的兩組序列：只比錨點 id 會漏掉，比節點才擋得住。
test('一台把點移走又移回原位，另一台從原位移走：後到者擱置（比的是節點，不是錨點）', () => {
  const start = ab(['a', 'x', 'b', 'c']);
  const m1 = mv('x', 'b', seedNode(1), 10, 'A');
  const m2 = mv('x', 'a', `${m1.id}:0`, 11, 'A');
  const m3 = mv('x', 'c', seedNode(1), 12, 'B'); // B 還看著共同起點
  const ops = [...start, m1, m2, m3];
  for (const late of [[m3.id], [m1.id, m2.id], [m2.id]]) {
    const d = assertThreeWay(ops, { late });
    assert.deepEqual(list(d), ['a', 'x', 'b', 'c']);
    assert.deepEqual(kinds(d), [['time_point_moved', 'pending']]);
    assert.equal(d.conflicts[0].held_op, m3.id);
    assert.equal(d.conflicts[0].against, m2.id);
  }
  assert.deepEqual(list(assertThreeWay([...ops, pick(m3.id, 'take_second', 30)])), ['a', 'b', 'c', 'x']);
});

test('一台原地移動（目的地等於現況），另一台並行移動同一點：後到者擱置', () => {
  const m1 = mv('x', 'a', seedNode(1), 10, 'A'); // 原地移動；Store 不會寫出這種操作，別的寫入者可能會
  const m2 = mv('x', 'c', seedNode(1), 11, 'B');
  const ops = [...ab(['a', 'x', 'b', 'c']), m1, m2];
  for (const late of [[m2.id], [m1.id]]) {
    const d = assertThreeWay(ops, { late });
    assert.deepEqual(list(d), ['a', 'x', 'b', 'c']);
    assert.deepEqual(kinds(d), [['time_point_moved', 'pending']]);
    assert.equal(d.conflicts[0].against, m1.id);
  }
});

// 待作者確認的產品行為：改採後到者時，新節點用的是被擱置那筆操作的排序鍵，不是解決當下。
// 所以它排在「錨點底下比它晚插入的點」之後，不一定緊貼錨點。這裡把現行規則的結果固定下來。
test('回歸：改採後到者的移動，位置照被擱置那筆操作的排序鍵（[a, b, c, y, x]）', () => {
  const m1 = mv('x', 'b', seedNode(1), 10, 'A');
  const m2 = mv('x', 'c', seedNode(1), 11, 'B'); // 擱置
  const ops = [...ab(['a', 'x', 'b', 'c']), m1, m2, ins('y', 'c', 12), pick(m2.id, 'take_second', 13)];
  for (const late of [[m2.id], [ops.at(-1).id], []]) {
    const d = assertThreeWay(ops, { late });
    assert.deepEqual(list(d), ['a', 'b', 'c', 'y', 'x']);
    assert.deepEqual(kinds(d), [['time_point_moved', 'resolved']]);
  }
});

test('兩台把同一點移到同一個位置：仍擱置後到者（保守做法），清單只移一次', () => {
  const ops = [...ab(), ins('x', 'a', 10), mv('x', 'b', 'op-A-0010:0', 20, 'A'), mv('x', 'b', 'op-A-0010:0', 20, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.deepEqual(list(d), ['a', 'b', 'x']);
  assert.deepEqual(kinds(d), [['time_point_moved', 'pending']]);
});

test('移動會讓事實的生效點晚於失效點：擱置', () => {
  const ops = [...ab(['a', 'b', 'c']), fact('f1', 'b', 'c', 10), mv('c', 'a', seedNode(2), 20, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.deepEqual(list(d), ['a', 'b', 'c']);
  assert.deepEqual(kinds(d), [['time_point_violation', 'pending']]);
  // 不違規的移動照常生效：把 a 移到最後，b、c 的先後沒變
  const ok = assertThreeWay([...ab(['a', 'b', 'c']), fact('f1', 'b', 'c', 10), mv('a', 'c', seedNode(0), 20)]);
  assert.deepEqual(list(ok), ['b', 'c', 'a']);
  assert.deepEqual(ok.conflicts, []);
});

test('字串清單與物件清單混用；label 較晚者勝，平手比字串，被蓋掉的值進 overwrites', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter' });
  s.setChapters('s1', ['a', { id: 'b', label: '乙日' }]);
  assert.deepEqual(s.listTimePoints('s1'), [{ id: 'a', label: 'a' }, { id: 'b', label: '乙日' }]);
  assert.deepEqual(JSON.parse(s.listSpaces()[0].chapters_json), ['a', 'b']);
  s.updateTimePoint('s1', 'a', { label: '甲日' });
  assert.deepEqual(s.listTimePoints('s1'), [{ id: 'a', label: '甲日' }, { id: 'b', label: '乙日' }]);
  s.close();

  const base = [...ab(['a', { id: 'b', label: '乙日' }])];
  const two = [...base, up('b', '丙日', 20, 'A'), up('b', '丁日', 21, 'B')];
  for (const late of [[two.at(-1).id], [two.at(-2).id]]) {
    const d = assertThreeWay(two, { late });
    assert.equal(labels(d).b, '丁日');
    assert.deepEqual(d.conflicts, []);
    assert.deepEqual(d.overwrites.map((o) => [o.entity_id, o.field, o.old_value, o.new_value]),
      [['b', 'time_point.label', '乙日', '丙日'], ['b', 'time_point.label', '丙日', '丁日']]);
  }
  // 同一個 hlc（同裝置兩個程序撞號）：比字串，較大者勝，與到達順序無關
  const t1 = up('b', '丙日', 20); const t2 = { ...up('b', '丁日', 21), hlc: t1.hlc };
  for (const late of [[t1.id], [t2.id]]) assert.equal(labels(assertThreeWay([...base, t1, t2], { late })).b, '丙日' > '丁日' ? '丙日' : '丁日');
});

test('Store：before 換算、已被引用不能移除、未知錨點，都在寫入前丟錯且操作檔沒有新行', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['a', 'b'] });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲' }).entityId;
  s.insertTimePoint('s1', { id: 'x', label: '甲乙之間', before: 'b' });
  s.insertTimePoint('s1', { id: 'w', before: 'a' });
  assert.deepEqual(s.listTimePoints('s1'), [{ id: 'w', label: 'w' }, { id: 'a', label: 'a' }, { id: 'x', label: '甲乙之間' }, { id: 'b', label: 'b' }]);
  const written = s.oplog.readAll().filter((o) => o.type === 'insert_time_point');
  // 帶 before 的寫成版本 3，讓只懂版本 2 的程式停下（第五輪 I2）
  assert.deepEqual(written.map((o) => [o.v, o.data.after, o.data.before]), [[3, 'a', 'b'], [3, null, 'a']]);
  s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 'x', validTo: 'b', audience: 'public', author: 't' });
  s.logEpisode('s1', { at: 'w', source: '示範', audience: 'public', body: '甲出門' });
  const n = s.oplog.readAll().length;
  assert.throws(() => s.removeTimePoint('s1', 'x'), /這個時間點已被引用，不能移除：x/);
  assert.throws(() => s.removeTimePoint('s1', 'w'), /這個時間點已被引用，不能移除：w/);
  assert.throws(() => s.removeTimePoint('s1', 'z'), /找不到時間點：z/);
  assert.throws(() => s.insertTimePoint('s1', { id: 'y', after: 'z' }), /找不到時間點：z/);
  assert.throws(() => s.insertTimePoint('s1', { id: 'y', before: 'z' }), /找不到時間點：z/);
  assert.throws(() => s.insertTimePoint('s1', { id: 'x', after: 'a' }), /這個時間點已經存在：x/);
  assert.throws(() => s.insertTimePoint('s1', { id: 'y', after: 'a', before: 'b' }), /擇一/);
  assert.throws(() => s.insertTimePoint('s1', { id: 'y' }), /擇一/);
  assert.throws(() => s.insertTimePoint('s1', { id: '', after: 'a' }), /非空字串/);
  assert.throws(() => s.moveTimePoint('s1', 'z', { after: 'a' }), /找不到時間點：z/);
  assert.throws(() => s.moveTimePoint('s1', 'x', { after: 'z' }), /找不到時間點：z/);
  assert.throws(() => s.moveTimePoint('s1', 'x', { after: 'x' }), /自己/);
  assert.throws(() => s.moveTimePoint('s1', 'b', { before: 'x' }), /生效點|失效點/); // 事實 x 到 b 會倒過來
  assert.throws(() => s.updateTimePoint('s1', 'z', { label: '丙日' }), /找不到時間點：z/);
  assert.throws(() => s.setChapters('s1', ['w', 'a', 'b']), /x/); // 用過增量操作：少了 x
  assert.throws(() => s.setChapters('s1', ['a', 'w', 'x', 'b']), /順序/);
  assert.throws(() => s.insertTimePoint('nope', { id: 'y', after: null }), /找不到空間/);
  assert.equal(s.oplog.readAll().length, n);
  assert.deepEqual(s.listConflicts('s1', { audiences: everyone(s) }), []);
  // 合法的照常寫入
  s.moveTimePoint('s1', 'w', { after: 'a' });
  s.setChapters('s1', ['a', 'w', 'x', 'b', 'c']);
  s.insertTimePoint('s1', { id: 'y', after: null });
  s.removeTimePoint('s1', 'c');
  assert.deepEqual(s.listTimePoints('s1').map((p) => p.id), ['y', 'a', 'w', 'x', 'b']);
  const all = s.oplog.readAll();
  const mvOp = all.find((o) => o.type === 'move_time_point');
  const insW = all.find((o) => o.type === 'insert_time_point' && o.data.id === 'w');
  assert.deepEqual(mvOp.data, { id: 'w', after: 'a', fromNode: `${insW.id}:0` });
  // 原地移動（目的地就是現在的位置）：不做事、不寫操作
  const n2 = all.length;
  s.moveTimePoint('s1', 'w', { after: 'a' });
  s.moveTimePoint('s1', 'w', { before: 'x' });
  s.moveTimePoint('s1', 'y', { after: null });
  assert.equal(s.oplog.readAll().length, n2);
  assert.deepEqual(s.listTimePoints('s1').map((p) => p.id), ['y', 'a', 'w', 'x', 'b']);
  s.close();
});

test('Store：日期軸的空間不能用時間點操作；listSpaces 的欄位跟以前一樣', () => {
  const s = openStore(mkdirs());
  s.createSpace({ id: 'soc', name: '社群', kind: 'social', timeAxis: 'date' });
  assert.deepEqual(s.listSpaces().map((r) => ({ ...r })), [{ id: 'soc', name: '社群', kind: 'social', time_axis: 'date', chapters_json: null }]);
  const n = s.oplog.readAll().length;
  assert.throws(() => s.insertTimePoint('soc', { id: 'x', after: null }), /不是章節軸/);
  assert.throws(() => s.listTimePoints('nope'), /找不到空間/);
  assert.deepEqual(s.listTimePoints('soc'), []);
  assert.equal(s.oplog.readAll().length, n);
  s.close();
});

// ---- 兩台裝置並行的其他情境 ----
test('一台移動、一台移除同一個點：移除先到則移動擱置；移動先到則移除擱置成 time_point_moved，改採後到者就移除', () => {
  const a = [...ab(), ins('x', 'a', 10), rm('x', 'op-A-0010:0', 20, 'A'), mv('x', 'b', 'op-A-0010:0', 21, 'B')];
  for (const late of [[a.at(-1).id], [a.at(-2).id]]) {
    const d = assertThreeWay(a, { late });
    assert.deepEqual(list(d), ['a', 'b']);
    assert.deepEqual(kinds(d), [['time_point_violation', 'pending']]);
    assert.equal(d.conflicts[0].held_op, a.at(-1).id);
  }
  // 改採後到者也救不回來（點已經不在）：維持待決定
  assert.deepEqual(kinds(assertThreeWay([...a, pick(a.at(-1).id, 'take_second', 30)])), [['time_point_violation', 'pending']]);
  // 移動排在前：另一台的移除是對著移動前的畫面下的，擱置（2026-12-08 裁定：移除也比對擺放）
  const b = [...ab(), ins('x', 'a', 10), mv('x', 'b', 'op-A-0010:0', 20, 'A'), rm('x', 'op-A-0010:0', 21, 'B')];
  for (const late of [[b.at(-1).id], [b.at(-2).id]]) {
    const d = assertThreeWay(b, { late });
    assert.deepEqual(list(d), ['a', 'b', 'x']);
    assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.against, c.status]), [['op-B-0021', 'time_point_moved', 'op-A-0020', 'pending']]);
  }
  const taken = assertThreeWay([...b, pick('op-B-0021', 'take_second', 30)]);
  assert.deepEqual(list(taken), ['a', 'b']);
  assert.deepEqual(kinds(taken), [['time_point_moved', 'resolved']]);
});

test('移除對著舊世代：別台移除後又插入同一個 id，沒看到的那台帶舊節點移除，擱置', () => {
  const ops = [...ab(['a', 'x', 'b']), rm('x', seedNode(1), 10, 'A'), ins('x', 'a', 11, 'A'), rm('x', seedNode(1), 12, 'B')];
  for (const late of [[ops.at(-1).id], [ops.at(-2).id], [ops.at(-3).id]]) {
    const d = assertThreeWay(ops, { late });
    assert.deepEqual(list(d), ['a', 'x', 'b']);
    assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.against]), [['op-B-0012', 'time_point_moved', 'op-A-0011']]);
  }
});

test('移除的判斷先後：先看擺放再看引用；沒帶 fromNode 的移除擱置；改採後到者跳過擺放、引用照查', () => {
  // 位置被別台移動過、同時又被引用：擱置的種類是 time_point_moved（擺放先判）
  const both = [...ab(['a', 'x', 'b']), mv('x', 'b', seedNode(1), 10, 'A'), fact('f1', 'x', null, 11, 'A'), rm('x', seedNode(1), 12, 'B')];
  assert.deepEqual(kinds(assertThreeWay(both, { late: [both.at(-2).id] })), [['time_point_moved', 'pending']]);
  // 改採後到者：擺放那關跳過，引用還在，改成 time_point_violation 的理由擋住，維持待決定、點還在
  const kept = assertThreeWay([...both, pick('op-B-0012', 'take_second', 20)]);
  assert.deepEqual(list(kept), ['a', 'b', 'x']);
  assert.deepEqual(kinds(kept), [['time_point_moved', 'pending']]);
  // 沒帶 fromNode（跟沒帶 fromNode 的移動一樣）：擱置
  const bare = [...ab(['a', 'x', 'b']), mkOp('remove_time_point', { id: 'x' }, 10, { v: 2 })];
  const d = assertThreeWay(bare);
  assert.deepEqual(list(d), ['a', 'x', 'b']);
  assert.deepEqual(kinds(d), [['time_point_moved', 'pending']]);
  // 兩台插入內容相同的點，後到那台帶自己那筆插入的節點移除：生效（別名）
  const alias = [...ab(), ins('x', 'a', 10, 'A'), ins('x', 'a', 10, 'B'), rm('x', 'op-B-0010:0', 11, 'B')];
  const gone = assertThreeWay(alias, { late: [alias.at(-3).id] });
  assert.deepEqual([list(gone), gone.conflicts], [['a', 'b'], []]);
});

test('兩台各自插入同一個 id：內容相同視為同一筆；不同則後到者擱置，改採後到者就改 label 並移過去', () => {
  const same = [...ab(), ins('x', 'a', 10, 'A'), ins('x', 'a', 11, 'B')];
  const d0 = assertThreeWay(same, { late: [same.at(-2).id] });
  assert.deepEqual(list(d0), ['a', 'x', 'b']);
  assert.deepEqual(d0.conflicts, []);
  assert.equal(d0.time_points.filter((p) => p.id === 'x').length, 1);

  const diff = [...ab(), ins('x', 'a', 10, 'A'), mkOp('insert_time_point', { id: 'x', label: '另一個', after: 'b' }, 11, { dev: 'B', v: 2 })];
  for (const late of [[diff.at(-1).id], [diff.at(-2).id]]) {
    const d = assertThreeWay(diff, { late });
    assert.deepEqual(list(d), ['a', 'x', 'b']);
    assert.equal(labels(d).x, 'x');
    assert.deepEqual(kinds(d), [['time_point_clash', 'pending']]);
    assert.equal(d.conflicts[0].against, diff.at(-2).id);
  }
  const d2 = assertThreeWay([...diff, pick(diff.at(-1).id, 'take_second', 30)]);
  assert.deepEqual(list(d2), ['a', 'b', 'x']);
  assert.equal(labels(d2).x, '另一個');
  assert.deepEqual(kinds(d2), [['time_point_clash', 'resolved']]);
  assert.equal(d2.time_points.filter((p) => p.id === 'x').length, 1);
});

test('set_chapters 與增量操作交錯：整份清單排在插入之前就先覆寫再插入；排在之後而且少了點就擱置', () => {
  const first = [...ab(), sc(['a', 'b', 'c'], 9, 'B'), ins('x', 'a', 10, 'A')];
  for (const late of [[first.at(-1).id], [first.at(-2).id]]) {
    const d = assertThreeWay(first, { late });
    assert.deepEqual(list(d), ['a', 'x', 'b', 'c']);
    assert.deepEqual(d.conflicts, []);
  }
  const after = [...ab(), ins('x', 'a', 10, 'A'), sc(['a', 'b', 'c'], 11, 'B')];
  for (const late of [[after.at(-1).id], [after.at(-2).id]]) {
    const d = assertThreeWay(after, { late });
    assert.deepEqual(list(d), ['a', 'x', 'b']);
    assert.deepEqual(kinds(d), [['time_list_overwrite', 'pending']]);
    assert.equal(d.conflicts[0].held_op, after.at(-1).id);
  }
  // 選改採後到者：條件仍成立（還是少了 x），維持待決定
  assert.deepEqual(kinds(assertThreeWay([...after, pick(after.at(-1).id, 'take_second', 30)])), [['time_list_overwrite', 'pending']]);
});

test('用過增量操作後的超集合 set_chapters：新點可以在最前、中間、連續多個；另一台並行插入的點保留', () => {
  const ops = [...ab(), ins('x', 'a', 10), sc(['p', 'a', 'q', 'r', 'x', 'b', 'c', 'd'], 20, 'A'), ins('y', 'x', 20, 'B')];
  for (const late of [[ops.at(-1).id], [ops.at(-2).id]]) {
    const d = assertThreeWay(ops, { late });
    assert.deepEqual(list(d), ['p', 'a', 'q', 'r', 'x', 'y', 'b', 'c', 'd']);
    assert.deepEqual(d.conflicts, []);
  }
  // 物件形式帶 label：現有的點依較晚者勝更新 label；字串形式不動 label
  const lab = assertThreeWay([...ab(), up('a', '甲日', 10), sc(['a', { id: 'b', label: '乙日' }, { id: 'c', label: '丙日' }], 20)]);
  assert.deepEqual(labels(lab), { a: '甲日', b: '乙日', c: '丙日' });
});

test('移除時已被別台引用：擱置；引用排在移除之後：事實照舊寫入、不擱置（舊格式的 remember 行為不變）', () => {
  const held = [...ab(), ins('x', 'a', 10), fact('f1', 'x', null, 20, 'A'), rm('x', 'op-A-0010:0', 21, 'B')];
  for (const late of [[held.at(-1).id], [held.at(-2).id]]) {
    const d = assertThreeWay(held, { late });
    assert.deepEqual(list(d), ['a', 'x', 'b']);
    assert.deepEqual(kinds(d), [['time_point_violation', 'pending']]);
  }
  // 紀錄（episodes.at）也算引用
  const ep = [...ab(), ins('x', 'a', 10), mkOp('log_episode', { episodeId: 'p1', at: 'x', source: '示範', audience: 'public', body: '甲出門' }, 20), rm('x', 'op-A-0010:0', 21, 'B')];
  assert.deepEqual(kinds(assertThreeWay(ep)), [['time_point_violation', 'pending']]);
  // 反過來：移除排在前面，另一台的事實排在後面。舊格式的 remember 在套用層不檢查時間，行為照舊。
  const after = [...ab(), ins('x', 'a', 10), rm('x', 'op-A-0010:0', 20, 'A'), fact('f1', 'x', null, 21, 'B')];
  const d = assertThreeWay(after, { late: [after.at(-2).id] });
  assert.deepEqual(list(d), ['a', 'b']);
  assert.equal(d.facts.length, 1);
  assert.deepEqual(d.conflicts, []);
});

test('改名的對象已被另一台移除：擱置；兩台都移除同一個點：不衝突', () => {
  const ops = [...ab(), ins('x', 'a', 10), rm('x', 'op-A-0010:0', 20, 'A'), up('x', '丙日', 21, 'B')];
  assert.deepEqual(kinds(assertThreeWay(ops, { late: [ops.at(-2).id] })), [['time_point_violation', 'pending']]);
  const both = [...ab(), ins('x', 'a', 10), rm('x', 'op-A-0010:0', 20, 'A'), rm('x', 'op-A-0010:0', 20, 'B')];
  const d = assertThreeWay(both, { late: [both.at(-2).id] });
  assert.deepEqual(list(d), ['a', 'b']);
  assert.deepEqual(d.conflicts, []);
});

test('移除或移動一個點，插在它後面的點留在原位', () => {
  const base = [...ab(), ins('x', 'a', 10), ins('y', 'x', 11), ins('z', 'y', 12)];
  assert.deepEqual(list(assertThreeWay(base)), ['a', 'x', 'y', 'z', 'b']);
  assert.deepEqual(list(assertThreeWay([...base, rm('x', 'op-A-0010:0', 20)])), ['a', 'y', 'z', 'b']);
  assert.deepEqual(list(assertThreeWay([...base, mv('y', 'b', 'op-A-0011:0', 20)])), ['a', 'x', 'z', 'b', 'y']);
  // 移走之後再插在原錨點後面、移除後用同一個 id 重新插入，都照規則
  assert.deepEqual(list(assertThreeWay([...base, mv('y', 'b', 'op-A-0011:0', 20), ins('w', 'x', 21), rm('z', 'op-A-0012:0', 22), ins('z', null, 23)])),
    ['z', 'a', 'x', 'w', 'b', 'y']);
  // 一個點移到「原本插在自己後面的點」之後
  assert.deepEqual(list(assertThreeWay([...base, mv('x', 'z', 'op-A-0010:0', 20)])), ['a', 'y', 'z', 'x', 'b']);
});

test('錨點被另一台移走：插入跟著操作排序走，兩台結果相同、不擱置', () => {
  const ops = [...ab(), ins('x', 'a', 10), mv('x', 'b', 'op-A-0010:0', 20, 'A'), ins('y', 'x', 20, 'B')];
  // 移動排在前：y 跟著 x 的新位置
  for (const late of [[ops.at(-1).id], [ops.at(-2).id]]) assert.deepEqual(list(assertThreeWay(ops, { late })), ['a', 'b', 'x', 'y']);
  const rev = [...ab(), ins('x', 'a', 10), ins('y', 'x', 20, 'A'), mv('x', 'b', 'op-A-0010:0', 20, 'B')];
  // 插入排在前：y 留在 x 原本的位置
  for (const late of [[rev.at(-1).id], [rev.at(-2).id]]) assert.deepEqual(list(assertThreeWay(rev, { late })), ['a', 'y', 'b', 'x']);
});

// ---- 舊操作的相容 ----
test('沒用過增量操作：set_chapters 照舊整份覆寫（可改順序、可移除沒被引用的點），不帶 v', () => {
  const ops = [...ab(['a', 'b', 'c']), fact('f1', 'a', null, 5), sc(['c', 'a'], 10), sc(['c', 'a', 'd'], 11, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.deepEqual(list(d), ['c', 'a', 'd']);
  assert.deepEqual(d.conflicts, []);
  assert.equal(d.spaces[0].tp_incremental, 0);
  assert.deepEqual(d.time_points.filter((p) => !p.vacated).map((p) => [p.id, p.label, p.after_id, p.c_idx]),
    [['c', 'c', null, 0], ['a', 'a', 'c', 1], ['d', 'd', 'a', 2]]);
  assert.equal(opVersion('set_chapters', { chapters: ['a', 'b'] }), 1);
  assert.equal(opVersion('create_space', { name: 'n', kind: 'story', timeAxis: 'chapter', chapters: ['a'] }), 1);
  assert.equal(opVersion('set_chapters', { chapters: ['a', { id: 'b', label: '乙日' }] }), 2);
  assert.equal(opVersion('create_space', { name: 'n', kind: 'story', timeAxis: 'chapter', chapters: [{ id: 'a' }] }), 2);
  for (const t of ['insert_time_point', 'update_time_point', 'move_time_point', 'remove_time_point']) assert.equal(opVersion(t, {}), 2);
});

test('不帶 v 的舊操作，清單裡的物件不當成時間點：chapters_json 逐字照舊；帶 v: 2 才是 { id, label }', () => {
  const db = openDb(':memory:');
  applyOp(db, mkOp('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['a', 'b'] }, 1));
  applyOp(db, mkOp('set_chapters', { chapters: ['a', { id: 'b', label: '乙日' }] }, 2));
  assert.equal(db.prepare('SELECT chapters_json FROM spaces').get().chapters_json, '["a",{"id":"b","label":"乙日"}]');
  assert.deepEqual(orderedIds(db, 's1'), ['a']);
  applyOp(db, mkOp('set_chapters', { chapters: ['a', { id: 'b', label: '乙日' }] }, 3, { v: 2 }));
  assert.equal(db.prepare('SELECT chapters_json FROM spaces').get().chapters_json, '["a","b"]');
  assert.deepEqual(orderedIds(db, 's1'), ['a', 'b']);
  db.close();
  const d = assertThreeWay([mkOp('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['a', { id: 'b', label: '乙日' }] }, 1)]);
  assert.equal(d.spaces[0].chapters_json, '["a",{"id":"b","label":"乙日"}]');
});

test('舊程式寫得出來的不規則清單（重複、空字串）：chapters_json 逐字照舊，比較仍取第一次出現的位置', () => {
  const db = openDb(':memory:');
  for (const o of [...ab(['a', 'b', 'a', '', 'c'])]) applyOp(db, o);
  const row = db.prepare('SELECT * FROM spaces WHERE id = ?').get('s1');
  assert.equal(row.chapters_json, '["a","b","a","","c"]');
  assert.deepEqual(orderedIds(db, 's1'), ['a', 'b', 'c']);
  const sp = { ...row, chapters: JSON.parse(row.chapters_json) };
  assert.equal(cmpTime(sp, 'a', 'b'), -1);
  assert.equal(cmpTime(sp, 'b', 'c'), -1);
  assert.equal(rankOf(sp).get('a'), 0);
  // 之後用增量操作：清單整理成不重複的
  applyOp(db, ins('x', 'a', 10));
  assert.equal(db.prepare('SELECT chapters_json FROM spaces WHERE id = ?').get('s1').chapters_json, '["a","x","b","c"]');
  db.close();
  assert.deepEqual(list(assertThreeWay([...ab(['a', 'b', 'a', '', 'c']), ins('x', 'a', 10)])), ['a', 'x', 'b', 'c']);
});

test('set_chapters 寫在空間建立之前、create_space 不帶 chapters、重送帶 chapters 的 create_space：照舊', () => {
  const db = openDb(':memory:');
  applyOp(db, mkOp('set_chapters', { chapters: ['a', 'b'] }, 1));
  assert.deepEqual({ ...db.prepare('SELECT id, name, time_axis, chapters_json FROM spaces').get() },
    { id: 's1', name: null, time_axis: null, chapters_json: '["a","b"]' });
  applyOp(db, mkOp('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter' }, 2));
  assert.equal(db.prepare('SELECT chapters_json FROM spaces').get().chapters_json, '["a","b"]');
  applyOp(db, mkOp('set_chapters', {}, 3));
  assert.equal(db.prepare('SELECT chapters_json FROM spaces').get().chapters_json, '[]');
  applyOp(db, mkOp('create_space', { name: '改名', kind: 'story', timeAxis: 'chapter', chapters: ['c'] }, 4));
  assert.deepEqual({ ...db.prepare('SELECT name, chapters_json FROM spaces').get() }, { name: '改名', chapters_json: '["c"]' });
  db.close();
  // 沒有章節清單的空間，chapters_json 維持空值
  const d = assertThreeWay([mkOp('create_space', { name: '社群', kind: 'social', timeAxis: 'date' }, 1)]);
  assert.equal(d.spaces[0].chapters_json, null);
  assert.deepEqual(d.time_points, []);
});

test('重送的 create_space 帶清單：照 set_chapters 的規則，少了被引用的點就擱置，名稱照樣更新', () => {
  const ops = [...ab(['a', 'b', 'c']), fact('f1', 'c', null, 10),
    mkOp('create_space', { name: '改名', kind: 'story', timeAxis: 'chapter', chapters: ['a', 'b'] }, 11, { dev: 'B' })];
  const d = assertThreeWay(ops, { late: [ops.at(-1).id] });
  assert.deepEqual(list(d), ['a', 'b', 'c']);
  assert.equal(d.spaces[0].name, '改名');
  assert.deepEqual(kinds(d), [['time_list_overwrite', 'pending']]);
});

test('日期軸或不存在的空間收到時間點操作：資料有誤，略過並警告，不丟錯', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const ops = [mkOp('create_space', { name: '社群', kind: 'social', timeAxis: 'date' }, 1), ins('x', null, 2),
    mkOp('insert_time_point', { id: 'y', label: 'y', after: null }, 3, { space: 'nope', v: 2 })];
  const d = assertThreeWay(ops);
  assert.deepEqual(d.time_points, []);
  assert.deepEqual(d.conflicts, []);
  assert.ok(warn.mock.callCount() >= 2);
});

// ---- 節點識別換了、位置沒被別人改：移動不該被擱置 ----
// 兩個 Store 各自一個操作資料夾（兩台裝置），先共用同一份建立空間的操作，再各寫各的，最後把操作合在一起重播。
// 兩台的 hlc 都取系統時鐘：要讓下一筆確定排在前面幾筆之後，中間隔幾毫秒。
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);
function twoDevices(chapters) {
  const a = openStore(mkdirs());
  a.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters });
  const cfgB = mkdirs();
  fs.mkdirSync(cfgB.opsDir, { recursive: true });
  for (const f of a.oplog.files()) fs.copyFileSync(path.join(a.oplog.dir, f), path.join(cfgB.opsDir, f));
  const b = openStore(cfgB);
  tick();
  const merged = () => [...new Map([...a.oplog.readAll(), ...b.oplog.readAll()].map((o) => [o.id, o])).values()];
  return { a, b, merged, close: () => { a.close(); b.close(); } };
}

test('Store：兩台各自插入內容相同的同一個點，之後其中一台移動它，合併後移動生效（不論哪一台的插入排在前）', () => {
  for (const mover of ['a', 'b']) {
    const d = twoDevices(['a', 'b', 'c']);
    d.a.insertTimePoint('s1', { id: 'x', after: 'a' });
    d.b.insertTimePoint('s1', { id: 'x', after: 'a' });
    tick();
    d[mover].moveTimePoint('s1', 'x', { after: 'c' });
    const ops = d.merged();
    assert.equal(ops.filter((o) => o.type === 'insert_time_point').length, 2);
    const dump = assertThreeWay(ops, { late: [ops.at(-1).id] });
    assert.deepEqual(list(dump), ['a', 'b', 'c', 'x']);
    assert.deepEqual(dump.conflicts, []);
    d.close();
  }
});

test('Store：一台重送內容相同的整份清單，另一台沒看到就移動其中一個點，合併後移動生效', () => {
  const d = twoDevices(['a', 'x', 'b', 'c']);
  d.a.setChapters('s1', ['a', 'x', 'b', 'c']);
  assert.equal(d.a.oplog.readAll().filter((o) => o.type === 'set_chapters').length, 1);
  tick();
  d.b.moveTimePoint('s1', 'x', { after: 'c' });
  const ops = d.merged();
  const dump = assertThreeWay(ops, { late: [ops.find((o) => o.type === 'set_chapters').id] });
  assert.deepEqual(list(dump), ['a', 'b', 'c', 'x']);
  assert.deepEqual(dump.conflicts, []);
  d.close();
});

test('兩台各自插入相同的點之後各自移動它：後到的移動照樣擱置（別名不會放行真正的並行移動）', () => {
  const base = ab(['a', 'b', 'c']);
  const ops = [...base, ins('x', 'a', 10, 'A'), ins('x', 'a', 10, 'B'),
    mv('x', 'b', 'op-A-0010:0', 11, 'A'), mv('x', 'c', 'op-B-0010:0', 12, 'B')];
  const dump = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.deepEqual(list(dump), ['a', 'b', 'x', 'c']);
  assert.deepEqual(dump.conflicts.map((c) => [c.id, c.kind, c.against]), [['op-B-0012', 'time_point_moved', 'op-A-0011']]);
  assert.deepEqual(dump.tp_alias.map((r) => [r.alias, r.node]), [['op-B-0010:0', 'op-A-0010:0']]); // 別名還在，但指的是已經空出來的舊節點
});

// ---- 引用排在移除或移動之後（這一輪不修，留給 Task 6、7）----
test('timeRefProblem：引用的點不在清單、或區間倒置，回傳說明；日期軸與空值不管', () => {
  const db = openDb(':memory:');
  for (const o of [...ab(['a', 'b', 'c']), ins('x', 'a', 10), rm('b', seedNode(1), 11),
    mkOp('create_space', { name: '社群', kind: 'social', timeAxis: 'date' }, 12, { space: 'soc' })]) applyOp(db, o);
  assert.equal(timeRefProblem(db, 's1', { points: ['a', 'x', null, ''], intervals: [['a', 'c'], ['x', 'x'], ['a', null]] }), null);
  assert.deepEqual(timeRefProblem(db, 's1', { points: ['b'] }), { problem: 'missing', detail: '引用的時間點不在清單裡：b' });
  assert.equal(timeRefProblem(db, 's1', { intervals: [['a', 'b']] }).problem, 'missing');
  const inv = timeRefProblem(db, 's1', { intervals: [['c', 'x']] });
  assert.equal(inv.problem, 'inverted');
  assert.match(inv.detail, /晚於/);
  assert.equal(timeRefProblem(db, 'soc', { points: ['2026-01-01'], intervals: [['2026-02-01', '2026-01-01']] }), null);
  assert.equal(timeRefProblem(db, 'nope', { points: ['a'] }), null);
  db.close();
});

// 時間引用：一台移除（或移動）時間點，另一台並行寫了引用它的事實，而且排在後面。
// 舊格式的 remember、log_episode、invalidate 在套用層不檢查時間（改它們會動到舊操作的重播結果）。
// 版本 2 的 remember 在套用層檢查（Task 6）；事件表與版本 2 的 supersede 留給 Task 7。
const v2fact = (factId, validFrom, validTo, k, dev) => mkOp('remember',
  { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom, validTo, audience: 'public' }, k, { dev, v: 2 });
// 主控 2026-12-08 裁定（偏離設計 5.9 的「整筆略過」，待作者確認）：這個點可能是被另一台並行移除的，
// 略過就是合法的事實無紀錄消失，所以擱置成待決定衝突。
test('版本 2 的引用操作：引用的點已被另一台移除，擱置成 fact_time_missing（不略過）', () => {
  const gone = [...ab(['a', 'x', 'b', 'c']), rm('x', seedNode(1), 10, 'A'), v2fact('f1', 'x', 'b', 11, 'B')];
  const d1 = assertThreeWay(gone, { late: [gone.at(-2).id] });
  assert.deepEqual(d1.facts, []);
  assert.deepEqual(d1.conflicts.map((c) => [c.id, c.kind, c.status]), [[gone.at(-1).id, 'fact_time_missing', 'pending']]);
  assert.deepEqual(list(d1), ['a', 'b', 'c']);
});
// 5.9 沒有規定：引用的點都在，但另一台的移動排在前面，讓這筆事實的區間變成開始晚於結束。
// 先比照敘事單位擱置成待決定衝突（待作者確認）。
test('版本 2 的引用操作：另一台移動之後區間倒置，擱置成 fact_time_inverted（設計 5.9 沒寫，待作者確認）', () => {
  const moved = [...ab(['a', 'x', 'b', 'c']), mv('x', 'c', seedNode(1), 10, 'A'), v2fact('f1', 'x', 'b', 11, 'B')];
  const d = assertThreeWay(moved, { late: [moved.at(-2).id] });
  assert.deepEqual(d.facts, []);
  assert.deepEqual(d.conflicts.map((c) => [c.id, c.kind, c.status]), [[moved.at(-1).id, 'fact_time_inverted', 'pending']]);
});

// ---- 登記表與排名 ----
test('REF_COUNTERS、ORDER_CHECKS 可以往裡加；pointRefs 是各計數的總和', () => {
  const db = openDb(':memory:');
  for (const o of [...ab(['a', 'b', 'c']), fact('f1', 'a', 'b', 10), fact('f2', 'a', null, 11),
    mkOp('log_episode', { episodeId: 'p1', at: 'a', source: '示範', audience: 'public', body: '甲出門' }, 12)]) applyOp(db, o);
  assert.equal(pointRefs(db, 's1', 'a'), 3);
  assert.equal(pointRefs(db, 's1', 'b'), 1);
  assert.equal(pointRefs(db, 's1', 'c'), 0);
  assert.equal(pointRefs(db, 'other', 'a'), 0);
  const extra = (d, space, id) => (id === 'c' ? 2 : 0);
  REF_COUNTERS.push(extra);
  const veto = () => '示範：一律不准移動';
  try {
    assert.equal(pointRefs(db, 's1', 'c'), 2);
    applyOp(db, rm('c', seedNode(2), 20));
    assert.equal(db.prepare('SELECT kind FROM conflicts').get().kind, 'time_point_violation');
    ORDER_CHECKS.push(veto);
    applyOp(db, mv('c', null, seedNode(2), 21));
    assert.deepEqual(db.prepare('SELECT detail FROM conflicts WHERE id = ?').get('op-A-0021').detail, '示範：一律不准移動');
    assert.deepEqual(orderedIds(db, 's1'), ['a', 'b', 'c']);
  } finally {
    REF_COUNTERS.splice(REF_COUNTERS.indexOf(extra), 1);
    if (ORDER_CHECKS.includes(veto)) ORDER_CHECKS.splice(ORDER_CHECKS.indexOf(veto), 1);
  }
  db.close();
});

test('rankOf：id 對排名，同一個空間物件只建一次；未知的章節照舊丟錯', () => {
  const sp = { time_axis: 'chapter', chapters: ['a', 'b', 'c'] };
  const r = rankOf(sp);
  assert.deepEqual([...r], [['a', 0], ['b', 1], ['c', 2]]);
  assert.equal(rankOf(sp), r);
  assert.equal(cmpTime(sp, 'a', 'c'), -1);
  assert.equal(cmpTime(sp, 'c', 'c'), 0);
  assert.throws(() => cmpTime(sp, 'a', 'z'), /未知的章節：z/);
  assert.equal(cmpTime({ time_axis: 'date' }, '2026-01-01', '2026-01-02'), -1);
  assert.deepEqual(Object.keys(sp), ['time_axis', 'chapters']);
});

// ---- 效能：一萬個點 ----
test('一萬個時間點：插入一個點只寫固定幾列，不重排其他點；查先後用排名表', () => {
  const N = 10000;
  const db = openDb(':memory:');
  const ids = Array.from({ length: N }, (_, i) => `p${i}`);
  applyOp(db, mkOp('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ids }, 1));
  applyOp(db, ins('w0', 'p10', 2)); // 第一次增量操作會做一次整理
  const snap = () => db.prepare('SELECT node, id, after_node, c_idx, vacated FROM time_points WHERE space = ? ORDER BY node').all('s1');
  const before = snap();
  const c0 = db.prepare('SELECT total_changes() AS n').get().n;
  const t0 = performance.now();
  applyOp(db, ins('w1', 'p5000', 3));
  const ms = performance.now() - t0;
  const changed = db.prepare('SELECT total_changes() AS n').get().n - c0;
  // 一列新節點、一列 spaces（清單快取）、一列 applied
  assert.ok(changed <= 4, `插入一個點改了 ${changed} 列`);
  const after = snap();
  assert.equal(after.length, before.length + 1);
  const byNode = new Map(after.map((r) => [r.node, r]));
  for (const r of before) assert.deepEqual(byNode.get(r.node), r);
  const row = db.prepare('SELECT * FROM spaces WHERE id = ?').get('s1');
  const sp = { ...row, chapters: JSON.parse(row.chapters_json) };
  assert.equal(sp.chapters.length, N + 2);
  assert.equal(sp.chapters[sp.chapters.indexOf('p5000') + 1], 'w1');
  assert.deepEqual(sp.chapters, orderedIds(db, 's1'));
  const t1 = performance.now();
  rankOf(sp);
  const build = performance.now() - t1;
  const t2 = performance.now();
  let acc = 0;
  for (let i = 0; i < 100000; i++) acc += cmpTime(sp, ids[(i * 7919) % N], 'w1');
  const per = (performance.now() - t2) / 100000;
  assert.ok(Number.isFinite(acc));
  // 移除與移動同樣只動固定幾列
  const c1 = db.prepare('SELECT total_changes() AS n').get().n;
  applyOp(db, mv('w1', 'p9000', 'op-A-0003:0', 4));
  applyOp(db, rm('w0', 'op-A-0002:0', 5));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conflicts').get().n, 0);
  assert.ok(db.prepare('SELECT total_changes() AS n').get().n - c1 <= 9);
  assert.deepEqual(JSON.parse(db.prepare('SELECT chapters_json FROM spaces').get().chapters_json), orderedIds(db, 's1'));
  console.log(`# 一萬點：插入一個點 ${ms.toFixed(2)} ms、改 ${changed} 列；建排名表 ${build.toFixed(2)} ms；比一次先後 ${(per * 1e6).toFixed(0)} ns`);
  db.close();
});
