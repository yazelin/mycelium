// 整條分支最終審查的修正：I1 內容指紋只取操作檔實際保存的 JSON 形狀（REPLAY_REV 28）；
// I2 remember 回傳的同類候選逐層檢查客體鏈。內容全是虛構的甲、乙、丙。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openStore, catchUp, rebuildAll } from '../../core/store.mjs';
import { rebuild } from '../../core/sync.mjs';
import { openDb, DatabaseSync, REPLAY_REV } from '../../core/sqlite.mjs';
import { contentSig } from '../../core/registry.mjs';
import { importStory } from '../../core/import.mjs';
import { TOOLS } from '../../core/mcp.mjs';
import { dumpDb } from './helpers/threeway.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const cfgOf = (root, name) => ({ dbPath: path.join(root, `${name}.db`), opsDir: path.join(root, `${name}-ops`), autoCommit: false });
const S = (x) => JSON.stringify(x);
const conv = { channel: 'conversation', ref: 'conv-fr', by: '作者', at: '2026-12-10', quote: '這條不要' };
// 修正前的指紋算法：值為 undefined 的鍵算成 null（操作檔裡沒有這些鍵）
const oldSig = (op) => {
  const d = op.data ?? {};
  return createHash('sha256').update(JSON.stringify([op.space ?? null, op.v ?? 1, Object.keys(d).sort().map((k) => [k, d[k]])])).digest('hex').slice(0, 32);
};
// 把 from 有、to 沒有的操作寫進 to 的操作目錄（模擬同步帶進來的另一台的檔）
function ship(from, to, name) {
  const have = new Set(to.oplog.readAll().map((o) => o.id));
  const ops = from.oplog.readAll().filter((o) => !have.has(o.id));
  if (ops.length) fs.appendFileSync(path.join(to.oplog.dir, `${name}.jsonl`), ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
}

test('I1：省略 validFrom 的 remember，本機立即結果＝接收端＝重開＝重建（小說空間、主詞是作品）', () => {
  const root = mkTmp('fr-i1-');
  const a = openStore(cfgOf(root, 'a'));
  a.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'date' });
  a.createUnit('s1', { id: 'w', kind: 'work', title: '原作' });
  a.upsertEntity('s1', { type: 'person', name: '甲某' });
  const b = openStore(cfgOf(root, 'b'));
  ship(a, b, 'from-a');
  catchUp({ db: b.db, oplog: b.oplog, hlc: b.hlc });
  // b 寫：主詞是作品，省略 validFrom
  const f = TOOLS.find((x) => x.name === 'remember').run(b, { space: 's1', subject: { kind: 'unit', id: 'w' }, predicate: '揭露',
    objectText: '甲某住在城裡', audience: 'public', author: '作者' }).factId;
  const writer = dumpDb(b.db);
  ship(b, a, 'from-b');
  catchUp({ db: a.db, oplog: a.oplog, hlc: a.hlc });
  const receiver = dumpDb(a.db);
  assert.equal(S(writer), S(receiver), '本機立即結果＝接收端');
  const op = b.oplog.readAll().find((o) => o.type === 'remember');
  assert.equal(b.db.prepare('SELECT created_sig FROM facts WHERE id = ?').get(f).created_sig, contentSig(JSON.parse(JSON.stringify(op))));
  b.close();
  const b2 = openStore(cfgOf(root, 'b'));
  assert.equal(S(dumpDb(b2.db)), S(writer), '重開＝本機立即結果');
  rebuild(b2);
  assert.equal(S(dumpDb(b2.db)), S(writer), '重建＝本機立即結果');
  assert.equal(S(b2.timeline('s1', { audiences: ['public'] })), S(a.timeline('s1', { audiences: ['public'] })));
  a.close(); b2.close();
});

test('I1：社交空間省略 validFrom、author 的 remember；同內容原樣匯入不誤判成相撞', () => {
  const root = mkTmp('fr-i1s-');
  const s = openStore(cfgOf(root, 'm'));
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  const 甲 = s.upsertEntity('soc', { type: 'person', name: '甲某' }).entityId;
  const f = s.remember('soc', { subjectId: 甲, predicate: '住在', objectText: '城裡', audience: 'public' }).factId;
  const op = s.oplog.readAll().find((o) => o.type === 'remember');
  assert.equal(s.db.prepare('SELECT created_sig FROM facts WHERE id = ?').get(f).created_sig, contentSig(op), '寫入端指紋＝操作檔指紋');
  const before = dumpDb(s.db);
  const mem = openDb(':memory:');
  rebuildAll(mem, s.oplog.readAll());
  assert.equal(S(dumpDb(mem)), S(before), '本機立即結果＝重建');
  mem.close();
  const r = importStory(s, 'soc', JSON.stringify({ type: 'remember', data: op.data }));
  assert.equal(r.written, 1);
  s.close();
});

test('I1：contentSig 對「值為 undefined 的鍵」與「沒有這個鍵」算出相同指紋（含巢狀）', () => {
  const a = { space: 's', data: { factId: 'f', validFrom: undefined, object: { kind: 'text', text: 'x', id: undefined } } };
  const b = { space: 's', data: { factId: 'f', object: { kind: 'text', text: 'x' } } };
  assert.equal(contentSig(a), contentSig(b));
  assert.notEqual(contentSig(a), contentSig({ space: 's', data: { factId: 'f', validFrom: null, object: { kind: 'text', text: 'x' } } }), 'null 是保存下來的值，要算進去');
});

test('I1 跨版本：REPLAY_REV 27 的庫留著舊指紋，升級重開＝全新重建＝再次重開', (t) => {
  assert.equal(REPLAY_REV, 28);
  const root = mkTmp('fr-i1u-');
  const cfg = cfgOf(root, 'm');
  let s = openStore(cfg);
  s.createSpace({ id: 'soc', name: '社交', kind: 'social', timeAxis: 'date' });
  const 甲 = s.upsertEntity('soc', { type: 'person', name: '甲某' }).entityId;
  const f = s.remember('soc', { subjectId: 甲, predicate: '住在', objectText: '城裡', audience: 'public' }).factId;
  // 舊程式寫入端記下的指紋：data 帶著值為 undefined 的 validFrom、author
  const op = s.oplog.readAll().find((o) => o.type === 'remember');
  const stale = oldSig({ ...op, data: { ...op.data, validFrom: undefined, author: undefined } });
  s.close();
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare('UPDATE facts SET created_sig = ? WHERE id = ?').run(stale, f);
  raw.prepare("UPDATE meta SET value = '27' WHERE key = 'replay_rev'").run();
  raw.close();
  assert.notEqual(stale, contentSig(op), '前提：舊指紋跟操作檔指紋不同');
  t.mock.method(console, 'warn', () => {});
  s = openStore(cfg);
  const reopened = dumpDb(s.db);
  const ops = s.oplog.readAll();
  s.close();
  const fresh = openDb(':memory:');
  rebuildAll(fresh, ops);
  const rebuilt = dumpDb(fresh);
  fresh.close();
  s = openStore(cfg);
  const again = dumpDb(s.db);
  s.close();
  assert.equal(rebuilt.facts.find((x) => x.id === f).created_sig, contentSig(op));
  assert.deepEqual(reopened, rebuilt, '升級重開＝全新重建');
  assert.deepEqual(again, rebuilt, '再次重開＝全新重建');
});

// ---- I2 ----
function storyWithRemember() {
  const root = mkTmp('fr-i2-');
  const s = openStore(cfgOf(root, 'm'));
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'date' });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const remember = (args) => TOOLS.find((x) => x.name === 'remember').run(s, { space: 's1', subjectId: 甲, validFrom: '2026-01-01', author: '測試', ...args });
  return { s, 甲, remember };
}

test('I2：引用私人事實的公開事實，不出現在公開寫入回傳的同類候選（用引用者的謂語查）', () => {
  const { s, remember } = storyWithRemember();
  const secret = remember({ predicate: '秘密', objectText: '山裡的據點', audience: 'person:乙' }).factId;
  const ref = remember({ predicate: '知道', objectFact: secret, audience: 'public' }).factId;
  const plain = remember({ predicate: '知道', objectText: '丙的消息', audience: 'public' }).factId;
  const got = remember({ predicate: '知道', objectText: '公開消息', audience: 'public' });
  const ids = got.sameKindActive.map((x) => x.factId);
  assert.ok(!ids.includes(ref), '引用者整條排除');
  assert.ok(!S(got).includes(secret), '私人事實的 id 不出現');
  assert.ok(ids.includes(plain), '正常的同類候選照列');
  // 同一個私人範圍寫入時看得到整條
  const mine = remember({ predicate: '知道', objectText: '私下消息', audience: 'person:乙' });
  assert.ok(mine.sameKindActive.some((x) => x.factId === ref));
  s.close();
});

test('I2：引用已退回事實的引用者，不出現在同類候選（跟一般查詢一致）', () => {
  const { s, remember } = storyWithRemember();
  const place = remember({ predicate: '地點', objectText: '河邊', audience: 'public' }).factId;
  const dep = remember({ predicate: '看見', objectFact: place, audience: 'public' }).factId;
  s.reject('s1', place, conv);
  assert.ok(!s.timeline('s1', { audiences: ['public'] }).some((f) => f.id === dep), '前提：一般查詢不列引用者');
  const got = remember({ predicate: '看見', objectText: '新消息', audience: 'public' });
  assert.ok(!got.sameKindActive.some((x) => x.factId === dep));
  assert.ok(!S(got).includes(place));
  s.close();
});
