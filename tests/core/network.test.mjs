import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openNetwork } from '../../core/network.mjs';
import { DatabaseSync } from '../../core/sqlite.mjs';
import { spawnSync } from 'node:child_process';
import { mkTmp } from './helpers/tmp.mjs';

const tmpDb = () => path.join(mkTmp('network-'), 'net.db');
const clock = (iso) => { let t = new Date(iso).getTime(); const f = () => new Date(t); f.advance = (ms) => { t += ms; }; return f; };
const base = { actor: '助手', task: '試玩', target: '作品甲', summary: '試玩作品甲' };

test('開始、完成用同一個 workId 串起來，完成後不在進行中', () => {
  const net = openNetwork({ dbPath: tmpDb() });
  const w = net.begin(base);
  assert.equal(net.inProgress({}).length, 1);
  assert.equal(net.inProgress({})[0].workId, w);
  net.end(w, '完成', { summary: '試玩完了' });
  assert.equal(net.inProgress({}).length, 0);
  const ev = net.recent({});
  assert.equal(ev.length, 2);
  assert.equal(ev[0].action, '完成');
  assert.equal(ev[0].workId, w);
  assert.equal(ev[0].task, '試玩');
  assert.equal(ev[0].target, '作品甲');
  net.close();
});

test('開始超過 staleMinutes 沒結束就標 stale', () => {
  const now = clock('2026-01-01T00:00:00Z');
  const net = openNetwork({ dbPath: tmpDb(), now, staleMinutes: { 試玩: 60, default: 30 } });
  net.begin(base);
  net.begin({ ...base, task: '回覆', target: '留言' });
  now.advance(59 * 60e3);
  assert.deepEqual(net.inProgress({}).map((r) => r.stale), [false, true]);
  now.advance(2 * 60e3);
  assert.ok(net.inProgress({}).every((r) => r.stale));
  net.close();
});

test('同一個人同一件事只有一筆未完成承諾', () => {
  const net = openNetwork({ dbPath: tmpDb() });
  const p = { by: '助手', person: { name: '小明' }, task: '試玩', target: '作品甲', summary: '答應試玩' };
  const a = net.promise(p);
  const b = net.promise(p);
  assert.equal(a.already, false);
  assert.equal(b.already, true);
  assert.equal(b.id, a.id);
  assert.equal(net.openPromises({}).length, 1);
  net.settle({ id: a.id }, '已完成');
  assert.equal(net.promise(p).already, false);
  // 有 id 時比 id：同名不同 id 是不同人
  const x = net.promise({ ...p, person: { id: 'u1', name: '小華' } });
  const y = net.promise({ ...p, person: { id: 'u2', name: '小華' } });
  assert.notEqual(x.id, y.id);
  net.close();
});

test('放棄沒有原因要丟例外', () => {
  const net = openNetwork({ dbPath: tmpDb() });
  const { id } = net.promise({ by: '助手', person: { name: '小明' }, task: '試玩', summary: 's' });
  assert.throws(() => net.settle({ id }, '放棄'));
  assert.throws(() => net.settle({ id }, '亂寫'));
  net.settle({ id }, '放棄', '做不到');
  assert.equal(net.openPromises({}).length, 0);
  net.close();
});

test('不認得的 action 要丟例外', () => {
  const net = openNetwork({ dbPath: tmpDb() });
  assert.throws(() => net.event({ ...base, action: '亂來' }));
  net.close();
});

test('audience 格式不對要丟例外', () => {
  const net = openNetwork({ dbPath: tmpDb() });
  assert.throws(() => net.event({ ...base, action: '開始', audience: 'everyone' }));
  assert.throws(() => net.promise({ by: '助手', person: { name: '小明' }, task: 't', summary: 's', audience: 'x' }));
  net.event({ ...base, action: '開始', audience: 'person:小明' });
  net.close();
});

test('settle 用 workId 找得到承諾', () => {
  const net = openNetwork({ dbPath: tmpDb() });
  const w = net.begin(base);
  net.promise({ by: '助手', person: { name: '小明' }, task: '試玩', target: '作品甲', workId: w, summary: 's' });
  net.settle({ workId: w }, '已完成');
  assert.equal(net.openPromises({}).length, 0);
  assert.throws(() => net.settle({ workId: 'nope' }, '已完成'));
  net.close();
});

test('person 可見範圍的事件與承諾在公開查詢看不到', () => {
  const net = openNetwork({ dbPath: tmpDb() });
  net.begin({ ...base, summary: '找紫色鑰匙', audience: 'person:小明' });
  net.promise({ by: '助手', person: { name: '小明' }, task: '找', summary: '紫色鑰匙', audience: 'person:小明' });
  assert.equal(JSON.stringify(net.recent({})).includes('紫色鑰匙'), false);
  assert.equal(JSON.stringify(net.inProgress({})).includes('紫色鑰匙'), false);
  assert.equal(JSON.stringify(net.openPromises({})).includes('紫色鑰匙'), false);
  assert.equal(net.recent({ audiences: ['public', 'person:小明'] }).length, 1);
  assert.equal(net.inProgress({ audiences: ['person:小明'] }).length, 1);
  assert.equal(net.openPromises({ audiences: ['person:小明'] }).length, 1);
  net.close();
});

test('done 只數完成的', () => {
  const net = openNetwork({ dbPath: tmpDb() });
  net.end(net.begin(base), '完成', { summary: '好' });
  net.end(net.begin(base), '失敗', { summary: '壞' });
  const r = net.done({ task: '試玩', target: '作品甲' });
  assert.equal(r.count, 1);
  assert.equal(r.last.action, '完成');
  assert.deepEqual([net.done({ task: '試玩', target: '作品乙' }).count, net.done({ task: '試玩', target: '作品乙' }).last], [0, null]);
  net.close();
});

test('兩個連線同時寫不丟例外', () => {
  const dbPath = tmpDb();
  const a = openNetwork({ dbPath });
  const b = openNetwork({ dbPath });
  for (let i = 0; i < 50; i++) {
    a.event({ ...base, action: '開始', summary: `a${i}` });
    b.event({ ...base, action: '開始', summary: `b${i}` });
  }
  assert.equal(a.recent({ limit: 1000 }).length, 100);
  a.close(); b.close();
});

test('超過 keepDays 的事件開檔時刪掉，承諾留著', () => {
  const dbPath = tmpDb();
  const now = clock('2026-01-01T00:00:00Z');
  const n1 = openNetwork({ dbPath, now, keepDays: 90 });
  n1.event({ ...base, action: '完成' });
  n1.promise({ by: '助手', person: { name: '小明' }, task: '試玩', summary: 's' });
  n1.close();
  now.advance(91 * 24 * 3600e3);
  const n2 = openNetwork({ dbPath, now, keepDays: 90 });
  assert.equal(n2.recent({ sinceMs: 365 * 24 * 3600e3 }).length, 0);
  assert.equal(n2.openPromises({}).length, 1);
  n2.close();
});

test('唯一索引擋下另一個連線繞過檢查的重複承諾', () => {
  const dbPath = tmpDb();
  const net = openNetwork({ dbPath });
  net.promise({ by: '助手', person: { name: '小明' }, task: '試玩', target: '作品甲', summary: 's' });
  const raw = new DatabaseSync(dbPath);
  const ins = (id) => raw.prepare("INSERT INTO promises(id, at, by, person_name, task, target) VALUES (?, 'x', '助手', '小明', '試玩', '作品甲')").run(id);
  assert.throws(() => ins('dup'), /UNIQUE/);
  raw.prepare("UPDATE promises SET status = '已完成'").run();
  ins('again'); // 舊的結掉後可再開一筆
  raw.close();
  net.close();
});

test('多個程序同時下同一個承諾只留一筆', () => {
  const dbPath = tmpDb();
  openNetwork({ dbPath }).close();
  const mod = new URL('../../core/network.mjs', import.meta.url).href;
  const code = `import { openNetwork } from ${JSON.stringify(mod)};
    const n = openNetwork({ dbPath: process.argv[1] });
    for (let i = 0; i < 20; i++) n.promise({ by: '助手', person: { name: '小明' }, task: 't' + i, summary: 's' });
    n.close();`;
  const procs = Array.from({ length: 4 }, () => spawnSync(process.execPath, ['--input-type=module', '-e', code, dbPath], { encoding: 'utf8' }));
  for (const p of procs) assert.equal(p.status, 0, p.stderr);
  const net = openNetwork({ dbPath });
  assert.equal(net.openPromises({}).length, 20);
  net.close();
});
