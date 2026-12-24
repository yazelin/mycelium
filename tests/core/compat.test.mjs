// 格式 3 相容快照：之後每個任務改資料表與重播之後，查詢結果與資料表內容都要跟這份凍結的快照逐筆相同。
// 快照是在 SCHEMA_VERSION 還是 3 的程式上產生的，反映當時真正的行為。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../../core/store.mjs';
import { rebuild } from '../../core/sync.mjs';
import { snapshotStore, digest } from '../../scripts/compat-snapshot.mjs';
import { buildOps, serialize, DROP_OP_ID } from './fixtures/v3/make.mjs';
import { mkTmp } from './helpers/tmp.mjs';
import { undoSingleCharRecall } from './helpers/v3-diff.mjs';

process.env.GIT_AUTHOR_NAME = '測試';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = '測試';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures', 'v3');
const SNAP = path.join(FIX, 'snapshot.json');
const want = () => JSON.parse(fs.readFileSync(SNAP, 'utf8'));

// 把夾具的操作檔複製到暫存目錄；dropOpId 指定時略過那一筆操作。
function copyFixture({ dropOpId } = {}) {
  const root = mkTmp('compat-');
  const opsDir = path.join(root, 'ops');
  fs.mkdirSync(opsDir);
  for (const f of fs.readdirSync(path.join(FIX, 'ops'))) {
    const lines = fs.readFileSync(path.join(FIX, 'ops', f), 'utf8').split('\n')
      .filter((l) => l !== '' && !(dropOpId && JSON.parse(l).id === dropOpId));
    fs.writeFileSync(path.join(opsDir, f), lines.join('\n') + '\n');
  }
  return { dbPath: path.join(root, 'm.db'), opsDir, autoCommit: false };
}

test('夾具產生器可重現：重跑結果與已提交的操作檔逐位元相同，且 A-0031 是有效果的 invalidate', () => {
  const { ops, label } = buildOps();
  assert.equal(label.effect, DROP_OP_ID);
  for (const [name, text] of Object.entries(serialize(ops))) {
    assert.equal(fs.readFileSync(path.join(FIX, 'ops', name), 'utf8').replace(/\r\n/g, '\n'), text, name);
  }
  assert.ok(ops.A.find((o) => o.id === DROP_OP_ID).type === 'invalidate');
});

test('格式 3 夾具：開啟、重開、整份重建，查詢結果與資料表內容都等於升級前快照', () => {
  const cfg = copyFixture();
  const snap = want();
  const check = (s) => {
    const got = snapshotStore(s);
    const { queries, changed } = undoSingleCharRecall(s, got.queries, snap.results);
    assert.ok(changed > 0, '夾具裡要有單字名稱的人物');
    got.queries = queries;
    assert.deepEqual(got.queries, snap.results);
    assert.deepEqual(got.tables, snap.tables);
    assert.equal(digest(got), digest({ queries: snap.results, tables: snap.tables }));
  };
  let s = openStore(cfg);
  check(s);
  s.close(); s = openStore(cfg);
  check(s);
  rebuild(s);
  check(s);
  s.close();
});

test('快照固定住「先取代、後被較早時間的失效（不帶 by）碰到」：valid_to 往前移、superseded_by 保留前一個值', () => {
  const f8 = want().tables.facts.find((f) => f.id === 'f-8');
  assert.equal(f8.valid_to, '2026-01-15');
  assert.equal(f8.superseded_by, 'f-9');
  // 兩台各自取代同一條事實：先到的取得效果；較晚、較大的失效時間不動已結束的事實
  const facts = Object.fromEntries(want().tables.facts.map((f) => [f.id, f]));
  assert.equal(facts['f-3'].superseded_by, 'f-4');
  assert.equal(facts['f-7'].valid_to, '2026-04-01');
  assert.equal(facts['f-7'].superseded_by, null);
});

test('負控制：少一筆有效果的 invalidate，快照就不同', () => {
  const s = openStore(copyFixture({ dropOpId: DROP_OP_ID }));
  const got = snapshotStore(s);
  s.close();
  assert.notDeepEqual(got.queries, want().results);
  assert.notDeepEqual(got.tables, want().tables);
});
