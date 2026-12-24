// 審閱頁的本機伺服器：通行碼、來源檢查、定案只給作者、寫入走核心原本的規則。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { startView } from '../../core/view.mjs';
import { demoStory } from '../fixtures/demo-story.mjs';

async function open(canDecide = true) {
  const d = demoStory();
  const v = await startView(d.s, { port: 0, canDecide });
  const base = v.url.split('/#')[0];
  const call = async (name, { q = {}, body, headers = {} } = {}) => {
    const r = await fetch(`${base}/api/${name}?${new URLSearchParams(q)}`, { method: body ? 'POST' : 'GET',
      headers: { 'x-mycelium-token': v.token, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify({ space: 'demo', ...body }) } : {}) });
    return { status: r.status, ...(await r.json().then((j) => (Array.isArray(j) ? { list: j } : j))) };
  };
  const facts = async (name, q = {}) => (await call('entity', { q: { space: 'demo', id: d.id(name), ...q } })).active;
  const pick = async (name, predicate, q) => (await facts(name, q)).find((f) => f.predicate === predicate);
  return { ...d, v, base, call, facts, pick, async end() { await v.close(); d.done(); } };
}

test('沒有通行碼、Host 不是本機、不認得的路徑都拒絕；頁面不准載外部資源；只綁 127.0.0.1', async () => {
  const x = await open();
  assert.equal(x.v.server.address().address, '127.0.0.1');
  assert.equal((await fetch(`${x.base}/api/spaces`)).status, 403);
  assert.equal((await x.call('spaces', { headers: { 'x-mycelium-token': `${x.v.token}x` } })).status, 403);
  assert.equal((await x.call('decide', { body: { id: 'x' }, headers: { 'x-mycelium-token': '' } })).status, 403);
  const { port } = x.v.server.address();
  const other = await new Promise((resolve) => { http.get({ host: '127.0.0.1', port, path: '/', headers: { host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }); });
  assert.equal(other, 403);
  const page = await fetch(`${x.base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.doesNotMatch(await page.text(), /https?:\/\//);
  assert.equal((await fetch(`${x.base}/../package.json`)).status, 404);
  assert.equal((await x.call('constructor')).status, 404);
  assert.equal((await x.call('edit', { body: {}, headers: { 'content-type': 'text/plain' } })).status, 415);
  await x.end();
});

test('不是作者從終端機開的：可以看、可以改，不能定案、退回、重開、決定衝突，也不能存好順便定案', async () => {
  const x = await open(false);
  const f = await x.pick('甲某', '身分');
  for (const [name, body] of [['decide', { id: f.id }], ['reject', { id: f.id }], ['reopen', { id: f.id }], ['resolve', { id: 'c', choice: 'keep_first' }],
    ['edit', { id: f.id, mode: 'fix', objectText: '掌櫃', decide: true }], ['add', { entity: x.id('甲某'), predicate: '怕', objectText: '火', at: 't1', decide: true }]]) {
    const r = await x.call(name, { body });
    assert.equal(r.status, 403, name);
    assert.match(r.error, /終端機/);
  }
  assert.equal((await x.pick('甲某', '身分')).object, '帳房');
  assert.equal((await x.call('edit', { body: { id: f.id, mode: 'fix', objectText: '掌櫃' } })).status, 200);
  assert.equal((await x.pick('甲某', '身分')).object, '掌櫃');
  await x.end();
});

test('改：寫錯了從頭改，後來變了只改之後；都記成文件還沒跟著改；定案後要先重開；確認來源是審閱頁', async () => {
  const x = await open();
  const f = await x.pick('甲某', '身分');
  const r = await x.call('edit', { body: { id: f.id, mode: 'fix', objectText: '掌櫃', decide: true } });
  assert.equal(r.status, 200, r.error);
  const g = await x.pick('甲某', '身分', { at: 't1' });
  assert.deepEqual([g.object, g.canon, g.relayed, g.docPending], ['掌櫃', 'decided', false, true]);
  const row = x.s.db.prepare('SELECT * FROM facts WHERE id = ?').get(g.id);
  assert.match(JSON.stringify(row), /review_page/);
  assert.match((await x.call('edit', { body: { id: g.id, mode: 'fix', objectText: '東家' } })).error, /先按「重開」/);
  const k = await x.pick('甲某', '帶著');
  assert.equal((await x.call('edit', { body: { id: k.id, mode: 'change', objectText: '兩把鑰匙' } })).status, 400);
  assert.equal((await x.call('edit', { body: { id: k.id, mode: 'change', at: 't3', objectText: '兩把鑰匙' } })).status, 200);
  assert.equal((await x.pick('甲某', '帶著', { at: 't2' })).object, '銅鑰匙');
  assert.equal((await x.pick('甲某', '帶著', { at: 't3' })).object, '兩把鑰匙');
  assert.equal((await x.pick('甲某', '帶著', { at: 't3', route: '信了乙某' })).object, '空口袋');
  assert.equal((await x.call('edit', { body: { id: k.id, mode: 'fix', objectText: '  ' } })).status, 400);
  assert.equal((await x.call('edit', { body: { id: '沒有', mode: 'fix', objectText: 'x' } })).status, 404);
  await x.end();
});

test('支線專屬的紀錄可以在那條支線上接著改，主線不變', async () => {
  const x = await open();
  const f = await x.pick('甲某', '帶著', { route: '信了乙某' });
  const r = await x.call('edit', { body: { id: f.id, mode: 'change', at: 't3', route: '信了乙某', objectText: '借據' } });
  assert.equal(r.status, 200, r.error);
  assert.equal((await x.pick('甲某', '帶著', { route: '信了乙某', at: 't3' })).object, '借據');
  assert.equal((await x.pick('甲某', '帶著', { at: 't3' })).object, '銅鑰匙');
  await x.end();
});

test('命令列：不是互動式終端機時寫明不能定案；連接埠被占用就換一個；參數不對報錯', async () => {
  const x = await open();
  const { port } = x.v.server.address();
  const cfg = ['--no-open', '--db', path.join(x.root, 'm.db'), '--ops', path.join(x.root, 'ops')];
  const p = spawn(process.execPath, ['bin/mycelium.mjs', 'view', '--port', String(port), ...cfg]);
  const text = await new Promise((resolve) => { let t = ''; p.stdout.on('data', (c) => { t += c; if (/Ctrl/.test(t)) resolve(t); }); p.on('exit', () => resolve(t)); });
  p.kill();
  await new Promise((r) => { if (p.exitCode != null || p.signalCode) r(); else p.on('exit', r); });
  assert.match(text, /http:\/\/127\.0\.0\.1:\d+\/#t=/);
  assert.doesNotMatch(text, new RegExp(`:${port}/`));
  assert.match(text, /不能定案/);
  assert.equal(spawnSync(process.execPath, ['bin/mycelium.mjs', 'view', '--port', 'abc', ...cfg]).status, 1);
  await x.end();
});
