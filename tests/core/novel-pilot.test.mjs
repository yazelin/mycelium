// 拿真的長篇小說試用後修的六件事：單字稱呼、依提交定案的段落、匯入取代沿用主詞、續作另走、作品標題與時間標籤、審閱清單。
// 內容全是虛構的示範角色。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { importStory } from '../../core/import.mjs';
import { blockAt, AUTHOR_MARK } from '../../core/decide.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { REF } from './helpers/ref.mjs';

const P = ['public'];
const POINTS = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, label: `第${i}天` }));
function open() {
  const root = mkTmp('novel-pilot-');
  const dirs = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const s = openStore(dirs);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: POINTS });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const W1 = s.createUnit('s1', { kind: 'work', title: '原作' });
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  return { s, dirs, 甲, W1, W2 };
}
const text = (s, q) => s.recall('s1', { audiences: P, ...q }).text;

test('單字稱呼：小說空間收，指名才比對、不掃文字；社交空間照舊拒絕；批次同一套規則', () => {
  const { s, 甲 } = open();
  s.addAlias('s1', 甲, '布', { audience: 'public' });
  s.remember('s1', { subjectId: 甲, predicate: '職業', objectText: '鐵匠', audience: 'public', author: 't' });
  assert.match(text(s, { names: ['布'] }), /鐵匠/);
  assert.equal(text(s, { text: '他換上布衣出門' }), '');
  assert.throws(() => s.addAlias('s1', 甲, ' ', { audience: 'public' }), /不能是空的/);
  importStory(s, 's1', '{"type":"create_entity","data":{"entityId":"@乙","type":"person","name":"乙某"}}\n{"type":"add_alias","data":{"entityId":"@乙","alias":"續","audience":"public"}}');
  assert.match(text(s, { names: ['續'] }), /乙某/);
  s.createSpace({ id: 'so', name: '朋友', kind: 'social' });
  const 丙 = s.upsertEntity('so', { type: 'person', name: '丙某' }).entityId;
  assert.throws(() => s.addAlias('so', 丙, '丙', { audience: 'public' }), /至少兩個字/);
  s.close();
});

test('依提交定案：表格逐列、清單逐項；一般段落與續行照舊', () => {
  const marked = (doc, i) => { const l = doc.split('\n'); const [a, b] = blockAt(l, i); return AUTHOR_MARK.test(l.slice(a, b + 1).join('\n')); };
  const table = '| 事項 | 狀態 |\n|---|---|\n| 甲住城裡 | 作者定 |\n| 甲怕水 | 待確認 |';
  assert.deepEqual([marked(table, 2), marked(table, 3)], [true, false]);
  const list = '- 甲住城裡\n  作者定\n- 甲怕水\n  - 其實不怕（作者定）\n1. 甲會游泳';
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => marked(list, i)), [true, true, false, true, false]);
  assert.equal(marked('甲住城裡，\n這件事作者定。', 0), true);
  assert.equal(marked('作者定：\n\n甲怕水', 2), false);
});

test('作者定的寫法：夾日期、選定、拍板都認；還沒定的與別的詞不認', () => {
  for (const t of ['作者定', '作者 2026-01-02 定', '作者2026/1/2定', '作者 1月2日 定', '作者選定', '作者拍板', '作者已定', '作者 2026-01-02 更正']) assert.ok(AUTHOR_MARK.test(t), t);
  for (const t of ['作者未定', '待作者定', '等作者確認', '不是作者定', '作者定義', '作者還沒定', '由作者決定', '作者待定', '作者不確定', '未經作者確認', '作者確認前']) assert.ok(!AUTHOR_MARK.test(t), t);
});

const LINES = (more) => [
  '{"type":"create_entity","data":{"entityId":"@乙","type":"person","name":"乙某"}}',
  '{"type":"remember","data":{"factId":"@f1","subjectId":"@乙","predicate":"住在","object":{"kind":"text","text":"城裡"},"validFrom":"t1","audience":"public","author":"t","work":"原作"}}',
  ...more].join('\n');

test('匯入的 supersede 沒給主詞、謂詞就沿用舊事實；沿用時可見範圍不能變寬', () => {
  const { s } = open();
  importStory(s, 's1', LINES(['{"type":"supersede","data":{"oldFactId":"@f1","at":"t5","fact":{"object":{"kind":"text","text":"海邊"},"audience":"public","author":"t"}}}']));
  assert.match(text(s, { names: ['乙某'], at: 't6' }), /住在：海邊/);
  const priv = LINES(['{"type":"supersede","data":{"oldFactId":"@f1","at":"t5","fact":{"object":{"kind":"text","text":"海邊"},"audience":"public","author":"t"}}}'])
    .replace('"audience":"public","author":"t","work"', '"audience":"person:x","author":"t","work"');
  assert.throws(() => importStory(s, 's1', priv), /第 3 行：新事實的可見範圍/);
  s.close();
});

function checkDiverged(s, name) {
  const at = (work, t) => text(s, { names: [name], work, at: t }).match(/住在：(\S+?)（/)?.[1];
  assert.deepEqual([at('原作', 't3'), at('原作', 't7'), at('續作', 't3'), at('續作', 't7')], ['城裡', '城裡', '城裡', '海邊']);
}

test('diverge：續作從某時起另走，原作不動；一筆批次；重建後相同', () => {
  const { s, dirs, 甲, W1, W2 } = open();
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't1', canon: 'source', sourceRef: REF, work: W1, audience: 'public', author: 't' }).factId;
  const n = () => s.db.prepare('SELECT count(*) AS n FROM facts').get().n;
  // 失敗時什麼都不留
  assert.throws(() => s.diverge('s1', f, { work: '續作', at: 't0', objectText: '海邊', audience: 'public', author: 't' }), /要晚於/);
  assert.equal(n(), 1);
  assert.throws(() => s.diverge('s1', f, { work: '原作', at: 't5', objectText: '海邊', audience: 'public', author: 't' }), /本來就屬於/);
  const r = s.diverge('s1', f, { work: '續作', at: 't5', objectText: '海邊', audience: 'public', author: 't' });
  assert.ok(r.factId && r.copyFactId);
  checkDiverged(s, '甲某');
  assert.throws(() => s.diverge('s1', f, { work: W2, at: 't6', objectText: '山上', audience: 'public', author: 't' }), /已經另有說法/);
  assert.equal(s.listConflicts('s1', { audiences: P }).length, 0);
  s.close();
  const again = openStore({ ...dirs, dbPath: `${dirs.dbPath}.2` });
  checkDiverged(again, '甲某');
  again.close();
});

test('匯入的 diverge 行：展開成更正加取代，written 仍算一行', () => {
  const { s } = open();
  const r = importStory(s, 's1', LINES(['{"type":"diverge","data":{"oldFactId":"@f1","work":"續作","at":"t5","fact":{"factId":"@f2","object":{"kind":"text","text":"海邊"},"audience":"public","author":"t"}}}',
    '{"type":"supersede","data":{"oldFactId":"@f2","at":"t8","fact":{"object":{"kind":"text","text":"山上"},"audience":"public","author":"t"}}}']));
  assert.equal(r.written, 4);
  checkDiverged(s, '乙某');
  assert.match(text(s, { names: ['乙某'], work: '續作', at: 't9' }), /山上/);
  s.close();
});

test('work 可以給標題；同名多部要給 id；摘要的時間寫標籤並留 id', () => {
  const { s, 甲, W1, W2 } = open();
  s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't1', work: W1, audience: 'public', author: 't' });
  assert.equal(text(s, { names: ['甲某'], work: '續作' }), text(s, { names: ['甲某'], work: W2 }));
  assert.match(text(s, { names: ['甲某'], work: '原作' }), /（自 第1天［t1］）/);
  assert.equal(s.getUnit('s1', W1, { audiences: P, work: '原作' }).unit.id, W1);
  assert.throws(() => text(s, { names: ['甲某'], work: '沒有這部' }), /作品/);
  s.createUnit('s1', { kind: 'work', title: '續作' });
  assert.throws(() => text(s, { names: ['甲某'], work: '續作' }), /有 2 部作品的標題都是/);
  s.close();
});

test('審閱清單：不分作品已被更正的舊說法不列；只在續作更正的照列', () => {
  const { s, 甲, W2 } = open();
  const add = (p) => s.remember('s1', { subjectId: 甲, predicate: p, objectText: '一', audience: 'public', author: 't' }).factId;
  const [a, b] = [add('喜歡'), add('討厭')];
  const a2 = s.correct('s1', a, { fact: { objectText: '二' }, reason: '改', audience: 'public' }).factId;
  s.correct('s1', b, { fact: { objectText: '三' }, work: W2, reason: '改', audience: 'public' });
  const ids = s.listReview('s1', { audiences: P }).unrated.map((f) => f.id);
  assert.ok(!ids.includes(a) && ids.includes(a2) && ids.includes(b));
  s.close();
});
