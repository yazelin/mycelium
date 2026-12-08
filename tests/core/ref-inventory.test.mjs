// 盤點表（helpers/ref-inventory.mjs）的核對：操作類型、Store 的寫入方法、MCP 工具、Store 實際寫出的每個欄位都要登記；
// 登記了身分或擺放欄位的引用，Store 寫出時一定帶著、而且操作是版本 2。新增操作、欄位、工具而沒登記的，這裡會紅。
// 內容全是虛構的甲、乙、丙、丁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HANDLERS } from '../../core/apply.mjs';
import { openStore, WRITERS, READONLY, INTERNAL } from '../../core/store.mjs';
import { TOOLS } from '../../core/mcp.mjs';
import { INVENTORY, TOOL_OPS, CONVERSIONS, statusOf, toMarkdown } from './helpers/ref-inventory.mjs';

process.env.GIT_AUTHOR_NAME ??= '測試';
process.env.GIT_AUTHOR_EMAIL ??= 'test@example.com';
process.env.GIT_COMMITTER_NAME ??= '測試';
process.env.GIT_COMMITTER_EMAIL ??= 'test@example.com';

const blank = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);
const sorted = (xs) => [...xs].sort();

test('盤點表涵蓋每一種操作類型、每一個 Store 寫入方法、每一個 MCP 工具', () => {
  assert.deepEqual(sorted(Object.keys(INVENTORY)), sorted(Object.keys(HANDLERS)), '操作類型跟盤點表不一致：新增的操作要補一列');
  assert.deepEqual(sorted(new Set(Object.values(INVENTORY).flatMap((e) => e.writers))), sorted(WRITERS), 'Store 的寫入方法跟盤點表不一致');
  assert.deepEqual(sorted(Object.keys(TOOL_OPS)), sorted(TOOLS.map((t) => t.name)), 'MCP 工具跟盤點表不一致');
  for (const [tool, types] of Object.entries(TOOL_OPS)) {
    for (const t of types) assert.ok(INVENTORY[t]?.tools.includes(tool), `工具 ${tool} 寫出 ${t}，盤點表的 ${t} 沒有列這個工具`);
  }
  for (const [type, e] of Object.entries(INVENTORY)) {
    for (const tool of e.tools) assert.ok(TOOL_OPS[tool]?.includes(type), `盤點表說 ${type} 由工具 ${tool} 寫出，工具對照沒有這一筆`);
    for (const [f, r] of Object.entries(e.refs)) {
      for (const k of ['to', 'check', 'held', 'gone']) assert.equal(typeof r[k], 'string', `${type}.${f} 少了 ${k}`);
      assert.ok(r.gen === null || typeof r.gen === 'string', `${type}.${f} 的 gen 要是欄位名或 null`);
    }
  }
  assert.ok(toMarkdown().split('\n').length > 40);
});

// 用真的 Store 把每個寫入方法都跑過一遍，小說空間（章節軸）與社交空間（日期軸）各一輪，收集寫出的操作。
function exercise() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-'));
  const cfg = { dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false };
  let s = openStore(cfg);
  const used = new Set();
  const call = (name, ...args) => { used.add(name); return s[name](...args); };
  const kindOf = { st: 'story', so: 'social', sc: 'social' };
  // 小說空間
  call('createSpace', { id: 'st', name: '示範故事', kind: 'story', timeAxis: 'chapter', chapters: ['t0', 't1', 't2', 't3', { id: 't4', label: '終章' }] });
  call('setChapters', 'st', ['t0', 't1', 't2', 't3', 't4', 't5']);
  call('insertTimePoint', 'st', { id: 't6', after: 't5' });
  call('updateTimePoint', 'st', 't6', { label: '尾聲' });
  call('moveTimePoint', 'st', 't6', { after: 't0' });
  call('removeTimePoint', 'st', 't6');
  const 甲 = call('upsertEntity', 'st', { type: 'person', name: '甲某', summary: '示範' }).entityId;
  const 乙 = call('upsertEntity', 'st', { type: 'person', name: '乙某' }).entityId;
  const 丙 = call('upsertEntity', 'st', { type: 'person', name: '丙某' }).entityId;
  call('upsertEntity', 'st', { entityId: 甲, name: '甲某某', summary: '改過' });
  call('addAlias', 'st', 甲, '阿甲', { platform: 'x', isHandle: true, audience: 'public' });
  const w = call('createUnit', 'st', { kind: 'work', title: '示範作品' });
  const w2 = call('createUnit', 'st', { kind: 'work', title: '續作', basedOn: w });
  const c1 = call('createUnit', 'st', { parent: w, kind: '章', title: '第一章', timeFrom: 't1', timeTo: 't2', status: '草稿', source: '筆記', present: [甲] });
  const c2 = call('createUnit', 'st', { parent: w, kind: '章', title: '第二章' });
  call('updateUnit', 'st', c2, { title: '第二章改', timeFrom: 't2', present: [乙] });
  call('moveUnit', 'st', c2, { parent: w2 });
  const ep = call('logEpisode', 'st', { at: 't1', source: '對話', audience: 'public', body: '甲某說了一段話', entityIds: [甲] });
  const base = { audience: 'public', author: '測' };
  const f1 = call('remember', 'st', { ...base, subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't1', validTo: 't3', sourceEpisode: ep, confidence: 0.5 }).factId;
  const f2 = call('remember', 'st', { ...base, subjectId: 甲, predicate: '認識', objectEntity: 乙, validFrom: 't1' }).factId;
  call('remember', 'st', { ...base, subjectId: 乙, predicate: '知道', objectFact: f2 });
  call('remember', 'st', { ...base, subjectId: 甲, predicate: '認識', objectEntity: 丙, validFrom: 't2', supersedes: [f2] });
  call('remember', 'st', { ...base, subject: { kind: 'unit', id: c1 }, predicate: '揭露', object: { kind: 'fact', id: f1 } });
  call('remember', 'st', { ...base, subjectId: 甲, predicate: '預計收於', object: { kind: 'time_point', id: 't3' } });
  call('remember', 'st', { ...base, subjectId: 甲, predicate: '出現在', object: { kind: 'unit', id: c1 } });
  call('remember', 'st', { ...base, subjectId: 甲, predicate: '喜歡', objectText: '茶' });
  const f3 = call('remember', 'st', { ...base, subjectId: 乙, predicate: '住在', objectText: '山上', validFrom: 't1' }).factId;
  const f4 = call('remember', 'st', { ...base, subjectId: 乙, predicate: '住在', objectText: '船上', validFrom: 't2' }).factId;
  call('invalidate', 'st', f3, 't2', f4);
  call('invalidate', 'st', f4, 't3');
  const m1 = call('mergeEntities', 'st', 丙, 甲, '同一人');
  call('mergeEntities', 'st', 丙, 乙, '其實是乙');
  call('resolveMerge', 'st', m1);
  call('unmerge', 'st', m1);
  // 社交空間
  call('createSpace', { id: 'so', name: '聊天', kind: 'social', timeAxis: 'date' });
  const 丁 = call('upsertEntity', 'so', { type: 'person', name: '丁某' }).entityId;
  const 戊 = call('upsertEntity', 'so', { type: 'person', name: '戊某' }).entityId;
  call('upsertEntity', 'so', { entityId: 丁, summary: '示範' });
  call('addAlias', 'so', 丁, '阿丁');
  const ep2 = call('logEpisode', 'so', { at: '2026-01-01', source: '對話', audience: 'public', body: '丁某說了一段話' });
  const sbase = { audience: 'public', author: '測', validFrom: '2026-01-01' };
  const g1 = call('remember', 'so', { ...sbase, subjectId: 丁, predicate: '住在', objectText: '城東', sourceEpisode: ep2 }).factId;
  call('remember', 'so', { ...sbase, subjectId: 戊, predicate: '知道', objectFact: g1 });
  const g2 = call('remember', 'so', { ...sbase, subjectId: 丁, predicate: '住在', objectText: '城西', validFrom: '2026-02-01', validTo: '2026-12-31', supersedes: [g1] }).factId;
  const g3 = call('remember', 'so', { ...sbase, subjectId: 丁, predicate: '認識', objectEntity: 戊 }).factId;
  call('invalidate', 'so', g3, '2026-03-01', g2);
  const m2 = call('mergeEntities', 'so', 戊, 丁, '同一人');
  call('unmerge', 'so', m2);
  call('resolveMerge', 'so', m2);
  // 社交空間但用章節軸（少見）：時間點操作照樣能用
  call('createSpace', { id: 'sc', name: '章節軸的社交空間', kind: 'social', timeAxis: 'chapter', chapters: ['t0', 't1'] });
  call('setChapters', 'sc', ['t0', 't1', 't2']);
  call('insertTimePoint', 'sc', { id: 't3', after: 't2' });
  call('updateTimePoint', 'sc', 't3', { label: '尾聲' });
  call('moveTimePoint', 'sc', 't3', { after: 't0' });
  call('removeTimePoint', 'sc', 't3');
  // 待決定衝突：另一台寫的插入，錨點不存在（被擱置），兩個空間各解一筆
  s.close();
  const foreign = (space, k) => ({ id: `op-Z-${k}`, dev: 'Z', hlc: `${String(Date.now() + 60000 + k).padStart(13, '0')}-0000-Z`, type: 'insert_time_point', space, v: 2,
    data: { id: `z${k}`, label: `z${k}`, after: '沒有這個點' } });
  fs.writeFileSync(path.join(cfg.opsDir, 'z.jsonl'), [foreign('st', 1), foreign('sc', 2)].map((o) => JSON.stringify(o)).join('\n') + '\n');
  s = openStore(cfg);
  call('resolveConflict', 'st', 'op-Z-1', 'keep_first');
  call('resolveConflict', 'sc', 'op-Z-2', 'keep_first');
  const ops = s.oplog.readAll().filter((o) => o.dev !== 'Z');
  s.close();
  fs.rmSync(root, { recursive: true, force: true });
  return { ops, used, kindOf };
}

// 這個引用欄位在這筆操作裡有沒有「要帶身分」的值
function needsGen(type, field, r, d) {
  if (blank(d[field])) return false;
  if (r.genWhen === 'subjectKind') return d.subjectKind != null && d.subjectKind !== 'entity';
  if (r.genWhen === 'objectRef') return ['unit', 'time_point', 'fact'].includes(d.object?.kind);
  return true;
}

test('Store 實際寫出的操作：每個欄位都登記過；登記了身分欄位的引用一定帶著、而且是版本 2；版本照盤點表', () => {
  const { ops, used, kindOf } = exercise();
  assert.deepEqual(sorted(used), sorted(WRITERS), '有寫入方法沒被跑到');
  const seenTypes = { story: new Set(), social: new Set() };
  for (const op of ops) {
    const e = INVENTORY[op.type];
    assert.ok(e, `沒登記的操作類型：${op.type}`);
    const kind = op.type === 'create_space' ? op.data.kind : kindOf[op.space];
    seenTypes[kind].add(op.type);
    const d = op.data;
    const known = new Set([...Object.keys(e.creates).filter((k) => k !== 'open'), ...Object.keys(e.refs), ...e.plain, ...Object.values(e.refs).map((r) => r.gen).filter(Boolean)]);
    if (op.type === 'create_space') known.delete('space');
    for (const k of Object.keys(d)) assert.ok(known.has(k), `${op.type} 寫出了盤點表沒登記的欄位：${k}（${JSON.stringify(d)}）`);
    // 版本
    const declared = e.v[kind];
    assert.notEqual(declared, undefined, `${op.type} 不該出現在 ${kind} 空間`);
    const gens = Object.values(e.refs).map((r) => r.gen).filter(Boolean);
    const want = declared === 'refs' ? ([...gens, ...(e.v2Fields ?? [])].some((k) => d[k] !== undefined) ? 2 : 1)
      : declared === 'list' ? ((d.chapters ?? []).some((c) => c !== null && typeof c === 'object') ? 2 : 1)
      : declared === 'chapters' ? (d.chapters != null ? 2 : 1) : declared;
    assert.equal(op.v ?? 1, want, `${op.type}（${kind} 空間）的格式版本不是盤點表寫的：${JSON.stringify(op)}`);
    // 身分欄位
    for (const [f, r] of Object.entries(e.refs)) {
      if (!r.gen || r.gap || r.socialOnly) continue;
      if (!(r.genIn ?? ['story']).includes(kind)) continue;
      if (!needsGen(op.type, f, r, d)) continue;
      assert.equal(op.v, 2, `${op.type}.${f} 指向 ${r.to}，操作卻不是版本 2：${JSON.stringify(op)}`);
      assert.ok(d[r.gen] !== undefined, `${op.type}.${f} 指向 ${r.to}，操作沒帶 ${r.gen}：${JSON.stringify(op)}`);
    }
  }
  for (const [type, e] of Object.entries(INVENTORY)) {
    for (const kind of Object.keys(e.v)) {
      assert.ok(seenTypes[kind].has(type), `${type} 在 ${kind} 空間沒被跑到`);
    }
  }
});

// Store 物件上的每個方法都要分類：寫入（WRITERS，上面那條測試逐一跑過、核對寫出的操作）、只讀、內部。沒分類就紅。
test('Store 上的每個方法都歸進 WRITERS、READONLY、INTERNAL 其中一份（互不重疊）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-'));
  const s = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false });
  const fns = Object.keys(s).filter((k) => typeof s[k] === 'function');
  s.close();
  fs.rmSync(root, { recursive: true, force: true });
  const all = [...WRITERS, ...READONLY, ...INTERNAL];
  assert.equal(new Set(all).size, all.length, '三份清單有重疊');
  assert.deepEqual(sorted(fns), sorted(all), 'Store 上的方法沒有分類（會寫操作的要加進 WRITERS 與盤點表）');
});

// 靜態掃描：store.mjs 裡每個寫進 data 的欄位名（data.X = …、const data = { … }），都要在盤點表某一種操作登記過。
// 只在少見分支才寫出的欄位，上面跑一遍抓不到，靠這條擋。
test('store.mjs 裡寫進操作 data 的每個欄位名都登記在盤點表', () => {
  const src = fs.readFileSync(new URL('../../core/store.mjs', import.meta.url), 'utf8');
  const known = new Set();
  for (const e of Object.values(INVENTORY)) {
    for (const k of [...Object.keys(e.creates), ...Object.keys(e.refs), ...e.plain, ...Object.values(e.refs).map((r) => r.gen).filter(Boolean)]) known.add(k);
  }
  const names = new Set();
  for (const m of src.matchAll(/\bdata\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)) names.add(m[1]);
  for (const m of src.matchAll(/\bdata\[\s*'([^']+)'\s*\]\s*=(?!=)/g)) names.add(m[1]);
  for (const m of src.matchAll(/\bconst data = \{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) { const k = part.trim().split(/[:\s]/)[0]; if (/^[A-Za-z_$][\w$]*$/.test(k)) names.add(k); }
  }
  assert.ok(names.size > 20, `掃到的欄位太少，掃描規則可能壞了：${[...names].join('、')}`);
  const missing = [...names].filter((k) => !known.has(k));
  assert.deepEqual(missing, [], `store.mjs 寫進 data 的欄位沒有登記在盤點表：${missing.join('、')}`);
});

// 每一列的狀態整份釘住（已防護、待裁定、不適用）。任何一列的狀態變了、或新增一列，都要回來改這份清單並寫明理由。
test('盤點表每一列的狀態（含先轉換的引用）跟這份清單一致', () => {
  const got = {};
  for (const [type, e] of Object.entries(INVENTORY)) {
    for (const [f, r] of Object.entries(e.refs)) got[`${type}.${f}`] = statusOf(r);
    for (const f of Object.keys(e.creates)) if (f !== 'open') got[`${type}.${f}（建立）`] = e.creates.open ? '待裁定' : '已防護';
  }
  for (const c of CONVERSIONS) got[`${c.writer}(${c.arg})`] = c.status;
  const pending = Object.entries(got).filter(([, v]) => v === '待裁定').map(([k]) => k).sort();
  assert.deepEqual(pending, [
    'add_alias.entityId',
    'create_space.chapters', 'set_chapters.chapters',
    'create_unit.timeFrom', 'create_unit.timeTo', 'update_unit.value',
    'createUnit(after)', 'insertTimePoint(before)', 'moveTimePoint(before)', 'moveUnit(after)',
    'invalidate.at', 'log_episode.at', 'remember.validFrom', 'remember.validTo',
    'resolve_merge.keepMergeId', 'update_time_point.id',
  ].sort());
  assert.ok(Object.values(got).every((v) => ['已防護', '待裁定', '不適用'].includes(v)));
  assert.ok(Object.keys(got).length > 40, `盤點的列數太少：${Object.keys(got).length}`);
});
