// 路線（設計 5.3、5.8）。示範案件全是虛構的甲、乙、丙。
// 規範性例子的設定：時間點 t0 到 t10；主線 M；支線 B、C 都在 t5 從主線分出；孫路線 G 在 t8 從 B 分出。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { importStory } from '../../core/import.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { mkOp, baseOps, assertThreeWay } from './helpers/threeway.mjs';
import { rebuildAll } from '../../core/store.mjs';
import { openDb } from '../../core/sqlite.mjs';
import { routeCtx, factSeenOn, endOn } from '../../core/routes.mjs';

const P = ['public'];
const A = { audience: 'public', author: 't' };
const T = Array.from({ length: 11 }, (_, i) => `t${i}`);
function open(name = 'a') {
  const root = mkTmp(`routes-${name}-`);
  const dirs = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  return { dirs, s: openStore(dirs) };
}
function world() {
  const { s, dirs } = open();
  s.createSpace({ id: 's1', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: T });
  const ent = (type, name) => s.upsertEntity('s1', { type, name }).entityId;
  const add = (subjectId, predicate, o) => s.remember('s1', { subjectId, ...(predicate ? { predicate } : {}), ...o, ...A }).factId;
  const [甲, 乙, 丙] = ['甲某', '乙某', '丙某'].map((n) => ent('person', n));
  const F1 = add(甲, '持有', { objectText: '鑰匙', validFrom: 't2' });
  const B = s.createRoute('s1', { name: '乙線', forkAt: 't5', condition: '信了乙' });
  const G = s.createRoute('s1', { name: '孫線', parent: B, forkAt: 't8' });
  const C = s.createRoute('s1', { name: '丙線', forkAt: 't5' });
  const holds = (st = s) => (route, at, who = 甲) => st.getEntity('s1', who, { audiences: P, at, route }).activeFacts.map((f) => f.object_text).sort().join('、');
  return { s, dirs, ent, add, 甲, 乙, 丙, F1, B, G, C, holds: holds(), holdsOn: holds };
}

test('例一：界線逐個祖先算', () => {
  const w = world();
  w.add(w.乙, '擔任', { objectText: '城主', validFrom: 't6' });
  for (const [r, a, b] of [[undefined, '鑰匙', '城主'], [w.B, '鑰匙', ''], [w.G, '鑰匙', '']]) {
    assert.equal(w.holds(r, 't9'), a);
    assert.equal(w.holds(r, 't9', w.乙), b);
  }
  w.s.close();
});

test('例二、例三：分岔之後的失效不往下傳；支線的失效只傳給之後才分出去的', () => {
  const m = world();
  m.s.invalidate('s1', m.F1, 't7');
  assert.deepEqual([undefined, m.B, m.G].map((r) => m.holds(r, 't9')), ['', '鑰匙', '鑰匙']);
  m.s.close();
  for (const [at, want] of [['t7', ['', '', '鑰匙', '鑰匙']], ['t9', ['', '鑰匙', '鑰匙', '鑰匙']]]) {
    const w = world();
    w.s.invalidate('s1', w.F1, at, null, 'public', { route: '乙線' });
    assert.deepEqual([w.B, w.G, undefined, w.C].map((r) => w.holds(r, 't9')), want, at);
    w.s.close();
  }
});

test('例四、例五：分岔點當下的事不傳入；支線的事要到那個時間才成立；早於分岔點拒絕；查分岔之前等於查上層', () => {
  const w = world();
  w.add(w.丙, '關上', { objectText: '城門', validFrom: 't5' });
  assert.equal(w.holds(w.B, 't6', w.丙), '');
  assert.equal(w.holds('main', 't6', w.丙), '城門');
  w.add(w.丙, '打開', { objectText: '城門', validFrom: 't9', route: w.B });
  assert.equal(w.holds(w.B, 't6', w.丙), '');
  assert.equal(w.holds(w.B, 't9', w.丙), '城門');
  assert.equal(w.holds(w.G, 't9', w.丙), '');
  assert.throws(() => w.add(w.丙, '到', { objectText: '渡口', validFrom: 't3', route: w.B }), /t3 早於路線「乙線」的分岔點 t5/);
  assert.throws(() => w.add(w.丙, '到', { objectText: '渡口', route: w.B }), /什麼時候起/);
  assert.equal(w.holds(w.B, 't3'), w.holds(undefined, 't3'));
  w.s.close();
});

test('取代只在那條路線；更正套到所有繼承到的路線，也套到支線的取代之前', () => {
  const w = world();
  const N = w.s.supersede('s1', w.F1, { at: 't6', route: w.B, objectText: '短刀', ...A }).factId;
  assert.deepEqual([undefined, w.B, w.G, w.C].map((r) => w.holds(r, 't9')), ['鑰匙', '短刀', '短刀', '鑰匙']);
  w.s.correct('s1', w.F1, { fact: { objectText: '令牌' }, reason: '寫錯', audience: 'public' });
  assert.deepEqual([undefined, w.B, w.G, w.C].map((r) => w.holds(r, 't9')), ['令牌', '短刀', '短刀', '令牌']);
  assert.equal(w.holds(w.B, 't5'), '令牌');
  // 支線專屬的事實：主線不能改它；更正沿用它的路線
  assert.throws(() => w.s.supersede('s1', N, { at: 't7', objectText: '長刀', ...A }), /屬於一條支線/);
  assert.throws(() => w.s.invalidate('s1', N, 't7'), /屬於一條支線/);
  assert.throws(() => w.s.supersede('s1', N, { at: 't7', route: w.C, objectText: '長刀', ...A }), /不在路線「丙線」上/);
  assert.throws(() => w.s.supersede('s1', w.F1, { at: 't7', route: w.B, objectText: '長刀', ...A }), /更正|取代/);
  w.s.correct('s1', N, { fact: { objectText: '匕首' }, reason: '寫錯', audience: 'public' });
  assert.deepEqual([undefined, w.B, w.G, w.C].map((r) => w.holds(r, 't9')), ['令牌', '匕首', '匕首', '令牌']);
  w.s.close();
});

test('主線不受支線影響：search、timeline、recall、neighbors、casebook 都不列支線的事', () => {
  const w = world();
  w.add(w.甲, '說', { objectText: '支線才有的話', validFrom: 't6', route: w.B });
  w.add(w.甲, '結拜', { objectEntity: w.丙, validFrom: 't6', route: w.B });
  const dump = (route) => JSON.stringify([w.s.search('s1', '支線才有的話', { audiences: P, route }), w.s.timeline('s1', { audiences: P, route }),
    w.s.recall('s1', { names: ['甲某'], audiences: P, route }), w.s.neighbors('s1', w.甲, { audiences: P, route })]);
  for (const r of [undefined, w.C]) assert.doesNotMatch(dump(r), /支線才有的話|結拜/);
  assert.match(dump(w.B), /支線才有的話/);
  assert.match(dump('乙線'), /結拜/);
  assert.throws(() => dump('沒有這條'), /找不到路線/);
  w.s.close();
});

function scenes(w) {
  const W = w.s.createUnit('s1', { kind: 'work', title: '示範作' });
  const one = w.s.createUnit('s1', { parent: W, kind: '章', title: '第一章', timeFrom: 't1' });
  const two = w.s.createUnit('s1', { parent: W, kind: '章', title: '第二章', timeFrom: 't5' });
  const m1 = w.s.createUnit('s1', { parent: one, kind: '場', title: '開場', timeFrom: 't2', present: [w.甲] });
  const m2 = w.s.createUnit('s1', { parent: two, kind: '場', title: '主線揭曉', timeFrom: 't6', present: [w.甲, w.乙] });
  const b2 = w.s.createUnit('s1', { parent: two, kind: '場', title: '支線對質', timeFrom: 't7', present: [w.甲, w.乙], route: w.B });
  const show = (u, o) => w.s.remember('s1', { subject: { kind: 'unit', id: u }, predicate: '揭露', ...o, ...A });
  return { W, one, two, m1, m2, b2, show };
}

test('同一個人在兩條路線上知道的不同；動筆前檢查照那一場的路線；讀者只看過這條路線的場次', () => {
  const w = world();
  const X = w.add(w.乙, '下毒於', { objectText: '那壺茶', validFrom: 't2' });
  const u = scenes(w);
  w.add(w.甲, null, { objectFact: X, validFrom: 't2', stance: 'unaware' });
  const mind = w.s.db.prepare("SELECT id FROM facts WHERE stance = 'unaware'").get().id;
  w.s.supersede('s1', mind, { at: 't6', stance: 'known', objectFact: X, ...A });
  const who = (route, at) => w.s.whoKnows('s1', { factId: X, at, audiences: P, route });
  assert.equal(who(undefined, 't9').known.length, 1);
  assert.equal(who(w.B, 't9').unaware.length, 1);
  assert.equal(who(w.B, 't9').known.length, 0);
  // 支線上另記一次知道：不跟主線的撞，跟自己路線的「不知道」要用取代
  assert.throws(() => w.add(w.甲, null, { objectFact: X, validFrom: 't7', stance: 'known', route: w.B }), /已經有一筆/);
  w.s.supersede('s1', mind, { at: 't8', route: w.B, stance: 'known', objectFact: X, ...A });
  assert.deepEqual([who(w.B, 't7').unaware.length, who(w.B, 't8').known.length, who(w.C, 't9').unaware.length], [1, 1, 1]);

  u.show(u.m1, { objectFact: w.F1 });
  u.show(u.m2, { objectFact: X });
  const main = w.s.sceneBrief('s1', { unitId: u.m2, audiences: P });
  const side = w.s.sceneBrief('s1', { unitId: u.b2, audiences: P });
  assert.doesNotMatch(main.text, /路線：/);
  assert.match(side.text, /^〔路線：乙線〕/);
  assert.match(side.text, /鑰匙[^\n]*（開場）/);
  assert.doesNotMatch(side.text, /主線揭曉/);
  assert.match(w.s.sceneBrief('s1', { beforeUnitId: u.b2, at: 't7', present: ['甲某'], audiences: P }).text, /^〔路線：乙線〕/);
  assert.ok(w.s.sceneBrief('s1', { unitId: u.b2, audiences: P, maxChars: 300 }).text.length <= 300);
  assert.throws(() => w.s.sceneBrief('s1', { unitId: u.b2, audiences: P, route: 'main' }), /找不到/);
  assert.throws(() => w.s.createUnit('s1', { parent: u.b2, kind: '拍', title: '錯放', route: w.C }), /另一條路線/);
  const child = w.s.createUnit('s1', { parent: u.b2, kind: '拍', title: '跟著上層' });
  assert.equal(w.s.db.prepare('SELECT route FROM units WHERE id = ?').get(child).route, w.B);
  w.s.close();
});

test('案情檢查每條路線分開看：主線揭曉了，支線沒有揭曉就抓得到', () => {
  const w = world();
  const cup = w.ent('item', '茶杯');
  const X = w.add(w.乙, '下毒於', { objectText: '那壺茶', validFrom: 't2' });
  w.add(cup, '支持', { objectFact: X, validFrom: 't2' });
  const u = scenes(w);
  u.show(u.m1, { objectEntity: cup });
  u.show(u.m2, { objectFact: X });
  const kinds = (route) => w.s.caseCheck('s1', { audiences: P, route }).issues.map((x) => x.kind);
  assert.deepEqual([kinds(undefined), kinds(w.B)], [[], ['unsolved']]);
  u.show(u.b2, { objectFact: X });
  assert.deepEqual([kinds(undefined), kinds(w.B), kinds(w.C)], [[], [], ['unsolved']]);
  w.s.close();
});

test('分岔的場次：從那一場起，支線的讀者沒看過主線', () => {
  const w = world();
  const u = scenes(w);
  const D = w.s.createRoute('s1', { name: '丁線', forkAt: 't5', forkUnit: u.m1 });
  assert.equal(w.s.getUnit('s1', u.m1, { audiences: P, route: D }), null);
  assert.ok(w.s.getUnit('s1', u.m1, { audiences: P, route: w.B }));
  assert.ok(w.s.getUnit('s1', u.one, { audiences: P, route: D }));
  w.s.close();
});

test('時間點：支線的事不能被移到分岔點之前；分岔點不能移除；查過之後再寫，馬上查得到', () => {
  const w = world();
  w.add(w.丙, '到', { objectText: '渡口', validFrom: 't7', route: w.B });
  assert.equal(w.holds(w.B, 't9', w.丙), '渡口');
  assert.throws(() => w.s.moveTimePoint('s1', 't7', { after: 't3' }));
  assert.throws(() => w.s.removeTimePoint('s1', 't5'));
  w.add(w.丙, '進', { objectText: '客棧', validFrom: 't8', route: w.B });
  assert.equal(w.holds(w.B, 't9', w.丙), '客棧、渡口');
  w.s.close();
});

test('兩台各自改同一條事實：不論哪台先同步、重開、從操作紀錄重建，結果都一樣', () => {
  const run = (order) => {
    const w = world();
    const { s: s2, dirs: d2 } = open('b');
    s2.close();
    // 每台只送出自己寫的那一份
    const mine = (dir) => { const id = JSON.parse(fs.readFileSync(path.join(dir, '.device.json'), 'utf8')).device; return fs.readdirSync(dir).find((f) => f.endsWith(`-${id}.jsonl`)); };
    const copy = (from, to) => fs.copyFileSync(path.join(from, mine(from)), path.join(to, mine(from)));
    copy(w.dirs.opsDir, d2.opsDir);
    const b = openStore(d2);
    w.s.invalidate('s1', w.F1, 't7');
    w.s.supersede('s1', w.F1, { at: 't6', route: w.B, objectText: '短刀', ...A });
    b.supersede('s1', w.F1, { at: 't7', route: w.B, objectText: '長刀', ...A });
    b.invalidate('s1', w.F1, 't6', null, 'public', { route: w.C });
    w.s.close(); b.close();
    if (order) { copy(d2.opsDir, w.dirs.opsDir); copy(w.dirs.opsDir, d2.opsDir); } else { copy(w.dirs.opsDir, d2.opsDir); copy(d2.opsDir, w.dirs.opsDir); }
    const views = [];
    for (const d of [w.dirs, d2]) {
      for (const fresh of [false, true]) {
        if (fresh) for (const x of ['', '-wal', '-shm']) fs.rmSync(d.dbPath + x, { force: true });
        const st = openStore(d);
        const h = w.holdsOn(st);
        views.push(JSON.stringify([[undefined, w.B, w.G, w.C].map((r) => h(r, 't9')), st.listConflicts('s1', { audiences: P }).map((c) => c.kind)]));
        st.close();
      }
    }
    assert.equal(new Set(views).size, 1, views.join('\n'));
    return JSON.parse(views[0]);
  };
  const [state, conflicts] = run(true);
  assert.deepEqual(state, ['', '短刀', '短刀', '']);
  assert.deepEqual(conflicts, ['route_double_supersede']);
  assert.deepEqual(run(false), [state, conflicts]);
});

test('匯入可以建路線；沒用到路線的操作照舊寫原本的格式版本；用到的寫版本 6', () => {
  const { s, dirs } = open('i');
  s.createSpace({ id: 's1', name: '示範', kind: 'story', timeAxis: 'chapter', chapters: T });
  importStory(s, 's1', [
    { type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲某' } },
    { type: 'create_unit', data: { unitId: '@作', kind: 'work', title: '示範作' } },
    { type: 'remember', data: { factId: '@f', subjectId: '@甲', predicate: '持有', objectText: '鑰匙', validFrom: 't2', ...A } },
    { type: 'create_route', data: { routeId: '@線', name: '乙線', forkAt: 't5', condition: '@ 開頭的文字不是代號' } },
    { type: 'create_unit', data: { unitId: '@場', parent: '@作', kind: '場', title: '支線場', route: '@線' } },
    { type: 'supersede', data: { oldFactId: '@f', at: 't6', route: '@線', fact: { objectText: '短刀', ...A } } },
  ].map((x) => JSON.stringify(x)).join('\n'));
  const who = s.db.prepare('SELECT id FROM entities').get().id;
  const holds = (route) => s.getEntity('s1', who, { audiences: P, at: 't9', route }).activeFacts.map((f) => f.object_text).join();
  assert.deepEqual([holds(), holds('乙線')], ['鑰匙', '短刀']);
  s.updateRoute('s1', '乙線', { name: '信了乙' });
  assert.equal(s.listRoutes('s1')[0].name, '信了乙');
  s.remember('s1', { subjectId: who, predicate: '到', objectText: '渡口', validFrom: 't1', ...A });
  const ops = fs.readdirSync(dirs.opsDir).filter((f) => f.endsWith('.jsonl')).flatMap((f) => fs.readFileSync(path.join(dirs.opsDir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
  assert.equal(ops.at(-1).v, 4);
  assert.equal(ops.at(-2).v, 6);
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  assert.throws(() => s.createRoute('soc', { name: 'x', forkAt: '2026-01-01' }), /只能|小說/);
  s.close();
});

test('一萬條事實、二十條路線：第一次查一條路線 2 秒內，之後 0.5 秒內', () => {
  const w = world();
  const rows = [];
  for (let i = 0; i < 200; i++) rows.push({ type: 'create_entity', data: { entityId: `@e${i}`, type: 'person', name: `路人${i}號` } });
  for (let i = 0; i < 10000; i++) rows.push({ type: 'remember', data: { subjectId: `@e${i % 200}`, predicate: `事${i % 50}`, objectText: `內容${i}`, validFrom: T[i % 11], ...A } });
  for (let i = 0; i < 17; i++) rows.push({ type: 'create_route', data: { name: `線${i}`, forkAt: 't6' } });
  importStory(w.s, 's1', rows.map((x) => JSON.stringify(x)).join('\n'));
  const time = (f) => { const t = performance.now(); f(); return performance.now() - t; };
  const q = () => w.s.recall('s1', { names: ['路人3號'], at: 't9', audiences: P, route: w.G });
  const cold = time(q);
  const warm = time(q);
  assert.ok(cold < 2000 && warm < 500, `第一次 ${cold.toFixed(0)}、之後 ${warm.toFixed(0)} 毫秒`);
  console.log(`路線查詢：第一次 ${cold.toFixed(0)}、之後 ${warm.toFixed(0)} 毫秒`);
  w.s.close();
});

// ---- 手寫操作：抵達順序不同、重開、重建的結果相同 ----
const node = (n) => `op-A-0001:${n}`;
const cr = (id, at, k, extra = {}, dev = 'A') => mkOp('create_route', { routeId: id, name: id, forkAt: `t${at}`, forkAtGen: node(at), ...extra }, k, { dev, v: 6 });
const rem = (id, at, k, extra = {}, dev = 'A') => mkOp('remember', { factId: id, subjectId: 'e1', predicate: '持有', object: { kind: 'text', text: id }, validFrom: `t${at}`, validFromGen: node(at),
  audience: 'public', canon: 'proposed', ...extra }, k, { dev, v: extra.route ? 6 : 4 });
const kinds = (d) => d.conflicts.map((c) => [c.kind, c.status]);

test('兩台各建同一個 id 的路線：後到者擱置，寫在它上面的事跟著擱置，不套到先到者那條', () => {
  const a = cr('r', 5, 20);
  const b = cr('r', 6, 21, {}, 'B');
  const fb = rem('f', 7, 22, { route: 'r', routeGen: b.id }, 'B');
  const child = cr('g', 8, 23, { parent: 'r', parentGen: b.id }, 'B');
  const d = assertThreeWay([...baseOps(), a, b, fb, child], { late: [a.id] });
  assert.deepEqual(kinds(d), [['route_clash', 'pending'], ['route_ref_held', 'pending'], ['route_ref_held', 'pending']]);
  assert.deepEqual([d.routes.map((r) => r.fork_at), d.facts], [['t5'], []]);
});

test('另一台把時間點移走：早於分岔點的支線事實擱置；路線的欄位較晚者勝，舊值留在覆寫紀錄', () => {
  const r = cr('r', 5, 20);
  const mv = mkOp('move_time_point', { id: 't7', after: 't2', fromNode: node(7) }, 21, { dev: 'B', v: 2 });
  const f = rem('f', 7, 22, { route: 'r', routeGen: r.id });
  const up = (value, k, dev) => mkOp('update_route', { routeId: 'r', routeGen: r.id, field: 'name', value }, k, { dev, v: 6 });
  const d = assertThreeWay([...baseOps(), r, mv, f, up('甲名', 30, 'A'), up('乙名', 31, 'B')], { late: [mv.id] });
  assert.equal(d.facts.length, 0);
  assert.equal(d.conflicts.length, 1);
  assert.equal(d.routes[0].name, '乙名');
  assert.deepEqual(d.overwrites.filter((o) => o.field === 'route.name').map((o) => o.old_value), ['r', '甲名']);
  // 反過來：先有支線的事實，另一台再移動時間點，移動那筆擱置
  const mv2 = mkOp('move_time_point', { id: 't7', after: 't2', fromNode: node(7) }, 25, { dev: 'B', v: 2 });
  const d2 = assertThreeWay([...baseOps(), r, f, mv2], { late: [f.id] });
  assert.equal(d2.facts.length, 1);
  assert.deepEqual(d2.conflicts.map((c) => c.id), [mv2.id]);
});

// 隨機情境：跟照著規則逐步走的簡單寫法比對（沿路線從主線走下來，到界線就換下一條，走到哪記到哪）
test('隨機產生的路線樹與增刪改：每條路線、每個時間點的結果跟逐步推演相同', () => {
  let seed = 20261224;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  let compared = 0;
  for (let round = 0; round < 60; round++) {
    const ops = baseOps();
    let k = 20;
    const routes = [{ id: null, parent: null, fork: -1 }];
    for (let i = 0; i < 1 + rnd(4); i++) {
      const p = routes[rnd(routes.length)];
      const fork = Math.max(1, p.fork) + rnd(11 - Math.max(1, p.fork));
      const op = cr(`r${i}`, fork, k++, p.id ? { parent: p.id, parentGen: p.op } : {});
      ops.push(op);
      routes.push({ id: `r${i}`, parent: p, fork, op: op.id });
    }
    const facts = [];
    for (let i = 0; i < 6; i++) {
      const r = routes[rnd(routes.length)];
      const at = Math.max(0, r.fork) + rnd(11 - Math.max(0, r.fork));
      const op = rem(`f${i}`, at, k++, r.id ? { route: r.id, routeGen: r.op } : {});
      ops.push(op);
      facts.push({ id: `f${i}`, r, at, gen: op.id, ends: [] });
    }
    for (let i = 0; i < 8; i++) {
      const f = facts[rnd(facts.length)];
      const lineage = (x) => { const o = []; for (let c = x; c; c = c.parent) o.push(c); return o; };
      const cand = routes.filter((r) => lineage(r).includes(f.r));
      const r = cand[rnd(cand.length)];
      // 這條路線看得到這條事實才寫得進去：一路上的界線都要晚於事實的開始
      if (lineage(r).slice(0, lineage(r).indexOf(f.r)).some((x) => x.fork <= f.at)) continue;
      const lo = Math.max(f.at, r.fork, 0);
      const at = lo + rnd(11 - lo);
      ops.push(mkOp('invalidate', { factId: f.id, factGen: f.gen, at: `t${at}`, atGen: node(at), ...(r.id ? { route: r.id, routeGen: r.op } : {}) }, k++, { v: r.id ? 6 : 2 }));
      f.ends.push({ r, at });
    }
    const db = openDb(':memory:');
    rebuildAll(db, ops);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conflicts').get().n, 0, `第 ${round} 輪有衝突`);
    for (const r of routes) {
      const path = [];
      for (let c = r; c; c = c.parent) path.unshift(c);
      const c = routeCtx(db, 's1', r.id);
      const rows = db.prepare('SELECT * FROM facts').all();
      if (r.id === null) for (const f of rows.filter((x) => x.route == null)) assert.equal(f.valid_to, endOn(c, f).at, `第 ${round} 輪主線快取 ${f.id}`);
      for (let t = 0; t <= 10; t++) {
        const live = new Set();
        path.forEach((seg, i) => {
          const until = i + 1 < path.length ? path[i + 1].fork : 11;
          for (let x = 0; x < until && x <= t; x++) {
            for (const f of facts) if (f.r === seg && f.at === x) live.add(f.id);
            for (const f of facts) if (f.ends.some((e) => e.r === seg && e.at === x)) live.delete(f.id);
          }
        });
        const got = rows.filter((f) => factSeenOn(c, f) && Number(f.valid_from.slice(1)) <= t).filter((f) => { const e = endOn(c, f).at; return e == null || Number(e.slice(1)) > t; }).map((f) => f.id);
        assert.deepEqual(got.sort(), [...live].sort(), `第 ${round} 輪 ${r.id ?? '主線'} t${t}`);
        compared++;
      }
    }
    db.close();
  }
  assert.ok(compared > 1500);
});
