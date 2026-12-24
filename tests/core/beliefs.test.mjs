// 說詞、信念、證據、因果、行蹤（設計 5.4 與偵探類故事的查詢）。示範案件全是虛構的甲、乙、丙、丁。
// 真相：丙喝了毒茶，是乙下的毒；乙說謊，丁信了，甲（偵探）逐步查出來。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { importStory } from '../../core/import.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const P = ['public'];
const A = { audience: 'public', author: 't' };
const T = Array.from({ length: 10 }, (_, i) => `t${i}`);
function open() {
  const root = mkTmp('beliefs-');
  const dirs = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const s = openStore(dirs);
  s.createSpace({ id: 's1', name: '示範案件', kind: 'story', timeAxis: 'chapter', chapters: T });
  return { s, dirs };
}
function kase() {
  const { s, dirs } = open();
  const ent = (type, name) => s.upsertEntity('s1', { type, name }).entityId;
  const add = (subjectId, predicate, o) => s.remember('s1', { subjectId, ...(predicate ? { predicate } : {}), ...o, ...A }).factId;
  const [甲, 乙, 丙, 丁] = ['甲某', '乙某', '丙某', '丁某'].map((n) => ent('person', n));
  const 茶杯 = ent('item', '茶杯');
  const X = add(乙, '下毒於', { objectText: '那壺茶', validFrom: 't2' });
  const C = add(丁, '下毒於', { objectText: '那壺清茶', validFrom: 't2', stance: 'claim', contradicts: X });
  const 在廚房 = add(乙, '在', { objectText: '廚房', validFrom: 't2', validTo: 't3' });
  const 稱書房 = add(乙, '在', { objectText: '藏書閣', validFrom: 't2', validTo: 't3', stance: 'claim', contradicts: 在廚房 });
  const 乙知 = add(乙, null, { objectFact: X, validFrom: 't2', stance: 'known' });
  add(乙, null, { objectFact: 在廚房, validFrom: 't2', stance: 'known' });
  const 乙說 = add(乙, '說', { objectFact: 稱書房, validFrom: 't4' });
  const 丁說 = add(丁, '說', { objectFact: 稱書房, validFrom: 't5' });
  add(丁, null, { objectFact: 稱書房, validFrom: 't4', stance: 'believed' });
  const 甲疑 = add(甲, null, { objectFact: C, validFrom: 't4', stance: 'suspects' });
  add(茶杯, '支持', { objectFact: X, validFrom: 't6' });
  add(茶杯, '反駁', { objectFact: C, validFrom: 't6' });
  return { s, dirs, add, ent, 甲, 乙, 丙, 丁, 茶杯, X, C, 在廚房, 稱書房, 乙知, 乙說, 丁說, 甲疑 };
}
const names = (rows) => rows.map((r) => r.name).sort();

// 所有查詢的所有輸出
function everything(k) {
  const { s } = k;
  const out = [];
  for (const at of [undefined, ...T]) {
    out.push(['timeline', s.timeline('s1', { audiences: P })]);
    for (const e of [k.甲, k.乙, k.丙, k.丁, k.茶杯]) {
      out.push(['getEntity', s.getEntity('s1', e, { audiences: P, at })], ['neighbors', s.neighbors('s1', e, { audiences: P, at, hops: 3 })],
        ['recall', s.recall('s1', { names: [s.db.prepare('SELECT name FROM entities WHERE id = ?').get(e).name], audiences: P, at })]);
    }
  }
  for (const q of ['那壺清茶', '藏書閣', '下毒於']) out.push(['search', s.search('s1', q, { audiences: P })]);
  return out;
}

test('未證實的說法不單獨出現在任何查詢；出現時一定在「以為／懷疑／說／反駁」的框裡；負控制：當成事實就會漏出', () => {
  const k = kase();
  const scan = (outs) => outs.flatMap(([q, v]) => {
    const t = JSON.stringify(v);
    const bad = [];
    for (const w of ['那壺清茶', '藏書閣']) {
      for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) {
        if (!/(以為|懷疑|說|反駁)[^\\"]{0,3}「[^」]*$/.test(t.slice(Math.max(0, i - 40), i))) bad.push(`${q}：${t.slice(Math.max(0, i - 40), i + 10)}`);
      }
    }
    return bad;
  });
  const outs = everything(k);
  assert.ok(outs.some(([, v]) => JSON.stringify(v).includes('藏書閣')), '框裡要真的出現過');
  assert.deepEqual(scan(outs), []);
  for (const [q, v] of outs) if (q !== 'recall') assert.ok(!JSON.stringify(v).includes(`"id":"${k.稱書房}"`), q);
  const hit = k.s.search('s1', '藏書閣', { audiences: P });
  assert.equal(hit.length, 3);
  k.add(k.丁, '在', { objectText: '藏書閣', validFrom: 't2' });
  assert.notDeepEqual(scan(everything(k)), []);
  k.s.close();
});

test('who_knows：六種狀態分開；時間點之前不算知道；未記錄不寫成不知道；改變想法後同時間只有一種', () => {
  const k = kase();
  const ask = (at, more = {}) => k.s.whoKnows('s1', { factId: k.X, at, present: [k.甲, k.乙, k.丙, k.丁], audiences: P, ...more });
  assert.deepEqual([names(ask('t1').known), names(ask('t1').unrecorded)], [[], ['丁某', '丙某', '乙某', '甲某'].sort()]);
  const r4 = ask('t4');
  assert.deepEqual([names(r4.known), names(r4.suspects), names(r4.unrecorded)], [['乙某'], ['甲某'], ['丁某', '丙某'].sort()]);
  assert.equal(r4.suspects[0].aboutOpposite, true);
  assert.ok(!r4.text.includes('不知道'), r4.text);
  k.add(k.丁, null, { objectFact: k.C, validFrom: 't4', stance: 'believed' });
  assert.deepEqual(names(ask('t5').believedOpposite), ['丁某']);
  // 甲查清楚了：舊的懷疑結束，換成知道
  k.s.supersede('s1', k.甲疑, { at: 't7', stance: 'known', objectFact: k.X, ...A });
  assert.deepEqual([names(ask('t6').known), names(ask('t7').known), names(ask('t7').suspects)], [['乙某'], ['乙某', '甲某'].sort(), []]);
  // 忘記
  k.s.supersede('s1', k.乙知, { at: 't8', stance: 'unaware', objectFact: k.X, ...A });
  assert.deepEqual([names(ask('t8').known), names(ask('t8').unaware)], [['甲某'], ['乙某']]);
  k.s.close();
});

test('知情名單完整：要作者定案才算；只及於那一場的在場者與時間', () => {
  const k = kase();
  const w = k.s.createUnit('s1', { kind: 'work', title: '示範' });
  const u = k.s.createUnit('s1', { parent: w, kind: '場', title: '對質', timeFrom: 't5', timeTo: 't5', present: [k.乙, k.丙] });
  const f = k.s.remember('s1', { subject: { kind: 'unit', id: u }, predicate: '知情名單完整', objectFact: k.X, ...A }).factId;
  const ask = (o) => k.s.whoKnows('s1', { factId: k.X, audiences: P, ...o });
  assert.deepEqual([names(ask({ unitId: u }).closed), names(ask({ unitId: u }).unrecorded)], [[], ['丙某']]);
  k.s.decide('s1', f, { channel: 'conversation', ref: 'r', by: '作者', at: '2026-01-01', quote: '這場就這些人知道' });
  assert.deepEqual([names(ask({ unitId: u }).closed), names(ask({ unitId: u }).unrecorded)], [['丙某'], []]);
  assert.deepEqual(names(ask({ at: 't6', present: [k.丙] }).unrecorded), ['丙某']);
  k.s.close();
});

test('knowledge_of 與說詞：說謊、信以為真、改口', () => {
  const k = kase();
  const y = k.s.knowledgeOf('s1', { entityId: k.乙, at: 't4', audiences: P });
  assert.equal(y.known.length, 2);
  assert.deepEqual(y.said.map((r) => [r.lying, r.falseTo]), [[true, k.在廚房]]);
  assert.match(y.text, /乙某說「乙某在藏書閣」（t4）（與事實「乙某在廚房」不符，明知不符）/);
  assert.equal(k.s.knowledgeOf('s1', { entityId: k.乙, at: 't3', audiences: P }).said.length, 0, '還沒說出口的不列');
  const d = k.s.casebook('s1', { view: 'statements', entityId: k.丁, audiences: P });
  assert.match(d.text, /他自己信以為真/);
  k.s.supersede('s1', k.乙說, { at: 't8', objectFact: k.在廚房, ...A });
  const st = (at) => k.s.casebook('s1', { view: 'statements', entityId: k.乙, at, audiences: P }).statements;
  assert.deepEqual([st('t7').map((r) => r.withdrawn), st('t8').map((r) => r.withdrawn)], [[false], [true, false]]);
  const none = k.s.knowledgeOf('s1', { entityId: k.丙, audiences: P });
  assert.ok(none.text.includes('未記錄') && !none.text.includes('不知道'));
  k.s.close();
});

test('證據、前因後果、行蹤', () => {
  const k = kase();
  const ev = (factId, at) => k.s.casebook('s1', { view: 'evidence', factId, at, audiences: P });
  assert.deepEqual([names(ev(k.X).supports), names(ev(k.C).refutes), ev(k.C).falseTo], [['茶杯'], ['茶杯'], k.X]);
  assert.deepEqual([ev(k.X, 't5').supports, ev(k.X, 't3').rivals], [[], []]);
  assert.match(ev(k.X).text, /相反的：說法「丁某下毒於那壺清茶」/);
  const [e1, e2, e3] = ['結仇', '下毒', '丙某身亡'].map((n) => k.ent('event', n));
  k.add(e1, '導致', { objectEntity: e2, validFrom: 't2' });
  k.add(e2, '導致', { objectEntity: e3, validFrom: 't3' });
  k.add(e3, '導致', { objectEntity: e1, validFrom: 't9' }); // 成環也要停得下來
  const back = k.s.casebook('s1', { view: 'causes', entityId: e3, at: 't5', audiences: P });
  assert.equal(back.text, '【丙某身亡】的前因\n- 下毒（t3）\n  - 結仇（t2）');
  assert.equal(k.s.casebook('s1', { view: 'causes', entityId: e1, direction: 'forward', audiences: P }).steps.length, 3);
  const w = (o) => k.s.casebook('s1', { view: 'whereabouts', at: 't2', audiences: P, ...o });
  assert.match(w({}).text, /乙某：實際在廚房；乙某說在藏書閣（與事實不符）；丁某說在藏書閣（與事實不符）/);
  assert.equal(w({ asOf: 't4' }).people[0].told.length, 1);
  assert.match(w({ entityIds: [k.丙] }).text, /丙某：實際行蹤未記錄/);
  assert.throws(() => k.s.casebook('s1', { view: 'whereabouts', audiences: P }), /時間點/);
  k.s.close();
});

test('寫入規則：知道的要是真的、最多三層、說法不能當普通事實引用、三類不能互相取代、社交空間不收', () => {
  const k = kase();
  const no = (re, f) => assert.throws(f, re);
  no(/「知道」的內容要是真的/, () => k.add(k.丙, null, { objectFact: k.C, validFrom: 't4', stance: 'known' }));
  no(/謂詞要是/, () => k.add(k.茶杯, '證明', { objectFact: k.C, validFrom: 't4' }));
  no(/謂詞固定是/, () => k.add(k.丙, '聽說', { objectFact: k.X, validFrom: 't4', stance: 'believed' }));
  no(/受詞要是/, () => k.add(k.丙, null, { objectText: '某事', validFrom: 't4', stance: 'believed' }));
  no(/已經有一筆「知道」/, () => k.add(k.乙, null, { objectFact: k.X, validFrom: 't5', stance: 'unaware' }));
  no(/已經有一筆「知道」/, () => k.add(k.乙, null, { objectFact: k.C, validFrom: 't5', stance: 'believed' }));
  no(/不能由/, () => k.s.supersede('s1', k.X, { at: 't5', stance: 'claim', objectText: '別的', ...A }));
  no(/不能由/, () => k.s.supersede('s1', k.C, { at: 't5', stance: 'fact', objectText: '別的', ...A }));
  // 丁不知道 X 只在丙心裡；丁其實知道
  const l1 = k.add(k.丁, null, { objectFact: k.X, validFrom: 't4', stance: 'unaware', contentOnly: true });
  k.add(k.丁, null, { objectFact: k.X, validFrom: 't4', stance: 'known' });
  const l2 = k.add(k.丙, null, { objectFact: l1, validFrom: 't4', stance: 'believed' });
  const l3 = k.add(k.甲, null, { objectFact: l2, validFrom: 't4', stance: 'known' });
  no(/最多包 3 層/, () => k.add(k.乙, null, { objectFact: l3, validFrom: 't4', stance: 'known' }));
  const d = k.s.knowledgeOf('s1', { entityId: k.丁, at: 't4', audiences: P });
  assert.deepEqual([d.known.length, d.unaware.length], [1, 0]);
  assert.match(k.s.recall('s1', { names: ['丙某'], audiences: P, at: 't4' }).text, /以為：「丁某不知道「乙某下毒於那壺茶」」/);
  k.s.createSpace({ id: 'so', name: '朋友', kind: 'social' });
  const z = k.s.upsertEntity('so', { type: 'person', name: '戊某' }).entityId;
  no(/只能用在小說空間/, () => k.s.remember('so', { subjectId: z, predicate: '是', objectText: '賊', validFrom: '2026-01-01', stance: 'claim', ...A }));
  k.s.close();
});

test('可見範圍：看不到事實的人，問不出說詞跟它不符，也看不到信念的內容', () => {
  const { s } = open();
  const [甲, 乙] = ['甲某', '乙某'].map((n) => s.upsertEntity('s1', { type: 'person', name: n }).entityId);
  const X = s.remember('s1', { subjectId: 乙, predicate: '是', objectText: '真兇', validFrom: 't1', audience: 'role:作者', author: 't' }).factId;
  const C = s.remember('s1', { subjectId: 乙, predicate: '是', objectText: '清白的', validFrom: 't1', stance: 'claim', contradicts: X, ...A }).factId;
  s.remember('s1', { subjectId: 甲, objectFact: C, validFrom: 't2', stance: 'believed', ...A });
  s.remember('s1', { subjectId: 乙, objectFact: X, validFrom: 't1', stance: 'known', ...A });
  s.remember('s1', { subjectId: 乙, predicate: '說', objectFact: C, validFrom: 't2', ...A });
  const outs = JSON.stringify([s.recall('s1', { names: ['甲某', '乙某'], audiences: P }), s.knowledgeOf('s1', { entityId: 乙, audiences: P }),
    s.casebook('s1', { view: 'evidence', factId: C, audiences: P }), s.casebook('s1', { view: 'statements', audiences: P }), s.whoKnows('s1', { factId: C, audiences: P })]);
  assert.ok(!outs.includes(X) && !outs.includes('真兇') && !outs.includes('不符'), outs);
  assert.throws(() => s.whoKnows('s1', { factId: X, audiences: P }), /找不到這條事實，或你沒有權限/);
  assert.match(s.knowledgeOf('s1', { entityId: 乙, audiences: ['public', 'role:作者'] }).text, /明知不符/);
  s.close();
});

test('格式版本：用到才寫 5，其餘照舊；刪庫重建後查詢逐字相同；更正沿用說法的類別', () => {
  const k = kase();
  const C2 = k.s.correct('s1', k.C, { fact: { objectText: '那壺清茶（冷的）' }, reason: '寫清楚', audience: 'public' }).factId;
  assert.deepEqual({ ...k.s.db.prepare('SELECT stance, contradicts FROM facts WHERE id = ?').get(C2) }, { stance: 'claim', contradicts: k.X });
  const vs = new Map(k.s.oplog.readAll().map((o) => [o.data?.factId, o.v]));
  assert.deepEqual([vs.get(k.X), vs.get(k.C), vs.get(k.乙說)], [4, 5, 4]);
  const all = (s) => JSON.stringify([everything({ ...k, s }), s.whoKnows('s1', { factId: k.X, audiences: P }), s.casebook('s1', { view: 'evidence', factId: k.X, audiences: P })]);
  const want = all(k.s);
  k.s.close();
  const again = openStore({ ...k.dirs, dbPath: `${k.dirs.dbPath}.2` });
  assert.equal(all(again), want);
  again.close();
});

test('匯入：說詞、信念、證據照樣用代號；同一批裡矛盾的狀態整批擋下', () => {
  const { s } = open();
  const L = (...x) => x.map((o) => JSON.stringify(o)).join('\n');
  const f = (o) => ({ type: 'remember', data: { ...A, validFrom: 't1', ...o } });
  const base = [{ type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲某' } },
    f({ factId: '@x', subjectId: '@甲', predicate: '在', objectText: '廚房' }),
    f({ factId: '@c', subjectId: '@甲', predicate: '在', objectText: '書房', stance: 'claim', contradicts: '@x' }),
    f({ subjectId: '@甲', predicate: '說', objectFact: '@c' }),
    f({ factId: '@k', subjectId: '@甲', objectFact: '@x', stance: 'known' })];
  assert.throws(() => importStory(s, 's1', L(...base, f({ subjectId: '@甲', objectFact: '@x', stance: 'unaware' }))), /第 6 行：.*已經有一筆「知道」/);
  importStory(s, 's1', L(...base, { type: 'supersede', data: { oldFactId: '@k', at: 't3', fact: { ...A, stance: 'unaware', objectFact: '@x' } } }));
  const id = s.db.prepare("SELECT id FROM entities WHERE name = '甲某'").get().id;
  const g = (at) => s.knowledgeOf('s1', { entityId: id, at, audiences: P });
  assert.deepEqual([g('t2').known.length, g('t3').known.length, g('t3').unaware.length, g('t2').said[0].lying], [1, 0, 1, true]);
  s.close();
});
