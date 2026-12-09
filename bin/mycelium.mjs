#!/usr/bin/env node
// 菌絲體命令列：init、chapters、mcp、export、sync、rebuild、check-sources。
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { openStore, isValidOp } from '../core/store.mjs';
import { sync, rebuild } from '../core/sync.mjs';
import { compareOps } from '../core/apply.mjs';
import { runMcp } from '../core/mcp.mjs';
import { checkSourcesAsAuthor } from '../core/sources.mjs';

const USAGE = `用法：mycelium <指令> [選項]
指令：
  init --space <id> --name <名> --kind social|story --axis date|chapter [--chapters 序章,ch01,ch02]
                                                                          建立空間（章節軸可同時給章節清單）
  chapters --space <id> [--chapters 序章,ch01,ch02]                       看或設定章節清單（設定時給完整清單）
  mcp                                                                     啟動 MCP server（stdio）
  export --space <id>                                                     把該空間的操作以 JSONL 印出
  sync                                                                    與 git 遠端同步
  rebuild                                                                 從操作紀錄重建資料庫
  check-sources --space <id> --root <目錄>                                檢查事實的出處還在不在文件裡：每筆一行
                                                                          <state>\t<factId>\t<path>:<line>（state 是 match、moved、rewritten、
                                                                          missing），有任何一筆不是 match 就以狀態碼 1 結束
共用選項：--db <路徑>（預設 ~/.mycelium/mycelium.db）、--ops <目錄>（預設 ~/.mycelium/ops）、--allow-public（sync 預設只推 private repo；要推公開 repo 才加）`;

// 章節清單用半形或全形逗號分隔，前後空白去掉、空項略過。
const splitChapters = (v) => String(v).split(/[,，]/u).map((c) => c.trim()).filter(Boolean);

function usageExit() {
  process.stderr.write(USAGE + '\n');
  process.exit(1);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!['init', 'chapters', 'mcp', 'export', 'sync', 'rebuild', 'check-sources'].includes(cmd)) usageExit();
  let values;
  try {
    ({ values } = parseArgs({ args: rest, options: {
      db: { type: 'string' }, ops: { type: 'string' }, 'require-private': { type: 'boolean' }, 'allow-public': { type: 'boolean' },
      space: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' }, axis: { type: 'string' },
      chapters: { type: 'string' }, root: { type: 'string' },
    } }));
  } catch (e) {
    process.stderr.write(`參數錯誤：${e.message}\n`);
    usageExit();
  }
  const home = path.join(os.homedir(), '.mycelium');
  const dbPath = values.db ?? process.env.MYCELIUM_DB ?? path.join(home, 'mycelium.db');
  const opsDir = values.ops ?? process.env.MYCELIUM_OPS ?? path.join(home, 'ops');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const need = (k, label) => { if (!values[k]) { process.stderr.write(`缺少 ${label}\n`); process.exit(1); } return values[k]; };

  const store = openStore({ dbPath, opsDir });
  try {
    if (cmd === 'init') {
      const id = need('space', '--space');
      const name = need('name', '--name');
      const kind = need('kind', '--kind');
      const axis = need('axis', '--axis');
      if (!['social', 'story'].includes(kind)) { process.stderr.write('--kind 只能是 social 或 story\n'); process.exit(1); }
      if (!['date', 'chapter'].includes(axis)) { process.stderr.write('--axis 只能是 date 或 chapter\n'); process.exit(1); }
      if (values.chapters != null && axis !== 'chapter') { process.stderr.write('--chapters 只能用在 --axis chapter\n'); process.exit(1); }
      if (store.listSpaces().some((s) => s.id === id)) { process.stderr.write(`空間已存在：${id}\n`); process.exit(1); }
      const chapters = values.chapters != null ? splitChapters(values.chapters) : undefined;
      store.createSpace({ id, name, kind, timeAxis: axis, chapters });
      process.stdout.write(`已建立空間：${id}\n`);
    } else if (cmd === 'chapters') {
      const id = need('space', '--space');
      const sp = store.listSpaces().find((s) => s.id === id);
      if (!sp) { process.stderr.write(`找不到空間：${id}\n`); process.exit(1); }
      if (values.chapters != null) store.setChapters(id, splitChapters(values.chapters));
      const now = store.listSpaces().find((s) => s.id === id);
      const list = now.chapters_json ? JSON.parse(now.chapters_json) : [];
      process.stdout.write(list.map((c) => c + '\n').join(''));
    } else if (cmd === 'export') {
      const id = need('space', '--space');
      const ops = store.oplog.readAll().filter((o) => isValidOp(o) && o.space === id).sort(compareOps);
      process.stdout.write(ops.map((o) => JSON.stringify(o) + '\n').join(''));
    } else if (cmd === 'rebuild') {
      rebuild(store);
      process.stdout.write('已重建資料庫\n');
    } else if (cmd === 'sync') {
      try {
        const r = await sync(store, { requirePrivate: !values['allow-public'] });
        process.stdout.write(`同步完成：拉回 ${r.pulled} 筆，已推送\n`);
      } catch (e) {
        process.stderr.write(`同步失敗：${String(e.message).trim()}\n`);
        process.exitCode = 1;
      }
    } else if (cmd === 'check-sources') {
      const id = need('space', '--space');
      const root = need('root', '--root');
      const sp = store.listSpaces().find((s) => s.id === id);
      if (!sp) { process.stderr.write(`找不到空間：${id}\n`); process.exit(1); }
      // 作者本機的全量檢查：走獨立的作者入口（不分可見範圍），MCP 的 check_sources 一律要帶 audiences。
      const rows = checkSourcesAsAuthor(store, id, { root });
      process.stdout.write(rows.map((r) => `${r.state}\t${r.factId}\t${r.path ?? ''}${r.line != null ? `:${r.line}` : ''}\n`).join(''));
      if (rows.some((r) => r.state !== 'match')) process.exitCode = 1;
    } else if (cmd === 'mcp') {
      await runMcp(store);
    }
  } finally {
    store.close();
  }
}

main().catch((e) => {
  process.stderr.write(`錯誤：${e.message}\n`);
  process.exit(1);
});
