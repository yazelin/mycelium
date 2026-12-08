// 產生 expected.json：用「舊程式」的套用程式把 cases.mjs 的每一組操作整份重播，傾印格式 3 的欄位。
// 舊程式指提交 bfe602c（時間點功能之前的最後一個提交；它對這些操作的行為與格式 3 的程式相同）。產生方式：
//   git archive bfe602c core | tar -x -C <暫存目錄>
//   node tests/core/fixtures/v3-lists/make.mjs <暫存目錄>/core
// 這個檔只在要重新產生預期值時手動執行；測試只讀 expected.json，不需要舊程式。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCases } from './cases.mjs';

// 只看格式 3 就有的欄位（同 scripts/compat-snapshot.mjs 的 V3_TABLES）
export const TABLES = {
  spaces: ['id', 'name', 'kind', 'time_axis', 'chapters_json'],
  entities: ['id', 'space', 'type', 'name', 'summary', 'merged_into', 'name_hlc', 'summary_hlc', 'created_hlc'],
  facts: ['id', 'space', 'subject_id', 'predicate', 'object_entity', 'object_text', 'object_fact',
    'valid_from', 'valid_to', 'audience', 'source_episode', 'confidence', 'author', 'superseded_by', 'hlc'],
  episodes: ['id', 'space', 'at', 'source', 'audience', 'body', 'entity_ids_json', 'hlc'],
};

export function dumpV3(db) {
  return Object.fromEntries(Object.entries(TABLES).map(([t, cols]) =>
    [t, db.prepare(`SELECT ${cols.join(', ')} FROM ${t} ORDER BY id`).all().map((r) => ({ ...r }))]));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const coreDir = process.argv[2];
  if (!coreDir) { process.stderr.write('用法：node make.mjs <舊程式的 core 目錄>\n'); process.exit(1); }
  const load = (f) => import(pathToFileURL(path.resolve(coreDir, f)).href);
  const { openDb } = await load('sqlite.mjs');
  const { rebuildAll } = await load('store.mjs');
  const out = {};
  for (const [name, ops] of Object.entries(buildCases())) {
    const db = openDb(':memory:');
    rebuildAll(db, ops.map((o) => ({ ...o })));
    out[name] = dumpV3(db);
    db.close();
  }
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'expected.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
  process.stdout.write(`已寫入 ${file}（${Object.keys(out).length} 組）\n`);
}
