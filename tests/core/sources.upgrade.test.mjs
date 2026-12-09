// Task 9 第三輪（複審 R2-I1）：第二輪 M1 改了重播接受規則（sourceRef 的 path 不能有 . 片段），REPLAY_REV 要跟著升。
// 舊版（REPLAY_REV 19，a040a15 到 8640fcf 之間）接受 ./a.md，寫出的庫與操作檔：升級重開＝全新重建＝再次重開，
// 含引用它的下游事實。這裡不靠 git show 取舊程式：先用現行程式以 a.md 寫入，再把操作檔與快取改成舊版當時會寫出的樣子
// （path 換成 ./a.md、meta 的 replay_rev 記 19），等同舊版正式 Store 寫出的結果。內容全是虛構的甲。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore, rebuildAll } from '../../core/store.mjs';
import { openDb, DatabaseSync } from '../../core/sqlite.mjs';
import { makeSourceRef } from '../../core/sources.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const facts = (db) => db.prepare('SELECT id, status, source_ref_json FROM facts ORDER BY id').all().map((r) => ({ ...r }));

test('R2-I1：舊版（REPLAY_REV 19）寫進 ./a.md 出處的庫，升級重開＝全新重建＝再次重開（含下游引用）', (t) => {
  const root = mkTmp('srcupg-');
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  let s = openStore(cfg);
  s.createSpace({ id: 's1', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1'] });
  const 甲 = s.upsertEntity('s1', { type: 'person', name: '甲某' }).entityId;
  const ref = makeSourceRef({ path: 'a.md', locator: 'L1', fileText: '原文', quote: '原文' });
  const a = s.remember('s1', { subjectId: 甲, predicate: '舊出處', objectText: '原文', canon: 'source', sourceRef: ref, audience: 'public', docSync: 'pending' }).factId;
  const b = s.remember('s1', { subjectId: 甲, predicate: '引用', objectFact: a, audience: 'public', docSync: 'pending' }).factId;
  s.close();
  // 改成舊版寫出的樣子：操作檔與快取裡的 path 都是 ./a.md，庫記著舊的重播語意版本 19
  const old = JSON.stringify('a.md');
  for (const f of fs.readdirSync(cfg.opsDir).filter((x) => x.endsWith('.jsonl'))) {
    const p = path.join(cfg.opsDir, f);
    const text = fs.readFileSync(p, 'utf8');
    if (text.includes(`"path":${old}`)) fs.writeFileSync(p, text.replaceAll(`"path":${old}`, `"path":${JSON.stringify('./a.md')}`));
  }
  const raw = new DatabaseSync(cfg.dbPath);
  raw.prepare('UPDATE facts SET source_ref_json = ? WHERE id = ?').run(JSON.stringify({ ...ref, path: './a.md' }), a);
  raw.prepare("UPDATE meta SET value = '19' WHERE key = 'replay_rev'").run();
  raw.close();

  const warns = [];
  t.mock.method(console, 'warn', (m) => warns.push(String(m)));
  s = openStore(cfg);
  const reopened = facts(s.db);
  const ops = s.oplog.readAll();
  assert.ok(ops.some((o) => o.data?.sourceRef?.path === './a.md'), '操作檔保留舊版寫的 ./a.md');
  s.close();
  const fresh = openDb(':memory:');
  rebuildAll(fresh, ops);
  const rebuilt = facts(fresh);
  fresh.close();
  s = openStore(cfg);
  const again = facts(s.db);
  s.close();
  assert.ok(!rebuilt.some((f) => f.id === a || f.id === b), '全新重建：含 . 片段的出處被略過，下游引用跟著略過');
  assert.deepEqual(reopened, rebuilt, '升級重開＝全新重建');
  assert.deepEqual(again, rebuilt, '再次重開＝全新重建');
  assert.ok(warns.some((m) => m.includes('. 片段')), '略過時留下警告');
});
