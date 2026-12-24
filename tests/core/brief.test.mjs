// 動筆前檢查與伏筆（設計 5.6、5.7、第六節、第八節 1c 的驗收）。示範故事全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../../core/store.mjs';
import { importStory } from '../../core/import.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const P = ['public'];
const A = { audience: 'public', author: 't' };
const T = Array.from({ length: 10 }, (_, i) => `t${i}`);
function kase() {
  const root = mkTmp('brief-');
  const dirs = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const s = openStore(dirs);
  s.createSpace({ id: 's1', name: '示範案件', kind: 'story', timeAxis: 'chapter', chapters: T });
  const ent = (type, name, summary) => s.upsertEntity('s1', { type, name, summary }).entityId;
  const add = (subjectId, predicate, o) => s.remember('s1', { subjectId, ...(predicate ? { predicate } : {}), ...o, ...A }).factId;
  const unit = (id) => ({ object: { kind: 'unit', id } });
  const [甲, 乙, 丙, 丁] = ['甲某', '乙某', '丙某', '丁某'].map((n) => ent('person', n));
  const W = s.createUnit('s1', { kind: 'work', title: '示範' });
  const ch = s.createUnit('s1', { parent: W, kind: '章', title: '第一章' });
  const U = [1, 2, 3, 4, 5].map((n) => s.createUnit('s1', { parent: ch, kind: '場', title: `第${n}場`, timeFrom: `t${n}`, timeTo: `t${n}`, present: [甲, 乙] }));
  return { s, dirs, ent, add, unit, 甲, 乙, 丙, 丁, W, ch, U };
}
const brief = (k, o = {}) => k.s.sceneBrief('s1', { unitId: k.U[2], audiences: P, ...o });
const names = (rows) => rows.map((r) => r.name);
const part = (text, n) => text.split('\n').slice(text.split('\n').findIndex((l) => l.startsWith(`${n}、`)) + 1).join('\n').split(/\n[一二三四五六七八九]、/)[0];

test('伏筆：之前埋的、還沒收的才列；逾期在前；這一場要收、要埋的標出來；棄用與已收的不列', () => {
  const k = kase();
  const th = (name, planted, due, extra = () => {}) => {
    const id = k.ent('thread', name);
    if (planted) k.add(id, '埋於', k.unit(planted));
    if (due) k.add(id, '預計收於', typeof due === 'string' && due.startsWith('t') ? { object: { kind: 'time_point', id: due } } : k.unit(due));
    extra(id);
    return id;
  };
  const [u1, u2, u3, u4, u5] = k.U;
  th('斷玉', u2, u5);
  th('舊信', u1, u2);
  th('黑傘', u1, 't2');
  th('鑰匙', u1, u3);
  th('令牌', u1, null, (id) => k.add(id, '收於', k.unit(u2)));
  th('紙條', u1, null, (id) => k.add(id, '收於', k.unit(u4)));
  th('馬蹄', u1, null, (id) => k.add(id, '棄用', { objectText: '跟主線無關' }));
  th('燈油', u3, u5);
  th('後話', u4, u5);
  th('無處', null, u5);
  const r = k.s.openThreads('s1', { unitId: '第3場', audiences: P });
  assert.deepEqual(names(r.open), ['舊信', '黑傘', '鑰匙', '紙條', '斷玉']);
  assert.deepEqual(r.open.map((t) => t.state), ['overdue', 'overdue', 'close', 'open', 'open']);
  assert.deepEqual([names(r.plantHere), names(r.unplaced)], [['燈油'], ['無處']]);
  assert.match(r.text, /【逾期】舊信（埋於 第1場；預計收於 第2場）/);
  // 換了預計收的地方：只看目前有效的那一版
  const old = k.s.db.prepare("SELECT id FROM facts WHERE predicate = '預計收於' AND object_ref = ?").get(u2).id;
  k.s.correct('s1', old, { fact: k.unit(u4), reason: '改到後面收', audience: 'public' });
  assert.equal(k.s.openThreads('s1', { unitId: u3, audiences: P }).open.find((t) => t.name === '舊信').state, 'open');
  assert.equal(brief(k).threads.length, 6);
  assert.match(brief(k).status, /不完整：這些伏筆沒寫埋在哪裡，沒列入：無處/);
  k.s.close();
});

test('續作的動筆前檢查：前作埋的伏筆、揭露過的事都算在前面；前作查不到續作的', () => {
  const k = kase();
  const W2 = k.s.createUnit('s1', { kind: 'work', title: '續篇', basedOn: k.W });
  const v = k.s.createUnit('s1', { parent: W2, kind: '場', title: '續一', timeFrom: 't8', present: [k.甲] });
  const v2 = k.s.createUnit('s1', { parent: W2, kind: '場', title: '續二', timeFrom: 't9', present: [k.甲] });
  const [a, b] = [k.ent('thread', '斷玉'), k.ent('thread', '新線')];
  k.add(a, '埋於', k.unit(k.U[4]));
  k.add(b, '埋於', k.unit(v));
  const open = (u) => names(k.s.openThreads('s1', { unitId: u, audiences: P }).open);
  assert.deepEqual([open(v2), open(k.U[4])], [['斷玉', '新線'], []]);
  assert.throws(() => k.s.sceneBrief('s1', { at: 't8', present: ['甲某'], audiences: P }), /有 2 部作品/);
  assert.match(k.s.sceneBrief('s1', { at: 't8', present: ['甲某'], work: '續篇', audiences: P }).status, /缺少敘事位置/);
  k.s.close();
});

test('規則：適用於在場的人、這一場的上層、作品才列；失效的不列；沒寫範圍的照列並標明', () => {
  const k = kase();
  const rule = (name, o, t = {}) => { const id = k.ent('rule', name, `${name}的內容`); if (o) k.add(id, '適用於', { ...o, ...t }); return id; };
  rule('稱呼', { objectEntity: k.甲 }, { validFrom: 't1', validTo: 't4' });
  rule('過期', { objectEntity: k.甲 }, { validFrom: 't1', validTo: 't2' });
  rule('不在場', { objectEntity: k.丙 });
  rule('這章', k.unit(k.ch));
  rule('全書', k.unit(k.W));
  rule('別場', k.unit(k.U[0]));
  rule('沒寫', null);
  const t = brief(k).rules.map((r) => r.text);
  assert.deepEqual(t.map((x) => x.split('：')[0]).sort(), ['全書', '沒寫', '稱呼', '這章'].sort());
  assert.ok(t.some((x) => /沒寫的內容（沒寫適用範圍）/.test(x)));
  assert.equal(brief(k, { present: ['丙某'] }).rules.length, 5);
  k.s.close();
});

function mystery() {
  const k = kase();
  const X = k.add(k.乙, '下毒於', { objectText: '那壺茶', validFrom: 't1' });
  const C = k.add(k.丙, '下毒於', { objectText: '那壺清茶', validFrom: 't1', stance: 'claim', contradicts: X });
  k.add(k.乙, null, { objectFact: X, validFrom: 't1', stance: 'known' });
  k.add(k.甲, null, { objectFact: C, validFrom: 't2', stance: 'believed' });
  k.add(k.乙, '說', { objectFact: C, validFrom: 't2' });
  k.add(k.甲, '投宿於', { objectText: '客棧', validFrom: 't2', validTo: 't6' });
  k.add(k.甲, '懷恨', { objectEntity: k.乙, validFrom: 't1' });
  k.add(k.甲, '拜師於', { objectText: '山上', validFrom: 't7' });
  return { ...k, X, C };
}

test('各段內容：狀態、關係、想法、說謊、資訊落差；之後才發生的事不出現；沒紀錄寫未記錄', () => {
  const k = mystery();
  const r = brief(k, { present: [k.丁] });
  assert.equal(r.status, '完整');
  assert.match(part(r.text, '二'), /甲某　投宿於：客棧/);
  assert.match(part(r.text, '三'), /甲某　懷恨：乙某/);
  assert.match(part(r.text, '四'), /乙某　說過：.*明知不符/);
  assert.equal(r.gaps.length, 1);
  assert.match(r.gaps[0].text, /乙某：知道/);
  assert.match(r.gaps[0].text, /甲某：誤信相反的說法/);
  assert.match(r.gaps[0].text, /丁某：未記錄/);
  assert.match(r.gaps[0].text, /讀者：還沒揭露/);
  assert.ok(!r.text.includes('山上'), '之後的事');
  assert.ok(!r.text.includes('t6'), '不提什麼時候結束');
  assert.match(brief(k, { at: 't7' }).text, /山上/);
  // 未證實的說法只在框裡
  for (const l of r.text.split('\n').filter((x) => x.includes('清茶'))) assert.match(l, /(以為：|說|說法)「丙某下毒於那壺清茶」/);
  k.s.close();
});

test('讀者已知：只算這一場之前揭露的；這一場要揭露的另外標；掛在所屬章的不當成已揭露', () => {
  const k = mystery();
  const show = (u, f) => k.s.remember('s1', { subject: { kind: 'unit', id: u }, predicate: '揭露', objectFact: f, ...A }).factId;
  show(k.U[4], k.X);
  assert.match(brief(k).gaps[0].text, /還沒揭露/);
  show(k.ch, k.X);
  assert.match(brief(k).gaps[0].text, /還沒揭露/);
  show(k.U[1], k.C);
  show(k.U[2], k.X);
  const r = brief(k);
  assert.deepEqual(r.reader.map((x) => x.text), ['這一場要揭露：「乙某下毒於那壺茶」', '說法「丙某下毒於那壺清茶」（第2場）']);
  assert.match(k.s.sceneBrief('s1', { unitId: k.U[3], audiences: P }).gaps[0].text, /讀者：已揭露/);
  k.s.close();
});

test('缺東西就說缺：沒有在場者報錯；沒有敘事位置、時間點、認不出主題都列為不完整', () => {
  const k = mystery();
  const e = k.s.createUnit('s1', { parent: k.ch, kind: '場', title: '空場' });
  assert.throws(() => k.s.sceneBrief('s1', { unitId: e, audiences: P }), /缺少在場者/);
  assert.throws(() => k.s.sceneBrief('s1', { unitId: e, present: ['查無此人'], audiences: P }), /找不到在場者/);
  assert.match(k.s.sceneBrief('s1', { unitId: e, present: ['甲某'], audiences: P }).status, /缺少故事時間點/);
  const r = k.s.sceneBrief('s1', { at: 't3', present: ['甲某'], topics: ['客棧老闆'], audiences: P });
  assert.match(r.status, /缺少敘事位置.*未辨識主題：客棧老闆/);
  assert.equal(r.complete, false);
  assert.equal(r.text.split('缺少敘事位置，未檢查').length, 3);
  assert.ok(k.s.sceneBrief('s1', { at: 't3', beforeUnitId: k.U[2], present: ['甲某'], audiences: P }).complete);
  k.s.close();
});

test('裁剪：普通狀態灌爆時規則全文、落差保底；裁掉的筆數相符；規則本身超量就寫超量；主題相關的排最前', () => {
  const k = mystery();
  const 玉 = k.ent('item', '斷玉');
  for (let i = 0; i < 60; i++) k.add(k.甲, `習慣${i}`, { objectText: `每天做第${i}件小事`, validFrom: 't1' });
  k.add(k.甲, '收藏', { objectEntity: 玉, validFrom: 't1' });
  const rule = k.ent('rule', '紅線', '規矩'.repeat(50));
  k.add(rule, '適用於', k.unit(k.W));
  const r = brief(k, { topics: ['斷玉'] });
  assert.match(r.states[0].text, /收藏：斷玉/);
  assert.equal(r.states.length + r.cut.states, 63);
  assert.match(r.text, new RegExp(`二段少列 ${r.cut.states} 筆，完整內容用 get_entity`));
  const small = brief(k, { maxChars: 700 });
  assert.ok([...small.text].length <= 700, `${[...small.text].length}`);
  assert.ok(small.states.length >= 3 && small.gaps.length === 1 && small.complete);
  assert.equal(small.states.length + small.cut.states, 63);
  const tiny = brief(k, { maxChars: 200 });
  assert.match(tiny.status, /不完整：超量/);
  assert.ok(tiny.text.includes('規矩'.repeat(50)) && !tiny.complete);
  k.s.close();
});

test('待審閱：引用已更正的設定、待修復只列跟在場者有關的', () => {
  const k = mystery();
  const d = k.add(k.丙, '住在', { objectText: '河邊', validFrom: 't1', docSync: 'pending' });
  k.s.correct('s1', k.X, { fact: { objectText: '那壺茶（溫的）' }, reason: '寫清楚', audience: 'public' });
  const r = brief(k);
  assert.ok(r.review.some((x) => x.kind === 'needs_review'));
  assert.ok(!r.review.some((x) => x.factIds.includes(d)));
  assert.ok(brief(k, { present: ['丙某'] }).review.some((x) => x.kind === 'repair' && x.factIds.includes(d)));
  assert.equal(r.gaps.length, 1, '更正前後算同一件事');
  assert.match(r.gaps[0].text, /溫的/);
  k.s.close();
});

test('可見範圍：看不到的事實不出現在任何一段，也不影響落差的文字', () => {
  const k = mystery();
  const h = k.s.remember('s1', { subjectId: k.甲, predicate: '真實身分', objectText: '密探', validFrom: 't1', audience: 'role:作者', author: 't' }).factId;
  k.s.remember('s1', { subjectId: k.乙, objectFact: h, stance: 'known', validFrom: 't1', audience: 'role:作者', author: 't' });
  const pub = JSON.stringify(brief(k));
  assert.ok(!pub.includes('密探') && !pub.includes(h));
  assert.match(brief(k, { audiences: ['public', 'role:作者'] }).text, /密探/);
  k.s.close();
});

test('輸出確定：重跑、刪庫重建後逐字相同；命令列 precheck 印同一份', () => {
  const k = mystery();
  const want = JSON.stringify(brief(k));
  assert.equal(JSON.stringify(brief(k)), want);
  k.s.close();
  const again = openStore({ ...k.dirs, dbPath: `${k.dirs.dbPath}.2` });
  assert.equal(JSON.stringify(brief({ ...k, s: again })), want);
  again.close();
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../bin/mycelium.mjs');
  const r = spawnSync(process.execPath, [cli, 'precheck', '--space', 's1', '--unit', '第3場', '--db', k.dirs.dbPath, '--ops', k.dirs.opsDir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trimEnd(), JSON.parse(want).text);
});

test('效能：3,000 個實體、30,000 條事實、500 個時間點，在場 6 人各 200 條事實與 50 條信念，不會慢好幾倍', (t) => {
  const root = mkTmp('brief-perf-');
  const dirs = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const s = openStore(dirs);
  const pts = Array.from({ length: 500 }, (_, i) => `p${i}`);
  s.createSpace({ id: 's1', name: '大故事', kind: 'story', timeAxis: 'chapter', chapters: pts });
  const L = [];
  const f = (o) => L.push(JSON.stringify({ type: 'remember', data: { ...A, validFrom: `p${L.length % 200}`, ...o } }));
  L.push(JSON.stringify({ type: 'create_unit', data: { unitId: '@w', kind: 'work', title: '大' } }));
  for (let i = 0; i < 3000; i++) L.push(JSON.stringify({ type: 'create_entity', data: { entityId: `@e${i}`, type: 'person', name: `人物${i}` } }));
  L.push(JSON.stringify({ type: 'create_unit', data: { unitId: '@u', parent: '@w', kind: '場', title: '那一場', timeFrom: 'p300', present: [0, 1, 2, 3, 4, 5].map((i) => `@e${i}`) } }));
  for (let p = 0; p < 6; p++) for (let i = 0; i < 200; i++) f({ factId: `@s${p}_${i}`, subjectId: `@e${p}`, predicate: `事${i}`, objectText: `內容${i}` });
  for (let p = 0; p < 6; p++) for (let i = 0; i < 50; i++) {
    if (i % 2) f({ factId: `@b${p}_${i}`, subjectId: `@e${p}`, stance: 'believed', objectFact: `@s${(p + 1) % 6}_${i}` });
    else { f({ factId: `@i${p}_${i}`, subjectId: `@e${(p + 1) % 6}`, stance: 'unaware', contentOnly: true, objectFact: `@s${p}_${i}` }); f({ subjectId: `@e${p}`, stance: 'believed', objectFact: `@i${p}_${i}` }); }
  }
  for (let i = 0; L.length < 33002; i++) f({ subjectId: `@e${10 + (i % 2900)}`, predicate: `事${i % 50}`, objectText: `別人的事${i}` });
  importStory(s, 's1', L.join('\n'));
  s.close();
  const s2 = openStore(dirs);
  const u = s2.db.prepare("SELECT id FROM units WHERE title = '那一場'").get().id;
  const run = () => { const t0 = performance.now(); const r = s2.sceneBrief('s1', { unitId: u, audiences: P }); return [performance.now() - t0, r]; };
  const [cold, r] = run();
  const warm = Array.from({ length: 5 }, () => run()[0]).sort((a, b) => a - b)[2];
  t.diagnostic(`冷 ${Math.round(cold)} ms、暖（中位數）${Math.round(warm)} ms`);
  assert.ok(r.gaps.length === 20 && r.cut.gaps > 0);
  // 目標是單獨跑 1 秒內（看上面的診斷數字）。跟整套一起跑、或在 CI 的機器上會慢，門檻放寬，只擋掉慢好幾倍的退步
  assert.ok(warm < (process.env.CI ? 8000 : 3000), `${warm}`);
  s2.close();
});
