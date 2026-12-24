#!/usr/bin/env node
// 菌絲體命令列：init、chapters、mcp、export、sync、rebuild、check-sources、decide、review、import、precheck、case-check。
import { spawn } from 'node:child_process';
import { startView } from '../core/view.mjs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { openStore, isValidOp } from '../core/store.mjs';
import { sync, rebuild } from '../core/sync.mjs';
import { compareOps } from '../core/apply.mjs';
import { runMcp } from '../core/mcp.mjs';
import { checkSourcesAsAuthor } from '../core/sources.mjs';
import { importStory } from '../core/import.mjs';
import readline from 'node:readline/promises';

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
  decide --space <id> --fact <事實 id>                                    定案一條事實：印出事實內容，輸入 yes 才寫入（要互動式終端機）
  review --space <id> --blocked <事實 id>                                 作者看這條事實為什麼不能退回或定案：第一行 fact\t<等級>\t<狀態>，其後每筆一行
                                                                          <supersede|end>\t<事件>\t<被取代、結束的事實>\t<時間點>（擋住退回）、
                                                                          correct\t<事件>\t<新事實或 ->\t<作品或 ->（擋住定案）；不分可見範圍
  import --space <id> --file <路徑>                                       整批匯入一份 JSONL（一筆批次，有錯整批不寫）：成功印
                                                                          「已匯入 N 筆，略過 N 筆，待定案 N 筆」，其後每筆待定案一行「待定案：<事實 id>」；
                                                                          失敗把逐行錯誤（第 n 行：…）寫到標準錯誤，狀態碼 1
  precheck --space <id> --unit <那一場的 id 或標題> [--at <時間點>] [--present 甲,乙] [--topic 令牌,客棧] [--max 4000]
                                                                          動筆前檢查（不分可見範圍，作者本機用）；檢查不完整時狀態碼 1
  case-check --space <id> [--work <作品 id 或標題>] [--route <路線>]                       案情檢查：抓彼此說不通的事實（不分可見範圍，作者本機用）；有抓到時狀態碼 1
  view [--port 4870] [--no-open]                                          在瀏覽器審閱與修改（只開在這台電腦）；作者自己從終端機開才能定案
共用選項：--db <路徑>（預設 ~/.mycelium/mycelium.db）、--ops <目錄>（預設 ~/.mycelium/ops）、--allow-public（sync 預設只推 private repo；要推公開 repo 才加）`;

// 章節清單用半形或全形逗號分隔，前後空白去掉、空項略過。
const splitChapters = (v) => String(v).split(/[,，]/u).map((c) => c.trim()).filter(Boolean);

function usageExit() {
  process.stderr.write(USAGE + '\n');
  process.exit(1);
}

// 用系統預設的瀏覽器開；開不起來不算錯，網址已經印出來了
function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* 沒有桌面環境 */ }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!['init', 'chapters', 'mcp', 'export', 'sync', 'rebuild', 'check-sources', 'decide', 'review', 'import', 'precheck', 'case-check', 'view'].includes(cmd)) usageExit();
  let values;
  try {
    ({ values } = parseArgs({ args: rest, options: {
      db: { type: 'string' }, ops: { type: 'string' }, 'require-private': { type: 'boolean' }, 'allow-public': { type: 'boolean' },
      space: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' }, axis: { type: 'string' },
      chapters: { type: 'string' }, root: { type: 'string' }, fact: { type: 'string' }, blocked: { type: 'string' }, file: { type: 'string' },
      port: { type: 'string' }, 'no-open': { type: 'boolean' }, work: { type: 'string' }, route: { type: 'string' }, unit: { type: 'string' }, at: { type: 'string' }, present: { type: 'string' }, topic: { type: 'string' }, max: { type: 'string' },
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

  // 定案只接受作者在終端機親自確認：沒有互動式終端機（管線、背景程式、agent 呼叫）一律拒絕，什麼都不開、不寫。
  if (cmd === 'decide' && !process.stdin.isTTY) {
    process.stderr.write('定案需要互動式終端機：請作者本人在終端機執行 mycelium decide\n');
    process.exit(1);
  }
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
    } else if (cmd === 'decide') {
      const id = need('space', '--space');
      const factId = need('fact', '--fact');
      const f = store.db.prepare('SELECT * FROM facts WHERE id = ? AND space = ?').get(factId, id);
      if (!f) { process.stderr.write(`找不到事實：${factId}\n`); process.exit(1); }
      const name = (eid) => store.db.prepare('SELECT name FROM entities WHERE id = ?').get(eid)?.name ?? eid;
      const obj = f.object_text ?? (f.object_entity != null ? name(f.object_entity) : f.object_ref ?? f.object_fact ?? '');
      process.stdout.write(`事實 ${f.id}（目前等級 ${f.canon ?? '未分級'}）：\n  ${name(f.subject_id)} ${f.predicate} ${obj}`
        + `${f.valid_from ? `（從 ${f.valid_from}${f.valid_to ? ` 到 ${f.valid_to}` : ''}）` : ''}\n`);
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const ans = (await rl.question('確定把這條定案？輸入 yes 確認：')).trim();
      rl.close();
      if (ans !== 'yes') { process.stdout.write('沒有定案\n'); process.exitCode = 1; return; }
      const at = new Date().toISOString();
      store.decide(id, factId, { channel: 'cli', ref: `tty:${at}`, by: os.userInfo().username, at });
      process.stdout.write(`已定案：${factId}\n`);
    } else if (cmd === 'review') {
      // 作者本機的入口（第三輪 C1）：Store 的 reject、decide 被擋時只回固定文字，細節在這裡看。不接 MCP。
      const id = need('space', '--space');
      const factId = need('blocked', '--blocked');
      const { fact, ends, corrections } = store.authorBlockers(id, factId);
      process.stdout.write(`fact\t${fact.canon ?? '-'}\t${fact.status}\n` + ends.map((e) => `${e.kind}\t${e.eventId}\t${e.oldFactId}\t${e.at ?? '-'}\n`).join('')
        + corrections.map((c) => `correct\t${c.eventId}\t${c.newFactId ?? '-'}\t${c.work ?? '-'}\n`).join(''));
    } else if (cmd === 'import') {
      // 作者本機的入口：可以取代、更正、失效既有的事實（MCP 的 import_story 不行）。
      const id = need('space', '--space');
      const file = need('file', '--file');
      let r;
      try {
        r = importStory(store, id, fs.readFileSync(file, 'utf8'), { label: `匯入 ${path.basename(file)}`, author: true });
      } catch (e) {
        process.stderr.write(`${e.message}\n`);
        process.exitCode = 1;
        return;
      }
      process.stdout.write(`已匯入 ${r.written} 筆，略過 ${r.skipped} 筆，待定案 ${r.pendingDecide.length} 筆\n`
        + r.pendingDecide.map((f) => `待定案：${f}\n`).join(''));
    } else if (cmd === 'precheck' || cmd === 'case-check') {
      const id = need('space', '--space');
      const unitId = cmd === 'precheck' ? need('unit', '--unit') : null;
      // 作者本機：帶上這個空間出現過的全部可見範圍
      const audiences = [...new Set(['public', ...['facts', 'episodes', 'aliases'].flatMap((t) => store.db.prepare(`SELECT DISTINCT audience AS a FROM ${t} WHERE space = ?`).all(id)
        .map((r) => r.a)).filter(Boolean)])];
      if (cmd === 'case-check') {
        const r = store.caseCheck(id, { audiences, ...(values.work ? { work: values.work } : {}), route: values.route });
        process.stdout.write(`${r.text}\n`);
        if (r.issues.length) process.exitCode = 1;
        return;
      }
      const r = store.sceneBrief(id, { route: values.route, unitId, audiences, ...(values.at ? { at: values.at } : {}), present: splitChapters(values.present ?? ''), topics: splitChapters(values.topic ?? ''),
        ...(values.max ? { maxChars: Number(values.max) } : {}) });
      process.stdout.write(`${r.text}\n`);
      if (!r.complete) process.exitCode = 1;
    } else if (cmd === 'view') {
      const port = values.port == null ? 4870 : Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) { process.stderr.write('--port 要是 0 到 65535 的整數\n'); process.exitCode = 1; return; }
      const canDecide = !!(process.stdin.isTTY && process.stdout.isTTY);
      const v = await startView(store, { port, canDecide });
      process.stdout.write(`已開啟：${v.url}\n${canDecide ? '' : '不是從互動式終端機開的，所以不能定案或退回（可以看、可以改）。\n'}按 Ctrl+C 結束。\n`);
      if (!values['no-open']) openBrowser(v.url);
      await new Promise((r) => { process.once('SIGINT', r); process.once('SIGTERM', r); });
      await v.close();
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
