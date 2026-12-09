// Task 10：定案、退回、重開（設計 5.5、5.9）。內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkConfirmation } from '../../core/decide.mjs';
import { openStore } from '../../core/store.mjs';
import { opVersion } from '../../core/registry.mjs';
import { RESOLVERS } from '../../core/registry.mjs';
import { makeSourceRef } from '../../core/sources.mjs';
import { mkOp, baseOps, assertThreeWay, assertEveryArrival } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const conv = { channel: 'conversation', ref: 'conv-01', by: '作者', at: '2026-12-08', quote: '這條就這樣定了' };
const cli = { channel: 'cli', ref: 'tty:2026-12-08T00:00:00Z', by: 'author', at: '2026-12-08' };
const POINTS = Array.from({ length: 11 }, (_, i) => `t${i}`);
const seedNode = (t) => `op-A-0001:${t.slice(1)}`;

function storyWithFact() {
  const root = mkTmp('decide-');
  const s = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false });
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'public', author: 't' }).factId;
  return { s, 甲, f, root };
}
const row = (s, id) => ({ ...s.db.prepare('SELECT canon, status, relayed, prior_canon, decision_json FROM facts WHERE id = ?').get(id) });

// ---- 確認來源 ----
test('MCP 路徑只接受對話來源而且必須附原話', () => {
  assert.throws(() => checkConfirmation({ ...conv, quote: '' }, { via: 'mcp' }));
  assert.throws(() => checkConfirmation({ ...conv, quote: undefined }, { via: 'mcp' }));
  assert.throws(() => checkConfirmation(cli, { via: 'mcp' }));
  checkConfirmation(conv, { via: 'mcp' });
});

test('checkConfirmation：channel 不在四種之內、ref 不是非空字串、對話缺原話、不是物件都丟錯；其餘通過', () => {
  for (const bad of [null, 'conv', [], { ...cli, channel: 'email' }, { ...cli, channel: undefined }, { ...cli, ref: '' }, { ...cli, ref: 3 },
    { ...conv, quote: '   ' }]) {
    assert.throws(() => checkConfirmation(bad), /確認來源/, JSON.stringify(bad));
  }
  for (const ok of [cli, conv, { channel: 'review_page', ref: 'page-1', by: '作者', at: 'd' }, { channel: 'commit', ref: 'abc', by: '作者', at: 'd' }]) checkConfirmation(ok);
});

// ---- Store：定案、退回、重開 ----
test('轉述的定案：等級升為 decided、列在 listReview().relayed；操作寫版本 4', () => {
  const { s, f } = storyWithFact();
  s.decide('s1', f, conv, { via: 'mcp' });
  const r = row(s, f);
  assert.equal(r.canon, 'decided');
  assert.equal(r.relayed, 1);
  assert.equal(r.prior_canon, 'proposed');
  assert.deepEqual(JSON.parse(r.decision_json), conv);
  assert.deepEqual(s.listReview('s1', { audiences: ['public'] }).relayed.map((x) => x.id), [f]);
  const op = s.oplog.readAll().find((o) => o.type === 'decide');
  assert.equal(op.v, 4);
  assert.equal(opVersion('decide', op.data), 4);
  assert.equal(opVersion('reject', {}), 4);
  assert.equal(opVersion('reopen', {}), 4);
  // 作者在終端機覆核：仍是定案，不再列為轉述（確認來源多的欄位不寫進操作紀錄）
  s.decide('s1', f, { ...cli, extra: '不寫' });
  assert.deepEqual(s.oplog.readAll().filter((o) => o.type === 'decide').at(-1).data.confirmation, cli);
  assert.equal(row(s, f).relayed, 0);
  assert.equal(row(s, f).prior_canon, 'proposed', '已經是定案時不改 prior_canon');
  assert.deepEqual(s.listReview('s1', { audiences: ['public'] }).relayed, []);
  s.close();
});

test('Store：MCP 只收對話來源；缺確認來源拒絕；社交空間、找不到的事實拒絕；listReview 必帶 audiences', () => {
  const { s, f } = storyWithFact();
  assert.throws(() => s.decide('s1', f, cli, { via: 'mcp' }), /對話/);
  assert.throws(() => s.decide('s1', f, undefined), /確認來源/);
  assert.throws(() => s.reject('s1', f, { ...conv, quote: '' }, { via: 'mcp' }), /原話|quote/);
  assert.throws(() => s.decide('s1', 'f-沒有', conv), /找不到這條事實，或你沒有權限/);
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  const 乙 = s.upsertEntity('soc', { type: 'person', name: '乙某' }).entityId;
  const g = s.remember('soc', { subjectId: 乙, predicate: '住在', objectText: '城裡', audience: 'public' }).factId;
  assert.throws(() => s.decide('soc', g, conv), /小說空間/);
  assert.throws(() => s.listReview('s1'), /audiences|可見範圍/);
  assert.equal(row(s, f).canon, 'proposed');
  assert.equal(s.oplog.readAll().filter((o) => ['decide', 'reject', 'reopen'].includes(o.type)).length, 0);
  s.close();
});

test('退回：status = rejected，查詢都不回傳；定案過的要先 reopen 才能退回、退回的要先 reopen 才能定案', () => {
  const { s, 甲, f } = storyWithFact();
  const g = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '茶', validFrom: 't0', audience: 'public', author: 't' }).factId;
  s.decide('s1', f, cli);
  assert.throws(() => s.reject('s1', f, cli), /要退回請先由作者重開/);
  s.reject('s1', g, cli);
  assert.equal(row(s, g).status, 'rejected');
  assert.throws(() => s.decide('s1', g, cli), /要定案請先由作者重開/);
  const e = s.getEntity('s1', 甲, { audiences: ['public'] });
  assert.ok(!JSON.stringify(e).includes(g) && !JSON.stringify(e).includes('"茶"'));
  s.close();
});

test('reopen：回到定案前的等級；退回的回到 active；decision 與 relayed 清空', () => {
  const { s, 甲, f } = storyWithFact();
  s.decide('s1', f, conv, { via: 'mcp' });
  s.reopen('s1', f);
  assert.deepEqual(row(s, f), { canon: 'proposed', status: 'active', relayed: 0, prior_canon: null, decision_json: null });
  const g = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '茶', validFrom: 't0', audience: 'public', author: 't' }).factId;
  s.reject('s1', g, cli);
  s.reopen('s1', g);
  assert.deepEqual(row(s, g), { canon: 'proposed', status: 'active', relayed: 0, prior_canon: null, decision_json: null });
  assert.ok(JSON.stringify(s.getEntity('s1', 甲, { audiences: ['public'] })).includes(g));
  s.close();
});

test('Store：定案的對象已被更正就拒絕（套用層的 decide_on_corrected 在本機寫入前擋下）', () => {
  const { s, f } = storyWithFact();
  s.correct('s1', f, { fact: { objectText: '鄉下' }, reason: '改', audience: 'public' });
  assert.throws(() => s.decide('s1', f, cli), /已經被更正，不能定案/);
  s.close();
});

// ---- 套用層：並行 ----
const F0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, validFrom: 't0', validFromGen: seedNode('t0'),
  audience: 'public', canon: 'proposed' }, 10, { v: 4 });
const dec = (k, dev, extra = {}) => mkOp('decide', { factId: 'f0', factGen: F0.id, confirmation: conv, ...extra }, k, { dev, v: 4 });
const rej = (k, dev) => mkOp('reject', { factId: 'f0', factGen: F0.id, confirmation: cli }, k, { dev, v: 4 });
const reo = (k, dev) => mkOp('reopen', { factId: 'f0', factGen: F0.id }, k, { dev, v: 4 });
const cor = (k, dev) => mkOp('correct', { oldFactId: 'f0', oldFactGen: F0.id, reason: 'x', audience: 'public',
  fact: { factId: 'fc', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, audience: 'public', canon: 'proposed' } }, k, { dev, v: 4 });
const pick = (conflictId, choice, k) => mkOp('resolve_conflict', { conflictId, choice }, k, { v: 2 });
const fx = (d, id) => d.facts.find((x) => x.id === id);

test('一台定案、另一台低等級更正：更正擱置；順序反過來：定案擱置；三向相同', () => {
  const a = assertThreeWay([...baseOps(), F0, dec(20, 'A'), cor(21, 'B')], { late: ['op-A-0020'] });
  assert.deepEqual(a.conflicts.map((c) => c.kind), ['canon_downgrade']);
  assert.equal(fx(a, 'f0').canon, 'decided');
  const b = assertThreeWay([...baseOps(), F0, cor(20, 'B'), dec(21, 'A')], { late: ['op-B-0020'] });
  assert.deepEqual(b.conflicts.map((c) => [c.kind, c.against]), [['decide_on_corrected', 'op-B-0020']]);
  assert.equal(fx(b, 'f0').canon, 'proposed');
});

test('decide_on_corrected 的 take_second：更正事件 ignored、清掉 corrected_by、新事實 held，然後定案；每種到達順序相同', () => {
  const { d } = assertEveryArrival([...baseOps(), F0], [cor(20, 'B'), dec(21, 'A'), pick('op-A-0021', 'take_second', 30)]);
  assert.deepEqual(d.conflicts.map((c) => [c.kind, c.status, c.resolution]), [['decide_on_corrected', 'resolved', 'take_second']]);
  assert.equal(fx(d, 'f0').canon, 'decided');
  assert.equal(fx(d, 'f0').corrected_by, null);
  assert.equal(fx(d, 'fc').status, 'held');
  assert.equal(d.fact_events.find((e) => e.id === 'op-B-0020').status, 'ignored');
  // keep_both 不適用：維持待決
  const kb = assertThreeWay([...baseOps(), F0, cor(20, 'B'), dec(21, 'A'), pick('op-A-0021', 'keep_both', 30)]);
  assert.equal(kb.conflicts[0].status, 'pending');
  // 更正的新事實已被引用：撤不下，維持待決並寫回相關事實
  const dep = mkOp('remember', { factId: 'r1', subjectId: 'e2', predicate: '聽說', object: { kind: 'fact', id: 'fc' }, objectGen: 'op-B-0020', audience: 'public', canon: 'proposed' }, 25, { dev: 'B', v: 4 });
  const held = assertThreeWay([...baseOps(), F0, cor(20, 'B'), dec(21, 'A'), dep, pick('op-A-0021', 'take_second', 30)]);
  assert.equal(held.conflicts[0].status, 'pending');
  assert.ok(JSON.parse(held.conflicts[0].facts_json).includes('r1'));
  assert.equal(fx(held, 'f0').canon, 'proposed');
});

test('一台定案、另一台退回：後到者擱置；take_second 之後依後到者；三向相同', () => {
  const a = assertThreeWay([...baseOps(), F0, dec(20, 'A'), rej(21, 'B')], { late: ['op-A-0020'] });
  assert.deepEqual(a.conflicts.map((c) => [c.kind, c.against]), [['decide_reject', 'op-A-0020']]);
  assert.deepEqual([fx(a, 'f0').canon, fx(a, 'f0').status], ['decided', 'active']);
  const b = assertThreeWay([...baseOps(), F0, rej(20, 'B'), dec(21, 'A')], { late: ['op-B-0020'] });
  assert.deepEqual(b.conflicts.map((c) => [c.kind, c.against]), [['decide_reject', 'op-B-0020']]);
  assert.deepEqual([fx(b, 'f0').canon, fx(b, 'f0').status], ['proposed', 'rejected']);
  // take_second：依後到者
  const a2 = assertEveryArrival([...baseOps(), F0], [dec(20, 'A'), rej(21, 'B'), pick('op-B-0021', 'take_second', 30)]).d;
  assert.deepEqual([fx(a2, 'f0').canon, fx(a2, 'f0').status, fx(a2, 'f0').prior_canon], ['proposed', 'rejected', null]);
  const b2 = assertEveryArrival([...baseOps(), F0], [rej(20, 'B'), dec(21, 'A'), pick('op-A-0021', 'take_second', 30)]).d;
  assert.deepEqual([fx(b2, 'f0').canon, fx(b2, 'f0').status], ['decided', 'active']);
  assert.equal(b2.conflicts[0].status, 'resolved');
  // 中間有 reopen：不衝突
  const c = assertThreeWay([...baseOps(), F0, dec(20, 'A'), reo(21, 'A'), rej(22, 'B')]);
  assert.deepEqual(c.conflicts, []);
  assert.deepEqual([fx(c, 'f0').canon, fx(c, 'f0').status], ['proposed', 'rejected']);
});

test('重播一筆缺確認來源的 decide：等級不變、有警告、沒有衝突', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  for (const bad of [{ confirmation: undefined }, { confirmation: { ...conv, quote: '' } }, { confirmation: { ...conv, channel: 'email' } }, { confirmation: { ...conv, ref: '' } }]) {
    warns.length = 0;
    const d = assertThreeWay([...baseOps(), F0, dec(20, 'A', bad)]);
    assert.equal(fx(d, 'f0').canon, 'proposed');
    assert.equal(fx(d, 'f0').decision_json, null);
    assert.deepEqual(d.conflicts, []);
    assert.ok(warns.some((m) => m.includes('確認來源')), JSON.stringify(bad));
  }
  // reject 也一樣不生效
  const d = assertThreeWay([...baseOps(), F0, mkOp('reject', { factId: 'f0', factGen: F0.id }, 20, { v: 4 })]);
  assert.equal(fx(d, 'f0').status, 'active');
});

test('decide、reject、reopen 核對事實的建立身分：對不上就擱置（fact_ref_held）；舊程式不認得的類型停下（版本 4）', () => {
  const d = assertThreeWay([...baseOps(), F0, dec(20, 'A', { factGen: 'op-Z-9999' })]);
  assert.deepEqual(d.conflicts.map((c) => c.kind), ['fact_ref_held']);
  assert.equal(fx(d, 'f0').canon, 'proposed');
  assert.ok(JSON.parse(d.conflicts[0].facts_json).includes('f0'));
});

test('只有 decide_on_corrected、decide_reject 新增專屬的 RESOLVERS', () => {
  for (const k of ['decide_on_corrected', 'decide_reject']) assert.equal(typeof RESOLVERS[k], 'function');
});

// ---- rejected：Review Focus 4 的同一組斷言 ----
function storeWithOps(ops) {
  const root = mkTmp('decide-ops-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  fs.mkdirSync(cfg.opsDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.opsDir, 'in.jsonl'), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return openStore(cfg);
}

test('rejected 的事實：Review Focus 4 的同一組斷言（任何查詢不漏出、引用它的整條不呈現、sameKindActive 不含它）', () => {
  const named = [mkOp('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS }, 1),
    ...['甲某', '乙某'].map((name, i) => mkOp('create_entity', { entityId: `e${i + 1}`, type: 'person', name }, i + 2)),
    mkOp('create_unit', { unitId: 'w', parent: null, kind: 'work', title: '作品', ord: 'a' }, 6, { v: 2 }),
    mkOp('create_unit', { unitId: 'c', parent: 'w', parentGen: 'op-A-0006', kind: '章', title: '一', ord: 'b' }, 7, { v: 2 })];
  const fa = mkOp('remember', { factId: 'fa', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, validFrom: 't0', validFromGen: seedNode('t0'), audience: 'public', canon: 'proposed' }, 10, { v: 4 });
  const fb = mkOp('remember', { factId: 'fb', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '船上' }, validFrom: 't0', validFromGen: seedNode('t0'), audience: 'public', canon: 'proposed' }, 11, { v: 4 });
  const r1 = mkOp('remember', { factId: 'r1', subjectId: 'e2', predicate: '聽說', object: { kind: 'fact', id: 'fb' }, objectGen: fb.id, audience: 'public', canon: 'proposed' }, 12, { v: 4 });
  const ub = mkOp('remember', { factId: 'ub', subjectId: 'c', subjectKind: 'unit', subjectGen: 'op-A-0007', predicate: '揭露', object: { kind: 'text', text: '船上的寶藏' }, audience: 'public', canon: 'proposed' }, 13, { v: 4 });
  const ua = mkOp('remember', { factId: 'ua', subjectId: 'c', subjectKind: 'unit', subjectGen: 'op-A-0007', predicate: '揭露', object: { kind: 'text', text: '地圖' }, audience: 'public', canon: 'proposed' }, 14, { v: 4 });
  const rj = (id, gen, k) => mkOp('reject', { factId: id, factGen: gen, confirmation: cli }, k, { v: 4 });
  const ops = [...named, fa, fb, r1, ub, ua, rj('fb', fb.id, 20), rj('ub', ub.id, 21)];
  const d = assertThreeWay(ops);
  assert.deepEqual(d.facts.filter((f) => f.status === 'rejected').map((f) => f.id), ['fb', 'ub']);
  const s = storeWithOps(ops);
  const A = ['public'];
  const outs = {
    recall: s.recall('s1', { names: ['甲某', '乙某'], audiences: A, at: 't1' }),
    recallNow: s.recall('s1', { names: ['甲某', '乙某'], audiences: A }),
    getEntity: [s.getEntity('s1', 'e1', { audiences: A }), s.getEntity('s1', 'e1', { audiences: A, at: 't1' }), s.getEntity('s1', 'e2', { audiences: A })],
    timeline: [s.timeline('s1', { audiences: A }), s.timeline('s1', { audiences: A, entityId: 'e1' })],
    neighbors: [s.neighbors('s1', 'e1', { audiences: A, hops: 2 }), s.neighbors('s1', 'e2', { audiences: A, hops: 2, at: 't1' })],
    search: [s.search('s1', '船上', { audiences: A }), s.search('s1', '住在', { audiences: A }), s.search('s1', '聽說', { audiences: A })],
    getUnit: [s.getUnit('s1', 'c', { audiences: A }), s.getUnit('s1', 'c', { audiences: A, at: 't1' })],
    listReview: s.listReview('s1', { audiences: A }),
    listRepairs: s.listRepairs('s1', { audiences: A }),
  };
  for (const [k, v] of Object.entries(outs)) {
    const j = JSON.stringify(v);
    for (const bad of ['"fb"', '"ub"', '"r1"', '船上']) assert.ok(!j.includes(bad), `${k} 漏出 ${bad}`);
  }
  assert.ok(JSON.stringify(outs.getEntity[0]).includes('"fa"'));
  assert.ok(JSON.stringify(outs.getUnit[0]).includes('"ua"'));
  const { sameKindActive } = s.remember('s1', { subjectId: 'e1', predicate: '住在', objectText: '島上', validFrom: 't5', audience: 'public', author: '測' });
  assert.deepEqual(sameKindActive.map((f) => f.factId), ['fa']);
  s.close();
});

// ---- 審閱清單 ----
test('proposed 結束了 source：出現在 listReview().proposedEndsHigher（依事件 hlc）；unrated 列 proposed', () => {
  const { s, 甲 } = storyWithFact();
  const ref = makeSourceRef({ path: 'a.md', locator: 'L1', fileText: '甲住在城裡。', quote: '甲住在城裡。' });
  const src = s.remember('s1', { subjectId: 甲, predicate: '職業', objectText: '鐵匠', validFrom: 't0', canon: 'source', sourceRef: ref, audience: 'public', author: 't' }).factId;
  const dcd = s.remember('s1', { subjectId: 甲, predicate: '師父', objectText: '乙', validFrom: 't0', audience: 'public', author: 't' }).factId;
  s.decide('s1', dcd, cli);
  const p1 = s.supersede('s1', src, { at: 't6', objectText: '商人', audience: 'public', author: 't' }).factId; // proposed 結束 source
  s.invalidate('s1', dcd, 't4'); // 沒有 by 的 end 也算
  const pp = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '茶', validFrom: 't0', audience: 'public', author: 't' }).factId;
  s.supersede('s1', pp, { at: 't6', objectText: '酒', audience: 'public', author: 't' }); // proposed 結束 proposed：不列
  const r = s.listReview('s1', { audiences: ['public'] });
  assert.deepEqual(r.proposedEndsHigher.map((x) => [x.oldFactId, x.newFactId]), [[src, p1], [dcd, null]]);
  assert.ok(r.proposedEndsHigher.every((x) => typeof x.eventId === 'string'));
  assert.ok(r.unrated.some((x) => x.id === pp) && !r.unrated.some((x) => x.id === src || x.id === dcd));
  assert.equal(r.pendingConflicts, 0);
  assert.equal(typeof r.repairs, 'number');
  // 看不到的事實不列
  assert.deepEqual(s.listReview('s1', { audiences: ['person:p1'] }).proposedEndsHigher, []);
  s.close();
});

// ---- commit 來源 ----
test('commit 來源：段落沒有「作者定」丟錯；有就通過；缺 repoDir、提交不存在、事實沒有出處各自丟錯', () => {
  const { s, 甲, root } = storyWithFact();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '設定'), { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=測試', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  const v1 = ['# 人物', '', '甲住在城裡，每天清晨到河邊打水。', '', '乙是甲的鄰居。', ''].join('\n');
  fs.writeFileSync(path.join(repo, '設定', '人物.md'), v1);
  git('add', '-A'); git('commit', '-q', '-m', '一');
  const c1 = git('rev-parse', 'HEAD');
  const v2 = ['# 人物', '', '甲住在城裡，每天清晨到河邊打水。（作者定）', '', '乙是甲的鄰居。', ''].join('\n');
  fs.writeFileSync(path.join(repo, '設定', '人物.md'), v2);
  git('add', '-A'); git('commit', '-q', '-m', '二');
  const c2 = git('rev-parse', 'HEAD');
  const ref = makeSourceRef({ path: '設定/人物.md', locator: 'L3', fileText: v1, quote: '甲住在城裡，每天清晨到河邊打水。' });
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't0', canon: 'source', sourceRef: ref, audience: 'public', author: 't' }).factId;
  const plain = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '茶', validFrom: 't0', audience: 'public', author: 't' }).factId;
  const commit = (r) => ({ channel: 'commit', ref: r, by: '作者', at: '2026-12-08' });
  assert.throws(() => s.decide('s1', f, commit(c2)), /repoDir/);
  assert.throws(() => s.decide('s1', f, commit('0'.repeat(40)), { repoDir: repo }), /提交/);
  assert.throws(() => s.decide('s1', plain, commit(c2), { repoDir: repo }), /出處/);
  assert.throws(() => s.decide('s1', f, commit(c1), { repoDir: repo }), /作者定/);
  assert.equal(row(s, f).canon, 'source');
  s.decide('s1', f, commit(c2), { repoDir: repo });
  assert.deepEqual([row(s, f).canon, row(s, f).prior_canon, row(s, f).relayed], ['decided', 'source', 0]);
  // 引用文字不在那個提交的檔案裡
  const other = makeSourceRef({ path: '設定/人物.md', locator: 'L5', fileText: v1, quote: '乙是甲的鄰居。' });
  const g = s.remember('s1', { subjectId: 甲, predicate: '鄰居', objectText: '乙', validFrom: 't0', canon: 'source', sourceRef: { ...other, quote_hash: ref.quote_hash.replace(/.$/, (c) => (c === '0' ? '1' : '0')) }, audience: 'public', author: 't' }).factId;
  assert.throws(() => s.decide('s1', g, commit(c2), { repoDir: repo }), /找不到引用/);
  s.close();
});

// ---- 負控制補強（Task 10 整批負控制沒紅的項目）----
test('reject 的確認來源不合格：重播略過（不只缺欄位，格式錯也一樣）', (t) => {
  t.mock.method(console, 'warn', () => {});
  const r = mkOp('reject', { factId: 'f0', factGen: F0.id, confirmation: { ...conv, quote: '' } }, 20, { v: 4 });
  const d = assertThreeWay([...baseOps(), F0, r]);
  assert.deepEqual([fx(d, 'f0').status, fx(d, 'f0').decision_json], ['active', null]);
});

test('社交空間的 decide 操作：套用層略過並警告', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const ops = [mkOp('create_space', { name: '社交', kind: 'social', timeAxis: 'date' }, 1),
    mkOp('create_entity', { entityId: 'e1', type: 'person', name: '甲' }, 2),
    mkOp('remember', { factId: 'g0', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '城裡' }, audience: 'public' }, 3, { v: 2 }),
    mkOp('decide', { factId: 'g0', factGen: 'op-A-0003', confirmation: cli }, 4, { v: 4 })];
  const d = assertThreeWay(ops);
  assert.equal(fx(d, 'g0').canon, null);
  assert.ok(warns.some((m) => m.includes('小說空間')));
});

test('decide_on_corrected 的 take_second：撤下更正後重套定案又被擋（對象已退回）就整個退回、維持待決', () => {
  const ops = [...baseOps(), F0, cor(20, 'B'), rej(21, 'B'), dec(22, 'A'), pick('op-A-0022', 'take_second', 30)];
  const d = assertThreeWay(ops);
  const c = d.conflicts.find((x) => x.id === 'op-A-0022');
  assert.deepEqual([c.kind, c.status], ['decide_on_corrected', 'pending']);
  assert.match(c.detail, /decide_reject/);
  assert.equal(d.fact_events.find((e) => e.id === 'op-B-0020').status, 'active');
  assert.equal(fx(d, 'fc').status, 'active');
  assert.equal(fx(d, 'f0').corrected_by, 'op-B-0020');
});

test('Store：reopen 沒定案也沒退回的事實丟錯；listReview 的 audiences 錯誤由 listReview 自己報', () => {
  const { s, f } = storyWithFact();
  assert.throws(() => s.reopen('s1', f), (e) => e.message === '這條事實沒有定案也沒有被退回，不用重開');
  assert.throws(() => s.listReview('s1'), /listReview/);
  assert.throws(() => s.listReview('s1', { audiences: [] }), /listReview/);
  assert.equal(s.oplog.readAll().filter((o) => o.type === 'reopen').length, 0);
  s.close();
});

test('proposedEndsHigher：source 被 source 取代不列', () => {
  const { s, 甲 } = storyWithFact();
  const ref = makeSourceRef({ path: 'a.md', locator: 'L1', fileText: '甲是鐵匠。', quote: '甲是鐵匠。' });
  const src = s.remember('s1', { subjectId: 甲, predicate: '職業', objectText: '鐵匠', validFrom: 't0', canon: 'source', sourceRef: ref, audience: 'public', author: 't' }).factId;
  s.supersede('s1', src, { at: 't6', objectText: '商人', canon: 'source', sourceRef: ref, audience: 'public', author: 't' });
  assert.deepEqual(s.listReview('s1', { audiences: ['public'] }).proposedEndsHigher, []);
  s.close();
});

test('commit 來源：「作者定」在同一段的別行也算；在別段不算', () => {
  const { s, 甲, root } = storyWithFact();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=測試', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  const text = ['# 人物', '', '甲住在城裡。', '（作者定）', '', '乙住在山上。', '', '（作者定）', ''].join('\n');
  fs.writeFileSync(path.join(repo, 'a.md'), text);
  git('add', '-A'); git('commit', '-q', '-m', '一');
  const c = git('rev-parse', 'HEAD');
  const mk = (quote, line, pred) => s.remember('s1', { subjectId: 甲, predicate: pred, objectText: quote, validFrom: 't0', canon: 'source',
    sourceRef: makeSourceRef({ path: 'a.md', locator: `L${line}`, fileText: text, quote }), audience: 'public', author: 't' }).factId;
  const same = mk('甲住在城裡。', 3, '甲');
  const other = mk('乙住在山上。', 6, '乙');
  const conf = { channel: 'commit', ref: c, by: '作者', at: 'd' };
  s.decide('s1', same, conf, { repoDir: repo });
  assert.throws(() => s.decide('s1', other, conf, { repoDir: repo }), /作者定/);
  s.close();
});

// ---- 第二輪（裁定 4）：取代或結束了別條事實的事實不准退回 ----
// 第三輪 C1：reject 沒有呼叫者的可見範圍，錯誤訊息一律固定文字、不帶任何 id；細節走作者的命令列入口（authorBlockers）
const BLOCKED = (n) => `這條事實取代或結束了 ${n} 筆事實，不能退回；請由作者在命令列查看細節`;
test('Store：退回一條取代或結束了別條事實的事實被拒絕，訊息固定、不帶任何 id；作者入口列出細節', () => {
  const { s, 甲, f } = storyWithFact();
  const g = s.supersede('s1', f, { at: 't3', objectText: '鄉下', audience: 'public', author: 't' }).factId;
  assert.throws(() => s.reject('s1', g, cli), (e) => e.message === BLOCKED(1));
  const hid = s.remember('s1', { subjectId: 甲, predicate: '秘密', objectText: '無', validFrom: 't0', audience: 'person:p1', author: 't' }).factId;
  const h = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '茶', validFrom: 't0', audience: 'person:p1', author: 't' }).factId;
  s.invalidate('s1', hid, 't2', h, 'person:p1');
  assert.throws(() => s.reject('s1', h, cli), (e) => e.message === BLOCKED(1));
  assert.equal(s.oplog.readAll().filter((o) => o.type === 'reject').length, 0);
  const ev = s.db.prepare('SELECT id FROM fact_events WHERE by_fact = ?').get(h).id;
  assert.deepEqual(s.authorBlockers('s1', h), { fact: { canon: 'proposed', status: 'active' }, ends: [{ eventId: ev, kind: 'end', oldFactId: hid, at: 't2' }], corrections: [] });
  // 沒有取代、結束的照常可以退回
  s.reject('s1', s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '酒', validFrom: 't0', audience: 'public', author: 't' }).factId, cli);
  s.close();
});

test('Store：定案的對象已被更正，訊息固定、不帶更正事件與新事實的 id；作者入口列出更正', () => {
  const { s, f } = storyWithFact();
  const { factId: n, eventId } = s.correct('s1', f, { fact: { objectText: '鄉下' }, reason: '改', audience: 'public' });
  assert.throws(() => s.decide('s1', f, cli), (e) => e.message === '這條事實已經被更正，不能定案；請由作者在命令列查看細節');
  assert.deepEqual(s.authorBlockers('s1', f).corrections, [{ eventId, newFactId: n, work: null }]);
  assert.throws(() => s.authorBlockers('s1', 'f-沒有'), /找不到事實/);
  s.close();
});

test('重播：同條件的 reject 略過並警告；重開＝重建（三向相同）', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  const sup = mkOp('remember', { factId: 'fs', subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: '山上' }, validFrom: 't3', validFromGen: seedNode('t3'),
    supersedes: ['f0'], supersedesGen: [F0.id], audience: 'public', canon: 'proposed' }, 20, { v: 4 });
  const r = mkOp('reject', { factId: 'fs', factGen: sup.id, confirmation: cli }, 21, { v: 4 });
  const d = assertThreeWay([...baseOps(), F0, sup, r]);
  assert.deepEqual([fx(d, 'fs').status, fx(d, 'fs').decision_json], ['active', null]);
  assert.deepEqual(d.conflicts, []);
  assert.ok(warns.some((m) => m.includes('取代、結束')));
  // 結束（invalidate 帶 by）也一樣
  const fe = mkOp('remember', { factId: 'fe', subjectId: 'e1', predicate: '搬走', object: { kind: 'text', text: '城外' }, validFrom: 't4', validFromGen: seedNode('t4'), audience: 'public', canon: 'proposed' }, 20, { v: 4 });
  const iv = mkOp('invalidate', { factId: 'f0', factGen: F0.id, at: 't4', atGen: seedNode('t4'), by: 'fe', byGen: fe.id }, 21, { v: 4 });
  const r2 = mkOp('reject', { factId: 'fe', factGen: fe.id, confirmation: cli }, 22, { v: 4 });
  const d2 = assertThreeWay([...baseOps(), F0, fe, iv, r2]);
  assert.equal(fx(d2, 'fe').status, 'active');
});

test('第二輪：取代事件沒有生效（ignored）時照常可以退回', () => {
  const v1 = (factId, from, k) => mkOp('remember', { factId, subjectId: 'e1', predicate: '住在', objectText: factId, validFrom: from, audience: 'public', supersedes: ['f0'] }, k, { dev: 'B' });
  const a = v1('fa', 't2', 20); const b = v1('fb', 't3', 21);
  const r = mkOp('reject', { factId: 'fb', factGen: b.id, confirmation: cli }, 22, { v: 4 });
  const d = assertThreeWay([...baseOps(), F0, a, b, r]);
  assert.deepEqual(d.fact_events.filter((e) => e.by_fact === 'fb').map((e) => e.status), ['ignored']);
  assert.equal(fx(d, 'fb').status, 'rejected');
  // 作者入口也只列生效的取代、結束（第三輪）
  const st = storeWithOps([...baseOps(), F0, a, b]);
  assert.deepEqual(st.authorBlockers('s1', 'fb').ends, []);
  assert.equal(st.authorBlockers('s1', 'fa').ends.length, 1);
  st.close();
});

// ---- 第五輪（審查 rev10b M1）：reject、decide 其餘被擋分支也一律固定文字、不帶 id ----
const NOT_FOUND = '找不到這條事實，或你沒有權限';
test('Store：已定案要退回、已退回要定案、重複退回、找不到、被擱置，訊息都固定、不帶 id；作者入口看得到狀態', (t) => {
  const { s, 甲, f } = storyWithFact();
  const g = s.remember('s1', { subjectId: 甲, predicate: '喜歡', objectText: '茶', validFrom: 't0', audience: 'public', author: 't' }).factId;
  s.decide('s1', f, cli);
  s.reject('s1', g, cli);
  const cases = [
    [() => s.reject('s1', f, cli), '這條事實已經定案，要退回請先由作者重開'],
    [() => s.decide('s1', g, cli), '這條事實已經被退回，要定案請先由作者重開'],
    [() => s.reject('s1', g, cli), '這條事實已經被退回'],
    [() => s.decide('s1', 'f-沒有', cli), NOT_FOUND],
    [() => s.reject('s1', 'f-沒有', cli), NOT_FOUND],
    [() => s.reopen('s1', 'f-沒有'), NOT_FOUND],
  ];
  for (const [fn, msg] of cases) assert.throws(fn, (e) => e.message === msg, msg);
  assert.deepEqual(s.authorBlockers('s1', f).fact, { canon: 'decided', status: 'active' });
  assert.deepEqual(s.authorBlockers('s1', g).fact, { canon: 'proposed', status: 'rejected' });
  s.close();
  // 被擱置的事實（取代競爭的後到者）：跟找不到同一句
  t.mock.method(console, 'warn', () => {});
  const sp = (factId, at, k, dev) => mkOp('supersede', { oldFactId: 'f0', oldFactGen: F0.id, at, atGen: seedNode(at), route: null,
    fact: { factId, subjectId: 'e1', predicate: '住在', object: { kind: 'text', text: factId }, audience: 'public', canon: 'proposed' } }, k, { dev, v: 4 });
  const st = storeWithOps([...baseOps(), F0, sp('ga', 't2', 20, 'A'), sp('gb', 't4', 21, 'B')]);
  assert.equal(st.db.prepare('SELECT status FROM facts WHERE id = ?').get('gb').status, 'held');
  for (const fn of [() => st.decide('s1', 'gb', cli), () => st.reject('s1', 'gb', cli)]) assert.throws(fn, (e) => e.message === NOT_FOUND);
  assert.equal(st.authorBlockers('s1', 'gb').fact.status, 'held');
  st.close();
});
