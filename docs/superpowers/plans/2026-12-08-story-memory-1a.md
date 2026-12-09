# 長篇小說記憶 1a（版本檢查、時間點、敘事單位、引用、事件表、出處與定案、批次匯入）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 一個任務派一個新的實作代理，做完交給一個審查者；審查者只拿到這份計畫、設計文件與該任務的 diff。

**Goal:** 讓記憶核心能匯入一部線性作品的時間點、章節、設定並用現有查詢查，同時四個社交記憶的查詢結果逐筆不變。

**Architecture:** 主本仍是操作紀錄，SQLite 是重播出來的快取。新功能都做成新的操作類型加套用層的處理函式，放在 `core/` 的新模組，由 `core/apply.mjs` 匯入註冊；並行造成的違規在套用層擱置成 `conflicts` 紀錄。失效、取代、更正多寫一份到事件表，`facts.valid_to`／`superseded_by` 保留當主線快取，舊格式操作照舊程式的寫法更新它。

**Tech Stack:** Node ≥ 22.13（`node:sqlite`、`node:test`、`node:crypto`），零 npm 依賴。

**Spec:** `docs/superpowers/specs/2026-12-08-story-memory-design.md`（下稱「設計」；1a 範圍：第四節、5.1、5.2、5.5、5.8、5.9、5.10、5.11、5.12、第七節、第八節 1a 段、第九節、第十三節最後一項）。

**行號基準：** 本計畫的行號以提交 `dc27d8b` 為準。前面的任務會讓行號移動，後面的任務以函式名為準。

## 切成兩段

- **1a-1（Task 1）**：只有操作格式版本檢查。合併進 `main`、`core/mcp.mjs` 的 `VERSION` 升到 `0.1.1`。**發布點一**：四個社交記憶的 AI 所在的每台裝置都更新到 `0.1.1` 之後，才能合併 1a-2 的任何提交。
- **1a-2（Task 2–15）**：在同一個分支做完，Task 15 通過後一次合併，`VERSION` 升到 `0.2.0`。**發布點二**。1a-2 中途不發布，因為 `SCHEMA_VERSION` 只在 Task 3 升一次。

## Global Constraints

下列引號內逐字抄自設計，不得改寫語意：

- 「公開 repo 的所有測試、夾具、示範資料、效能資料、失敗訊息與截圖，只能用一套獨立的虛構故事（甲、乙、丙那一套）。」新增的測試、夾具、錯誤訊息範例一律用甲、乙、丙、丁與 `t0`–`t10`。既有測試裡的示範角色不動。
- 「資料庫格式版本（`SCHEMA_VERSION`）在第 1a 步升到 4」。
- 「沒有 `v` 的是版本 1（現有十一種操作的現有語意）；這份設計新增的操作與新欄位是版本 2。」
- 「程式重播時遇到 `v` 高於自己支援的版本，或不認得的操作類型：停下來報錯，`Store` 開啟失敗，訊息提示升級程式。不可以略過，也不可以記成已處理。」
- 「第 1a 步先發布只含「版本檢查」的程式，所有裝置都升級之後，才發布會寫出版本 2 操作的程式。」
- 「社交空間沒有路線，主線快取就是全部的真相。現有查詢（`activeAt`、`remember` 裡找同類仍成立事實的 SQL）繼續讀這兩欄，結果逐筆不變。」
- 「`canon_rules` 關閉；不建立 `work` 單位；查詢結果逐筆不變。」（社交空間）
- 「第 1a 步建立，當時 `route` 只接受空值；第 2 步才啟用路線」。任何操作帶非空 `route`，`Store` 拒絕（訊息「路線在第 2 步才開放」），套用層丟錯。
- 「一般的寫入與匯入路徑寫不出 `decided`。」

本計畫另加：

- 社交空間（`kind = 'social'`）經 `Store` 寫出的操作維持版本 1、欄位與現在逐位元相同。設計說的「小說空間」在程式裡是 `kind = 'story'`；`canon_rules` 不另存欄位，由 `kind === 'story'` 決定。
- 操作一律依 `(hlc, dev, id)` 排序重播；處理函式不得讀系統時間、亂數、檔案系統。
- 程式註解、錯誤訊息、警告用正體中文、全形標點。git 一律 `execFileSync('git', [...])`。
- Windows、Mac、Linux 都要過 CI（`.github/workflows/core.yml`）。
- 測試指令：`npm run test:core`（即 `node --test "tests/core/*.test.mjs"`）；單檔：`node --test tests/core/<檔名>`。
- 每個任務最後一步都跑全套 `npm run test:core`，Task 2 之後全套裡包含相容快照測試。
- 「負控制驗證」步驟的做法：暫時把指名的防護那一行註解掉，跑指名的測試，確認失敗；還原後再跑一次確認通過。結果寫進提交訊息的最後一行（`負控制：<測試名> 在拿掉 <防護> 時失敗`）。

## Review Focus

設計隱含、任務測試最容易漏的五個情境。每條的測試已排進括號裡的任務。

1. **舊程式略過的新操作，升級後要補回（Task 3）**。輸入：一個 `user_version = 3` 的資料庫，`applied` 表裡已經有某筆 `insert_time_point` 操作的 `id`（模擬 `0.1.0` 的程式把它略過並記成已處理），操作檔裡有這筆操作。期望：用新程式開啟後，那個時間點在清單裡。
2. **時間點的錨點被另一台移除（Task 4）**。輸入：清單 `[a, x, b]`；裝置一移除沒被引用的 `x`；裝置二離線在 `x` 之後插入 `y`；移除排在插入之前。期望：不丟錯；`y` 不在清單；有一筆 `time_point_violation` 待決定衝突；對它選 `take_second` 後仍是 `pending`（錨點還是不存在）。
3. **`resolve_conflict` 之後晚到更早的操作，衝突對象換了（Task 7）**。輸入：`f0`；兩筆版本 2 的 `supersede`（`hlc` 20 在 `t2`、`hlc` 30 在 `t3`），後者被擱置；`resolve_conflict`（`hlc` 40）選 `keep_first`；之後才同步進來一筆 `hlc` 10、在 `t1` 的 `supersede`。期望：重建不丟錯；`hlc` 20 那筆變成新的 `pending` 衝突；`hlc` 30 那筆維持 `resolved`；`f0.valid_to = t1`。
4. **`held`、`rejected` 的事實不從任何路徑漏出（Task 7、Task 10）**。輸入：一條 `status = held` 的事實，另有一條成立的事實以它為客體；全文搜尋它的文字；用同主體同謂語再 `remember` 一次。期望：`recall`、`get_entity`、`timeline`、`neighbors`、`search`、`get_unit` 都不含它的 `id` 與文字；引用它的那條事實整條不呈現；`sameKindActive` 不含它。`rejected` 同樣一套。
5. **批次內同一欄位寫兩次（Task 11）**。輸入：一筆批次，子操作 0 是 `create_entity`（名稱「甲」），子操作 1 是 `update_entity`（名稱改「甲二」），兩者共用批次的 `hlc`。期望：最後名稱是「甲二」；`overwrites` 有一筆「甲 → 甲二」；換序、重開、重建三者相同。（現有 `writeField` 在 `hlc` 相同時比字串大小，不靠子操作序號就會答錯。）

---

### Task 1（1a-1）：操作格式版本檢查

**Files:**
- Modify: `core/apply.mjs`（`applyOp`，第 243–260 行；檔頭加匯出）
- Modify: `core/store.mjs`（`replayOp`，第 48–59 行）
- Modify: `core/mcp.mjs`（第 4 行 `VERSION`）、`README.md`（升級說明一段）
- Test: `tests/core/apply.test.mjs`、`tests/core/store.test.mjs`

**Interfaces:**
- Produces（`core/apply.mjs`）：
  - `export const OP_VERSION = 1`
  - `export class UnsupportedOpError extends Error`，`name = 'UnsupportedOpError'`，屬性 `opId: string`、`opType: string`、`opV: number`。訊息固定格式：`看不懂操作 <id>（<type>，格式版本 <v>）：<原因>。請升級 mycelium 再開啟`。原因兩種：`未知的操作類型：<type>`、`格式版本高於程式支援的 <OP_VERSION>`。
  - `applyOp(db, op)`：`op.v` 缺省視為 1；`v` 不是正整數丟一般 `Error`（資料有誤）；`v > OP_VERSION` 或類型不在處理表，丟 `UnsupportedOpError`，而且不寫 `applied`。
- Produces（`core/store.mjs`）：`replayOp` 遇到 `UnsupportedOpError` 原樣往外丟；其他錯誤維持現在的略過、警告、記 `applied`。`rebuildAll` 因此回滾，`openStore` 關閉資料庫後丟錯。

- [ ] **Step 1：寫失敗的測試**

`tests/core/store.test.mjs` 末尾加：

```js
import { UnsupportedOpError } from '../../core/apply.mjs';

for (const [label, patch] of [['格式版本過高', { v: 2, type: 'create_entity' }], ['類型未知', { type: 'insert_time_point' }]]) {
  test(`看不懂的操作（${label}）：開啟失敗、沒記成已處理、拿掉後可開`, () => {
    const cfg = mkdirs();
    const s = openStore(cfg);
    const { a } = seed(s);
    s.close();
    const alien = { id: '01ALIEN', dev: 'ZZZ', hlc: '9999999999990-0000-ZZZ', space: SP,
      data: { entityId: 'n1', type: 'person', name: '甲' }, ...patch };
    const file = path.join(cfg.opsDir, 'other-ZZZ.jsonl');
    fs.writeFileSync(file, JSON.stringify(alien) + '\n');
    assert.throws(() => openStore(cfg), (e) => e instanceof UnsupportedOpError && /請升級 mycelium/.test(e.message) && e.opId === '01ALIEN');
    const db = openDb(cfg.dbPath);
    assert.equal(db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get('01ALIEN'), undefined);
    assert.equal(db.prepare('SELECT name FROM entities WHERE id = ?').get(a).name, '林小雨');
    db.close();
    fs.rmSync(file);
    const s2 = openStore(cfg);
    assert.equal(s2.listSpaces().length, 1);
    s2.close();
  });
}

test('看不懂的操作排在已套用的操作之前（走重建路徑）：一樣丟錯，舊資料保留', () => {
  const cfg = mkdirs();
  const s = openStore(cfg);
  seed(s);
  s.close();
  const alien = { id: '00EARLY', dev: 'ZZZ', hlc: '0000000000001-0000-ZZZ', type: 'nope', space: SP, data: {} };
  fs.writeFileSync(path.join(cfg.opsDir, 'other-ZZZ.jsonl'), JSON.stringify(alien) + '\n');
  assert.throws(() => openStore(cfg), UnsupportedOpError);
  const db = openDb(cfg.dbPath);
  assert.equal(db.prepare('SELECT count(*) c FROM entities').get().c, 2);
  db.close();
});
```

`tests/core/apply.test.mjs` 第 128–131 行那個測試（「未知類型與失敗時整體回滾」）加三個斷言：

```js
const ce = () => op('create_entity', { entityId: 'z', type: 'person', name: '甲' });
assert.throws(() => applyOp(db, op('nope', {})), UnsupportedOpError);
assert.throws(() => applyOp(db, { ...ce(), v: 2 }), UnsupportedOpError);
assert.throws(() => applyOp(db, { ...ce(), v: 0 }), (e) => !(e instanceof UnsupportedOpError));
```

- [ ] **Step 2：跑、確認失敗**。`node --test tests/core/store.test.mjs`，預期新測試失敗於 `Missing expected exception`（現在的 `replayOp` 會略過）。
- [ ] **Step 3：實作**上面的 Interfaces。既有測試「主本裡套用不了的操作：重開時略過並 warn」（`store.test.mjs` 第 187–206 行）必須照樣通過，它是「資料有誤仍略過」的負控制。
- [ ] **Step 4：跑全套**，全部通過。
- [ ] **Step 5：負控制驗證**。拿掉 `replayOp` 裡重新丟出 `UnsupportedOpError` 的那一行，確認 Step 1 的三個測試失敗。
- [ ] **Step 6：** `VERSION` 改 `0.1.1`；README「記憶核心」一節加：升級順序（每台裝置先升到 `0.1.1`）、遇到「請升級 mycelium」訊息時的處理。
- [ ] **Step 7：Commit** `feat(core): 看不懂的操作停下報錯，不再記成已處理`，合併進 `main`。**發布點一。**

---

### Task 2：相容快照（在改資料表之前做）

**Files:**
- Create: `scripts/compat-snapshot.mjs`
- Create: `tests/core/fixtures/v3/make.mjs`、`tests/core/fixtures/v3/ops/dev-A.jsonl`、`tests/core/fixtures/v3/ops/dev-B.jsonl`、`tests/core/fixtures/v3/snapshot.json`
- Test: `tests/core/compat.test.mjs`

**Interfaces:**
- Produces（`scripts/compat-snapshot.mjs`）：
  - `export const V3_FACT_KEYS = ['id','space','subject_id','predicate','object_entity','object_text','object_fact','valid_from','valid_to','audience','source_episode','confidence','author','superseded_by','hlc']`
  - `export function snapshotStore(store): { queries: Array<{ q: string, result: unknown }> }`
  - `export function digest(snapshot): string`（`'sha256:' + 十六進位`，對 `JSON.stringify(snapshot)`）
  - 命令列：`node scripts/compat-snapshot.mjs --ops <目錄> [--full]`，標準輸出一行 JSON `{ spaces, queries, digest }`；加 `--full` 多一個 `results` 欄。不加 `--full` 的輸出不含任何資料內容。
- `snapshotStore` 的列舉規則（寫死，兩個版本的程式要列出同一組查詢）：依 `listSpaces()` 順序逐空間；可見範圍取兩組，`['public']` 與 `['public', ...該空間 facts／episodes／aliases 出現過的所有 audience 字串排序去重]`；時間取 `null` 加上章節軸的每個章節（日期軸取所有事實的 `valid_from`、`valid_to` 排序去重）；對每個實體（`ORDER BY id`）跑 `getEntity`、`neighbors(hops: 2)`、`recall({ names: [name] })`、`search(name)`，對每個空間跑 `timeline`。結果裡任何同時有 `subject_id` 與 `predicate` 鍵的物件，只保留 `V3_FACT_KEYS`。
- 夾具 `make.mjs` 用手寫的操作物件產生兩個裝置的操作檔（固定 `id` 與 `hlc`，不經 `Store`，重跑結果逐位元相同；操作 `id` 的格式是裝置字母加四位序號，其中 `A-0031` 必須是一筆有效果的 `invalidate`，負控制測試要用）。內容必須涵蓋：日期軸社交空間與章節軸故事空間各一；`remember` 帶 `supersedes`；兩台各自用 `supersedes` 取代同一條事實；同一條事實先後兩次 `invalidate`（後到的時間較早、較晚各一組）；先被取代、後被較早時間 `invalidate` 且不帶 `by`；`person:` 與 `group:` 可見範圍；待決定合併；`set_chapters` 兩次（第二次是加長，不移除任何章節）；謂語「知道」且客體是另一條事實；一筆 `log_episode`；一個帶 `isHandle` 的別名衝突。人物用甲、乙、丙、丁。

- [ ] **Step 1：** 寫 `make.mjs` 與 `compat-snapshot.mjs`，執行 `node tests/core/fixtures/v3/make.mjs && node scripts/compat-snapshot.mjs --ops tests/core/fixtures/v3/ops --full > tests/core/fixtures/v3/snapshot.json`。這一步必須在 `SCHEMA_VERSION` 還是 3 的程式上做。
- [ ] **Step 2：寫測試** `tests/core/compat.test.mjs`：

```js
test('格式 3 夾具：開啟、重開、整份重建，查詢結果都等於升級前快照', () => {
  const cfg = copyFixture();               // 把 fixtures/v3/ops 複製到暫存目錄，回傳 { dbPath, opsDir, autoCommit: false }
  const want = JSON.parse(fs.readFileSync(SNAP, 'utf8')).results;
  let s = openStore(cfg);
  assert.deepEqual(snapshotStore(s).queries, want);
  s.close(); s = openStore(cfg);
  assert.deepEqual(snapshotStore(s).queries, want);
  rebuild(s);
  assert.deepEqual(snapshotStore(s).queries, want);
  s.close();
});

test('負控制：少一筆 invalidate，快照就不同', () => {
  const cfg = copyFixture({ dropOpId: 'A-0031' });   // make.mjs 裡那筆 invalidate 的固定 id
  const s = openStore(cfg);
  assert.notDeepEqual(snapshotStore(s).queries, JSON.parse(fs.readFileSync(SNAP, 'utf8')).results);
  s.close();
});
```

- [ ] **Step 3：跑** `node --test tests/core/compat.test.mjs`，兩個都通過（這個任務建立的是基準，沒有先失敗的階段；第二個測試證明它夠敏感）。
- [ ] **Step 4：Commit** `test(core): 格式 3 相容快照與夾具`。記下這個提交的雜湊，Task 15 的私人預演要回到這個提交跑。

---

### Task 3：格式版本 4 骨架、待決定衝突、三向測試輔助

**Files:**
- Create: `core/registry.mjs`、`tests/core/helpers/threeway.mjs`
- Modify: `core/sqlite.mjs`（`SCHEMA` 第 20–57 行、`SCHEMA_VERSION` 第 60 行、`DERIVED` 第 61 行）
- Modify: `core/apply.mjs`（`OP_VERSION`、`HANDLERS` 第 229–241 行、`applyOp`）
- Modify: `core/store.mjs`（`TABLES` 第 12 行、`emit` 第 168–182 行、方法表、鎖包裝清單第 401–405 行）
- Modify: `core/mcp.mjs`（`TOOLS`，第 15–121 行）
- Test: `tests/core/conflicts.test.mjs`；改 `tests/core/basics.test.mjs` 第 22 行與 `tests/core/store.test.mjs` 第 369 行的 `3` 為 `4`

**Interfaces:**
- Produces（`core/sqlite.mjs`）：`SCHEMA_VERSION = 4`；新表
  `conflicts(id TEXT PRIMARY KEY, space TEXT, kind TEXT, held_op TEXT, held_json TEXT, against TEXT, detail TEXT, status TEXT CHECK(status IN ('pending','resolved')), resolution TEXT, hlc TEXT)`，索引 `conflicts(space, status)`。`DERIVED` 與 `TABLES` 都加 `'conflicts'`。之後每個任務新增的表也要同時加進這兩個清單。
- Produces（`core/registry.mjs`，不匯入 `apply.mjs`，避免循環）：
  - `export const nul = (v) => (v === undefined ? null : v)`
  - `export const V2_TYPES = new Set(['resolve_conflict'])`，後面的任務往裡加。
  - `export const V2_FIELDS = {}`，鍵是版本 1 的操作類型，值是「出現就算版本 2」的 `data` 欄位名陣列。
  - `export function opVersion(type, data): 1 | 2`
  - `export function holdOp(db, op, kind, against = null, detail = null): 'held'`：`INSERT OR IGNORE` 一筆 `pending`，`id = held_op = op.id`，`held_json = JSON.stringify(op)`。處理函式一律 `return holdOp(...)`。
  - `export const RESOLVERS = {}`：`kind → (db, conflictRow, choice, resolveOp) => boolean`，回傳是否已解決。
- Produces（`core/apply.mjs`）：`OP_VERSION = 2`；處理函式的簽名改為 `(db, op, opts = {})`，`opts.retry === true` 表示作者選了改採後到者，只因並行才有的檢查（同名、`from` 不符）要跳過。`HANDLERS` 改成 `export`。新處理函式 `resolve_conflict`，`data = { conflictId, choice }`，`choice` 是 `'keep_first' | 'take_second' | 'keep_both'`：
  - 找不到衝突或已 `resolved`：`console.warn` 後返回，不丟錯。
  - `keep_first`：標 `resolved`。
  - 其他：有 `RESOLVERS[kind]` 就交給它；沒有的話 `take_second` 的預設做法是用 `{ retry: true }` 重新呼叫被擱置操作的處理函式，回傳不是 `'held'` 才標 `resolved`，否則維持 `pending`。`keep_both` 沒有專屬處理就維持 `pending`。
- Produces（`core/store.mjs`）：`emit` 產生的操作在 `opVersion(type, data) === 2` 時帶 `v: 2`，否則不帶 `v`。新方法：
  - `listConflicts(space, { status, audiences }): Array<{ conflictId, kind, heldOp, against, detail, status, resolution, hlc, facts, hiddenFacts }>`（7b 第三輪 5：audiences 必填；衝突記結構化的相關事實 `conflicts.facts_json`，看不到的不列在 facts、說明裡換成「（看不到的事實）」，相關事實全看不到的衝突不列。第四輪 1：預設拒絕，相關事實沒有資料列時看被擱置的建立操作寫的 audience，判定不了（含從來不存在的 id）算看不到；連鎖擱置時上游那筆要建立的事實、決議時發現的依賴都寫進 facts_json。第四輪 2：audiences 沒涵蓋資料庫裡全部的 audience（不是作者本人）時，不回 detail 原文、against、衝突／操作／事件 id、hlc，只回 kind、status、resolution、facts（看得到的）、hiddenFacts 與固定樣板說明；至少一個相關事實看得到才列，沒有相關事實的衝突只對作者本人列。第五輪 1：作者本人的判定列舉 schema 裡每一張有 audience 欄位的表，加上被擱置操作 held_json 裡任何一層的 audience；靜態測試確保新增的 audience 欄位自動涵蓋。第五輪 2：`factDependents` 回 `{ kind: 'fact' | 'event', id }`，寫回相關事實時照種類轉換）
  - `resolveConflict(space, conflictId, choice): void`，找不到或不是 `pending` 丟錯。
- Produces（`core/mcp.mjs`）：工具 `list_conflicts`、`resolve_conflict`。
- Produces（`tests/core/helpers/threeway.mjs`）：
  - `export function mkOp(type, data, k, { dev = 'A', space = 's1', v } = {}): Op`，`id = 'op-' + dev + '-' + String(k).padStart(4, '0')`，`hlc = String(1000 + k).padStart(13, '0') + '-0000-' + dev`。
  - `export function baseOps(): Op[]`：`k = 1` 建立 `s1`（`kind: 'story'`、章節軸、`chapters: ['t0', …, 't10']`），`k = 2..5` 建立實體 `e1` 甲、`e2` 乙、`e3` 丙、`e4` 丁。
  - `export function dumpDb(db): Record<string, object[]>`：`TABLES` 裡除了 `applied`、`fts`、`fts_rows` 的每張表，`SELECT *` 依主鍵排序。
  - `export function threeWay(ops, { late = [] } = {}): { sorted, arrived, reopened, rebuilt }`：`sorted` 是記憶體資料庫 `rebuildAll(db, ops)` 的結果；`arrived` 是把不在 `late`（操作 `id` 陣列）裡的操作寫進暫存操作目錄的一個檔、`openStore`、關閉，再把 `late` 的操作寫進另一個檔、`openStore` 後的結果；`reopened` 是再關再開；`rebuilt` 是對同一個資料庫再 `rebuildAll`。
  - `export function assertThreeWay(ops, opts): Record<string, object[]>`：四份 `deepEqual`，回傳 `sorted`。

- [ ] **Step 1：寫失敗的測試** `tests/core/conflicts.test.mjs`：

```js
test('holdOp 留下 pending；keep_first 之後 resolved；找不到的衝突不丟錯', (t) => {
  const db = openDb(':memory:');
  for (const o of baseOps()) applyOp(db, o);
  const held = mkOp('update_entity', { entityId: 'e1', field: 'name', value: '甲二' }, 10);
  assert.equal(holdOp(db, held, 'demo_kind', 'op-A-0002'), 'held');
  assert.equal(db.prepare('SELECT status FROM conflicts WHERE id = ?').get(held.id).status, 'pending');
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'keep_first' }, 11, { v: 2 }));
  assert.equal(db.prepare('SELECT status, resolution FROM conflicts WHERE id = ?').get(held.id).resolution, 'keep_first');
  const warn = t.mock.method(console, 'warn', () => {});
  applyOp(db, mkOp('resolve_conflict', { conflictId: 'none', choice: 'keep_first' }, 12, { v: 2 }));
  assert.equal(warn.mock.callCount(), 1);
});

test('預設的 take_second：重新套用被擱置的操作，成功才 resolved', () => {
  const db = openDb(':memory:');
  for (const o of baseOps()) applyOp(db, o);
  const held = mkOp('update_entity', { entityId: 'e1', field: 'name', value: '甲二' }, 10);
  holdOp(db, held, 'demo_kind');
  applyOp(db, mkOp('resolve_conflict', { conflictId: held.id, choice: 'take_second' }, 11, { v: 2 }));
  assert.equal(db.prepare('SELECT name FROM entities WHERE id = ?').get('e1').name, '甲二');
  assert.equal(db.prepare('SELECT status FROM conflicts WHERE id = ?').get(held.id).status, 'resolved');
});

test('Review Focus 1：格式 3 的資料庫把新操作記成已處理，升級後補回', () => {
  // 先用 baseOps 加一筆 resolve_conflict 寫出操作檔並開啟一次；
  // 再把資料庫的 user_version 改成 3，確認 applied 裡仍有那筆 id；重開後 user_version 是 4，applied 筆數等於操作數。
});

test('社交空間的寫入不帶 v', () => {
  const cfg = mkdirs(); const s = openStore(cfg);
  s.createSpace({ id: 'soc', name: '社群', kind: 'social', timeAxis: 'date' });
  const a = s.upsertEntity('soc', { type: 'person', name: '甲' }).entityId;
  s.remember('soc', { subjectId: a, predicate: '住在', objectText: '城裡', validFrom: '2026-01-01', audience: 'public', author: 't' });
  assert.ok(s.oplog.readAll().every((o) => !('v' in o)));
  s.close();
});
```

（第三個測試在 Task 4 完成後，把 `resolve_conflict` 換成 `insert_time_point` 並斷言時間點在清單裡；這一步寫進 Task 4 的 Step 1。）

- [ ] **Step 2：跑、確認失敗**。`node --test tests/core/conflicts.test.mjs`，預期 `Cannot find module '../../core/registry.mjs'`。
- [ ] **Step 3：實作** Interfaces。`assertThreeWay(baseOps())` 加一個測試確認輔助本身可用。
- [ ] **Step 4：跑全套**，通過（含 Task 2 的相容測試）。
- [ ] **Step 5：負控制驗證**。把 `resolve_conflict` 裡「找不到就返回」改成丟錯，確認第一個測試失敗。
- [ ] **Step 6：Commit** `feat(core): 格式版本 4 骨架與待決定衝突`。

---

### Task 4：故事時間點（物件、增量插入、`set_chapters` 的限制）

**Files:**
- Create: `core/timepoints.mjs`
- Modify: `core/sqlite.mjs`（`SCHEMA`；`spaces` 加欄）、`core/apply.mjs`（`createSpace` 第 49–56 行、`setChapters` 第 58–62 行、`HANDLERS`）、`core/time.mjs`（全檔 24 行）、`core/store.mjs`（`checkTime` 第 97–107 行、`checkChapterList` 第 110–118 行、`checkChaptersKept` 第 121–134 行、`setChapters` 第 230–237 行、新方法）、`core/query.mjs`（`timeKnown` 第 28–42 行）、`core/mcp.mjs`
- Test: `tests/core/timepoints.test.mjs`、`tests/core/conflicts.test.mjs`（補完 Review Focus 1）

**Interfaces:**
- Consumes：`holdOp`、`V2_TYPES`、`nul`（`core/registry.mjs`）；`mkOp`、`baseOps`、`assertThreeWay`。
- 資料表（儲存形式依設計第十二節由實作者決定，這裡定案為節點樹）：
  `time_points(node TEXT PRIMARY KEY, space TEXT, id TEXT, label TEXT, label_hlc TEXT, after_node TEXT, after_id TEXT, c_hlc TEXT, c_dev TEXT, c_op TEXT, c_idx INTEGER, vacated INTEGER DEFAULT 0)`，索引 `time_points(space)`；`spaces` 加 `tp_incremental INTEGER DEFAULT 0`。
- **演算法（不由簽名決定，照這裡做）**：
  - 一個節點是清單裡的一個位置。`node = c_op + ':' + c_idx`。`(c_hlc, c_dev, c_op, c_idx)` 是建立它的操作的排序鍵加上清單內序號。
  - 清單順序：從 `after_node` 為空的節點開始前序走訪；同一個 `after_node` 底下的節點依 `(c_hlc, c_dev, c_op, c_idx)` 四欄逐欄比較、由大到小。`vacated = 1` 的節點照樣走訪（它底下的節點位置不變），但不輸出。
  - 整份清單（`create_space` 帶 `chapters`、未用過增量操作時的 `set_chapters`）：刪掉該空間所有節點，第 `i` 項建一個節點，`after_node` 是第 `i-1` 項的節點（第 0 項為空），`c_idx = i`。
  - 插入：在錨點目前所在的節點底下建新節點，`c_idx = 0`。
  - 移除：把節點標 `vacated = 1`、`id` 清空。
  - 移動：舊節點標 `vacated`，在新錨點底下建新節點（鍵取這筆移動操作），`label` 帶過去。
  - 每次變動後把算出的有序 `id` 陣列寫回 `spaces.chapters_json`。
- Produces（`core/timepoints.mjs`）：
  - `export function orderedIds(db, space): string[]`
  - `export function refreshChapters(db, space): void`
  - `export const REF_COUNTERS = []`：元素是 `(db, space, pointId) => number`；本任務放進 `facts.valid_from`／`valid_to` 與 `episodes.at` 兩個。
  - `export function pointRefs(db, space, pointId): number`
  - `export const ORDER_CHECKS = []`：元素是 `(db, space, rank: Map<string, number>) => string | null`，回傳違規說明或 `null`；本任務放進「事實的 `valid_from` 不得晚於 `valid_to`」。
  - `export function seedList(db, op, items: Array<string | { id, label }>): void`
  - `export const timePointHandlers = { insert_time_point, update_time_point, move_time_point, remove_time_point, set_chapters }`
- 操作內容（都是版本 2，`set_chapters` 除外）：`insert_time_point { id, label, after }`（`after` 是錨點 `id` 或 `null`）；`update_time_point { id, label }`；`move_time_point { id, after, from }`（`from` 是寫入當下它的錨點 `id`）；`remove_time_point { id }`。
- 套用層規則與衝突種類：

| 情況 | 結果 |
|---|---|
| 插入的 `id` 已存在，`label` 與 `after_id` 都相同 | 不動 |
| 插入的 `id` 已存在，其餘不同 | `holdOp(…, 'time_point_clash')`；`retry` 時改成更新 `label` 並移到新錨點 |
| 插入或移動的錨點不存在 | `holdOp(…, 'time_point_violation')` |
| 移動時 `from` 不等於目前的 `after_id` | `holdOp(…, 'time_point_moved')`；`retry` 時跳過這項檢查 |
| 移動後任何一個 `ORDER_CHECKS` 回報違規 | `holdOp(…, 'time_point_violation')` |
| 移除時 `pointRefs > 0` | `holdOp(…, 'time_point_violation')` |
| `update_time_point` | `label` 以 `label_hlc` 較晚者勝，平手比字串 |
| `set_chapters`，`tp_incremental = 0`，新清單少了 `pointRefs > 0` 的點 | `holdOp(…, 'time_list_overwrite')` |
| `set_chapters`，`tp_incremental = 0`，其餘 | 整份覆寫 |
| `set_chapters`，`tp_incremental = 1`，新清單包含現有全部的點且相對順序不變 | 多出來的每個點插在清單裡它前一項之後 |
| `set_chapters`，`tp_incremental = 1`，其餘 | `holdOp(…, 'time_list_overwrite')` |
| 四種增量操作套用成功 | `tp_incremental = 1` |

- Produces（`core/time.mjs`）：`export function rankOf(space): Map<string, number>`（結果快取在傳入的 `space` 物件上）；`cmpTime`、`activeAt` 簽名不變，內部改用 `rankOf`。
- Produces（`core/store.mjs`）：
  - `setChapters(space, chapters: Array<string | { id: string, label?: string }>)`
  - `insertTimePoint(space, { id, label, after, before }): void`（`after`、`before` 擇一；`before` 在寫入時換算成清單裡它前一個點的 `id`，是第一個點就換成 `null`）
  - `updateTimePoint(space, id, { label }): void`
  - `moveTimePoint(space, id, { after, before }): void`
  - `removeTimePoint(space, id): void`
  - `listTimePoints(space): Array<{ id: string, label: string }>`
  - 寫入前檢查：上表每一種會擱置的情況都直接丟錯（例：`這個時間點已被引用，不能移除：<id>`）。
- Produces（`core/mcp.mjs`）：`insert_time_point`、`update_time_point`、`move_time_point`、`remove_time_point`、`list_time_points`。

- [ ] **Step 1：寫失敗的測試** `tests/core/timepoints.test.mjs`（`ab()` 回傳 `baseOps()` 的變體，章節清單是 `['a', 'b']`）：

```js
const ins = (id, after, k, dev = 'A') => mkOp('insert_time_point', { id, label: id, after }, k, { dev, v: 2 });
const list = (dump) => JSON.parse(dump.spaces[0].chapters_json);

test('同一台先後在 a 之後插入 x、y：得到 [a, y, x, b]', () => {
  assert.deepEqual(list(assertThreeWay([...ab(), ins('x', 'a', 10), ins('y', 'a', 11)])), ['a', 'y', 'x', 'b']);
});

test('兩台各自在 a 之後插入：換序、重開、重建都相同', () => {
  const ops = [...ab(), ins('x', 'a', 10, 'A'), ins('y', 'a', 10, 'B')];
  assert.deepEqual(list(assertThreeWay(ops, { late: [ops.at(-2).id] })), ['a', 'y', 'x', 'b']); // 同 hlc 數字，B 的裝置字串較大，排較晚，緊貼錨點
});

test('用過增量操作後的 set_chapters：超集合且保序才生效', () => {
  const base = [...ab(), ins('x', 'a', 10)];
  const sc = (chapters, k) => mkOp('set_chapters', { chapters }, k);
  assert.deepEqual(list(assertThreeWay([...base, sc(['a', 'x', 'b', 'c'], 20)])), ['a', 'x', 'b', 'c']);
  for (const bad of [['a', 'b'], ['x', 'a', 'b']]) {
    const d = assertThreeWay([...base, sc(bad, 20)]);
    assert.deepEqual(list(d), ['a', 'x', 'b']);
    assert.equal(d.conflicts[0].kind, 'time_list_overwrite');
  }
});

test('另一台的舊清單不會刪掉已被引用的點', () => {
  const ops = [...ab(), mkOp('set_chapters', { chapters: ['a', 'b', 'c'] }, 10),
    mkOp('remember', { factId: 'f1', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 'c', audience: 'public' }, 11),
    mkOp('set_chapters', { chapters: ['a', 'b'] }, 12, { dev: 'B' })];
  const d = assertThreeWay(ops, { late: [ops.at(-1).id] });
  assert.deepEqual(list(d), ['a', 'b', 'c']);
  assert.equal(d.conflicts.length, 1);
});

test('Review Focus 2：錨點被移除後才到的插入', () => {
  const ops = [...ab(), ins('x', 'a', 10), mkOp('remove_time_point', { id: 'x' }, 20, { v: 2 }), ins('y', 'x', 21, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-1).id] });
  assert.deepEqual(list(d), ['a', 'b']);
  assert.equal(d.conflicts[0].kind, 'time_point_violation');
  const d2 = assertThreeWay([...ops, mkOp('resolve_conflict', { conflictId: ops.at(-1).id, choice: 'take_second' }, 30, { v: 2 })]);
  assert.equal(d2.conflicts[0].status, 'pending');
});

test('兩台各自移動同一點：後到者擱置', () => { /* move x：from 'a'，一台移到 b 之後、一台移到最前；斷言一筆 time_point_moved、清單依先到者 */ });
test('移動會讓事實的生效點晚於失效點：擱置', () => { /* 事實 valid_from b、valid_to c；把 c 移到 a 之後 */ });
test('字串清單與物件清單混用；label 較晚者勝', () => { /* setChapters(['a', { id: 'b', label: '乙日' }])；兩台各改 label */ });
test('Store：before 換算、已被引用不能移除、未知錨點，都在寫入前丟錯且操作檔沒有新行', () => { /* 用 openStore */ });
```

另把 Task 3 的「Review Focus 1」測試補完：操作改用 `ins('x', 'a', 10)`，斷言重開後 `listTimePoints` 含 `x`。

- [ ] **Step 2：跑、確認失敗**。`node --test tests/core/timepoints.test.mjs`，預期 `未知的操作類型：insert_time_point`（`UnsupportedOpError`）。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過。相容快照測試通過代表舊的 `create_space`、`set_chapters` 重播結果沒變。
- [ ] **Step 5：負控制驗證**。拿掉 `set_chapters` 在套用層的 `pointRefs` 檢查，確認「另一台的舊清單不會刪掉已被引用的點」失敗。
- [ ] **Step 6：Commit** `feat(core): 故事時間點可增量插入，整份清單不再能覆寫掉被引用的點`。

---

### Task 5：敘事單位與作品

**Files:**
- Create: `core/units.mjs`、`core/ordkey.mjs`
- Modify: `core/sqlite.mjs`、`core/apply.mjs`（`HANDLERS`）、`core/store.mjs`（`TABLES`、方法、鎖包裝清單）、`core/mcp.mjs`
- Test: `tests/core/units.test.mjs`、`tests/core/ordkey.test.mjs`

**Interfaces:**
- Consumes：`holdOp`、`V2_TYPES`；`REF_COUNTERS`、`ORDER_CHECKS`（`core/timepoints.mjs`）。
- 資料表：`units(id TEXT PRIMARY KEY, space TEXT, parent TEXT, kind TEXT, title TEXT, ord TEXT, time_from TEXT, time_to TEXT, route TEXT, status TEXT, source TEXT, present_json TEXT, based_on TEXT, created_hlc TEXT)`；`unit_fields(unit_id TEXT, field TEXT, hlc TEXT, PRIMARY KEY(unit_id, field))`；索引 `units(space, parent, ord)`、`units(space, route)`。
- Produces（`core/ordkey.mjs`）：`export function keyBetween(a: string | null, b: string | null): string`。要求：回傳值只含 `0-9a-z`；`a < 回傳值 < b`（字串比較，`null` 表示無界）；對任意相鄰兩鍵可以無限次再取中間值。
- 操作（版本 2）：
  - `create_unit { unitId, parent, kind, title, ord, timeFrom, timeTo, route, status, source, present, basedOn }`
  - `update_unit { unitId, field, value }`，`field` 屬於 `title`、`kind`、`status`、`source`、`present`、`time_from`、`time_to`、`ord`；逐欄位以 `unit_fields.hlc` 較晚者勝，平手比 `JSON.stringify(value)`；被蓋掉的值寫進 `overwrites`（`entity_id` 欄放單位 `id`）。
  - `move_unit { unitId, parent, fromParent, ord }`
- 套用層規則：`parent` 為空時 `kind` 必須是 `work`，不為空時不能是 `work`，違反就丟錯；`basedOn` 只能出現在 `work` 上而且要指向另一個 `work`；`route` 非空丟錯；`move_unit` 的 `fromParent` 不等於目前的 `parent`，`holdOp(…, 'unit_moved')`（`retry` 時跳過）；移動後沿 `parent` 會走回自己，`holdOp(…, 'unit_cycle')`；`time_from` 晚於 `time_to` 丟錯。沒有刪除操作。
- Produces（`core/units.mjs`）：
  - `export const unitHandlers = { create_unit, update_unit, move_unit }`
  - `export function unitOrder(db, space): string[]`（書裡的先後：前序走訪，同層依 `ord`、再依 `id`）
  - `export function workOf(db, unitId): string | null`（沿 `parent` 走到最上層）
  - `export function workChain(db, workId): string[]`（`[workId, 它的 based_on, …]`，遇到重複就停）
  - 往 `REF_COUNTERS` 加「`units.time_from`／`time_to`」，往 `ORDER_CHECKS` 加「單位的 `time_from` 不得晚於 `time_to`」。
- Produces（`core/store.mjs`）：
  - `createUnit(space, { id, parent, kind, title, after, timeFrom, timeTo, status, source, present, basedOn }): string`（`after` 是同層的單位 `id` 或 `null`，換算成 `ord`；`id` 不給就用 `ulid()`）
  - `updateUnit(space, unitId, patch: { title?, kind?, status?, source?, present?, timeFrom?, timeTo? }): void`
  - `moveUnit(space, unitId, { parent, after }): void`
  - `listUnits(space, { parent } = {}): Unit[]`（依書裡的先後；`Unit` 的 `present` 是陣列）
  - 寫入前檢查：`present` 裡的實體都在同一個空間；時間點都在清單裡；成環；上面所有丟錯的規則。
- Produces（`core/mcp.mjs`）：`create_unit`、`update_unit`、`move_unit`、`list_units`。

- [ ] **Step 1：寫失敗的測試**

```js
// ordkey.test.mjs
test('keyBetween：落在兩鍵之間，連續取 200 次中間值仍嚴格遞增', () => {
  let lo = keyBetween(null, null); const hi = keyBetween(lo, null);
  assert.ok(lo < hi);
  for (let i = 0; i < 200; i++) { const m = keyBetween(lo, hi); assert.ok(lo < m && m < hi && /^[0-9a-z]+$/.test(m)); lo = m; }
});

// units.test.mjs
const cu = (unitId, parent, kind, ord, k, extra = {}) => mkOp('create_unit', { unitId, parent, kind, title: unitId, ord, ...extra }, k, { v: 2 });
test('倒敘：書裡的先後跟故事時間無關', () => {
  const ops = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('c2', 'w', '章', 'n', 11, { timeFrom: 't1', timeTo: 't1' }),
    cu('c1', 'w', '章', 'g', 12, { timeFrom: 't9', timeTo: 't9' })];
  assertThreeWay(ops);
  const db = openDb(':memory:'); rebuildAll(db, ops);
  assert.deepEqual(unitOrder(db, 's1'), ['w', 'c1', 'c2']);
});
test('兩台各自移動，合起來成環：後到者擱置，兩個單位都還在', () => {
  const ops = [...baseOps(), cu('w', null, 'work', 'a', 10), cu('x', 'w', '卷', 'g', 11), cu('y', 'w', '卷', 'n', 12),
    mkOp('move_unit', { unitId: 'x', parent: 'y', fromParent: 'w', ord: 'g' }, 20, { dev: 'A', v: 2 }),
    mkOp('move_unit', { unitId: 'y', parent: 'x', fromParent: 'w', ord: 'g' }, 21, { dev: 'B', v: 2 })];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.equal(d.conflicts[0].kind, 'unit_cycle');
  assert.equal(d.units.find((u) => u.id === 'y').parent, 'w');
});
test('title 較晚者勝並記 overwrites；present 整份較晚者勝', () => { /* 兩台各改，assertThreeWay */ });
test('最上層不是 work、非最上層是 work、route 非空、time_from 晚於 time_to：Store 丟錯；直接重播同樣的操作被略過並警告', () => {});
test('被單位引用的時間點不能移除', () => { /* removeTimePoint 丟錯；重播版本擱置成 time_point_violation */ });
test('workChain：W2 based_on W1 得 [W2, W1]', () => {});
```

- [ ] **Step 2：跑、確認失敗**。預期 `Cannot find module '../../core/ordkey.mjs'` 與 `未知的操作類型：create_unit`。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過。
- [ ] **Step 5：負控制驗證**。拿掉 `move_unit` 的成環檢查，確認成環測試失敗。
- [ ] **Step 6：Commit** `feat(core): 敘事單位與作品`。

---

### Task 6：引用種類

**Files:**
- Modify: `core/sqlite.mjs`（`facts` 加欄與索引）、`core/apply.mjs`（`remember` 第 151–167 行）、`core/store.mjs`（`remember` 第 321–347 行）、`core/query.mjs`（`renderObject` 第 48–62 行、`recallText` 第 265–297 行、`attachQueries` 第 343–351 行，新函式 `getUnit`）、`core/timepoints.mjs`（`REF_COUNTERS`）、`core/mcp.mjs`
- Test: `tests/core/refs.test.mjs`

**Interfaces:**
- Consumes：`listUnits`、`workOf`、`REF_COUNTERS`。
- 資料表：`facts` 加 `subject_kind TEXT DEFAULT 'entity'`、`object_kind TEXT`、`object_ref TEXT`；索引 `facts(object_kind, object_ref)`。
- `remember` 操作的新欄位（往 `V2_FIELDS.remember` 加 `'subjectKind'`、`'object'`）：`subjectKind: 'entity' | 'unit'`；`object: { kind: 'entity' | 'unit' | 'time_point' | 'fact', id: string } | { kind: 'text', text: string }`。
- 套用層：版本 1 的操作由 `objectEntity`、`objectFact`、`objectText` 推出 `object_kind`（依這個順序取第一個非空的；都空就留空）與 `object_ref`（`text` 不填）。版本 2 的操作同時回填舊欄：`entity` 填 `object_entity`、`fact` 填 `object_fact`、`text` 填 `object_text`；`unit`、`time_point` 只填 `object_ref`。帶 `object` 的操作，引用的對象不在同一個空間就丟錯。
- Produces（`core/store.mjs`）：`remember(space, { …現有欄位, subject?: { kind, id }, object?: … })`；`subject` 與 `subjectId` 擇一，`object` 與三個舊客體欄擇一，同時給丟錯。只給舊欄位時寫出的操作跟現在相同（版本 1）。
- Produces（`core/query.mjs`）：
  - `export const REF_KINDS = {}`：`kind → { exists(db, space, id): boolean, label(db, id): string | null, asSubject: boolean }`。本任務登記 `entity`、`unit`（兩者 `asSubject: true`）、`time_point`、`fact`。套用層與 `Store` 檢查引用是否存在、`renderObject` 取顯示名稱，都只查這張表，不寫死種類名稱；`facts.object_kind` 不加 CHECK 限制。設計 5.13 的 `asset` 在第 1d 步往這張表登記一筆即可，不必改資料表與 `remember`。
  - `renderObject` 依 `object_kind` 分流：`unit` 取標題、`time_point` 取 `label`；主體是單位時用標題。
  - `export function getUnit(store, space, unitId, { at, audiences, work } = {}): { unit: Unit, present: Array<{ id, name }>, facts: Fact[] } | null`，掛成 `store.getUnit`；`facts` 是主體或客體是這個單位、可見、在 `at` 成立的事實。
- 往 `REF_COUNTERS` 加「`facts` 裡 `object_kind = 'time_point'` 且 `object_ref` 是這個點」。
- Produces（`core/mcp.mjs`）：`remember` 的參數加 `subject`、`object`；新工具 `get_unit`。

- [ ] **Step 1：寫失敗的測試**

```js
test('主體是敘事單位、客體是事實（揭露）：能寫、getUnit 讀得到、文字用單位標題', () => {
  const { s, 甲, w, c1 } = story();   // openStore；空間 s1、時間點 t0–t10、作品 w、章 c1（標題「第一章」）、實體甲
  const f = s.remember('s1', { subjectId: 甲, predicate: '持有', objectText: '鑰匙', validFrom: 't2', audience: 'public', author: 't' }).factId;
  s.remember('s1', { subject: { kind: 'unit', id: c1 }, predicate: '揭露', object: { kind: 'fact', id: f }, audience: 'public', author: 't' });
  const u = s.getUnit('s1', c1, { audiences: ['public'] });
  assert.equal(u.facts.length, 1);
  assert.equal(u.facts[0].object_kind, 'fact');
});
test('客體是時間點：呈現用 label；被引用的時間點不能移除', () => {
  const { s, 甲 } = story();
  s.updateTimePoint('s1', 't3', { label: '成年禮' });
  s.remember('s1', { subjectId: 甲, predicate: '預計收於', object: { kind: 'time_point', id: 't3' }, audience: 'public', author: 't' });
  assert.ok(s.recall('s1', { names: ['甲'], audiences: ['public'] }).text.includes('成年禮'));
  assert.throws(() => s.removeTimePoint('s1', 't3'), /已被引用/);
});
test('引用不存在的單位、別的空間的實體：Store 丟錯且操作檔沒有新行', () => {});
test('重播一筆引用不存在對象的版本 2 remember：略過並警告，三向相同', () => {});
test('版本 1 的 remember 重播後 object_kind 由舊欄位推出', () => { /* objectEntity → 'entity'；objectFact → 'fact'；objectText → 'text' */ });
test('只用舊欄位寫入，操作不帶 v', () => {});
test('引用種類可擴充：測試裡臨時登記一種 demo 種類，remember 能寫入並用它的 label 呈現；拿掉登記後同樣的寫入丟「未知的引用種類」', () => {});
```

- [ ] **Step 2：跑、確認失敗**。`node --test tests/core/refs.test.mjs`，預期第一個測試失敗於 `s.getUnit is not a function`。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過。
- [ ] **Step 5：負控制驗證**。拿掉套用層「引用的對象不存在就丟錯」，確認「重播一筆引用不存在對象」的測試失敗。
- [ ] **Step 6：Commit** `feat(core): 事實可以正式引用敘事單位與時間點`。

---

### Task 7：事件表、主線快取、`supersede`

**7a 之後的更新（2026-12-09，取代本節下文裡過時的指示；跟下文衝突時以這裡為準）**

1. **版本 1 的 `remember`、`invalidate` 不再是 Task 6 時的樣子**，下文原本寫「UPDATE 一字不改」，改成「7a 之後現有的判斷、擱置與 UPDATE 都保留，不得移除或改寫」。這些判斷都排在 UPDATE 之前：
   - 取代與失效只改同一個空間的事實。目標或 `by` 在別的空間，或別的空間有同 id 的事實被擱置，整筆擱置成 `cross_space_ref`。
   - 目標、`by`、`sourceEpisode` 有一筆寫入被擱置，連鎖擱置成 `fact_ref_held`。
   - 同 id 的事實已經存在：內容相同視為重送、照舊跑取代；內容不同擱置成 `fact_clash`。
   - 時間點移除後同 id 重插過：沒帶世代資訊的 `validFrom`、`validTo`、`at` 擱置成 `time_point_reinserted`。

   事件只在現有流程照舊執行到 UPDATE 之後才寫。被擱置的操作不寫事件（衝突紀錄已經留下）。下文寫的行號（「第 169–176 行」等）也已過時，改照函式名稱找（`apply.mjs` 的 `remember`、`invalidate`、`otherSpaceFact`、`crossHold`、`v1ReinsertWhy`）。
2. **各類衝突的決議限制**。依 7a 第七輪逐種實跑（`tests/core/resolution-limits.test.mjs` 釘住，改了 retry 行為要一起改這張表）。沒有種類登記專屬的 `RESOLVERS`，`take_second` 一律帶 `retry` 重跑被擱置的操作，下表說明重跑時跳過哪些檢查。Task 7 新增的 `double_supersede` 等種類要在這張表登記，事件與快取的處理也要照這些限制：
   - **只能保留先到者**（`take_second` 不套用，衝突維持 `pending`）：
     - `unit_clash`、`merge_clash`、`alias_clash`、`fact_clash`、`episode_clash`：同 id 兩筆內容不同。
     - `cross_space_ref`：版本 1 跨空間的相容例外。
   - **改採後到者照套**（重跑時跳過造成擱置的那項比對）：
     - `time_point_clash`、`time_point_reinserted`。
     - 擺放比對不符的種類：`time_point_moved`（時間點的移動、移除比對 `fromNode`）、`fact_time_moved`、`episode_time_moved`（帶的節點跟現在的擺放不同）、`unit_moved`（`move_unit` 比對 `fromParent`、`fromPlaced`）。
     - `unit_time_missing`，**只限建立單位**（`create_unit`）：重跑時照樣建立，不在清單裡的那一端時間留空（`units.mjs` 的 `createUnit`）。改單位時間（`update_unit`）造成的 `unit_time_missing` 不在此列，見下面「其他種類」。
   - **連鎖擱置**（`time_point_ref_held`、`unit_ref_held`、`fact_ref_held`、`merge_ref_held`）：
     - 重跑時照查上游，所以上游還在待決時 `take_second` 不套用。上游先改採後到者之後，這筆的 `take_second` 才會生效。
     - 上游被選了保留先到者是永久的，這筆就永遠無法採用。Store 入口遇到這種情況會給改用別的對象或新 id 的做法。
   - **其他種類**：重跑時條件照查，條件已經消失才會套用，否則維持待決。包括 `time_list_overwrite`；`unit_time_inverted`、`fact_time_inverted`；`fact_time_missing`、`episode_time_missing`、`update_unit` 造成的 `unit_time_missing`；時間點或錨點不存在、或已被引用不能移除的 `time_point_violation`。
   - **`double_supersede`（7b，專屬的 `RESOLVERS`，不走 retry）**：擋住它的是另一筆 `active` 的取代時，`take_second` 撤下先到者（先到者的新事實沒被引用、撤下後重查仍通過才生效，否則維持待決並在 `detail` 說明）；`keep_both` 讓後到者改成取代先到者的新事實（`at` 要嚴格晚於它的開始、它在那時沒被擋住）。擋住它的是失效或事實自帶的結束時，`take_second`、`keep_both` 都維持待決，只能 `keep_first`。第二輪 I4 起，版本 2 `remember` 的 `supersedes` 遇到已有生效的取代也擱置成 `double_supersede`（`supersedes` 每一條一筆 held 事件，決議時整筆一起：被另一筆取代擋住的照上面處理，沒被擋住的照 `remember` 的 UPDATE 規則）；版本 1 維持 7a 的 `ignored`。
   - **`double_correct`、`canon_downgrade`（Task 8，專屬的 `RESOLVERS`，不走 retry；`keep_both` 都不適用、維持待決）**：兩者都在 SAVEPOINT 裡整筆重查（舊事實還生效、同一個 `work` 值沒有別的生效更正、新事實還在），不過就維持待決並更新說明。`double_correct` 的 `take_second` 先在決議當下重新認出先到的更正（不憑 `against`），它的新事實被引用（`factDependents`，除了先到那筆事件本身都算）就維持待決、依賴寫回相關事實；撤下先到者（事件 `ignored`、新事實 `held`、`held_by` 是這筆衝突、清掉它寫的 `corrected_by`）之後再查等級，後到者低於舊事實就維持待決。`canon_downgrade` 的 `take_second` 是作者明示接受較低等級的更正，不再比等級。
   - **`corrected_target`（Task 8 第二輪，專屬的 `RESOLVERS`；`keep_both` 不適用、維持待決）**：被擱置的是取代、失效、`remember.supersedes`（對象不分作品已被更正，或更正它的新事實已被取代）。（第二輪曾把範圍跟現有更正互相包含的 `correct` 也擱置成這種，第三輪拿掉。）`take_second` 在 SAVEPOINT 裡把整筆操作重新套一次，所有檢查照常重查；取代、失效對不分作品已被更正的事實放行（更正的新事實沿用這次的終止），「新事實已被取代」不放行。又被擱置或資料有誤就整個退回、維持待決，說明寫重查沒過的理由。
   - **`decide_on_corrected`、`decide_reject`（Task 10，專屬的 `RESOLVERS`；`keep_both` 不適用、維持待決）**：都在 SAVEPOINT 裡做，重套被擱置的那筆又被擱置或資料有誤就整個退回、維持待決並更新說明。`decide_on_corrected` 的 `take_second` 在決議當下重新認出對象生效的更正（不憑 `against`），逐筆撤下：更正的新事實被引用（`factDependents`）就維持待決、依賴寫回相關事實；否則事件 `ignored`、新事實 `held`（`held_by` 是這筆衝突）、清掉 `corrected_by`，再重套定案。`decide_reject` 的 `take_second` 先套一次重開的效果，再重套被擱置的定案或退回。
   - `keep_first` 對所有種類都是永久決議，重播時照樣生效。
3. **7b 開工前的待辦**（codex 第四、五次複審列的事件前置，7a 不實作，寫進 7b 計畫）：
   - [ ] 定義事件引用的身分：`fact`、`by`、時間點、空間各自怎麼帶世代資訊（建立身分、節點），沒帶時怎麼核對。
   - [ ] `supersede` 建立的新事實登記進 `HELD_TARGET`，讓它被擱置時，引用它的操作會連鎖擱置。
   - [ ] `refFact` 要攔下「已有資料列、但 `status = held`」的事實（Task 7 會把事實改成 `held`，不再只靠衝突表）。
   - [ ] `take_second` 撤下先到者時（例如 `double_supersede` 把先到的事件改 `ignored`、新事實改 `held`），重新檢查已經引用先到者的操作，並留下紀錄；不能讓依賴靜默失效。
   - [ ] 驗證事件表與主線快取：補三向一致、每種到達順序、決議後重播的測試，以及負控制。

**7b 設計補充（2026-12-09，7b 開工前寫；跟下文衝突時以這裡為準）**

原則：寧可誤報（多一筆待決衝突），不可漏報、不可靜默丟資料；版本 1 在沒有衝突紀錄時重播結果不變；7a 的判斷、擱置與 UPDATE 全部保留，事件只加在 UPDATE 之後。

1. **資料表**。`fact_events` 照下文的欄位，另加 `src`（`'v1'` 或 `'v2'`：寫這筆事件的操作是不是版本 2 以上）。`facts` 加 `status`（預設 `'active'`）、`route`、`own_valid_to`、`held_by`（事實變成 `held` 時，讓它不生效的那筆衝突 id；`refFact` 的擱置說明與 `against` 用它）。
2. **事件引用的身分與世代核對**。事件不自己帶身分，身分由寫事件的操作帶、套用時核對；核對不過，操作整筆擱置，不寫事件。

   | 引用 | `supersede`（版本 2，新操作） | `invalidate` 版本 2（7a 已有） | 版本 1（`remember.supersedes`、`invalidate`） |
   |---|---|---|---|
   | 對象事實 `fact_id` | `oldFactId`＋`oldFactGen`（寫入當下它的 `created_op`），`refFact` 核對。沒帶、對不上、它的寫入被擱置、資料列在但 `status = held`：`fact_ref_held`。從來不存在、在別的空間：丟錯（略過並警告） | `factId`＋`factGen`，同左 | 不帶身分。7a 的規則照舊：那個 id 有寫入沒生效（衝突表，7b 起也含 `status = held` 的資料列）就 `fact_ref_held`；在別的空間或別的空間有同 id 被擱置就 `cross_space_ref`；從來不存在照舊（`remember` 的事件記 `ignored`，`invalidate` 也記一筆 `ignored`） |
   | `by_fact` | 這筆操作自己建立的新事實（身分就是這筆操作 id） | `by`＋`byGen`，`refFact` 核對 | `remember`：這筆自己的 `factId`；`invalidate` 的 `by`：7a 規則照舊，不帶身分 |
   | 時間點 `at` | `at`＋`atGen`（章節軸寫入當下所在的節點），`pointWhy`：不在清單 `fact_time_missing`；被移動、移除後重插、沒帶節點 `fact_time_moved`（改採後到者放行）。新事實的 `validTo`＋`validToGen` 同一套。日期軸沒有時間點，只比字串 | `at`＋`atGen`，同左 | 不帶節點。7a 的 `v1ReinsertWhy` 照舊（移除後重插過擱置成 `time_point_reinserted`） |
   | 空間 | 事件的 `space` 等於操作的空間；`refFact` 確認對象在同一個空間 | 同左 | 7a 的空間條件照舊 |
   | 先後 | `at` 跟舊事實的 `valid_from` 是同一個 id：丟錯（Store 會先擋，提示改用 `correct`）；`at` 排在 `valid_from` 之前（另一台並行移動時間點造成）：擱置成 `fact_time_inverted`，不丟錯（丟錯等於靜默略過）。新事實的 `validTo` 早於 `at` 也是 `fact_time_inverted` | 7a 照舊 | 不檢查（歷史語意） |

   `route` 非空：丟錯（第 2 步才開放，Store 先擋）。新事實帶 `validFrom` 或 `supersedes`：丟錯（新事實的開始就是 `at`）。新事實的客體用了不認得的引用種類：跟 `remember` 一樣擱置成 `fact_kind_unknown`（`unknownRefKind` 也看 `supersede.fact`）。新事實的 id 已經存在：`fact_clash`。
3. **`supersede` 的套用順序**：格式丟錯 → 舊事實與新事實的引用核對（擱置）→ `fact_clash` → 其他擱置 → 建立新事實 → 判斷能不能取代（下文第 3 步，另外：舊事實的終止時間比不出先後時也算擋住）→ 擋住就新事實與事件 `held`、`held_by` 填這筆衝突，擱置成 `double_supersede`（`against` 是擋住它的事件 id；擋住它的是 `own_valid_to` 時是舊事實 id）；否則事件 `active`、`refreshCache`。被擱置在「建立新事實」之前的，不寫事實也不寫事件（跟 `remember` 相同）。
4. **`HELD_TARGET.supersede = ['fact', fact.factId]`**：`supersede` 被擱置（任何種類），衝突表就記下它要建立的事實 id，之後只憑 id 引用它的版本 1 操作連鎖擱置；帶身分的版本 2 操作由 `refFact` 擋（見第 5 點）。
5. **`refFact` 擋 `status = held`**：資料列在、身分也對，但 `status` 不是 `active`，回 `fact_ref_held`，`against` 是 `held_by`（沒有就用 `created_op`）。`heldFactWrite`（版本 1 只憑 id）同樣查資料列的 `status`。Store 寫入前也查，訊息說那條事實被擱置。查詢一律只回 `status = 'active'` 的事實：`visibleFacts`、`search` 的事實分支、`renderObject`（客體是不生效的事實就整條不呈現）、`cleanFact`（`superseded_by` 指向不生效的事實清成 null）、`getUnit`、`Store.remember` 的 `sameKindActive`。`listEvents`（MCP `list_events`）同一套規則（第二輪 I3）：`audiences` 必填；對象事實不存在、不生效或看不到就回空陣列；事件的 `by_fact` 看不到、不生效或不存在時，`byFact` 清成 null 並標 `hidden: true`。事件沒有自己的可見範圍標籤，跟著對象事實。
6. **`RESOLVERS.double_supersede`**：
   - `take_second`：只在 `against` 是一筆 `active`、`kind = supersede` 的事件時才可能生效（擋住它的是失效或舊事實自帶的結束時，維持待決，只能 `keep_first`）。依序檢查：
     1. **依賴**：先到事件的新事實 Fa 若已被引用（`status` 為 `active` 或 `held` 的事實以它為客體；`active` 或 `held` 的事件以它為對象或 `by_fact`，先到事件本身除外），不撤下，維持待決，衝突的 `detail` 改寫成「先到的新事實 Fa 已被 X、Y 引用，改採後到者會讓這些引用失去依據；這次選擇不生效。可以改選 keep_both，或保留先到者」。這就是撤下前的重查與紀錄：依賴不會被靜默改成指向不生效的事實。之後才寫進來、引用 Fa 的操作，Fa 已經是 `held`，由第 5 點擱置成 `fact_ref_held`。
     2. 撤下先到者（事件改 `ignored`、Fa 改 `held`、`held_by` 填這筆衝突）之後，用同一套「能不能取代」重查後到者，並重查 `at` 還嚴格晚於舊事實的 `valid_from`、新事實的區間不倒置（時間點可能被並行移動過）。仍被擋就整個退回、維持待決並更新 `detail`。
     3. 通過就後到的事件與新事實改 `active`、`held_by` 清空，`refreshCache(舊事實)`，回 `true`。
   - `keep_both`：後到的事件改成取代 Fa（`fact_id = Fa`）。條件：`against` 是 `active` 的 `supersede` 事件、Fa 是 `active`、後到的 `at` 嚴格晚於 Fa 的 `valid_from`、Fa 在那個時間點沒被擋住（同第 3 步的判斷）。符合就事件與新事實改 `active`、兩條舊事實都 `refreshCache`；不符合回 `false`，維持待決。Fa 不被撤下，不必查依賴。
   - `keep_first`：照舊是永久決議；重播時 `applyDeclined` 照常試一次，仍被擋住就留原本的衝突（新事實維持 `held`）。
   - **第三輪 2、3、6**：決議整筆一起（被擱置操作的每一條事件）：每一條都重查時間先後與目標狀態（沒被擋住的那條也要；舊事實已結束的照 UPDATE 規則記 `ignored`），任一條不過整筆不套、維持待決並在 `detail` 列原因；`take_second` 的依賴檢查不排除這筆自己的事件；啟用前核對每一筆要生效的事件的對象都還生效；`keep_both` 時同一筆的好幾條改接到同一個先到新事實，只留一筆生效、其餘記 `ignored`，不被自己剛接上的那條擋住。`cacheProblems` 也檢查生效的事件不指向不生效的事實。
   這幾條登記進上面第 2 點的決議限制表，`tests/core/resolution-limits.test.mjs` 釘住。
7. **主線快取與三向一致**：
   - 版本 2 的 `supersede` 與決議處理函式改完事件就呼叫 `refreshCache`；`remember`（版本 1、2）與 `invalidate`（版本 1、2）照 7a 的 UPDATE，不呼叫 `refreshCache`。
   - 快取一致的定義（`tests/core/helpers/events-check.mjs` 的 `cacheProblems`）：每條事實的 `valid_to` 等於「`active`、`route` 為空的 `end`、`supersede` 事件的 `at`，加上 `own_valid_to`」裡最早的一個；`superseded_by` 等於那一個的 `by_fact`（`own_valid_to` 是 null）。沒有任何有時間的終止時，`superseded_by` 等於最後一筆沒有時間的生效取代的 `by_fact`（舊格式 `remember` 不給 `validFrom`，第二輪 I1）。每條事實最多一筆生效的取代事件，不論有沒有時間（全是版本 1 的事件除外：舊程式允許沒有時間的取代之後再被取代）。「已有生效的取代」的判斷（`supersedeBlocker`、`Store.supersede`）也不論有沒有時間。例外只有一種：事實有 `active` 的 `end` 事件時，`invalidate` 的 UPDATE 是 `COALESCE(by, superseded_by)`（舊程式的語意），`superseded_by` 可以是任一筆 `active` 事件的 `by_fact`。版本 1 的整份清單換序（舊程式寫的）可以讓快取跟事件的最早者不同，這種空間不檢查。
   - 時間點移動（`ORDER_CHECKS`）與版本 2 的整份清單（`newlyInverted` 另加的事件檢查）：會讓 `active` 的事件早於事實的 `valid_from`，或讓某條事實「最早的終止」換成另一筆，一律擱置或拒絕（設計 5.1：所有引用它的事實與事件的先後關係都不變才允許）。版本 1 的清單照舊。
   - `REF_COUNTERS` 加 `fact_events.at`，只算版本 2 的 `active`、`held` 事件：版本 1 的事件（含 `ignored`）不算，版本 1 的整份清單拿掉點的結果才跟以前一樣；版本 1 生效中的終止已經在 `facts.valid_to` 裡被算到。另外，涉及版本 2 事件的事實（有任何版本 2 事件以它為對象），`own_valid_to` 也算引用（第二輪 I2：快取被取代蓋過之後原本的結束點不在 `valid_to` 裡，不算就能被移除）；移除時間點與整份清單都經過這個計數。只有版本 1 事件的事實不算。`cacheProblems` 也檢查這種事實的 `own_valid_to` 在清單裡。第三輪 4：`facts` 加 `created_v`（建立它的操作版本），版本 2 以上建立的事實不論之後的事件版本，`own_valid_to` 一律算引用；純版本 1 建立、只有版本 1 事件的照舊。
   - 三向一致的驗收：`assertThreeWay` 的傾印含 `fact_events` 與 `facts` 的新欄位；每次套用後 `cacheProblems` 為空；各到達順序（`assertEveryArrival`）結果相同；決議後整份重播結果相同。
7a. **第二輪 I4（主控裁定）**：版本 2（及之後）`remember` 的 `supersedes`，要取代的事實已有生效的取代（不論有沒有時間）時，比照 `supersede` 整筆擱置成 `double_supersede`：新事實 `held`（`held_by` 是這筆），每一條取代都寫一筆 `held` 事件，`against` 是第一筆擋住它的取代事件；作者在待決清單決議（第 6 點，`take_second` 照樣先查依賴、撤下後重查；`remember` 的 `at` 可以跟舊事實的開始相同）。已經被失效結束、沒有取代的舊事實照 7a 記 `ignored`。版本 1 不變。第三輪 1：版本 1 的例外只限相關事件全是版本 1；版本 1 的 `remember` 要取代的事實已有版本 2（以上）寫的生效取代（不論有沒有時間）時，同樣擱置成 `double_supersede`（新事實與事件 `held`）。
8. **版本**：`supersede` 是新操作類型，寫 `v: 2`；舊程式（7a 的 `OP_VERSION = 3`、更早的 2）遇到不認得的類型會丟 `UnsupportedOpError` 停下（用 `old-core` 取 8065cb8 實測）。現有操作類型不加新欄位，所以不升 `OP_VERSION`。重播語意改了（事件、`refFact` 擋 `held`、先後檢查與引用計數多了事件），`REPLAY_REV` 改成 8。
9. **測試與負控制**：
   - 定向：下文 Step 1 的八個測試；每種身分欄位沒帶、對不上、被擱置；`refFact` 擋 `held`；連鎖擱置（版本 1 只憑 id、版本 2 帶身分）；`take_second` 的依賴檢查與重查；`keep_both`；Store 的五種拒絕；MCP 的 `supersede`、`list_events`。
   - 排列：兩筆 `supersede` 加一筆版本 1 取代、加一筆失效的每種到達順序；決議前後各一組。
   - 決議後重播：`take_second`、`keep_both`、`keep_first` 之後整份重建、晚到更早的取代（Review Focus 3）。
   - 性質測試：新檔 `tests/core/events.property.test.mjs`，三台裝置隨機寫版本 1／2 的取代、失效、`supersede`（含過期的身分）、移動時間點、決議；每筆的結局恰好一種，每套用一筆後 `cacheProblems` 為空、沒有 `active` 事實引用不生效的事實、每條事實最多一筆 `active` 的 `supersede` 事件；抽樣三向比對。五組種子。
   - 負控制（`negctl7b.py`，沿用 7a 的清單再加）：拿掉 `visibleFacts` 的 `status` 濾網；版本 1 路徑改呼叫 `refreshCache`；拿掉 `HELD_TARGET.supersede`；`refFact` 不擋 `held`；`take_second` 不查依賴；`take_second` 不重查；`refreshCache` 不看 `own_valid_to`；`REF_COUNTERS` 不算事件；`ORDER_CHECKS` 不看事件；拿掉 `oldFactGen`、`atGen` 的核對；`double_supersede` 改成不擱置。

**Files:**
- Create: `core/events.mjs`
- Modify: `core/sqlite.mjs`、`core/apply.mjs`（`remember`、`invalidate` 第 169–176 行、`HANDLERS`）、`core/store.mjs`（`TABLES`、`remember` 裡的 `sameKindActive` 查詢、新方法、鎖包裝清單）、`core/query.mjs`（`visibleFacts` 第 84–95 行、`renderObject`、`search` 第 203–245 行、`getUnit`）、`core/timepoints.mjs`、`core/mcp.mjs`
- Test: `tests/core/events.test.mjs`

**Interfaces:**
- Consumes：`holdOp`、`RESOLVERS`、`V2_TYPES`、`REF_COUNTERS`、`ORDER_CHECKS`、`cmpTime`。
- 資料表：`fact_events(id TEXT PRIMARY KEY, space TEXT, fact_id TEXT, kind TEXT CHECK(kind IN ('end','supersede','correct')), route TEXT, at TEXT, by_fact TEXT, work TEXT, status TEXT CHECK(status IN ('active','ignored','held')), op_id TEXT, hlc TEXT)`，索引 `fact_events(fact_id)`、`fact_events(space, route, at)`。`facts` 加 `status TEXT DEFAULT 'active'`、`route TEXT`、`own_valid_to TEXT`。
- **版本 1 的操作怎麼寫事件（照這裡做，相容快照靠它）**：
  - `remember`：`own_valid_to = data.validTo`。對 `supersedes` 的每個舊事實，保留 7a 之後現有的全部判斷、擱置與那句 UPDATE（見本節開頭「7a 之後的更新」第 1 點），只在那句 UPDATE 照舊執行之後再加一筆 `supersede` 事件（`id = op.id + ':s' + 序號`、`at = validFrom`、`by_fact = factId`）；那句 UPDATE 有改到列，事件是 `active`，否則 `ignored`。
  - `invalidate`：保留 7a 之後現有的全部判斷、擱置與 UPDATE（同上），只在照舊執行到 UPDATE 之後再加一筆 `end` 事件（`id = op.id`）；有改到列是 `active`，提早返回的是 `ignored`。
  - 版本 1 的操作不呼叫 `refreshCache`。
- **版本 2 的 `supersede` 操作**：`data = { oldFactId, at, route, fact }`，`fact` 的形狀等於 `remember` 的 `data`（含 `factId`），新事實的 `valid_from = at`。依序：
  1. 舊事實不存在、`route` 非空、舊事實有 `valid_from` 而 `at` 不嚴格晚於它：丟錯。
  2. 建立新事實。
  3. 舊事實不能再被取代（`status` 不是 `active`；或已有 `active`、`route` 為空的 `supersede` 事件，不論它的時間；或 `own_valid_to` 不晚於 `at`；或存在 `active`、`route` 為空、`at` 不晚於這次 `at` 的 `end` 事件）：新事實 `status = 'held'`，事件 `status = 'held'`，`return holdOp(db, op, 'double_supersede', 擋住它的事件 id)`。
  4. 否則事件 `active`，`refreshCache(db, oldFactId)`。
- `RESOLVERS.double_supersede`（`against` 指向先到的事件）：
  - `take_second`：先到的事件改 `ignored`、它的 `by_fact` 事實改 `held`；後到的事件與新事實改 `active`；`refreshCache`。回傳 `true`。
  - `keep_both`：後到的事件 `fact_id` 改成先到者的 `by_fact`，條件是後到的 `at` 嚴格晚於那條事實的 `valid_from`；符合就事件與新事實改 `active`、兩條舊事實都 `refreshCache`，回傳 `true`；不符合回傳 `false`。
- Produces（`core/events.mjs`）：
  - `export function addEvent(db, { id, space, factId, kind, route = null, at = null, byFact = null, work = null, status = 'active', op }): void`
  - `export function refreshCache(db, factId): void`：在 `status = 'active'`、`route` 為空、`kind` 是 `end` 或 `supersede` 的事件裡取 `at` 最早的一筆（平手取 `hlc` 較小、再取 `id` 較小）；`own_valid_to` 更早就用它。把 `facts.valid_to`、`superseded_by` 設成結果，沒有任何終止就都清空。
  - `export function endedAt(db, fact, at): string | null`（回傳擋住的事件 `id`，或字串 `'own'`，或 `null`）
  - `export const eventHandlers = { supersede }`
- 所有查詢共用的濾網加一條：`facts.status !== 'active'` 的事實不回傳、不被引用呈現、不進 `sameKindActive`。實作在 `visibleFacts`、`search` 的事實分支、`renderObject`、`Store.remember` 的 `sameKindActive` SQL、`getUnit`。
- 往 `REF_COUNTERS` 加「`fact_events.at`」；往 `ORDER_CHECKS` 加「`active` 的 `end`／`supersede` 事件的 `at` 不得早於該事實的 `valid_from`」。
- Produces（`core/store.mjs`）：
  - `supersede(space, oldFactId, { at, audience, predicate?, subjectId?, …remember 的其餘欄位 }): { factId: string }`；新事實沒給的主體、謂語沿用舊事實。寫入前檢查：`checkWidth`、`checkTime`、`at` 與舊事實生效點相同時丟 `同一時間點的改寫是更正，請用 correct`、舊事實已被取代時丟 `這條事實已經被 <取代它的事實 id> 取代，請改取代那一條`；舊事實在 `at` 已失效時丟 `這條事實在 <at> 已經不成立`。
  - `listEvents(space, factId): Array<{ eventId, kind, at, byFact, work, status, opId }>`
  - 既有的 `remember({ supersedes })` 與 `invalidate` 寫出的操作不變（版本 1）。
- Produces（`core/mcp.mjs`）：`supersede`、`list_events`。

- [ ] **Step 1：寫失敗的測試**

```js
const f0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'public' }, 10);
const sup = (factId, text, at, k, dev = 'A') => mkOp('supersede', { oldFactId: 'f0', at, route: null,
  fact: { factId, subjectId: 'e1', predicate: '住在', objectText: text, audience: 'public' } }, k, { dev, v: 2 });
const row = (d, id) => d.facts.find((f) => f.id === id);

test('兩台各自用版本 2 取代同一事實：先到者生效，後到者擱置，三向相同', () => {
  const ops = [...baseOps(), f0, sup('fa', '山上', 't2', 20, 'A'), sup('fb', '船上', 't1', 21, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-2).id] });
  assert.equal(row(d, 'f0').valid_to, 't2');
  assert.equal(row(d, 'f0').superseded_by, 'fa');
  assert.equal(row(d, 'fb').status, 'held');
  assert.deepEqual(d.conflicts.map((c) => [c.kind, c.status]), [['double_supersede', 'pending']]);
});

test('版本 1 的兩筆 supersedes 指向同一事實：先套用者取得效果，第二筆事件 ignored，沒有衝突', () => {
  const v1 = (factId, text, at, k, dev) => mkOp('remember', { factId, subjectId: 'e1', predicate: '住在', objectText: text, validFrom: at, audience: 'public', supersedes: ['f0'] }, k, { dev });
  const d = assertThreeWay([...baseOps(), f0, v1('fa', '山上', 't2', 20, 'A'), v1('fb', '船上', 't1', 21, 'B')]);
  assert.equal(row(d, 'f0').valid_to, 't2');
  assert.equal(row(d, 'fb').status, 'active');
  assert.deepEqual(d.fact_events.map((e) => e.status), ['active', 'ignored']);
  assert.equal(d.conflicts.length, 0);
});

test('多筆 end：取時間最早的；先被取代、後被較早時間失效且不帶 by：superseded_by 維持舊程式的結果', () => {
  const inv = (at, k) => mkOp('invalidate', { factId: 'f0', at }, k);
  const v1 = mkOp('remember', { factId: 'fa', subjectId: 'e1', predicate: '住在', objectText: '山上', validFrom: 't5', audience: 'public', supersedes: ['f0'] }, 20);
  const d = assertThreeWay([...baseOps(), f0, v1, inv('t3', 21), inv('t4', 22)]);
  assert.equal(row(d, 'f0').valid_to, 't3');
  assert.equal(row(d, 'f0').superseded_by, 'fa');
});

test('Review Focus 3：resolve 之後晚到更早的取代', () => {
  const ops = [...baseOps(), f0, sup('fa', '山上', 't2', 20), sup('fb', '船上', 't3', 30),
    mkOp('resolve_conflict', { conflictId: 'op-A-0030', choice: 'keep_first' }, 40, { v: 2 }), sup('fz', '橋下', 't1', 15, 'B')];
  const d = assertThreeWay(ops, { late: [ops.at(-1).id] });
  assert.equal(row(d, 'f0').valid_to, 't1');
  const by = Object.fromEntries(d.conflicts.map((c) => [c.id, c.status]));
  assert.deepEqual(by, { 'op-A-0020': 'pending', 'op-A-0030': 'resolved' });
});

test('take_second 與 keep_both', () => { /* 各一組，斷言 facts.status、valid_to、事件的 fact_id */ });

test('Review Focus 4：held 的事實不從任何查詢漏出', () => {
  // openStore；重現第一個測試的局面（用兩個 Store 目錄互拷操作檔，或直接寫操作檔），得到 held 的 fb「船上」
  // 另寫一條成立的事實以 fb 為客體
  // 斷言：recall、getEntity、timeline、neighbors、search('船上')、getUnit 的 JSON 都不含 'fb' 與「船上」；
  //       引用 fb 的那條事實不出現；remember 同主體同謂語回傳的 sameKindActive 不含 fb
});

test('Store.supersede：同一時間點丟「請用 correct」；已不成立丟錯；成功後舊事實在 at 之前仍查得到', () => {});
test('supersede 帶非空 route：Store 丟「路線在第 2 步才開放」', () => {});
```

- [ ] **Step 2：跑、確認失敗**。預期 `未知的操作類型：supersede`。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過。相容快照測試在這個任務最容易壞，壞了就對照 `core/apply.mjs` 原本那兩句 UPDATE 是否一字未改。
- [ ] **Step 5：負控制驗證**。（一）拿掉 `visibleFacts` 的 `status` 濾網，確認 Review Focus 4 失敗。（二）把版本 1 路徑改成呼叫 `refreshCache`，確認「superseded_by 維持舊程式的結果」或相容快照失敗。
- [ ] **Step 6：Commit** `feat(core): 失效與取代另記事件表，舊欄位當主線快取`。

---

### Task 8：等級、`correct`、作品範圍

**7b 之後的更新（2026-12-09，Task 8 開工前寫；跟下文衝突時以這裡為準）**

原則照 7a／7b：寧可誤報不可漏報、不可靜默丟資料或丟效果；版本 1 在沒有衝突紀錄時重播結果與 8065cb8 逐欄相同；7a、7b 的判斷、擱置與 UPDATE 全部保留。

1. **操作格式版本 4**。`canon`、`work`、`workGen`、`sourceRef` 是新欄位：7b 結束時的程式（a69eff0，`OP_VERSION = 3`）會把版本 2、3 的 `remember` 照套、把這些欄位當沒看見，等於靜默丟掉等級與作品範圍。所以：
   - `registry.mjs` 加 `V4_FIELDS`（`remember`：`canon`、`work`、`workGen`、`sourceRef`）與 `V4_WHEN`（`supersede`：新事實帶這幾個欄位；`correct`：一律）；`opVersion` 取各條件的最大值。
   - `OP_VERSION` 升為 4。舊程式（a69eff0、8065cb8）遇到版本 4 的操作或不認得的 `correct` 一律停下（`old-core` 實測），對照組：同一筆寫成版本 3 時 a69eff0 會照套並丟掉 `canon`。
   - 小說空間的 `remember` 一律帶 `canon`（缺省 `'proposed'`），所以一律寫版本 4；`supersede` 在小說空間也一律帶新事實的 `canon`（缺省 `'proposed'`，設計 5.5：小說空間的新事實預設 `proposed`）與 `work`（缺省沿用舊事實的作品），一律寫版本 4。社交空間的 `remember`、`supersede` 維持原本的版本，給 `canon`、`work`、`sourceRef` 丟錯。
2. **資料表**。`facts` 加 `canon`、`work`、`corrected_by`、`source_ref_json`（`sourceRef` 原樣存 JSON；Task 9 加驗證與 `doc_state`，不再加這一欄）。`REPLAY_REV` 升為 13。
3. **`work` 是引用**（指向作品單位），跟其他引用一樣帶建立身分 `workGen`，套用層用 `REF_KINDS.unit.check` 核對（對不上、被擱置：`fact_ref_held`）；指到的單位不是作品、或不存在：丟錯。`remember`、`supersede` 的新事實、`correct`（`data.work` 與 `fact.work`）共用 `factV2Check` 的這段。
4. **`correct` 操作**：`data = { oldFactId, oldFactGen, fact?, work?, workGen?, reason, canon? }`，版本 4。
   - 舊事實用 `refFact` 核對身分（沒帶、對不上、被擱置、`status = held`：`fact_ref_held`）。
   - 新事實沒給 `validFrom` 時沿用舊事實的 `valid_from`（套用層讀已核對身分的舊事實那一列；時間點核對用它現在的節點，等於不另外比對擺放）；`work` 依序取 `fact.work`、`data.work`、舊事實的 `work`（下文只寫沿用舊事實，但續作的更正要讓新事實屬於續作，否則查原作會同時看到新舊兩種說法）；`canon` 缺省在小說空間是 `'proposed'`。`route` 一律丟錯（第 2 步才開放）。新事實不能帶 `supersedes`。
   - **Store 另加**：舊事實已經結束（`valid_to` 非空，被取代或失效）而新事實沒給 `validTo` 時，Store 把舊事實的 `valid_to` 寫成新事實的 `validTo`（帶節點）。不然更正一條已被取代的事實，新事實會跟取代它的那條同時成立。套用層不推這個值（寫在操作裡、看得到）。
   - 套用順序：格式丟錯 → 不認得的引用種類（`fact_kind_unknown`）→ 引用核對（舊事實、作品、新事實的主客體與時間）→ `fact_clash` → 其他擱置 → 建立新事實 → 同一事實、同一個 `work` 值已有生效的更正：新事實與事件 `held`，擱置成 **`double_correct`**（`against` 是先到的更正事件）→ 空間是 `story` 而這次的等級低於舊事實目前的等級：新事實與事件 `held`，擱置成 `canon_downgrade`（`against` 是舊事實 id）→ 否則事件 `active`，`work` 為空時 `facts.corrected_by = 事件 id`。被擱置在建立新事實之前的，不寫事實也不寫事件。
   - 下文寫「同一 work 已有生效更正擱置成 `double_supersede`」，改成新種類 `double_correct`：`double_supersede` 的決議處理只認取代事件（`activeSupersedes`、`supersedeBlocker`），混進更正事件會讓那段的每一條重查都要分辨種類；分開登記比較不會漏。
   - `HELD_TARGET.correct = ['fact', fact.factId]`；`TIME_REF_OPS` 加 `correct`；`relatedFacts` 認得 `correct`（舊事實、新事實的客體、新事實）；`unknownRefKind` 也看 `correct.fact`。
5. **決議**（登記進 Task 7 的決議限制表、`tests/core/resolution-limits.test.mjs` 釘住）：
   - `canon_downgrade`：`take_second` 在 SAVEPOINT 裡整筆重查：舊事實還生效、同一個 `work` 值沒有別的生效更正、新事實還在；通過才把事件與新事實改 `active`、`work` 為空時填 `corrected_by`。不過就維持待決並更新 `detail`。`keep_both` 不適用（維持待決）。
   - `double_correct`：`take_second` 先查先到更正的新事實有沒有被引用（`factDependents`，不排除這筆自己的事件），有就維持待決並把依賴寫回相關事實；沒有才撤下先到者（事件 `ignored`、它的新事實 `held`、`held_by` 填這筆衝突），再整筆重查：舊事實還生效、等級不低於舊事實（低就維持待決，說明要先保留先到者再另寫一筆更正）；通過才啟用後到者並把 `corrected_by` 換成它。`keep_both` 不適用（同一範圍兩種更正沒有先後可言）。
   - `keep_first` 照舊是永久決議。
6. **查詢**：`recall`、`getEntity`、`search`、`timeline`、`neighbors`、`getUnit` 加 `work`；給了就要是這個空間的作品單位，否則丟錯。共用的濾網（`visibleFacts`、`search` 的事實分支、`renderObject`、`cleanFact`、`getUnit`、`Store.remember` 的 `sameKindActive`）加「作品範圍外不回傳」與「已被更正不回傳」。客體是被更正的事實時照下文標 `needs_review`；客體在作品範圍外，跟看不到一樣整條不呈現。待審閱的標記與 `affected` 都只追三層客體鏈。
   - `affectedFacts(space, { work, audiences })`：**`audiences` 必填**（新的列表入口預設拒絕），只回看得到的事實 id。
   - `Store.correct` 多一個 `audience`（這次根據的資訊範圍，預設 `'public'`）：比照 `supersede` 做 `checkWidth`；回傳的 `affected` 只列 `public` 與這個 `audience` 看得到的事實，另回 `hiddenAffected`（看不到的數量）。等級較低時錯誤物件的 `existing` 在舊事實看得到時是那一列，看不到時只有 `{ id }`。
7. **主線快取檢查**：`cacheProblems` 加兩條：`corrected_by` 等於那條事實唯一一筆 `work` 為空、生效的更正事件的 id（沒有就是空）；同一條事實、同一個 `work` 值最多一筆生效的更正。
8. **負控制**（`negctl8.py`，沿用 7b 的清單，目標被改到的在 `MOVED8` 明列）：拿掉 `V4_FIELDS`、`V4_WHEN`；`canon: decided` 不丟錯；`double_correct`、`canon_downgrade` 不擱置；決議不查依賴、不重查；`corrected_by` 不寫；查詢不濾更正、不濾作品範圍；`needs_review` 不標；`affectedFacts` 不要求 `audiences`；`HELD_TARGET.correct`；`cacheProblems` 的兩條新檢查。

**Task 8 第二輪（2026-12-09，獨立審查 myc-1a2-task8-review1.md 之後；跟上文衝突時以這裡為準）**

1. **C1 已被更正的事實**：
   - 更正的新事實由快取沿用舊事實的終止：新事實是生效更正事件的 `by_fact` 時，被更正那條存下的 `valid_to`、`superseded_by` 算新事實的一個終止，跟自己的事件、自帶的結束取最早的（平手時沿用的優先）。舊事實的快取一變（版本 1、2 的 UPDATE、`refreshCache`、決議）就往下重算；上面第 4 點「Store 複製舊事實的 `valid_to`」作廢。沿用的取代也擋住對新事實的取代；時間點換序時沿用的終止也不能換掉最早者。
   - Store：`supersede`、`invalidate`、`remember.supersedes` 指向不分作品已被更正的事實一律拒絕，指引改對新事實操作；更正它的新事實已被取代時，取代舊事實也拒絕。只在作品範圍內被更正的事實照常可以取代、失效（原作的時間線要能往下走，範圍內的新事實沿用終止）。
   - 套用層：同樣情況（版本 1、2、4）擱置成新種類 **`corrected_target`**，不寫事實與事件。決議：`take_second` 在 SAVEPOINT 裡整筆重套、所有檢查重查（只放行「不分作品已被更正」這一條），`keep_both` 不適用。登記在 Task 7 的決議限制表。
2. **I1、M4 可見範圍**：`correct` 的 `audience` 必填（Store、MCP）。新事實（`correct`、`supersede`、`remember.supersedes`）沿用舊事實的主詞、謂詞或受詞任一項時，可見範圍要跟舊事實相同（舊事實公開則不限）。上面第 6 點「`audience` 預設 `'public'`」作廢。只由 Store 檢查（套用層的操作裡欄位都是明寫的）。
3. **I2 看不到舊事實**：Store 不比等級、錯誤不帶 id 與等級，照寫操作（套用層擱置成 `canon_downgrade` 也留著），回傳形狀跟生效時一樣、另附固定提醒 `notice`。衝突清單給非作者本人時 `double_correct`、`canon_downgrade` 一律寫成 `correct_review`。
4. **I3 作品範圍**：新事實的作品要等於更正的範圍（不分作品時等於舊事實的作品），Store 拒絕、套用層當格式錯略過。同一條事實上範圍互相包含（一筆不分作品，或作品的 `based_on` 鏈含另一部）的兩筆更正不同時生效：Store 拒絕並指引更正那筆的新事實，套用層擱置成 `corrected_target`，三種更正決議都重查；`cacheProblems` 加檢查。`based_on` 建立後不能改，判斷結果固定。
5. **M1**：`correct` 回傳的 `affected` 只列在這次範圍查詢時會出現的事實。**M2**：`canon_downgrade` 目前只會由同步進來的操作或看不到舊事實的 Store 寫入產生；作者直接接受較低等級的更正要等 Task 10 的 `decide`，`double_correct` 的說明照此改寫。**M3 效能待辦**：`corrected()`、`needs_review` 每條客體事實多查一次事件表（有 `fact_events(fact_id)` 索引），`affectedOf` 每層查客體（加了 `facts(object_fact)` 索引，配合既有的 `facts(object_kind, object_ref)`）；資料量大時再考慮把「被更正的範圍」快取在事實上。
6. 重播語意改了，`REPLAY_REV` 升到 14。

**Task 8 第三輪（2026-12-09；跟上文衝突時以這裡為準）**

**待亞澤確認（主控 12-09 依推薦先做）**：第二輪第 4 點「範圍互相包含的兩筆更正不同時生效」會讓原作卡死（續作有了範圍內的更正之後，原作就不能再做不分作品或原作範圍的勘誤），改成「最具體範圍勝出」：

1. **查詢**：給了 `work = W` 時，一條更正的新事實，若被更正的那條事實在 W 的作品鏈上另有範圍較具體的生效更正（鏈上越靠近 W 越具體，不分作品最寬），這條新事實跟已被更正一樣不呈現（舊事實本身已被那筆較具體的更正濾掉）；引用它的事實標待審閱。沒給 `work` 照舊規則（只濾 `corrected_by`，作品範圍的更正不濾舊事實）。實作在 `query.mjs` 的 `corrected()`／`overridden()`，`recall`、`search`、`remember` 的 `sameKindActive`、`needs_review` 都走它。
2. **寫入**：拿掉第二輪第 4 點的範圍互相包含規則：Store 不再拒絕、套用層不再擱置成 `corrected_target`、三種更正決議不再重查。續作已有範圍內更正時，原作範圍或不分作品的勘誤可以寫入；反過來也可以。同一範圍仍是 `double_correct`（Store 拒絕、套用層擱置）。新事實的作品等於更正範圍的規則（第二輪 I3 的前半）不變。
3. **affected**：帶作品範圍的更正，會蓋過作品鏈上範圍較寬的生效更正的新事實，引用那些新事實（三層內）的事實也列進 `affected`。
4. **檢查**：`cacheProblems` 拿掉「範圍互相包含」那條；性質測試改用查詢層同一套濾網，檢查查 `w`、`w2` 時同一條被更正的事實（本身與它直接的更正新事實）最多呈現一條，並統計範圍互相包含、同時生效的組數。
5. 重播語意改了，`REPLAY_REV` 升到 15。
6. 已知限制：不帶 `work` 的查詢跨作品，原事實的作品不分作品（`work` 為空）時，不分作品的勘誤與續作的更正會同時列出（各帶自己的作品）；這是舊規則本來的行為。

**Task 8 第四輪（2026-12-09，獨立複審 myc-1a2-task8-review2.md 之後；跟上文衝突時以這裡為準）**

1. **K1 更正的更正**：第三輪第 1 點的「被蓋過」改成沿著更正鏈一路往上比：從新事實往上（它更正的事實、那條更正的事實……），任何一層走的那筆更正，在那一層有作品鏈上更具體的兄弟更正，整支都不呈現。續作範圍更正的 `affected` 也含較寬那支往下各層新事實的引用者。
2. **I-a 續作自己的時間線**：
   - 作品範圍的更正，新事實自己有生效的取代時不沿用舊事實的終止（`inheritedTerm`）；作品範圍的沿用不擋新事實的取代（`supersedeBlocker`、`endedAt`、`Store.supersede`）。不分作品的更正照第二輪 C1。
   - `heirSupersede` 只看不分作品的更正：續作在範圍內更正並自己搬家之後，原作仍能取代原事實；原作先取代之後，續作也能自己搬家。
   - 查詢（帶 `work`）：一條取代來的新事實，往上找到前一條事實 p，p 在這個範圍最具體的作品範圍更正的新事實自己有取代時，p 往下的取代在這個範圍整支不呈現（續作走自己的時間線）。查詢沿更正與取代兩種連結一路往上。
3. **I-b 變寬檢查**：只看真正沿用的欄位（`correct` 沒給的主詞、謂詞、受詞；`supersede` 沒給的主詞、謂詞），明寫的值即使跟舊事實相同也不算；`remember.supersedes` 不做這項檢查（恢復 7b）。
4. **M-c**：`recall` 文字對帶作品的事實在行尾標（作品名）。
5. **補（性質測試抓到）**：更正的範圍要是舊事實的作品或以它為本的作品（範圍的作品鏈含舊事實的作品）；Store 拒絕，套用層當格式錯略過。
6. 性質測試：產生「更正的更正」（多層、跨範圍），新增「用更正、取代連成一族，查 `w`、`w2` 每個時間點一族最多一條成立」。`REPLAY_REV` 升到 16。
7. **已知限制**：
   - **M-a 等級可由結果推出**：呼叫者看不到舊事實時，用一條完全不沿用的 public 新事實更正：舊事實等級較高時新事實查不到（擱置成 canon_downgrade，衝突清單出現 correct_review），較低時查得到。要推出必須寫入，而且會在作者的待決清單留下紀錄。之後若要堵，改成看不到舊事實時一律擱置等作者確認。
   - **M-b 中間版本不准發佈**：3cd2db8 跟之後的程式都是 OP_VERSION 4，3cd2db8 讀到新程式寫的操作紀錄不會停下，會照舊顯示兩種說法。（第五輪 M-2 改寫：見下面第五輪第 5 點。）
   - **M-d 看不到舊事實時的兩處小洩漏**：「已被更正」的固定訊息仍透露那條私下事實在這個範圍有沒有更正；`affected` 會列出引用那條私下事實的 public 事實 id。
   - **取代的新事實作品比舊事實寬（已處理，主控 12-09 裁定）**：比照第 5 點，舊事實有作品時，取代的新事實的作品要是它或以它為本的作品。`supersede` 明寫較寬的作品、小說空間的 `remember.supersedes` 新事實作品較寬（沒給作品就是不分作品，也算寬）Store 都拒絕；套用層對明寫較寬作品的 `supersede`、`remember.supersedes` 當格式錯略過並警告，沒寫作品的舊格式操作照舊。`REPLAY_REV` 升到 17。


**Task 8 第五輪（2026-12-09，獨立第三次複審 myc-1a2-task8-review3.md 之後；跟上文衝突時以這裡為準）**

1. **C-1 取代的作品要相等**：取代（`supersede`、`remember.supersedes`）的新事實作品要**等於**舊事實的作品（第四輪「不能比舊事實寬」改成相等，較窄也不行：舊事實的 `valid_to` 是全域的，較窄的取代會截斷其他作品的時間線，在續作有自己的時間線時連續作裡也看不到）。Store 拒絕並指引「先在續作範圍更正舊事實，再取代那條更正後的新事實」；套用層對明寫不同作品的取代當格式錯略過並警告，沒寫作品的舊格式操作照舊。`REPLAY_REV` 升到 18。
2. **性質測試**：作品加第三部（以續作為本）與旁支（以原作為本），取代兩成試寫別的作品；新增下限檢查「查某部作品某時間點原本有一條成立的一族，不會因為作品不在那部作品鏈上的寫入變成零條」（連族用寫入前後兩邊的連結）。套用層放行較窄作品時這條會紅。
3. **I-1**：`Store.correct` 寫入前用跟查詢同一套判斷（`query.mjs` 的 `correctionOverride`）：新事實在它自己的作品查詢裡會被較具體的更正蓋過（任何帶作品的查詢都看不到）就拒絕，指引改更正蓋過它的那條（看不到那條時不帶 id）。新事實不分作品時不判斷。套用層並行到達時照現有規則，只保證每個時間點一種說法，被蓋過的更正仍會寫入（只有不帶 `work` 的查詢看得到）。
4. **M-3**：小說空間的 `remember.supersedes` 沒給 `work` 時，要取代的事實都屬於同一部作品就沿用它（跟 `supersede` 一致）；作品不一致又沒給 `work` 拒絕。
5. **M-2 中間版本**：**0bedecf 以前的 Task 8 中間提交都不准發佈**（3cd2db8 起各輪都可能寫出之後被略過、或語意不同的操作）。這一輪之後改成以 Task 8 的最終提交為準。
6. **已知限制**：
   - **M-1**：續作有自己的時間線時，原事實往下的取代在續作範圍整支不呈現，不分謂詞（例如原作把「住在」取代成「成為 國王」，續作也看不到「成為國王」）。要細分得改成只藏謂詞相同的，待之後需要時處理。
   - 第四輪已知限制裡「取代的新事實作品比舊事實寬」由本輪第 1 點取代（較寬、較窄都拒絕）。
7. **第五輪補（複審四 R4-M1、R4-M2）**：
   - I-1 的指引找到蓋過它的那條之後，沿更正往下追到那部作品現行的新事實；途中每一條都要在這次的可見範圍裡才帶 id，途中是撤回就不帶。
   - 查詢的「續作有自己的時間線」改成沿更正鏈往下找（範圍在鏈上最具體的優先，再來是不分作品的），任何一層是作品範圍的更正、新事實自己有取代，原事實往下的取代在那部作品都不呈現（性質測試加入 remember.supersedes 後找到：不分作品的勘誤之下再做續作範圍的更正，原本只看第一層）。只改查詢，不影響快取，`REPLAY_REV` 不升。
   - 已知限制：不寫作品的舊格式取代（supersede、remember.supersedes）照舊不檢查作品，對有作品的事實仍可能讓新事實出現在較寬的作品；Store 現在一律寫作品，只有舊版程式寫的操作會走到。


**Files:**
- Create: `core/canon.mjs`
- Modify: `core/sqlite.mjs`、`core/apply.mjs`（`remember`、`HANDLERS`）、`core/events.mjs`、`core/store.mjs`、`core/query.mjs`（所有查詢加 `work` 參數與更正濾網）、`core/mcp.mjs`
- Test: `tests/core/correct.test.mjs`

**Interfaces:**
- Consumes：`addEvent`、`holdOp`、`RESOLVERS`、`workChain`、`workOf`。
- 資料表：`facts` 加 `canon TEXT`、`work TEXT`、`corrected_by TEXT`。
- Produces（`core/canon.mjs`）：
  - `export const CANON_RANK = { decided: 4, source: 3, derived: 2, proposed: 1 }`
  - `export function rankOf(canon: string | null): number`（空值回 0）
  - `export function canonRulesOn(spaceRow): boolean`（`spaceRow.kind === 'story'`）
- `remember` 的新欄位（加進 `V2_FIELDS.remember`）：`canon`（`'source' | 'derived' | 'proposed'`；出現 `'decided'` 或其他值，套用層丟錯）、`work`（必須是同空間 `kind = work` 的單位）。
- `correct` 操作（版本 2）：`data = { oldFactId, fact, work, reason, canon }`。`fact` 可省略（單純撤回），省略時用 `data.canon` 當這次更正的等級（缺省 `'proposed'`）；有 `fact` 時新事實沒給的 `validFrom`、`route`、`work` 沿用舊事實，等級取 `fact.canon`。事件 `id = op.id`、`kind = 'correct'`、`at` 為空、`work = data.work`。依序：
  1. 舊事實不存在：丟錯。有 `fact` 就建立新事實。
  2. 同一事實在同一個 `work` 值已有 `active` 的 `correct` 事件：新事實與事件 `held`，`return holdOp(…, 'double_supersede', 先到事件 id)`。
  3. 空間 `canonRulesOn` 而且這次更正的等級低於舊事實目前的等級：新事實與事件 `held`，`return holdOp(…, 'canon_downgrade', oldFactId)`。
  4. 否則事件 `active`；`work` 為空時 `facts.corrected_by = 事件 id`。
- `RESOLVERS.canon_downgrade`：`take_second` 把事件與新事實改 `active`、`work` 為空時填 `corrected_by`，回傳 `true`。`double_supersede` 的處理函式（Task 7）要能分辨 `correct` 事件：`take_second` 時先到的更正改 `ignored`、它的新事實改 `held`、`corrected_by` 換成後到的事件。
- 查詢（`recall`、`getEntity`、`search`、`timeline`、`neighbors`、`getUnit` 都加可選參數 `work`）：
  - 沒給 `work`：不做作品過濾；`corrected_by` 非空的事實不回傳。
  - 給了 `work = W`，`chain = workChain(W)`：事實的 `work` 非空而且不在 `chain` 裡就不回傳；`corrected_by` 非空，或有 `active`、`work` 在 `chain` 裡的 `correct` 事件，就不回傳。
  - 輸出的事實物件都帶 `work`、`canon`。
  - 客體是一條「已被更正」的事實時：這條事實照樣回傳，物件加 `needs_review: true`，文字在客體後面加 `（引用的設定已被更正，待審閱）`，客體內容用被更正前的舊句子。（這取代「被引用的事實不可見就整條不呈現」在這一種情況的行為；`held`、`rejected`、可見範圍不符仍然整條不呈現。）
- Produces（`core/store.mjs`）：
  - `remember`：空間是 `story` 時 `canon` 缺省補 `'proposed'`（所以故事空間的 `remember` 一律是版本 2）；社交空間給 `canon` 丟錯。給 `'decided'` 丟 `定案要用 decide`。
  - `correct(space, oldFactId, { fact?, work?, reason, canon? }): { factId: string | null, eventId: string, affected: string[] }`。`affected` 是客體鏈（最多三層）指到舊事實、`status = 'active'` 的事實 `id`。寫入前：等級較低就丟錯，錯誤物件帶 `existing`（舊事實那一列）。
  - `affectedFacts(space, { work } = {}): string[]`（目前所有 `needs_review` 的事實）
- Produces（`core/mcp.mjs`）：`correct`、`affected_facts`；`remember` 加 `canon`、`work`；讀取工具加 `work`。

- [ ] **Step 1：寫失敗的測試**

```js
test('續作範圍內的更正不影響原作的查詢（設計 5.5 的例子）', () => {
  const { s, 甲, 乙, W1 } = story();
  const W2 = s.createUnit('s1', { kind: 'work', title: '續作', basedOn: W1 });
  const f = s.remember('s1', { subjectId: 甲, predicate: '是', objectText: '乙的兄長', canon: 'source', work: W1, audience: 'public', author: 't', sourceRef: REF }).factId;
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '乙的表兄', canon: 'proposed' }, work: W2, reason: '續作改寫' }), (e) => e.existing?.id === f);
  s.correct('s1', f, { fact: { objectText: '乙的表兄', canon: 'source', sourceRef: REF }, work: W2, reason: '續作改寫' });
  const text = (work) => s.recall('s1', { names: ['甲'], audiences: ['public'], work }).text;
  assert.ok(text(W1).includes('兄長') && !text(W1).includes('表兄'));
  assert.ok(text(W2).includes('表兄') && !text(W2).includes('兄長'));
});

test('proposed 可以在之後的時間點取代 source；同一時間點的改寫要用 correct', () => {
  const { s, 甲 } = story();
  const f = s.remember('s1', { subjectId: 甲, predicate: '住在', objectText: '城裡', validFrom: 't2', canon: 'source', audience: 'public', author: 't', sourceRef: REF }).factId;
  s.supersede('s1', f, { at: 't6', objectText: '山上', audience: 'public', author: 't' });
  assert.ok(s.recall('s1', { names: ['甲'], at: 't4', audiences: ['public'] }).text.includes('城裡'));
  assert.ok(s.recall('s1', { names: ['甲'], at: 't7', audiences: ['public'] }).text.includes('山上'));
  assert.throws(() => s.correct('s1', f, { fact: { objectText: '海邊' }, reason: 'x' }), (e) => e.existing?.id === f);
});

test('correct 回傳受影響的事實；它們在輸出帶待審閱標記', () => {
  // X「甲 持有 鑰匙」；Y「乙 知道 X」（object: { kind: 'fact', id: X }）；Z 以 Y 為客體
  // correct(X → 令牌) 的 affected 等於 [Y, Z]（排序後）
  // getEntity(乙) 的 activeFacts 裡 Y 有 needs_review === true；recall 文字含「引用的設定已被更正，待審閱」
});

test('兩台各自更正同一事實：後到者擱置；重播一筆低等級更正：擱置成 canon_downgrade；三向相同', () => {});
test('社交空間：remember 給 canon 丟錯；correct 不做等級檢查；寫出的 remember 不帶 v', () => {});
test('remember 帶 canon: decided：Store 丟「定案要用 decide」；重播同樣的操作被略過', () => {});
```

（`REF` 是固定的合法 `sourceRef` 物件；`sourceRef` 的驗證在 Task 9 才加，這裡先讓 `remember` 接受並存下這個欄位。）

- [ ] **Step 2：跑、確認失敗**。預期 `s.correct is not a function`。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過。
- [ ] **Step 5：負控制驗證**。拿掉套用層第 3 步的等級比較，確認「重播一筆低等級更正」失敗。
- [ ] **Step 6：Commit** `feat(core): 出處等級、更正與作品範圍`。

---

### Task 9：出處位置、`check_sources`、待修復紀錄

**實作紀錄（2026-12-09；跟下文不同處以這裡為準）**

1. **版本**：`sourceRef` 在 Task 8 已是版本 4 的欄位；`docSync` 一併登記成版本 4（`V4_FIELDS.remember`、`supersede` 與 `correct` 的新事實），`mark_doc_synced` 也寫版本 4（1a-2 一次發布，跟 Task 8 同版）。下文寫的「版本 2」照此改。
2. **`docSync`**：`remember` 之外，`supersede`、`correct` 的新事實也能帶（「同樣適用」照兩項都適用解讀）；只用在小說空間，社交空間給了丟錯。
3. **`mark_doc_synced`**：`data = { factId, factGen, sourceRef? }`，多帶建立身分，套用層用 `refFact` 核對（對不上、被擱置就擱置），跟其他引用事實的操作一致。兩台並行依排序後寫者為準。
4. **`checkSourceRef`**：多擋不認得的欄位，`path` 要是 `/` 分隔的相對路徑、不能往上一層（`check_sources` 只讀 `root` 底下列出的檔）。
5. **`checkSources`**：多一個 `audiences`（給了只回看得到的事實；MCP 的 `list_repairs`、`check_sources` 必帶）；`missing` 的 `path` 是原本記的檔案；`root` 不存在丟錯。`listRepairs(space, { audiences })` 同樣可過濾。
6. **既有測試**：`source`、`derived` 等級的事實補上共用的合法出處 `tests/core/helpers/ref.mjs`。`REPLAY_REV` 升到 19。
7. **第二輪（審查 review1，取代第 5 點的「可選 audiences」）**：
   - C1：`listRepairs`、`findBySource`、`checkSources` 的資料都走 `query.mjs` 的 `docFacts`，沿用查詢的引用可見範圍——事實生效、看得到，客體鏈逐層看得到（引用看不到的事實就整筆不列）；輸出照 `cleanFact` 清掉看不到的 `source_episode`、`object_fact`／`object_ref`、`superseded_by`，`corrected_by` 指向看不到、不生效的新事實時清成 null（只撤回的更正跟著對象事實，同 `listEvents`）。不看作品範圍、不排除被更正的事實（文件還寫著舊句子，照樣要修）。
   - I1：三個介面一律必帶 `audiences`，`findBySource(space, path, quoteHash, { audiences })` 加這個參數。作者本機的全量檢查另開入口 `checkSourcesAsAuthor(store, space, { root })`（Store 的 `authorSourceFacts`，只看生效），命令列 `check-sources` 用它，不接 MCP；不用省略 `audiences` 代表全部。
   - I2：`audiences` 要是非空陣列、每個都是合法的可見範圍標籤，以集合完全相等比對；字串、空陣列、類陣列物件拒絕。MCP 照 `inputSchema` 驗頂層參數的 `string` 與字串陣列型別。
   - I3：`checkSources`、`checkSourcesAsAuthor` 讀資料走 Store 的受保護入口 `sourceFacts`、`authorSourceFacts`（庫比程式新、遇過看不懂的操作都丟錯），命令列與 MCP 共用。
   - M1：`makeSourceRef` 去掉路徑的 `.` 片段（`./a.md` 存成 `a.md`）；直接給的 `sourceRef` 含 `.` 片段拒絕（同一個檔只有一種寫法，不在比對時才正規化）。
8. **第三輪（複審 R2-I1）**：M1 讓重播多略過含 `.` 片段的 `sourceRef`，改了重播語意，`REPLAY_REV` 升到 20；舊版（19）建的庫開啟時清空衍生表、照新規則重播，升級重開＝全新重建＝再次重開（含下游引用，`tests/core/sources.upgrade.test.mjs`）。含 `./` 的舊操作被略過並警告，只可能是不准發佈的中間版本寫的。

**Files:**
- Create: `core/sources.mjs`
- Modify: `core/sqlite.mjs`、`core/apply.mjs`（`remember`、`HANDLERS`）、`core/store.mjs`、`bin/mycelium.mjs`（指令清單第 33 行、`parseArgs` 第 36–40 行、分支第 53–92 行、用法字串）、`core/mcp.mjs`
- Test: `tests/core/sources.test.mjs`、`tests/core/cli.test.mjs`

**Interfaces:**
- 資料表：`facts` 加 `source_ref_json TEXT`、`doc_state TEXT`。
- `SourceRef = { path: string, locator: string, quote_len: number, quote_hash: string, context_hash: string, commit?: string }`。
- **釘死的值**：正規化是 `text.normalize('NFKC').replace(/\s/gu, '')`；`quote_len` 是正規化後的碼位數；`quote_hash = 'sha256:' + sha256(正規化後的引用文字)` 的十六進位；前後文各取正規化後檔案內容裡引用文字前 16 個碼位與後 16 個碼位（靠近檔頭檔尾就有多少取多少）；`context_hash = 'sha256:' + sha256(前段) 的前 32 個十六進位字元 + sha256(後段) 的前 32 個`。（設計只說「前後各一小段正規化後的雜湊」；拆成兩半是為了能各自比對，找「文字已改寫」時不必枚舉中間長度。）
- `locator` 以 `L` 加行號開頭（例 `L42`）時可以驗位置，其他寫法當自由文字。
- Produces（`core/sources.mjs`）：
  - `export function normalizeQuote(text: string): string`
  - `export function hashQuote(text: string): string`
  - `export function makeSourceRef({ path, locator, fileText, quote, commit }): SourceRef`（`quote` 不在 `fileText` 裡丟錯）
  - `export function checkSourceRef(ref): void`（形狀不對丟錯；兩個雜湊都要符合 `/^sha256:[0-9a-f]{64}$/`）
  - `export function locate(ref, readFile: (path: string) => string | null, listFiles: () => string[]): { state: 'match' | 'moved' | 'rewritten' | 'missing', path?: string, line?: number }`
  - `export function checkSources(store, space, { root }): Array<{ factId, state, path?, line? }>`（`root` 底下的 `.md` 檔，略過 `.git` 與 `node_modules`）（第二輪改成必帶 `audiences`；作者全量用 `checkSourcesAsAuthor`，見實作紀錄第 7 點）
- `locate` 的判定順序（照這裡做）：
  1. `ref.path` 的檔案存在，裡面有一段長度 `quote_len`、雜湊等於 `quote_hash` 的文字。`locator` 是行號形式而且那段文字從該行開始，回 `match`；是行號形式但不在該行，回 `moved` 加新行號；是自由文字而且那一處的前後文指紋兩半都相符，回 `match`；其餘回 `moved`。
  2. 其他檔案裡找到雜湊相同的一段：`moved` 加檔案與行號。
  3. 任一檔案裡找到前段指紋與後段指紋，兩者相距不超過 `quote_len` 的四倍：`rewritten` 加檔案與行號。
  4. 其餘 `missing`。
- `remember` 的新欄位（加進 `V2_FIELDS.remember`）：`sourceRef`、`docSync`（只接受 `'pending'`）。套用層：`sourceRef` 過不了 `checkSourceRef` 丟錯；`canon` 是 `source` 或 `derived` 卻沒有 `sourceRef` 丟錯。`supersede` 與 `correct` 的 `fact` 同樣適用。
- `mark_doc_synced` 操作（版本 2）：`data = { factId, sourceRef }`，`doc_state` 清空，有給 `sourceRef` 就更新。
- Produces（`core/store.mjs`）：`markDocSynced(space, factId, { sourceRef } = {}): void`；`listRepairs(space): Fact[]`（`doc_state = 'pending'` 而且 `status = 'active'`）；`findBySource(space, path, quoteHash): Fact[]`（Task 12 判重複用）。
- Produces（`bin/mycelium.mjs`）：`mycelium check-sources --space <id> --root <目錄>`，每筆一行 `<state>\t<factId>\t<path>:<line>`，有任何一筆不是 `match` 就以狀態碼 1 結束。
- Produces（`core/mcp.mjs`）：`mark_doc_synced`、`list_repairs`、`check_sources`。

- [x] **Step 1：寫失敗的測試**

```js
const DOC = ['# 人物', '', '甲住在城裡，每天清晨到河邊打水。', '', '乙是甲的鄰居，兩家只隔一道矮牆。', ''].join('\n');
const QUOTE = '甲住在城裡，每天清晨到河邊打水。';
const ref = makeSourceRef({ path: '設定/人物.md', locator: 'L3', fileText: DOC, quote: QUOTE });
const fsOf = (files) => [(p) => files[p] ?? null, () => Object.keys(files)];

test('makeSourceRef：長度與雜湊照規定', () => {
  assert.equal(ref.quote_len, [...QUOTE].length);
  assert.match(ref.quote_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hashQuote(' 甲住在城裡，\n每天清晨到河邊打水。 '), ref.quote_hash);
});
test('四種類別', () => {
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': DOC })).state, 'match');
  assert.deepEqual(locate(ref, ...fsOf({ '設定/人物.md': '前言\n\n' + DOC })), { state: 'moved', path: '設定/人物.md', line: 5 });
  assert.equal(locate(ref, ...fsOf({ '設定/角色.md': DOC })).state, 'moved');
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': DOC.replace('每天清晨', '每天傍晚') })).state, 'rewritten');
  assert.equal(locate(ref, ...fsOf({ '設定/人物.md': '# 人物\n\n丙是外地人。\n' })).state, 'missing');
});
test('source 等級沒有 sourceRef：Store 丟錯；重播同樣的操作被略過', () => {});
test('docSync pending 出現在 listRepairs；markDocSynced 之後消失；三向相同', () => {});
test('CLI check-sources：全部相符結束碼 0，有一筆 rewritten 結束碼 1 且輸出含該事實 id', () => {});
```

- [x] **Step 2：跑、確認失敗**。預期 `Cannot find module '../../core/sources.mjs'`。
- [x] **Step 3：實作**。
- [x] **Step 4：跑全套**，通過。
- [x] **Step 5：負控制驗證**。把 `locate` 第 3 步拿掉，確認「四種類別」在 `rewritten` 那一行失敗。
- [x] **Step 6：Commit** `feat(core): 出處帶雜湊與指紋，check-sources 分四種類別`。

---

### Task 10：定案、退回、重開

**實作紀錄（2026-12-09；跟下文不同處以這裡為準；標「待主線確認」的是計畫沒寫或跟規則有出入、照推薦做的）**

1. **版本（待主線確認）**：下文寫「版本 2」，實作寫版本 4（`V4_WHEN.decide/reject/reopen = () => true`，處理函式要求 `v >= 4`），跟 Task 8、9 的新操作同版發布；只懂到版本 3 的程式看不懂這三種類型，本來就會停下。
2. **建立身分**：三種操作都多帶 `factGen`（事實的 `created_op`），套用層用 `refFact` 核對，對不上、沒帶、對象被擱置就擱置成 `fact_ref_held`，跟 `mark_doc_synced` 一致；已退回的事實身分對得上照樣認得（重開、互斥判斷要用）。`relatedFacts` 列 `factId`。
3. **資料表**：`facts` 除了 `decision_json`、`prior_canon`、`relayed` 再加 `decision_op`（寫入定案或退回的操作 id），`decide_reject` 的 `against` 用它指向先到的那筆。新欄位改變結構指紋，舊庫開啟時清空重建；舊程式寫不出這三種操作，`REPLAY_REV` 不升。
4. **確認來源不合格**：處理函式丟錯，重播照既有規則略過並警告、記進 `applied`，不產生衝突。`checkConfirmation` 另擋不是物件的值（`null`、字串、陣列）。Store 寫入時只留 `channel`、`ref`、`by`、`at`、`quote` 五個欄位。
5. **只用在小說空間**：社交空間的三種操作，Store 拒絕、套用層當資料有誤略過。
6. **Store 的寫入前拒絕**：找不到事實、事實被擱置、定案已退回的、退回已定案的（要先 `reopen`）、定案已有生效更正的（套用層的 `decide_on_corrected`，本機先擋）、重開沒定案也沒退回的。`reject` 也接受 `{ via, repoDir }`，`commit` 來源同樣核對提交。
7. **`listReview(space, { audiences })`（待主線確認）**：下文寫 `listReview(space)`；照 Task 9 第二輪 I2 的預設拒絕規則改成必帶 `audiences`（非空、合法標籤）。`relayed`、`unrated` 走 `docFacts`（引用看不到的事實的整筆不列）；`proposedEndsHigher` 的舊事實、新事實都要看得到才列；`pendingConflicts` 數 `listConflicts` 在這組可見範圍下列得出的待決衝突，`repairs` 數 `listRepairs`。
8. **命令列**：`mycelium decide` 在開資料庫之前判斷終端機，沒有就什麼都不開不寫。
9. **MCP**：`confirmation` 的 schema 把 `channel` 限成 `conversation`、`quote` 必填（Store 以 `via: 'mcp'` 再驗一次）。
10. **退回一條取代或結束了別條事實的事實（第二輪裁定：不准退回）**：這條事實是某個生效的取代、結束事件的 `by_fact` 時，Store 的 `reject` 拒絕，說明要先處理哪些取代、結束——被結束的舊事實是公開或跟這條事實同一個可見範圍才列事件與舊事實的 id，其餘只說「另有 n 筆看不到的取代或結束」；套用層同條件的 `reject` 丟錯，重播略過並警告。新操作、沒有舊資料，`REPLAY_REV` 不升，三向測試確認重開等於重建。更正（`correct` 事件）的新事實不在此限。
11. **退回已被更正的事實（第二輪裁定：維持）**：允許，更正的新事實照常生效。
12. **第二輪裁定**：版本 4、`listReview` 必帶 `audiences`、`decision_op` 欄都同意。
13. **第三輪（審查 rev10）**：
   - C1：Store 與 MCP 的 `reject` 被擋時只回固定文字「這條事實取代或結束了 n 筆事實，不能退回；請由作者在命令列查看細節」，`decide` 遇到更正回「這條事實已經被更正，不能定案；請由作者在命令列查看細節」，都不帶任何 id（取代第 10 點「列出看得到的 id」）。細節走作者入口 `authorBlockers(space, factId)`（Store 受保護的只讀入口）與命令列 `mycelium review --space <id> --blocked <事實 id>`，不接 MCP。
   - C2：`cleanFact` 的 `superseded_by`、`object_fact`，`docFacts` 的 `corrected_by`，`listEvents` 的 `byFact` 與對象事實，改成目標整筆看得到（`wholeSeen`：生效、可見範圍、客體引用鏈逐層看得到）才帶 id。`listReview`、`listRepairs`、`findBySource`、`listEvents` 都適用。
   - I1：`REPLAY_REV` 升到 21（第二輪的 reject 規則改了重播語意，第一輪允許的退回要略過）。`tests/core/decide.upgrade.test.mjs` 直接造 replay_rev 20 的庫，確認升級重開＝全新重建。第 10 點「`REPLAY_REV` 不升」照此改。
   - 第四輪：`listConflicts` 給非作者的相關事實（`factSeen`）也照客體引用鏈過濾：有資料列時逐層核對，被擱置的寫入核對客體事實整筆看得到；相關事實自己的 status 不看（衝突的對象常是被擱置的事實）。
   - 第五輪（審查 rev10b M1）：`decide`、`reject`、`reopen` 其他被擋分支也一律固定文字、不帶 id：「這條事實已經定案，要退回請先由作者重開」「這條事實已經被退回，要定案請先由作者重開」「這條事實已經被退回」「這條事實沒有定案也沒有被退回，不用重開」；不存在、在別的空間、被擱置都回「找不到這條事實，或你沒有權限」。`authorBlockers` 多回 `fact: { canon, status }`，命令列 `review --blocked` 第一行印出。


**Files:**
- Create: `core/decide.mjs`
- Modify: `core/sqlite.mjs`、`core/apply.mjs`（`HANDLERS`）、`core/events.mjs`（`correct` 的處理要看得到定案）、`core/store.mjs`、`bin/mycelium.mjs`、`core/mcp.mjs`
- Test: `tests/core/decide.test.mjs`、`tests/core/cli.test.mjs`、`tests/core/mcp.test.mjs`

**Interfaces:**
- Consumes：`rankOf`、`holdOp`、`RESOLVERS`、`locate`、`normalizeQuote`。
- 資料表：`facts` 加 `decision_json TEXT`、`prior_canon TEXT`、`relayed INTEGER DEFAULT 0`。
- `Confirmation = { channel: 'review_page' | 'cli' | 'commit' | 'conversation', ref: string, by: string, at: string, quote?: string }`。
- Produces（`core/decide.mjs`）：
  - `export function checkConfirmation(c, { via } = {}): void`。丟錯的條件：`channel` 不在四種之內；`ref` 不是非空字串；`channel = 'conversation'` 而 `quote` 不是非空字串；`via = 'mcp'` 而 `channel` 不是 `'conversation'`。
  - `export const decideHandlers = { decide, reject, reopen }`
- 操作（版本 2）：`decide { factId, confirmation }`、`reject { factId, confirmation }`、`reopen { factId }`。套用層：

| 情況 | 結果 |
|---|---|
| 確認來源過不了 `checkConfirmation` | 不改任何欄位，`console.warn`，不產生衝突 |
| `decide`，目標有 `active` 的 `correct` 事件 | `holdOp(…, 'decide_on_corrected', 事件 id)` |
| `decide`，目標 `status = 'rejected'`；或 `reject`，目標 `canon = 'decided'` | `holdOp(…, 'decide_reject', 先到的那筆操作 id)` |
| `decide` 其餘 | 目前不是 `decided` 就把 `prior_canon` 設成目前的 `canon`；`canon = 'decided'`；`decision_json` 存確認來源；`relayed = (channel === 'conversation') ? 1 : 0` |
| `reject` 其餘 | `status = 'rejected'`；`decision_json` 存確認來源 |
| `reopen` | `canon = prior_canon`（有的話）；`status = 'active'`；`decision_json`、`relayed` 清空 |

- `RESOLVERS.decide_on_corrected` 的 `take_second`：那筆更正事件改 `ignored`、清掉 `corrected_by`、更正帶來的新事實改 `held`，然後套用定案。`RESOLVERS.decide_reject` 的 `take_second`：先套用一次 `reopen` 的效果，再套用被擱置的那筆。
- Produces（`core/store.mjs`）：
  - `decide(space, factId, confirmation, { via = 'api', repoDir } = {}): void`
  - `reject(space, factId, confirmation, { via = 'api' } = {}): void`
  - `reopen(space, factId): void`
  - `listReview(space): { relayed: Fact[], proposedEndsHigher: Array<{ eventId, oldFactId, newFactId }>, unrated: Fact[], pendingConflicts: number, repairs: number }`。`proposedEndsHigher` 是 `active` 的 `end`／`supersede` 事件，其 `by_fact` 事實的等級是 `proposed`（沒有 `by_fact` 的 `end` 也算）而舊事實的等級是 `decided` 或 `source`；排序依事件 `hlc`。
  - `channel = 'commit'` 的寫入前檢查：必須給 `repoDir`；`git cat-file -e <ref>^{commit}` 成功；事實有 `source_ref_json`；`git show <ref>:<path>` 的內容裡用 `locate` 找到引用文字，而且引用文字所在的那一段（前後以空行為界）含「作者定」三個字。任一項不成立就丟錯並說明是哪一項。
- Produces（`bin/mycelium.mjs`）：`mycelium decide --space <id> --fact <id>`。`process.stdin.isTTY` 不成立時輸出 `定案需要互動式終端機` 並以狀態碼 1 結束；成立時印出那條事實的句子，要求輸入 `yes`，其他輸入不定案。確認來源：`channel = 'cli'`、`ref = 'tty:' + ISO 時間`、`by = os.userInfo().username`。
- Produces（`core/mcp.mjs`）：`decide`、`reject`，一律以 `via: 'mcp'` 呼叫；`list_review`。`reopen` 不開放成 MCP 工具（降級只能由作者在本機做）。

- [ ] **Step 1：寫失敗的測試**

```js
const conv = { channel: 'conversation', ref: 'conv-01', by: '作者', at: '2026-12-08', quote: '這條就這樣定了' };

test('MCP 路徑只接受對話來源而且必須附原話', () => {
  assert.throws(() => checkConfirmation({ ...conv, quote: '' }, { via: 'mcp' }));
  assert.throws(() => checkConfirmation({ channel: 'cli', ref: 'x', by: 'a', at: 'd' }, { via: 'mcp' }));
  checkConfirmation(conv, { via: 'mcp' });
});
test('轉述的定案：等級升為 decided、列在 listReview().relayed', () => {
  const { s, f } = storyWithFact();   // f 是 proposed
  s.decide('s1', f, conv, { via: 'mcp' });
  assert.equal(s.db.prepare('SELECT canon, relayed FROM facts WHERE id = ?').get(f).canon, 'decided');
  assert.deepEqual(s.listReview('s1').relayed.map((x) => x.id), [f]);
});
const F0 = mkOp('remember', { factId: 'f0', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: 't0', audience: 'public', canon: 'proposed' }, 10, { v: 2 });
test('一台定案、另一台低等級更正：更正擱置；順序反過來：定案擱置；三向相同', () => {
  const dec = (k, dev) => mkOp('decide', { factId: 'f0', confirmation: conv }, k, { dev, v: 2 });
  const cor = (k, dev) => mkOp('correct', { oldFactId: 'f0', reason: 'x', fact: { factId: 'fc', subjectId: 'e1', predicate: '住在', objectText: '山上', audience: 'public', canon: 'proposed' } }, k, { dev, v: 2 });
  const a = assertThreeWay([...baseOps(), F0, dec(20, 'A'), cor(21, 'B')], { late: ['op-A-0020'] });
  assert.equal(a.conflicts[0].kind, 'canon_downgrade');
  const b = assertThreeWay([...baseOps(), F0, cor(20, 'B'), dec(21, 'A')], { late: ['op-B-0020'] });
  assert.equal(b.conflicts[0].kind, 'decide_on_corrected');
  assert.equal(b.facts.find((x) => x.id === 'f0').canon, 'proposed');
});
test('一台定案、另一台退回：後到者擱置；take_second 之後依後到者', () => {});
test('重播一筆缺確認來源的 decide：等級不變、有警告、沒有衝突', () => {});
test('rejected 的事實：Review Focus 4 的同一組斷言', () => {});
test('reopen：回到定案前的等級', () => {});
test('commit 來源：段落沒有「作者定」丟錯；有就通過', () => { /* 暫存 git repo，兩個提交 */ });
test('proposed 結束了 source：出現在 listReview().proposedEndsHigher', () => {});
// cli.test.mjs
test('decide 在非互動環境被拒絕', () => {
  const r = run(root, 'decide', '--space', 'demo', '--fact', 'x');   // spawnSync 沒有終端機
  assert.equal(r.status, 1);
  assert.match(r.stderr, /定案需要互動式終端機/);
});
```

- [ ] **Step 2：跑、確認失敗**。預期 `Cannot find module '../../core/decide.mjs'`。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過。
- [ ] **Step 5：負控制驗證**。拿掉套用層的 `checkConfirmation` 呼叫，確認「重播一筆缺確認來源的 decide」失敗。
- [ ] **Step 6：Commit** `feat(core): 定案是獨立操作並帶確認來源`。

---

### Task 11：批次操作

**實作紀錄（2026-12-09；跟下文不同處以這裡為準；標「待主線確認」的是計畫沒寫或跟規則有出入、照推薦做的）**

1. **版本 4，不是 2（待主線確認）**：子操作會有 Task 8 到 10 的版本 4 操作（小說空間的 `remember`、`correct`、`decide`…），批次跟它們同一版發布；只懂到版本 3 的程式遇到整批停下。`opVersion('batch')` 一律回 4（`V4_WHEN.batch`）。
2. **子操作的身分**：id `批次 id:i`、hlc `批次 hlc#六位序號`、`batch` 欄記批次 id。子操作的 `insert_time_point` 建出的時間點節點是 `批次 id:i:0`（節點＝操作 id＋序號，跟單筆一致），引用它的 `validFromGen` 要寫這個。
3. **assertSupported 往下看子操作**：子操作看不懂，開啟、補套、重建前的整體檢查就擋下（資料庫不動）。子操作格式有誤（不是物件、沒有 type、data 不是物件、空陣列）是資料有誤，整批略過並警告，訊息帶第幾筆。
4. **批內禁止 `batch`、`resolve_conflict`（待主線確認）**：巢狀批次計畫已禁；`resolve_conflict` 也禁，因為 `declinedOps` 與決議的排序都以整筆操作為單位，放進批次會讓「決議排在被擱置者之後」的判斷多一層，用不到就不開。
5. **batch_dependent 的決議（待主線確認）**：專屬 `RESOLVERS.batch_dependent`。上游（`against`，同批被擱置的那筆）還在待決或被保留先到者時，改採後到者維持待決並寫下理由；上游生效後在 SAVEPOINT 裡照一般寫入重套（不帶 `retry`，所有檢查照查），又被擱置或資料有誤就退回、維持待決。`resolution-limits` 的專屬清單補上它。
6. **declinedOps 認得子操作 id**：子操作被保留先到者後，之後更早的操作晚到、當初的衝突消失，它仍不生效（`declined`），引用它的子操作仍是 `batch_dependent`。
7. **emitBatch**：`emitBatch(space, subs, { label, id })`。寫入前在 SAVEPOINT 依序試跑：`assertSupported`、`PRECHECKS`、先定義後引用、op-check 鉤子（只在測試）、套用層；有錯或會被擱置就丟「第 N 筆：…」帶 `index`（從 0 起算），試跑一律回滾。會被擱置的訊息是固定文字、不帶衝突對象。`id` 給匯入器預先算子操作 id 用：不能含「:」「#」、不能是用過的。子操作沒給 `v` 就照 `opVersion` 算。
8. **PRECHECKS**：`add_alias`（別名至少兩個字、可見範圍）、`log_episode`（可見範圍、時間）、`remember`（可見範圍、時間、`supersedes` 的變寬檢查）。`checkWidth` 從 Store 閉包搬到模組層；`addAlias`、`logEpisode`、`remember` 用同一組函式。
9. **大小上限**量的是 `data` 的 JSON（整行再多約 150 位元組），超過 50 MB 丟「批次超過 50 MB，請分卷匯入」。
10. **REPLAY_REV 不升**：既有操作的重播語意沒變；`batch` 是新類型，之前的程式（含本分支 Task 10 的 REPLAY_REV 21）遇到一律 `UnsupportedOpError` 停下、不記 `applied`，不會有快取裡少套一筆的庫。資料表也沒變。
11. **emitBatch 的錯誤訊息**：被擱置用固定文字；其他錯誤沿用各檢查與套用層的訊息（帶的是呼叫端自己給的 id）。emitBatch 沒有可見範圍參數，是作者本機的入口，沒有 MCP 工具；Task 12 若把 `import_story` 開給 MCP，要回頭看這些訊息（待主線確認）。
12. `listConflicts` 給非作者的說明加「同批依賴」。

**第二輪（codex 審查 rev11，主控裁定）**

13. **C1 晚到的 keep_first 指向子操作**：`catchUp` 判斷晚到決議的對象生效過沒有時，子操作看所屬批次在不在 `applied`。生效過就整份重建，跟重建的結果一致，重建時 `declinedOps` 會撤回那筆子操作，引用它的子操作也一併擱置。這比單獨撤回慢，但只發生在這種晚到的決議上。
14. **I1 多個批內上游**：`batch_dependent` 的決議從衝突紀錄裡還原全部上游，條件是同批、序號較小、被擱置過、建立的紀錄被它引用。任何一個待決或不採用，就維持待決。依賴鏈上的中間者本身也是被擱置的子操作，一樣算上游。`against` 照舊只記第一個，給人看。
15. **I2 明寫版本**：`emitBatch` 的子操作明寫 `v` 時，要是 1 到 `OP_VERSION` 的整數，不能低於 `opVersion` 推算的版本。版本 1 不能帶建立身分、擺放欄位，跟單筆 `emit` 相同。比需要的版本高照收，例如 `set_chapters` 的版本 2 是新的清單語意，Store 自己也這樣寫。合法的版本 1 操作，重播語意不變。
16. **I3 時間點鍵分空間**：逐一看過 26 種操作。資料表裡只有時間點的 id 只在空間內唯一（`time_points` 以 `node` 為主鍵、以 `(space, id)` 查），其餘種類的主鍵都是全庫唯一的 `id`。所以只有時間點的鍵寫成 `time_point:["空間","id"]`。`emitBatch` 先查前向引用，再跑 PRECHECKS。
17. **REPLAY_REV 升到 22**：C1、I1、I3 都會讓上一版補套或重播的結果不同。`batch.upgrade.test.mjs` 把現行程式寫出的庫改成上一版會留下的樣子（replay_rev 記 21），驗證升級重開＝全新重建＝再次重開。

**第三輪（codex 第二次審查 rev11b，主控裁定）**

18. **I1 筆數上限 999999**：子操作序號固定六位（`BATCH_SEQ_DIGITS`），到第 1000001 筆時字串順序會錯。`MAX_BATCH_OPS = 999999` 讓最後一筆的序號是 999998。三處都擋：`emitBatch` 拒絕；`isValidOp` 不收，開啟、補套時略過並警告；套用層當成資料有誤，整批略過。`checkBatchCount(n, max)` 可以注入小上限做邊界測試。版本 4 的 batch 還沒發布過，不會有已存在的超量批次，所以不為這項升 REPLAY_REV。
19. **M1 同 hlc 的決議**：`declinedOps` 判斷 keep_first 是否排在子操作之後，比的是所屬批次的整筆操作。子操作 hlc 的 `#序號` 只用來排同批內的欄位。REPLAY_REV 升到 23，`batch.upgrade.test.mjs` 補上一版（22）留下的庫，驗證升級重開＝全新重建＝再次重開。

**第四輪（codex 第三次審查 rev11c，主控裁定）**

20. **I1 相容性檢查先於本版資料限制**：`isValidOp` 只看最低外層格式。本版資料限制（目前只有批次筆數）拆到 `dataLimitWhy`，重建、補套、開啟都在 `assertAllSupported` 之後才濾，濾掉的警告但不記成已處理。看不懂的操作不論多大一律停下，跟直接套用一致。
21. **I2 create_space 的清單也能永久不採用**：`declinedOps` 不再排除 create_space。帶清單時清單部分會被擱置成 `time_list_overwrite`；被保留先到者之後，衝突理由消失也只有清單不套，名稱、種類照寫，空間照樣存在（`applyDeclined` 重套時帶 `declineList`）。批內與單筆都適用，依賴者維持擱置。REPLAY_REV 升到 24，補跨版本測試。
22. **用種類特判的地方（掃描結果）**：
    - `BATCH_FORBIDDEN`：batch、resolve_conflict。
    - `declinedOps` 排除 resolve_conflict（不會被擱置）。
    - `applyDeclined` 對 create_space 只不採用清單。
    - `HELD_TARGET` 只登記 remember、create_unit、log_episode、insert_time_point、merge、add_alias、supersede、correct；create_space、set_chapters 清單裡的時間點第五輪起改由 `HELD_POINTS`／`held_points` 登記（見 23）。
    - `relatedFacts` 依種類列相關事實。
    - `TIME_REF_OPS`、`V2_TYPES` 是版本與時間引用的登記。
    - `double_supersede` 決議對 remember 放寬。
    - `refs.mjs` 新事實形狀只認 remember、supersede、correct。
23. **第五輪 I1 清單的擱置登記涵蓋清單裡的點**：衝突一列只有一組 ref_kind/ref_id，另開衍生表 `held_points(space, id, conflict)`。`holdOp` 第一次擱置 create_space、set_chapters 時，經 registry 的 `HELD_POINTS`（timepoints.mjs 載入時填入，避免循環 import）算出要登記的點：清單裡現在不存在的點，與前一個點、後一個點都跟現在不同的點（O(n)）。只有一邊相鄰點變了的既有點不登記，免得另一台在中間插了點就讓既有點的引用全被擱置。先試過最長一致子序列，平手時（另一台的 y 跟清單只差一格）會留下 y、改登記旁邊的 t10，負控制整批時發現，改成相鄰點規則。`heldWrite` 查 time_point 時先查衝突列、再查 held_points（狀態條件相同：待決定或保留先到者）。保留先到者、declined 的清單照樣有效；跨批、單筆上游、keep_first、別的空間同名點都有測試（tests/core/batch.heldlist.test.mjs）。版本 1 的依賴者重套時自己會查擱置寫入（見 24），批內閘門（batch_dependent 要上游都生效）的舊測試因此擋不住閘門被拿掉；改用清單上游、依賴者引用沒登記的 t3 的測試抓（負控制 K10、K11、L2、L10 補測試檔）。
24. **第五輪 I2 版本 1 的時間引用查擱置寫入**：`v1ReinsertWhy`（版本 1 的 log_episode、remember、invalidate）每個時間點先查 `heldWrite(time_point)`，有擱置或不採用的寫入就擱置成 `time_point_ref_held`；改採後到者（retry）時放行。沒有任何衝突時 `heldWrite` 回 null，舊重播結果不變。批次測試「上游只算序號比它小的」原本用版本 1 的 remember，它引用的 y 有同批後面的同名插入被擱置，現在依 I2 保守擱置；測試改用帶世代的版本 2（保留原意），另補版本 1 維持待決的斷言。對照模型（helpers/timepoint-model.mjs）照同樣規則更新，性質測試 300 組通過。REPLAY_REV 升到 25，補跨版本測試（上一版留下的庫：held_points 空、紀錄接到另一台的 y）。
25. **第六輪 I1 整段搬移全部登記**：第五輪「前後相鄰點都變才登記」會漏掉整段搬移（兩點區塊的兩端各只變一邊，長區塊中間的點兩邊都沒變），codex rev11e 重現。主線裁定改保守規則；實際採三種點的聯集：清單裡現在不存在的點、前一個或後一個點任一邊跟現在不同的點（主線指定的 OR）、跟清單裡任何一點的先後跟現在相反的點（前綴最大、後綴最小，O(n)）。只用 OR 仍會漏掉長區塊中間的點（例如 8 點區塊的 b1 到 b6，兩邊相鄰點都沒變），所以加第三種。取捨（主線接受的誤報）：另一台在 t0 後插 y、清單把 y 放最後時，t0 到 t10 全部登記，之後對它們的引用（含插入的錨點）擱置到作者處理那筆清單衝突，選保留先到者則一直擱置。對照模型同步（兩兩比較的直白寫法）。第五輪為了「沒動的點不登記」寫的測試改成新規則的預期；批內閘門測試改用只因少了 x 而擱置、沒有換序的清單上游（t3 才不會被登記，否則依賴者自己就會擋，測不到閘門）。測試：tests/core/batch.heldblock.test.mjs（2、3、8 點區塊×兩種清單操作、跨批、單筆上游、keep_first、晚到、重開與重建、每一種到達順序，規格斷言 assertDownstreamHeld 要求引用區塊任何一點的下游都擱置）。REPLAY_REV 升到 26，補跨版本測試。
26. **第七輪 I1 誤報錨點可以用改採後到者解除**：codex rev11f：第六輪保守登記的誤報點（例如沒動過的 t3）被當插入錨點時，作者對下游選改採後到者仍被 held_points 擋回；上游保留先到者後又不能重決議，永久卡死。修法：作者對那筆擱置選改採後到者（retry）＝確認用目前的點，`anchorHeld`（after、before、移動、改名）與敘事單位的 `timeHeld` 都不再查擱置登記，比照版本 1 時間引用（第五輪 24）。決議本身是操作，重建時一樣帶 retry，結果可重現；不需要新欄位，不改登記範圍，批內 `batch_dependent` 的閘門照舊（它的重套不帶 retry）。REPLAY_REV 升到 27，補跨版本測試。測試：tests/core/batch.retry.test.mjs（兩種清單、四種時間點操作、敘事單位、上游保留先到者、晚到與重建）。
27. **第七輪 M1 對照模型同步 create_space 的部分撤回**：模型的 `declined` 不再排除 create_space；不採用時照實作只寫名稱、種類，不套清單。模型的錨點檢查也照 I1 在改採後到者時放行。rev11f 的 model-decline-probe 情境與誤報錨點情境加進模型與實作的逐項比較。
28. **已知限制（亞澤 12-09：快做完就做完，之後只修會錯接資料或讓作者卡死的問題）**：多台裝置離線同時改同一部作品的時間線時，保守登記會造成誤報擱置。範圍、解除方法寫在 README「已知限制」：處理清單衝突；選保留先到者後逐筆對引用改採後到者；清單衝突還在待決時，作者入口會拒絕引用這些點的新寫入。其餘更刁鑽的並行情境不再個別處理。

**Files:**
- Create: `core/oprefs.mjs`
- Modify: `core/apply.mjs`（`applyOp`、`HANDLERS`、`writeField` 第 74–92 行不改，靠子操作的 `hlc` 解決）、`core/store.mjs`（`emit` 旁邊加 `emitBatch`；匯出 `PRECHECKS`）
- Test: `tests/core/batch.test.mjs`

**Interfaces:**
- Consumes：`HANDLERS`、`UnsupportedOpError`、`OP_VERSION`、`holdOp`。
- `batch` 操作（版本 2）：`data = { label: string, ops: Array<{ type, space?, data, v? }> }`。
- 套用（整批在 `applyOp` 既有的那一個 SAVEPOINT 裡）：第 `i` 筆子操作展開成 `{ id: op.id + ':' + i, dev: op.dev, hlc: op.hlc + '#' + String(i).padStart(6, '0'), type, space: sub.space ?? op.space, data, v, batch: op.id }` 後交給對應的處理函式。
  - 子操作的 `v` 過高或類型未知：丟 `UnsupportedOpError`（整批停下）。
  - 子操作丟其他錯：整批丟錯（由 `replayOp` 略過並警告，跟單筆一致）。
  - 子操作回傳 `'held'`：把 `producedIds(sub)` 記進這一批的擱置集合，繼續下一筆。
  - 子操作的 `referencedIds(sub)` 跟擱置集合有交集：不套用，`holdOp(db, 展開後的子操作, 'batch_dependent', 被擱置的那筆子操作 id)`，它的 `producedIds` 也記進集合。
  - 子操作不能是 `batch`（丟錯）。
  - `applied` 只記批次本身的 `id`。
- Produces（`core/oprefs.mjs`）：
  - `export function producedIds(sub: { type, data }): string[]`
  - `export function referencedIds(sub: { type, data }): string[]`
  - 涵蓋所有操作類型。對照：`create_entity` 產生 `entityId`；`add_alias` 產生 `aliasId`、引用 `entityId`；`log_episode` 產生 `episodeId`、引用 `entityIds`；`remember` 產生 `factId`，引用主體、客體（`entity`、`unit`、`fact`、`time_point` 四種）、`supersedes`、`sourceEpisode`、`validFrom`、`validTo`、`work`；`insert_time_point` 產生 `id`、引用 `after`；`create_unit` 產生 `unitId`，引用 `parent`、`basedOn`、`present`、`timeFrom`、`timeTo`；`supersede`／`correct` 產生 `fact.factId`，引用 `oldFactId` 與 `fact` 內同上的欄位；`invalidate`、`decide`、`reject`、`reopen`、`mark_doc_synced` 引用 `factId`；其餘照欄位名類推，測試逐類型列舉。
- Produces（`core/store.mjs`）：
  - `export const MAX_BATCH_BYTES = 50 * 1024 * 1024`
  - `export const PRECHECKS = {}`：`type → (db, space, data) => void`，把現有只在方法裡做的檢查抽出來共用（`remember` 與 `log_episode` 的 `checkAudience`、`checkTime`；`add_alias` 的最短長度；`remember` 帶 `supersedes` 的 `checkWidth`）。現有方法改成呼叫同一份。
  - `store.emitBatch(space, subs: Array<{ type, space?, data }>, { label } = {}): Op`。流程：鎖內；序列化後超過 `MAX_BATCH_BYTES` 丟 `批次超過 50 MB，請分卷匯入`；開一個試跑用的 SAVEPOINT，逐筆先跑 `PRECHECKS[type]`、再跑處理函式，任何一筆丟錯或回傳 `'held'` 就回滾並丟 `第 <i+1> 筆：<訊息>`（錯誤物件帶 `index`）；試跑一律回滾；全部通過才走 `emit('batch', …)`。

- [ ] **Step 1：寫失敗的測試**

```js
const batch = (subs, k, dev = 'A') => mkOp('batch', { label: '測試', ops: subs }, k, { dev, v: 2 });
const ent = (entityId, name) => ({ type: 'create_entity', data: { entityId, type: 'person', name } });

test('Review Focus 5：批次內同一欄位寫兩次，後面的勝', () => {
  const d = assertThreeWay([...baseOps(), batch([ent('n1', '甲'), { type: 'update_entity', data: { entityId: 'n1', field: 'name', value: '甲二' } }], 10)]);
  assert.equal(d.entities.find((e) => e.id === 'n1').name, '甲二');
  assert.ok(d.overwrites.some((o) => o.old_value === '甲' && o.new_value === '甲二'));
});
test('某筆子操作資料有誤：整批沒有任何效果，其餘操作正常', (t) => {
  t.mock.method(console, 'warn', () => {});
  const d = assertThreeWay([...baseOps(), batch([ent('n1', '甲'), { type: 'update_entity', data: { entityId: 'n1', field: 'bogus', value: 'x' } }], 10)]);
  assert.equal(d.entities.find((e) => e.id === 'n1'), undefined);
});
test('某筆子操作看不懂：整批停下，沒記成已處理', () => {
  const db = openDb(':memory:'); for (const o of baseOps()) applyOp(db, o);
  const b = batch([ent('n1', '甲'), { type: 'nope', data: {} }], 10);
  assert.throws(() => applyOp(db, b), UnsupportedOpError);
  assert.equal(db.prepare('SELECT 1 FROM applied WHERE op_id = ?').get(b.id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM entities WHERE id = ?').get('n1'), undefined);
});
test('子操作因並行被擱置：只擱置它與引用它的子操作，其餘照常', () => {
  // 先有一筆 insert_time_point x（after a，label 甲版）；批次裡：insert_time_point x（label 乙版，會 clash）、
  // remember f1 validFrom x 的客體…（引用 x 這個 id：一併擱置成 batch_dependent）、create_entity n1（照常）
  // 斷言 conflicts 的 kind 依序是 ['time_point_clash', 'batch_dependent']，n1 存在，f1 不存在
});
test('emitBatch：第二筆不合法，丟「第 2 筆」，操作檔沒有新行，資料庫沒有第一筆的效果', () => {});
test('emitBatch：前面引用後面被拒，後面引用前面可以', () => {});
test('當機點一：寫入操作檔之前失敗（oplog.append 丟錯）→ 重開後什麼都沒有', () => {});
test('當機點二：操作檔已有完整的批次行、資料庫還沒有 → 重開後整批都在', () => {});
test('當機點三：操作檔結尾是半行批次 → 重開後什麼都沒有，下一次寫入把半行截掉', () => {});
test('producedIds／referencedIds：每一種操作類型一個案例', () => {});
```

- [ ] **Step 2：跑、確認失敗**。預期 `未知的操作類型：batch`。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過。
- [ ] **Step 5：負控制驗證**。把子操作的 `hlc` 改回批次原本的 `hlc`（拿掉序號），確認 Review Focus 5 失敗。
- [ ] **Step 6：Commit** `feat(core): 批次操作，整批套用`。

---

### Task 12：`import_story`

**Files:**
- Create: `core/import.mjs`
- Modify: `bin/mycelium.mjs`、`core/mcp.mjs`、`README.md`（匯入格式與檢查清單一節）
- Test: `tests/core/import.test.mjs`、`tests/core/fixtures/story-demo.jsonl`

**Interfaces:**
- Consumes：`store.emitBatch`、`store.findBySource`、`store.listUnits`、`checkSourceRef`、`ulid`（`core/ids.mjs`）。
- JSONL 格式：每行 `{ "type": <操作類型>, "data": <該操作的 data>, "authorDecided"?: true }`。允許的類型：`insert_time_point`、`update_time_point`、`create_unit`、`update_unit`、`create_entity`、`add_alias`、`log_episode`、`remember`、`supersede`、`correct`、`invalidate`。空行與 `#` 開頭的行略過。
- 區域代號：`@` 開頭的字串。出現在「定義欄位」（該行自己的 `entityId`、`unitId`、`factId`、`aliasId`、`episodeId`，以及 `supersede`／`correct` 的 `fact.factId`）就是定義，換成新的 `ulid()`；出現在其他欄位就是引用，必須在前面的行定義過。文字欄位（`name`、`summary`、`title`、`label`、`alias`、`body`、`predicate`、`objectText`、`reason`、`quote`、`locator`、`path`、`source`，以及 `object.text`）裡的 `@` 不處理。定義欄位省略時自動補 `ulid()`。
- Produces（`core/import.mjs`）：
  - `export function parseStory(text: string): { subs: Array<{ type, data }>, decide: string[], errors: Array<{ line: number, message: string }> }`（`decide` 是標了 `authorDecided` 的事實 `id`）
  - `export function importStory(store, space, text, { label } = {}): { batchId: string | null, written: number, skipped: number, pendingDecide: string[] }`
- `importStory` 的規則：
  - `parseStory` 有任何錯誤就丟錯，訊息逐行列出 `第 <n> 行：<訊息>`，不寫入。錯誤種類至少：JSON 解析失敗、類型不在允許清單、代號重複定義、代號尚未定義、`canon` 是 `decided`（訊息 `匯入不能直接定案，請標 authorDecided`）。
  - 空間裡沒有任何 `work` 單位、檔案裡也沒有：在最前面補一筆 `create_unit`（`kind: 'work'`、標題取空間名稱）。社交空間不補。
  - 重複：`remember` 帶 `sourceRef`，而 `findBySource(space, path, quote_hash)` 找到主體、謂語、客體都相同的事實，這一行略過，代號對應到既有的事實 `id`，`skipped` 加一。
  - 其餘子操作交給 `emitBatch`；它丟的 `第 <i> 筆` 要換算回原檔行號。
  - 全部被略過時不寫批次，`batchId` 為 `null`。
- Produces（`bin/mycelium.mjs`）：`mycelium import --space <id> --file <路徑>`，成功輸出 `已匯入 <written> 筆，略過 <skipped> 筆，待定案 <n> 筆`；失敗把逐行錯誤寫到標準錯誤，狀態碼 1。
- Produces（`core/mcp.mjs`）：`import_story { space, text, label }`。
- `tests/core/fixtures/story-demo.jsonl`：甲、乙、丙、丁的虛構小故事，約 40 行，含時間點 `t0`–`t10`、一個作品兩章、十來條事實（其中兩條帶 `sourceRef`、一條 `authorDecided`）、一筆 `supersede`、一筆 `correct`。README 的匯入檢查清單逐條抄設計第七節。

- [ ] **Step 1：寫失敗的測試**

```js
const L = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n');
test('區域代號：先定義後引用；引用未定義的代號回報行號，整批不寫', () => {
  const { s } = emptyStory();
  const bad = L({ type: 'remember', data: { factId: '@f1', subjectId: '@甲', predicate: '住在', objectText: '城裡', audience: 'public' } },
    { type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲' } });
  assert.throws(() => importStory(s, 's1', bad), /第 1 行：.*@甲.*尚未定義/);
  assert.equal(s.oplog.readAll().filter((o) => o.type === 'batch').length, 0);
});
test('匯入示範故事：一筆批次；重開、重建結果相同；recall 查得到', () => {});
test('canon: decided 被拒；authorDecided 的事實仍是 proposed 或 source，列在 pendingDecide', () => {});
test('每條事實都帶 sourceRef 的檔案匯入兩次：第二次 written 0、skipped 等於事實數、batchId 為 null、沒有第二筆批次', () => {
  // 檔案另含時間點與實體時，第二次會因時間點同名、實體重複而不同；這個測試的檔案只放 remember，時間點與實體先用 Store 建好
});
test('文字欄位裡的 @ 不當代號', () => { /* objectText: '@甲的信' 原樣保存 */ });
test('沒有 work 單位時自動補一個；社交空間不補', () => {});
test('emitBatch 的「第 i 筆」換算回原檔行號（含空行與註解行）', () => {});
test('CLI import：成功訊息與失敗時的結束碼', () => {});
```

- [ ] **Step 2：跑、確認失敗**。預期 `Cannot find module '../../core/import.mjs'`。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過。
- [ ] **Step 5：負控制驗證**。拿掉 `parseStory` 對 `canon: 'decided'` 的檢查，確認對應測試失敗（這時由套用層擋下，訊息不同、行號消失）。
- [ ] **Step 6：Commit** `feat(core): import_story 整批匯入`。

---

### Task 13：上一份文件留下的兩個核心問題

**Files:**
- Modify: `core/query.mjs`（`search` 第 203–245 行、`walk` 第 164–190 行、`recall` 第 299–341 行）
- Test: `tests/core/query.test.mjs`

**Interfaces:**
- `search(store, space, query, { audiences, limit, work })` 簽名不變。行為：全文查詢不再先用 SQL 的 `LIMIT` 截斷再過濾；改成依排名逐列讀（`StatementSync.iterate()`），每列先過可見範圍、`status`、更正濾網，湊滿 `limit` 筆就停。
- `walk` 每走一層，新碰到的實體要是 `entities.space` 等於查詢空間的才加入 `reached` 與下一層的出發點；`recall` 回傳的 `entities` 因此只含這個空間的實體。

- [ ] **Step 1：寫失敗的測試**

```js
test('search：排名在前的 300 筆都不可見時，後面可見的那一筆仍找得到', () => {
  const { s, ids } = fresh();
  for (let i = 0; i < 300; i++) s.remember(SP, { subjectId: ids.城主, predicate: '密談', objectText: `河邊的舊倉庫 ${i}`, validFrom: '2026-01-01', audience: `person:${ids.城主}`, author: 't' });
  const pub = s.remember(SP, { subjectId: ids.小雨, predicate: '路過', objectText: '河邊的舊倉庫', validFrom: '2026-01-02', audience: 'public', author: 't' }).factId;
  assert.deepEqual(s.search(SP, '河邊的舊倉庫', { audiences: ['public'], limit: 5 }).map((h) => h.id), [pub]);
});
test('走關係：事實的客體是別的空間的實體，不會被帶出來', () => {
  const { s, ids } = fresh();
  s.createSpace({ id: 'st', name: '故事', kind: 'story', timeAxis: 'date' });
  const other = s.upsertEntity('st', { type: 'person', name: '甲' }).entityId;
  s._emit('remember', SP, { factId: 'x1', subjectId: ids.小雨, predicate: '認識', objectEntity: other, validFrom: '2026-01-01', audience: 'public' });
  s._emit('remember', 'st', { factId: 'x2', subjectId: other, predicate: '持有', objectText: '鑰匙', validFrom: '2026-01-01', audience: 'public' });
  const r = s.neighbors(SP, ids.小雨, { hops: 2, audiences: ['public'] });
  assert.ok(!r.entities.some((e) => e.id === other));
  assert.ok(!JSON.stringify(s.recall(SP, { names: ['林小雨'], hops: 2, audiences: ['public'] })).includes('鑰匙'));
});
```

- [ ] **Step 2：跑、確認失敗**。`node --test tests/core/query.test.mjs`；第一個預期得到空陣列，第二個預期 `entities` 含另一個空間的實體。
- [ ] **Step 3：實作**。
- [ ] **Step 4：跑全套**，通過（相容快照不能變）。
- [ ] **Step 5：Commit** `fix(core): 搜尋先過濾可見範圍再截斷；走關係逐層檢查空間`。

---

### Task 14：公開內容檢查腳本

**Files:**
- Create: `scripts/check-public-content.mjs`、`scripts/content-allowlist.txt`
- Modify: `.github/workflows/core.yml`（在「記憶核心測試」之前加一步）、`package.json`（`scripts` 加 `"check:content": "node scripts/check-public-content.mjs"`）、`README.md`（提交前怎麼掛）
- Test: `tests/core/content-check.test.mjs`

**Interfaces:**
- Produces：`export function scanFiles(files: Array<{ path: string, text: string }>, { privateTerms = [], allow = new Set() } = {}): Array<{ path, line, rule: 'private-term' | 'long-prose', excerpt: string }>`
- 規則（釘死）：
  - `private-term`：任何被 git 追蹤的文字檔裡出現 `privateTerms` 的任何一個詞。清單從環境變數 `MYCELIUM_PRIVATE_TERMS` 指向的檔案讀（一行一個詞）；沒設就跳過這條規則。這個檔案放在 repo 外面。
  - `long-prose`：`core/`、`scripts/`、`tests/`、`bin/` 底下（`tests/core/fixtures/` 除外）的檔案裡，同一行出現連續 80 個以上的中日韓文字與全形標點。
  - `allow` 的元素是 `<路徑>:<該行正規化後的 sha256 前 16 個十六進位字元>`，從 `scripts/content-allowlist.txt` 讀。
- 命令列：`node scripts/check-public-content.mjs`，檔案清單取 `git ls-files`；有違規逐筆印出並以狀態碼 1 結束。輸出的 `excerpt` 最多 20 個字。

- [ ] **Step 1：寫失敗的測試**

```js
test('私人詞出現在任何檔案都擋下；沒給清單就不檢查這一條', () => {
  const files = [{ path: 'docs/a.md', text: '這裡提到 虛構詞甲乙 的設定' }];
  assert.equal(scanFiles(files, { privateTerms: ['虛構詞甲乙'] })[0].rule, 'private-term');
  assert.deepEqual(scanFiles(files), []);
});
test('測試檔裡的長段中文敘述擋下；夾具目錄與白名單放行', () => {
  const prose = '甲'.repeat(80);
  assert.equal(scanFiles([{ path: 'tests/core/x.test.mjs', text: `const s = '${prose}';` }])[0].rule, 'long-prose');
  assert.deepEqual(scanFiles([{ path: 'tests/core/fixtures/story-demo.jsonl', text: prose }]), []);
  assert.deepEqual(scanFiles([{ path: 'docs/superpowers/specs/x.md', text: prose }]), []);
});
```

- [ ] **Step 2：跑、確認失敗**。預期 `Cannot find module`。
- [ ] **Step 3：實作**。對現有 repo 跑一次 `npm run check:content`；逐筆看過確定是示範內容後加進白名單。
- [ ] **Step 4：跑全套**與 `npm run check:content`，都通過。
- [ ] **Step 5：Commit** `chore: 擋住示範資料以外的作品內容進 repo`。

---

### Task 15：收尾、真實同步驗證、發布點二

**Files:**
- Modify: `tests/core/sync.test.mjs`、`README.md`、`bin/mycelium.mjs`（用法字串列出新指令）、`core/mcp.mjs`（`VERSION`）
- Test: `tests/core/sync.test.mjs`

**Interfaces:**
- Consumes：前面所有任務的 `Store` 方法；`sync`（`core/sync.mjs`）；`scripts/compat-snapshot.mjs`。

- [ ] **Step 1：寫測試**（經過真的 git 遠端，用 `sync.test.mjs` 既有的 `setup()`；前面各任務的三向測試只模擬操作到達順序）

```js
test('1a 同步矩陣：兩台離線各做一件，同步後兩台的資料表完全相同，而且與誰先同步無關', async () => {
  for (const order of ['a-first', 'b-first']) {
    const { a, b } = await setup();          // 既有的 setup 建的是 story 空間，章節 ['一', '二']
    // setup 之後、離線之前：a 寫兩條 proposed 的事實 F1、F2 並同步給 b
    a.insertTimePoint(SP, { id: 'x', label: 'x', after: '一' });
    b.insertTimePoint(SP, { id: 'y', label: 'y', after: '一' });
    // a 用對話來源定案 F1；b 用 proposed 更正 F1。a、b 各自 supersede F2（時間點都用「二」）。a 再匯入三行的一小批。
    await syncBoth(a, b, order);              // 依 order 決定誰先 sync，來回到兩邊都沒有新操作
    assert.equal(S(snap4(a)), S(snap4(b)));   // snap4：helpers/threeway.mjs 的 dumpDb
    assert.equal(a.listConflicts(SP, { status: 'pending', audiences: ['public'] }).length, 2);   // 定案對更正一筆、各自取代一筆
    rebuild(a);
    assert.equal(S(snap4(a)), S(snap4(b)));
  }
});
test('升級前快照：相容測試仍通過（全套裡已含，這裡只確認沒有被跳過）', () => {});
```

- [ ] **Step 2：跑全套** `npm run test:core` 與 `npm run check:content`，全部通過。
- [ ] **Step 3：私人預演（不進 repo）**。對四個社交記憶各自的操作目錄：在 Task 2 的提交上跑 `node scripts/compat-snapshot.mjs --ops <複製出來的目錄>` 記下 `digest`；在這個分支的最新提交上對同一份複本再跑一次。兩個 `digest` 相同才算過。帶回 repo 的只有 PR 描述裡的四行「逐筆相同：是」，不貼任何內容。
- [ ] **Step 4：** README 補齊：新操作一覽、`mycelium import`／`check-sources`／`decide` 的用法、待決定衝突怎麼看怎麼選、升級注意事項（資料庫會自動重建）。`VERSION` 改 `0.2.0`。
- [ ] **Step 5：Commit** `feat(core): 長篇小說記憶 1a`，開 PR 合併。**發布點二。**

---

## 設計 1a 範圍與任務對照

| 設計章節 | 內容 | 任務 |
|---|---|---|
| 第四節 | 列出的六處實際改動 | 1、3、4、7、10、11 |
| 5.1 | 時間點、清單順序、五種操作、`set_chapters` 互動 | 4 |
| 5.2 | 敘事單位、作品、`present`、`based_on` | 5 |
| 5.2 | 「揭露」掛在單位上、`get_unit` | 6 |
| 5.5 | 等級、等級只掛在 `correct`、`supersede` 時間點限制 | 7（時間點限制）、8 |
| 5.5 | 作品範圍 | 8 |
| 5.5 | `source_ref` | 9 |
| 5.5 | `decide`、`reject`、`reopen`、確認來源、轉述 | 10 |
| 5.8 | 事件表、`end`、`supersede`、主線快取、舊格式行為 | 7 |
| 5.8 | `correct`、受影響的引用、`corrected_by` | 8 |
| 5.8 | 有效性判定的路線部分 | 不在 1a（第 2 步） |
| 5.9 | `conflicts`、`resolve_conflict` | 3 |
| 5.9 | 各衝突種類（路線三種除外） | 4、5、7、8、10 |
| 5.9 | 檢查搬到套用層 | 4–10 各自的套用層規則 |
| 5.10 | 引用種類 | 6 |
| 5.11 | 操作格式版本、修正 `replayOp` | 1、3 |
| 5.11 | 批次操作、當機恢復 | 11 |
| 5.12 | 相容規則逐條 | 2（快照）、3（重建清單）、4（字串時間點）、6（客體種類）、7（舊取代與失效）、8（`canon` 留空） |
| 5.12 | `migrate_beliefs` | 不在 1a（1b） |
| 第七節 | `import_story`、代號、重複匯入、檢查清單 | 12 |
| 第八節 | 公開 repo 內容檢查腳本 | 14 |
| 第八節 1a 段 | 逐條驗收 | 1、4、6、8、9、10、11、15 |
| 第九節 | `doc_state`、`mark_doc_synced`、`list_repairs`、`check_sources` | 9 |
| 第十三節最後一項 | 搜尋與關係查詢兩個問題 | 13 |
| 5.3、5.4、5.6、5.7、第六節 | 路線、信念、規則、伏筆、動筆前檢查 | 不在 1a |

## 跨任務介面核對

| 名稱 | 定義於 | 使用於 |
|---|---|---|
| `UnsupportedOpError`、`OP_VERSION` | Task 1（`core/apply.mjs`） | 3、11 |
| `snapshotStore`、`digest` | Task 2 | 15 |
| `holdOp`、`RESOLVERS`、`V2_TYPES`、`V2_FIELDS`、`opVersion`、`nul` | Task 3（`core/registry.mjs`） | 4–11 |
| 處理函式簽名 `(db, op, opts)`、`HANDLERS` | Task 3 | 4–11 |
| `mkOp`、`baseOps`、`dumpDb`、`threeWay`、`assertThreeWay` | Task 3 | 4–12 |
| `REF_COUNTERS`、`ORDER_CHECKS`、`orderedIds`、`rankOf` | Task 4 | 5、6、7 |
| `unitOrder`、`workOf`、`workChain` | Task 5 | 6、8 |
| `getUnit` | Task 6 | 7、8（加濾網與 `work`） |
| `REF_KINDS` | Task 6（`core/query.mjs`） | 第 1d 步的 `asset`（不在本計畫） |
| `addEvent`、`refreshCache`、`endedAt` | Task 7 | 8、10 |
| `CANON_RANK`、`rankOf`（`core/canon.mjs`）、`canonRulesOn` | Task 8 | 10 |
| `checkSourceRef`、`locate`、`normalizeQuote`、`store.findBySource` | Task 9 | 10、12 |
| `checkConfirmation` | Task 10 | 只在 Task 10 |
| `store.emitBatch`、`PRECHECKS`、`producedIds`、`referencedIds` | Task 11 | 12 |

`core/time.mjs` 與 `core/canon.mjs` 各有一個 `rankOf`，分屬不同模組；同一個檔案同時用到時，匯入時改名（`import { rankOf as canonRank } from './canon.mjs'`）。
