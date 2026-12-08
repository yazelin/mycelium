// 舊格式章節清單的相容：不帶 v 的 create_space／set_chapters（含最早版本寫得出來的不規則清單、清單裡有物件）
// 重播結果要跟舊程式逐筆相同。預期值 fixtures/v3-lists/expected.json 是用提交 bfe602c 的套用程式實際跑出來的，
// 產生方式寫在 fixtures/v3-lists/make.mjs 檔頭。這組案例獨立於 fixtures/v3 的夾具與快照。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../core/sqlite.mjs';
import { openStore, rebuildAll } from '../../core/store.mjs';
import { buildCases } from './fixtures/v3-lists/cases.mjs';
import { dumpV3 } from './fixtures/v3-lists/make.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const expected = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'v3-lists', 'expected.json'), 'utf8'));
const cases = buildCases();

test('案例與預期值一一對應，而且真的含有物件清單', () => {
  assert.deepEqual(Object.keys(expected), Object.keys(cases));
  const all = Object.values(expected).flatMap((d) => d.spaces.map((s) => s.chapters_json));
  assert.ok(all.includes('["a",{"id":"b","label":"乙日"}]'));
  assert.ok(Object.values(cases).flat().every((o) => !('v' in o)));
});

for (const [name, ops] of Object.entries(cases)) {
  test(`舊格式清單（${name}）：整份重播、晚到補套、重開，都等於舊程式的結果`, () => {
    const mem = openDb(':memory:');
    rebuildAll(mem, ops.map((o) => ({ ...o })));
    assert.deepEqual(dumpV3(mem), expected[name]);
    assert.deepEqual(mem.prepare('SELECT * FROM conflicts').all(), []);
    mem.close();
    // 經過操作檔與 Store：後半先到、前半晚到（觸發整份重建），再重開
    const root = mkTmp('compat-lists-');
    const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
    fs.mkdirSync(cfg.opsDir, { recursive: true });
    const half = Math.floor(ops.length / 2);
    const write = (file, list) => fs.writeFileSync(path.join(cfg.opsDir, file), list.map((o) => JSON.stringify(o)).join('\n') + '\n');
    write('late-half.jsonl', ops.slice(half));
    openStore(cfg).close();
    write('early-half.jsonl', ops.slice(0, half));
    for (let i = 0; i < 2; i++) {
      const s = openStore(cfg);
      assert.deepEqual(dumpV3(s.db), expected[name]);
      s.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
}
