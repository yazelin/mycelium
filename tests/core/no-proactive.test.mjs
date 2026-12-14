import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { applyOp } from '../../core/apply.mjs';
import { runMcp } from '../../core/mcp.mjs';
import { openStore, rebuildAll } from '../../core/store.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const space = 's';
const audiences = ['public'];
const at = '2026-01-01';

function fixture(t) {
  const root = mkTmp('no-proactive-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  const store = openStore(cfg);
  t.after(() => store.close());
  store.createSpace({ id: space, name: '示範', kind: 'social', timeAxis: 'date' });
  const person = (name) => store.upsertEntity(space, { type: 'person', name }).entityId;
  const a = person('甲甲');
  const b = person('乙乙');
  const fact = (object, audience = 'public') => store.remember(space, {
    subjectId: a, predicate: '提到', object, validFrom: at, audience,
  }).factId;
  const episode = (body, entityIds, audience = 'public') => store.logEpisode(space, {
    at, source: '測試', audience, body, entityIds,
  });
  const mark = (kind, refId, opts) => store.setNoProactive(space, { kind, refId, audience: 'public', ...opts });
  const recall = (opts) => store.recall(space, { names: ['甲甲'], audiences, at, ...opts });
  return { store, cfg, a, b, fact, episode, mark, recall };
}

test('標記與解除事實和紀錄，保留原始資料，走訪與摘要一併篩選', (t) => {
  const { store, a, b, fact, episode, mark, recall } = fixture(t);
  const refId = fact({ kind: 'entity', id: b });
  const ep = episode('丙丁丙丁', [a]);
  const quote = fact({ kind: 'fact', id: refId });
  const snapshot = () => ['facts', 'episodes'].map((table) => store.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  const original = snapshot();
  const originalOps = store.oplog.readAll();

  assert.deepEqual(mark('fact', refId), { ok: true, kind: 'fact', refId, active: true });
  mark('episode', ep);
  assert.deepEqual(snapshot(), original);
  assert.deepEqual(store.oplog.readAll().filter((op) => op.type !== 'set_no_proactive'), originalOps);
  assert.equal(store.isNoProactive(space, 'fact', refId), true);
  assert.equal(store.isNoProactive(space, 'episode', ep), true);

  const hidden = recall({ text: '丙丁丙', hops: 2 });
  assert.deepEqual(hidden.entities.map((e) => e.id), [a]);
  assert.deepEqual(hidden.facts, []);
  assert.deepEqual(hidden.episodes, []);
  assert.doesNotMatch(hidden.text, /乙乙|丙丁丙丁/);

  mark('fact', refId, { active: false });
  mark('episode', ep, { active: false });
  assert.equal(store.isNoProactive(space, 'fact', refId), false);
  assert.deepEqual(store.listNoProactive(space, { audiences }), []);
  const restored = recall();
  assert.deepEqual(restored.facts.map((f) => f.id).sort(), [refId, quote].sort());
  assert.deepEqual(restored.episodes.map((e) => e.id), [ep]);
  assert.match(restored.text, /丙丁丙丁/);
  assert.ok(restored.facts.every((f) => !Object.hasOwn(f, 'noProactive')));
  assert.deepEqual(snapshot(), original);
});

test('mentioned 比對這次文字的客體及三字片段，include 保留符合查詢的標記項目', (t) => {
  const { a, b, fact, episode, mark, recall } = fixture(t);
  const textFact = fact({ kind: 'text', text: '丙 丁' });
  const entityFact = fact({ kind: 'entity', id: b });
  const shortFact = fact({ kind: 'text', text: '丁' });
  const related = episode('丁丙乙甲', [a]);
  const standalone = episode('乙 丁 Ａ 丙');
  const indexed = episode('甲ς乙');
  for (const id of [textFact, entityFact, shortFact]) mark('fact', id);
  for (const id of [related, standalone, indexed]) mark('episode', id);

  const mentioned = (text, opts) => recall({ noProactive: 'mentioned', text, ...opts });
  assert.deepEqual(mentioned('丙').facts, []);
  assert.deepEqual(mentioned('丁丙').episodes, []);
  assert.deepEqual(mentioned(undefined, { names: ['甲甲', '乙乙', '丁丙乙'] }).episodes, []);
  assert.deepEqual(mentioned(undefined, { names: ['甲甲', '乙乙'] }).facts, []);
  const match = mentioned('乙 乙和丙 丁和丁丙乙');
  assert.deepEqual(match.facts.map((f) => f.id).sort(), [textFact, entityFact].sort());
  assert.deepEqual(match.episodes.map((e) => e.id), [related]);
  assert.ok([...match.facts, ...match.episodes].every((r) => r.noProactive === true));
  assert.deepEqual(mentioned('丁a丙', { names: [] }).episodes.map((e) => e.id), [standalone]);
  assert.deepEqual(mentioned('甲σ乙', { names: [] }).episodes.map((e) => e.id), [indexed]);

  const included = recall({ noProactive: 'include', text: '甲甲' });
  assert.deepEqual(included.facts.map((f) => f.id).sort(), [textFact, entityFact, shortFact].sort());
  assert.deepEqual(included.episodes.map((e) => e.id), [related]);
  assert.ok([...included.facts, ...included.episodes].every((r) => r.noProactive === true));
  assert.throws(() => recall({ noProactive: 'other' }), /noProactive/);
});

test('寫入需有相容的可見範圍，清單同時檢查目標與標記理由的範圍', (t) => {
  const { store, a, fact, episode, mark, recall } = fixture(t);
  const privateFact = fact({ kind: 'text', text: '丙丁' }, 'person:a');
  const privateEpisode = episode('丙丁乙', [a], 'person:a');
  const publicFact = fact({ kind: 'text', text: '丁丙' });
  const initial = store.oplog.readAll().length;
  const denied = /找不到要標記的對象，或可見範圍不允許標記/;
  assert.throws(() => mark('fact', privateFact, { audience: 'person:b' }), denied);
  assert.throws(() => mark('fact', 'missing', { audience: 'person:b' }), denied);
  assert.throws(() => mark('episode', privateEpisode, { audience: 'person:b' }), denied);
  assert.throws(() => mark('fact', publicFact, { audience: undefined }), /可見範圍/);
  assert.throws(() => mark('fact', publicFact, { active: 'false' }), /布林值/);
  assert.throws(() => mark('fact', publicFact, { reason: null }), /字串/);
  assert.equal(store.oplog.readAll().length, initial);

  mark('fact', privateFact, { audience: 'person:a' });
  mark('episode', privateEpisode, { audience: 'role:owner' });
  mark('fact', publicFact, { audience: 'person:a', reason: '甲乙' });
  assert.deepEqual(store.listNoProactive(space, { audiences }), []);
  assert.deepEqual(store.listNoProactive(space, { audiences: ['public', 'person:b'] }), []);
  assert.deepEqual(store.listNoProactive(space, { audiences: ['public', 'role:owner'] }), []);
  const listed = store.listNoProactive(space, { kind: 'fact', audiences: ['public', 'person:a', 'role:owner'] });
  assert.deepEqual(listed.map((r) => r.refId).sort(), [publicFact, privateFact].sort());
  const { hlc, ...publicMark } = listed.find((r) => r.refId === publicFact);
  assert.match(hlc, /^\d{13}-/);
  assert.deepEqual(publicMark, { kind: 'fact', refId: publicFact, reason: '甲乙', audience: 'person:a' });
  assert.deepEqual(store.listNoProactive(space, { kind: 'episode', audiences: ['person:a', 'role:owner'] }).map((r) => r.refId),
    [privateEpisode]);
  assert.throws(() => store.listNoProactive(space), /可見範圍/);
  assert.equal(recall({ noProactive: 'include' }).facts.length, 1);
  assert.deepEqual(recall({ text: '丙丁乙', noProactive: 'include' }).episodes, []);
});

test('不同裝置的標記反序套用仍以較晚 HLC 為準，重建與刪庫重開一致', (t) => {
  const { store, cfg, a, fact, episode, mark } = fixture(t);
  const refId = fact({ kind: 'text', text: '丙丁' });
  const ep = episode('丁丙乙', [a]);
  mark('episode', ep);
  const initialOps = store.oplog.readAll();
  const factOp = initialOps.find((op) => op.type === 'remember');
  assert.equal(factOp.v, undefined);
  assert.equal(initialOps.find((op) => op.type === 'log_episode').v, undefined);
  const base = { type: 'set_no_proactive', space, v: 4 };
  const data = { kind: 'fact', refId, refGen: factOp.id, audience: 'public' };
  const ms = Date.now() + 100;
  const earlier = { ...base, id: 'mark-a', hlc: `${ms}-0000-a`, dev: 'a', data: { ...data, active: true, reason: '甲乙' } };
  const later = { ...base, id: 'mark-b', hlc: `${ms}-0001-b`, dev: 'b', data: { ...data, active: false, reason: '丙丁' } };
  const state = (db) => db.prepare('SELECT * FROM no_proactive ORDER BY kind, ref_id').all();
  applyOp(store.db, later);
  applyOp(store.db, earlier);
  const reversed = state(store.db);
  assert.equal(reversed.find((r) => r.kind === 'fact').active, 0);
  assert.equal(reversed.find((r) => r.kind === 'fact').reason, '丙丁');
  assert.equal(reversed.find((r) => r.kind === 'fact').hlc, later.hlc);
  assert.equal(reversed.find((r) => r.kind === 'episode').active, 1);

  rebuildAll(store.db, [later, earlier, ...initialOps]);
  assert.deepEqual(state(store.db), reversed);
  rebuildAll(store.db, initialOps);
  assert.equal(state(store.db).length, 1);

  for (const op of [later, earlier]) fs.writeFileSync(path.join(cfg.opsDir, `remote-${op.dev}.jsonl`), JSON.stringify(op) + '\n');
  const fresh = openStore({ ...cfg, dbPath: path.join(path.dirname(cfg.dbPath), 'fresh.db') });
  try { assert.deepEqual(state(fresh.db), reversed); } finally { fresh.close(); }
  fs.rmSync(path.join(path.dirname(cfg.dbPath), 'fresh.db'));
  const rebuilt = openStore({ ...cfg, dbPath: path.join(path.dirname(cfg.dbPath), 'fresh.db') });
  try { assert.deepEqual(state(rebuilt.db), reversed); } finally { rebuilt.close(); }
});

test('重播會檢查建立身分、擱置上游引用並拒絕越權標記', (t) => {
  const { store, fact } = fixture(t);
  const refId = fact({ kind: 'text', text: '丙丁' }, 'person:a');
  const original = store.oplog.readAll().find((op) => op.type === 'remember');
  const op = { id: 'mark', type: 'set_no_proactive', space, v: 4, hlc: store.hlc.now(), dev: store.device,
    data: { kind: 'fact', refId, refGen: original.id, active: true, audience: 'person:b' } };
  assert.throws(() => applyOp(store.db, op), /可見範圍不允許標記/);
  const held = { ...original, id: 'fact-held', hlc: store.hlc.now(), data: { ...original.data, objectText: '乙丙' } };
  assert.equal(applyOp(store.db, held), 'held');
  assert.equal(applyOp(store.db, { ...op, hlc: store.hlc.now(), data: { ...op.data, refGen: held.id, audience: 'person:a' } }), 'held');
  const conflict = store.db.prepare('SELECT kind, against, ref_id, facts_json FROM conflicts WHERE id = ?').get(op.id);
  assert.deepEqual({ ...conflict, facts_json: JSON.parse(conflict.facts_json) },
    { kind: 'fact_ref_held', against: held.id, ref_id: null, facts_json: [refId] });
  assert.equal(store.isNoProactive(space, 'fact', refId), false);
});

test('MCP set_no_proactive 接受 ref_id，並可用 recall 檢視與解除標記', async (t) => {
  const { store, a, episode } = fixture(t);
  const ep = episode('丙丁乙', [a]);
  const args = { space, kind: 'episode', ref_id: ep, audience: 'public' };
  const requests = [
    ['set_no_proactive', args],
    ['recall', { space, audiences, names: ['甲甲'], noProactive: 'include' }],
    ['set_no_proactive', { ...args, active: false }],
  ].map(([name, args], id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  let output = '';
  await runMcp(store, {
    input: Readable.from(requests),
    output: new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } }),
  });
  const results = output.trim().split('\n').map((line) => JSON.parse(line).result);
  assert.equal(results.length, 3);
  const [marked, recalled, unmarked] = results.map((r) => {
    assert.equal(r.isError, undefined, r.content[0].text);
    return JSON.parse(r.content[0].text);
  });
  assert.deepEqual(marked, { ok: true, kind: 'episode', refId: ep, active: true });
  assert.equal(recalled.episodes[0].noProactive, true);
  assert.deepEqual(unmarked, { ...marked, active: false });
  assert.equal(store.isNoProactive(space, 'episode', ep), false);
});
