// 相容快照：把一個記憶庫「現有查詢介面的回傳值」與「各資料表內容」列成固定順序的清單，
// 供不同版本的程式對同一份操作紀錄比對。快照只看格式 3 就有的欄位，之後新增的欄位不會讓它變。
// 命令列：node scripts/compat-snapshot.mjs --ops <目錄> [--full]
//   會把目錄裡的 .jsonl 複製到暫存目錄再開啟，不動原目錄。標準輸出一行 JSON：{ spaces, queries, digest }。
//   不加 --full 不輸出任何資料內容；加 --full 多 results（查詢結果）與 tables（資料表內容）。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../core/store.mjs';

export const V3_FACT_KEYS = ['id', 'space', 'subject_id', 'predicate', 'object_entity', 'object_text', 'object_fact',
  'valid_from', 'valid_to', 'audience', 'source_episode', 'confidence', 'author', 'superseded_by', 'hlc'];
export const V3_EPISODE_KEYS = ['id', 'space', 'at', 'source', 'audience', 'body', 'entity_ids_json', 'hlc'];
// 資料表快照只取格式 3 的欄位，依 id 排序。applied 與全文索引不列入（是重播的內部簿記，不是對外行為）。
export const V3_TABLES = {
  spaces: ['id', 'name', 'kind', 'time_axis', 'chapters_json'],
  entities: ['id', 'space', 'type', 'name', 'summary', 'merged_into', 'name_hlc', 'summary_hlc', 'created_hlc'],
  aliases: ['id', 'space', 'entity_id', 'alias', 'alias_key', 'platform', 'is_handle', 'conflict', 'audience'],
  facts: V3_FACT_KEYS,
  episodes: V3_EPISODE_KEYS,
  merges: ['id', 'space', 'from_id', 'to_id', 'reason', 'status', 'hlc'],
  overwrites: ['id', 'entity_id', 'field', 'old_value', 'new_value', 'hlc'],
};

const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

// 結果裡的事實與紀錄物件只留格式 3 的欄位，之後的版本多加欄位不影響比對。
function strip(x) {
  if (Array.isArray(x)) return x.map(strip);
  if (x === null || typeof x !== 'object') return x;
  if ('subject_id' in x && 'predicate' in x) return pick(x, V3_FACT_KEYS);
  if ('entity_ids_json' in x && 'body' in x) return pick(x, V3_EPISODE_KEYS);
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, strip(v)]));
}

const uniqSorted = (xs) => [...new Set(xs)].sort();

export function snapshotStore(store) {
  const queries = [];
  const run = (q, fn) => {
    let result;
    try { result = strip(fn()); } catch (e) { result = { error: String(e.message) }; }
    queries.push({ q, result });
  };
  const rows = (sql, ...p) => store.db.prepare(sql).all(...p);
  for (const sp of store.listSpaces()) {
    const id = sp.id;
    const auds = uniqSorted([
      ...rows('SELECT audience FROM facts WHERE space = ?', id),
      ...rows('SELECT audience FROM episodes WHERE space = ?', id),
      ...rows('SELECT audience FROM aliases WHERE space = ?', id),
    ].map((r) => r.audience).filter((a) => a != null && a !== 'public'));
    const scopes = [['public'], ['public', ...auds]];
    const times = [null];
    if (sp.time_axis === 'chapter') {
      times.push(...(sp.chapters_json ? JSON.parse(sp.chapters_json) : []));
    } else {
      times.push(...uniqSorted(rows('SELECT valid_from, valid_to FROM facts WHERE space = ?', id)
        .flatMap((r) => [r.valid_from, r.valid_to]).filter((t) => t != null && t !== '')));
    }
    const entities = rows('SELECT id, name FROM entities WHERE space = ? ORDER BY id', id);
    for (const audiences of scopes) {
      const tag = `${id}|aud=${audiences.join(',')}`;
      run(`${tag}|timeline`, () => store.timeline(id, { audiences }));
      for (const e of entities) {
        run(`${tag}|search|${e.id}`, () => (e.name == null ? null : store.search(id, e.name, { audiences })));
        for (const at of times) {
          const t = `${tag}|at=${at}|${e.id}`;
          run(`${t}|getEntity`, () => store.getEntity(id, e.id, { at, audiences }));
          run(`${t}|neighbors`, () => store.neighbors(id, e.id, { hops: 2, at, audiences }));
          run(`${t}|recall`, () => (e.name == null ? null : store.recall(id, { names: [e.name], at, audiences })));
        }
      }
    }
  }
  return { queries, tables: dumpTables(store) };
}

export function dumpTables(store) {
  const out = {};
  for (const [t, cols] of Object.entries(V3_TABLES)) {
    out[t] = store.db.prepare(`SELECT ${cols.join(', ')} FROM ${t} ORDER BY id`).all().map((r) => ({ ...r }));
  }
  return out;
}

export function digest(snapshot) {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function main(argv) {
  const i = argv.indexOf('--ops');
  if (i < 0 || !argv[i + 1]) {
    console.error('用法：node scripts/compat-snapshot.mjs --ops <目錄> [--full]');
    process.exit(2);
  }
  const src = path.resolve(argv[i + 1]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compat-'));
  const opsDir = path.join(tmp, 'ops');
  fs.mkdirSync(opsDir);
  for (const f of fs.readdirSync(src)) if (f.endsWith('.jsonl')) fs.copyFileSync(path.join(src, f), path.join(opsDir, f));
  const store = openStore({ dbPath: path.join(tmp, 'm.db'), opsDir, autoCommit: false });
  try {
    const snap = snapshotStore(store);
    const out = { spaces: store.listSpaces().length, queries: snap.queries.length, digest: digest(snap) };
    if (argv.includes('--full')) { out.results = snap.queries; out.tables = snap.tables; }
    console.log(JSON.stringify(out));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
