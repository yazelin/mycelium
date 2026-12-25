// 案情檢查。示範案件全是虛構的甲、乙、丙、丁。每種破綻都有一個會抓到的例子和一個不該抓的例子。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../../core/store.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const P = ['public'];
const A = { audience: 'public', author: 't' };
const T = Array.from({ length: 10 }, (_, i) => `t${i}`);
function kase() {
  const root = mkTmp('casecheck-');
  const dirs = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const s = openStore(dirs);
  s.createSpace({ id: 's1', name: '示範案件', kind: 'story', timeAxis: 'chapter', chapters: T });
  const ent = (type, name) => s.upsertEntity('s1', { type, name }).entityId;
  const add = (subjectId, predicate, o) => s.remember('s1', { subjectId, ...(predicate ? { predicate } : {}), ...o, ...A }).factId;
  const [甲, 乙, 丙, 丁] = ['甲某', '乙某', '丙某', '丁某'].map((n) => ent('person', n));
  const W = s.createUnit('s1', { kind: 'work', title: '示範' });
  const U = [1, 2, 3, 4].map((n) => s.createUnit('s1', { parent: W, kind: '場', title: `第${n}場`, timeFrom: `t${n + 4}` }));
  const show = (n, o) => s.remember('s1', { subject: { kind: 'unit', id: U[n - 1] }, predicate: '揭露', ...o, ...A }).factId;
  const check = (o = {}) => s.caseCheck('s1', { audiences: P, ...o });
  const kinds = () => check().issues.map((x) => x.kind);
  return { s, dirs, ent, add, show, check, kinds, 甲, 乙, 丙, 丁, W, U };
}

test('同時在兩地：重疊才算；接著換地方不算；廚房在宅子裡不算；說謊的行蹤不算', () => {
  const k = kase();
  const [宅, 廚, 街] = ['宅子', '廚房', '市集'].map((n) => k.ent('place', n));
  k.add(廚, '位於', { objectEntity: 宅 });
  k.add(k.甲, '在', { objectEntity: 宅, validFrom: 't1', validTo: 't4' });
  k.add(k.甲, '在', { objectEntity: 廚, validFrom: 't2', validTo: 't3' });
  k.add(k.甲, '在', { objectEntity: 街, validFrom: 't4', validTo: 't5' });
  const real = k.add(k.乙, '在', { objectEntity: 宅, validFrom: 't1', validTo: 't4' });
  k.add(k.乙, '在', { objectEntity: 街, validFrom: 't2', validTo: 't3', stance: 'claim', contradicts: real });
  assert.deepEqual(k.kinds(), []);
  k.add(k.甲, '在', { objectEntity: 街, validFrom: 't3', validTo: 't4' });
  const r = k.check();
  assert.deepEqual(r.issues.map((x) => x.kind), ['two_places']);
  assert.match(r.text, /甲某在t3同時在(宅子和市集|市集和宅子)/);
  assert.match(r.text, /沒有記「揭露」/);
  k.s.close();
});

test('死後還有行動：死前的不算；死後說話、出現在某地都抓', () => {
  const k = kase();
  const X = k.add(k.乙, '下毒於', { objectText: '那壺茶', validFrom: 't2' });
  k.add(k.丙, '死於', { objectText: '毒茶', validFrom: 't3' });
  k.add(k.丙, '說', { objectFact: X, validFrom: 't3' });
  k.add(k.丙, '在', { objectText: '客棧', validFrom: 't1' });
  assert.deepEqual(k.kinds(), []);
  k.add(k.丙, '說', { objectFact: X, validFrom: 't4' });
  k.add(k.丙, '在', { objectText: '渡口', validFrom: 't5' });
  assert.equal(k.kinds().filter((x) => x === 'after_death').length, 2);
  k.s.close();
});

test('說出自己不知道的事、還沒發生就知道；後來才知道、沒有紀錄的不抓', () => {
  const k = kase();
  const X = k.add(k.乙, '下毒於', { objectText: '那壺茶', validFrom: 't2' });
  const b = k.add(k.丁, null, { objectFact: X, validFrom: 't2', stance: 'unaware' });
  k.s.supersede('s1', b, { at: 't5', stance: 'known', objectFact: X, ...A });
  k.add(k.丁, '說', { objectFact: X, validFrom: 't6' });
  k.add(k.甲, '說', { objectFact: X, validFrom: 't3' });
  assert.deepEqual(k.kinds(), []);
  k.add(k.丁, '說', { objectFact: X, validFrom: 't4' });
  k.add(k.甲, null, { objectFact: X, validFrom: 't1', stance: 'known' });
  assert.deepEqual(k.kinds(), ['spoke_unknown', 'knew_early']);
  k.s.close();
});

test('因果繞圈：分岔又會合不算，真的繞回來才算，只報一次', () => {
  const k = kase();
  const [a, b, c, d] = ['欠債', '爭吵', '借刀', '命案'].map((n) => k.ent('event', n));
  for (const [x, y] of [[a, b], [a, c], [b, d], [c, d]]) k.add(x, '導致', { objectEntity: y, validFrom: 't1' });
  assert.deepEqual(k.kinds(), []);
  k.add(d, '導致', { objectEntity: a, validFrom: 't1' });
  const loops = k.check().issues;
  assert.ok(loops.length >= 1 && loops.every((x) => x.kind === 'cause_loop'));
  assert.match(loops[0].text, /欠債 → .*命案 → 欠債/);
  k.s.close();
});

test('讀者公平：沒記線索、線索太晚、線索沒給看、給了線索沒揭曉、錯誤說法沒澄清', () => {
  const k = kase();
  const 茶杯 = k.ent('item', '茶杯');
  const X = k.add(k.乙, '下毒於', { objectText: '那壺茶', validFrom: 't2' });
  const C = k.add(k.丁, '下毒於', { objectText: '那壺清茶', validFrom: 't2', stance: 'claim', contradicts: X });
  k.add(k.甲, null, { objectFact: C, validFrom: 't3', stance: 'believed' });
  k.show(1, { objectFact: C });
  assert.deepEqual(k.kinds(), ['open_lie']);
  k.show(3, { objectFact: X });
  assert.deepEqual(k.kinds(), ['no_clue']);
  const E = k.add(茶杯, '支持', { objectFact: X, validFrom: 't3' });
  assert.deepEqual(k.kinds(), ['late_clue', 'hidden_clue']);
  k.show(4, { objectFact: E });
  assert.deepEqual(k.kinds(), ['late_clue']);
  assert.match(k.check().text, /第3場揭曉；線索到第4場才出現/);
  k.show(2, { objectEntity: 茶杯 }); // 看到物件也算看到線索
  assert.deepEqual(k.kinds(), []);
  const Y = k.add(k.丁, '偷走', { objectText: '帳本', validFrom: 't2' });
  k.add(茶杯, '支持', { objectFact: Y, validFrom: 't3' });
  assert.deepEqual(k.kinds(), ['unsolved']);
  k.s.close();
});

test('更正前後算同一件事；看不到的事實不影響結果；重跑相同；命令列有抓到時狀態碼 1', () => {
  const k = kase();
  const X = k.add(k.乙, '下毒於', { objectText: '那壺茶', validFrom: 't2' });
  const 茶杯 = k.ent('item', '茶杯');
  k.add(茶杯, '支持', { objectFact: X, validFrom: 't3' });
  k.show(1, { objectEntity: 茶杯 });
  k.s.correct('s1', X, { fact: { objectText: '那壺茶（溫的）' }, reason: '寫清楚', audience: 'public' });
  const X2 = k.s.db.prepare("SELECT id FROM facts WHERE object_text LIKE '%溫的%'").get().id;
  k.show(2, { objectFact: X2 });
  assert.deepEqual(k.kinds(), []);
  const secret = { audience: 'role:作者', author: 't' };
  k.s.remember('s1', { subjectId: k.甲, predicate: '在', objectText: '密室', validFrom: 't1', ...secret });
  k.s.remember('s1', { subjectId: k.甲, predicate: '在', objectText: '渡口', validFrom: 't1', ...secret });
  assert.deepEqual(k.kinds(), []);
  const all = k.check({ audiences: ['public', 'role:作者'] });
  assert.deepEqual(all.issues.map((x) => x.kind), ['two_places']);
  assert.equal(JSON.stringify(k.check({ audiences: ['public', 'role:作者'] })), JSON.stringify(all));
  k.s.close();
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../bin/mycelium.mjs');
  const r = spawnSync(process.execPath, [cli, 'case-check', '--space', 's1', '--db', k.dirs.dbPath, '--ops', k.dirs.opsDir], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout.trimEnd(), all.text);
});

test('兩部以上作品要給作品；社交空間不能用', () => {
  const k = kase();
  k.s.createUnit('s1', { kind: 'work', title: '另一部' });
  assert.throws(() => k.check(), /有 2 部作品/);
  assert.deepEqual(k.check({ work: '示範' }).issues, []);
  k.s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  assert.throws(() => k.s.caseCheck('soc', { audiences: P }), /只能用在小說空間/);
  k.s.close();
});

test('同一件東西同時在兩地抓；搬過去的不抓', () => {
  const k = kase();
  const 傘 = k.ent('item', '黑傘');
  k.add(傘, '在', { objectText: '天井', validFrom: 't1', validTo: 't3' });
  k.add(傘, '在', { objectText: '書房', validFrom: 't3', validTo: 't5' });
  assert.deepEqual(k.kinds(), []);
  k.add(傘, '在', { objectText: '市集', validFrom: 't2', validTo: 't3' });
  assert.deepEqual(k.kinds(), ['item_two_places']);
  k.s.close();
});

test('昏迷：被抬去別處、醒來以後說話不抓；昏迷時說話或得知新的事抓', () => {
  const k = kase();
  const X = k.add(k.乙, '下毒於', { objectText: '那壺茶', validFrom: 't2' });
  k.add(k.丙, '昏迷', { objectText: '叫不醒', validFrom: 't3', validTo: 't6' });
  k.add(k.丙, '在', { objectText: '醫館', validFrom: 't4' });
  k.add(k.丙, '說', { objectFact: X, validFrom: 't6' });
  assert.deepEqual(k.kinds(), []);
  k.add(k.丙, '說', { objectFact: X, validFrom: 't4' });
  k.add(k.丙, null, { stance: 'known', objectFact: X, validFrom: 't5' });
  assert.deepEqual(k.kinds(), ['while_out', 'while_out']);
  k.s.close();
});

test('一開始就告訴讀者、後來才有人否認的事，不算缺線索；先聽到謊話才揭曉的照抓', () => {
  for (const [truthAt, lieAt, want] of [[1, 3, []], [3, 1, ['no_clue']]]) {
    const k = kase();
    const X = k.add(k.甲, '交代', { objectText: '留兩碗', validFrom: 't1' });
    const lie = k.add(k.甲, '交代', { objectText: '今年不吃', validFrom: 't1', stance: 'claim', contradicts: X });
    k.add(k.乙, '說', { objectFact: lie, validFrom: 't5' });
    k.show(truthAt, { objectFact: X });
    k.show(lieAt, { objectFact: lie });
    assert.deepEqual(k.kinds(), want);
    k.s.close();
  }
});

test('伏筆先埋後收不抓；還沒埋就收抓', () => {
  for (const [plant, pay, want] of [[1, 3, []], [2, 2, []], [3, 1, ['early_payoff']]]) {
    const k = kase();
    const H = k.ent('thread', '那碗粥');
    k.add(H, '埋於', { object: { kind: 'unit', id: k.U[plant - 1] } });
    k.add(H, '收於', { object: { kind: 'unit', id: k.U[pay - 1] } });
    assert.deepEqual(k.kinds(), want);
    k.s.close();
  }
});

test('在場寫成場次的一般事實、規則寫成人物的一般事實：說明該記在哪裡；記對的不抓', () => {
  const k = kase();
  const 規 = k.s.upsertEntity('s1', { type: 'rule', name: '不說謊', summary: '甲某從頭到尾不說謊' }).entityId;
  k.add(規, '適用於', { objectEntity: k.甲, validFrom: 't0' });
  assert.deepEqual(k.kinds(), []);
  k.s.remember('s1', { subject: { kind: 'unit', id: k.U[0] }, predicate: '在場', objectEntity: k.甲, ...A });
  k.add(k.甲, '規則', { objectText: '不說謊', validFrom: 't0' });
  const r = k.check();
  assert.deepEqual(r.issues.map((x) => x.kind), ['misfiled', 'misfiled']);
  assert.match(r.text, /寫進那一場的 present/);
  assert.match(r.text, /type 是 rule 的實體/);
  k.s.close();
});

test('在場名單跟行蹤對不上：抓；在宅子裡的不同房間、沒寫行蹤的不抓', () => {
  const k = kase();
  const [宅, 廚, 閣, 城] = ['宅子', '廚房', '閣樓', '城裡'].map((n) => k.ent('place', n));
  for (const x of [廚, 閣]) k.add(x, '位於', { objectEntity: 宅 });
  k.s.updateUnit('s1', k.U[0], { present: [k.甲, k.乙, k.丙, k.丁] });
  k.add(k.甲, '在', { objectEntity: 宅, validFrom: 't4', validTo: 't6' });
  k.add(k.乙, '在', { objectEntity: 廚, validFrom: 't4', validTo: 't6' });
  k.add(k.丁, '在', { objectEntity: 城, validFrom: 't4', validTo: 't6' }); // 只寫到城：不比
  assert.deepEqual(k.kinds(), []);
  k.s.updateUnit('s1', k.U[0], { present: [k.乙, k.丙] });
  k.add(k.丙, '在', { objectEntity: 閣, validFrom: 't4', validTo: 't6' });
  const r = k.check();
  assert.deepEqual(r.issues.map((x) => x.kind), ['scene_split']);
  assert.match(r.issues[0].text, /丙某在閣樓/);
  assert.equal(r.issues[0].factIds.length, 2);
  k.s.close();
});

test('證物還沒出現讀者就看到：抓；同一場裡出現的不抓', () => {
  for (const [n, from, want] of [[1, 't8', ['early_reveal']], [1, 't6', []], [1, 't5', []], [2, 't5', []]]) {
    const k = kase();
    const 鞋 = k.ent('item', '鞋印');
    k.add(鞋, '在', { objectText: '門口', validFrom: from });
    k.show(n, { objectEntity: 鞋 });
    assert.deepEqual(k.kinds(), want, `${n} ${from}`);
    k.s.close();
  }
});

test('同一件證據又支持又反駁：抓；兩件證據各說各話不抓。只收不埋：抓', () => {
  const k = kase();
  const [傘, 鞋] = ['雨傘', '鞋印'].map((n) => k.ent('item', n));
  const f = k.add(k.甲, '打破', { objectText: '花瓶', validFrom: 't1' });
  k.add(傘, '支持', { objectFact: f, validFrom: 't1' });
  k.add(鞋, '反駁', { objectFact: f, validFrom: 't1' });
  assert.deepEqual(k.kinds(), []);
  k.add(傘, '反駁', { objectFact: f, validFrom: 't2' });
  assert.deepEqual(k.kinds(), ['both_ways']);
  k.add(k.ent('thread', '那碗粥'), '收於', { object: { kind: 'unit', id: k.U[1] } });
  assert.deepEqual(k.kinds(), ['no_plant', 'both_ways']);
  k.s.close();
});
