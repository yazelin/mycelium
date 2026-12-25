# mycelium

一個 **記憶核心**（人、事、物關聯記憶）＋ 一個 **agent skill**（小說設定管理）＋ 一個 **敘事效果庫**。都是零依賴、沒有 build 步驟。

菌絲網路連結整片森林裡的樹；mycelium 連結你多部作品各自的設定資料網。

| | 是什麼 | 給誰 |
|---|---|---|
| 記憶核心（下方） | 人、事、物關聯記憶，MCP／CLI | 任何 AI agent |
| [`skills/mycelium-memory/`](skills/mycelium-memory/SKILL.md) | 教 AI 用記憶核心寫長篇、偵探、多結局故事 | 裝了記憶核心的 AI agent |
| [`skills/mycelium/`](skills/mycelium/SKILL.md) | 長篇小說的設定管理，全部在終端機對話裡完成 | 寫長篇的人 ＋ 他的 agent |
| [`effects/`](https://yazelin.github.io/mycelium/) | 捲動驅動的敘事效果庫（`mycelium-fx`） | 在網頁上連載小說的人 |

---

## 記憶核心：人、事、物的關聯記憶

給 AI agent 用的關聯記憶：記人、事、物，以及它們之間隨時間變化的關係。資料全部留在自己的電腦上，不需要伺服器，也不需要雲端帳號。零 npm 依賴，需要 Node 22.13 以上，Windows、macOS、Linux 都測試過。

### 安裝與執行

不用先安裝，直接用 `npx` 跑：

```bash
npx github:yazelin/mycelium init --space demo --name 示範 --kind story --axis chapter
```

接上 Claude Code：

```bash
claude mcp add mycelium -- npx -y github:yazelin/mycelium mcp
```

### 給 AI 的安裝說明

使用者說「照 github.com/yazelin/mycelium 的 AI 安裝說明幫我裝好」時，AI coding agent 照下面的步驟做。這個套件沒有發佈到 npm，一律用 `npx -y github:yazelin/mycelium <指令>` 執行。

1. 檢查環境：跑 `node -v` 與 `git --version`。Node 要 22.13 以上，git 要裝好。Node 版本太舊時，告訴使用者怎麼升級，然後停下來等他升級完：
   - 有 nvm：`nvm install 22`、`nvm use 22`
   - Windows：`winget install OpenJS.NodeJS.LTS`
   - macOS：`brew install node`
   - 其他：到 https://nodejs.org 下載 LTS 安裝檔
2. 註冊 MCP server。先判斷自己是哪一種客戶端：
   - Claude Code：
     ```bash
     claude mcp add mycelium -- npx -y github:yazelin/mycelium mcp
     ```
   - Codex：在 `~/.codex/config.toml` 加上（範例）
     ```toml
     [mcp_servers.mycelium]
     command = "npx"
     args = ["-y", "github:yazelin/mycelium", "mcp"]
     ```
   - Cursor 與其他用 JSON 設定 MCP 的客戶端：在設定檔（Cursor 是 `~/.cursor/mcp.json`）的 `mcpServers` 加上（範例）
     ```json
     { "mcpServers": { "mycelium": { "command": "npx", "args": ["-y", "github:yazelin/mycelium", "mcp"] } } }
     ```
   - 認不出來的客戶端：把啟動指令 `npx -y github:yazelin/mycelium mcp`（stdio）給使用者，請他照自己客戶端的方式加。

   Codex 與 Cursor 的設定格式以各客戶端的文件為準。
3. 建立記憶空間。跟使用者確認空間 id 與顯示名稱，再跑：
   ```bash
   npx -y github:yazelin/mycelium init --space <空間 id> --name <顯示名> --kind social --axis date
   ```
   記人際往來用 `social`＋`date`；記小說設定用 `--kind story --axis chapter`，並用 `--chapters 序章,ch01,ch02` 給章節清單（章節軸的時間只能用清單裡的章節；之後要加章節用 `chapters` 指令或 MCP 的 `set_chapters`）。
4. 冒煙測試。客戶端要重新啟動才載得到新的 MCP server；這一輪對話裡還叫不到 mycelium 的工具，就請使用者重開，再接著做。測試資料寫在另一個空間，不弄髒使用者的空間：
   1. `npx -y github:yazelin/mycelium init --space install-check --name 安裝測試 --kind social --axis date`
   2. 呼叫 `upsert_entity`：`{ "space": "install-check", "type": "person", "name": "林小雨" }`，記下回傳的 `entityId`
   3. 呼叫 `remember`：`{ "space": "install-check", "subjectId": "<entityId>", "predicate": "狀態", "objectText": "安裝測試成功", "validFrom": "<今天的 YYYY-MM-DD>", "audience": "public", "author": "install-check" }`
   4. 呼叫 `recall`：`{ "space": "install-check", "names": ["林小雨"], "audiences": ["public"] }`，回傳的 `text` 裡要有「安裝測試成功」

   把每一步的結果回報給使用者，並告訴他 `install-check` 這個空間留著不影響其他空間。
5. 問使用者要不要跨裝置同步。要的話：
   1. 在 GitHub 建一個 **private** repo（空的即可），例如 `gh repo create <名稱> --private`
   2. `git -C ~/.mycelium/ops remote add origin <repo 網址>`
   3. `gh auth login`（`sync` 要用 gh 確認遠端是 private，預設只推 private repo）
   4. `npx -y github:yazelin/mycelium sync`

   第二台裝置照第 1 到 3 步裝好，再做這裡的第 2 到 4 步，就會接上同一個遠端。
6. 提醒使用者可見範圍怎麼用：`recall` 等查詢工具一定要帶 `audiences`，公開場合只給 `['public']`。私下得知的事寫成 `audience: 'person:<id>'`，這個 id 用平台帳號原本綁定的人物（`findByHandle` 回傳的 `entityId`），不用合併後的人物。

### 資料放哪

- 資料庫：`~/.mycelium/mycelium.db`（SQLite，可隨時重建）
- 操作紀錄：`~/.mycelium/ops/`（真正的主本，每行一筆 JSON）
- 想換位置，設環境變數 `MYCELIUM_DB`、`MYCELIUM_OPS`，或用 `--db`、`--ops` 選項

### 指令

| 指令 | 作用 |
|---|---|
| `init --space <id> --name <名> --kind social\|story --axis date\|chapter [--chapters 序章,ch01]` | 建立一個記憶空間；章節軸可同時給章節清單 |
| `chapters --space <id> [--chapters 序章,ch01,ch02]` | 看章節清單；給 `--chapters` 就換成這份完整清單（已用到的章節不能移除） |
| `mcp` | 啟動 MCP server（stdio），給 agent 連線 |
| `export --space <id>` | 把該空間的操作以 JSONL 印出 |
| `sync` | 與 git 遠端同步操作紀錄 |
| `rebuild` | 從操作紀錄重建 SQLite 資料庫 |
| `check-sources --space <id> --root <目錄>` | 作者本機的全量檢查（不分可見範圍）：小說空間裡帶出處的事實，原文還在不在 `<目錄>` 底下的 `.md` 檔。每筆一行 `<state>\t<factId>\t<path>:<line>`（`missing` 只印原本的檔案），有任何一筆不是 `match` 就以狀態碼 1 結束 |
| `decide --space <id> --fact <事實 id>` | 作者在終端機定案一條事實：印出事實內容，輸入 `yes` 才寫入。沒有互動式終端機（管線、背景程式、agent 呼叫）一律拒絕 |
| `review --space <id> --blocked <事實 id>` | 作者本機看一條事實為什麼不能退回或定案（不分可見範圍）：第一行 `fact` 是目前的等級與狀態，其後每筆一行，`supersede`／`end` 是它帶來的取代、結束（擋住退回），`correct` 是對它的更正（擋住定案） |
| `import --space <id> --file <路徑>` | 作者本機整批匯入一份 JSONL（格式見「匯入」）：一筆批次，任何一行有錯就整批不寫。成功印 `已匯入 N 筆，略過 N 筆，待定案 N 筆`，其後每筆待定案一行 `待定案：<事實 id>`；失敗把逐行錯誤（`第 n 行：…`）寫到標準錯誤，狀態碼 1。可以取代、更正、失效既有的事實（MCP 的 `import_story` 不行） |

`sync` 預設只推到 private repo：遠端不是 private 就拒絕推送，因為操作紀錄裡可能有私下得知的事。這個檢查只認得 GitHub 遠端，要先用 `gh auth login` 登入；其他主機一律拒絕。確定要推到公開 repo 或非 GitHub 主機時，加 `--allow-public`。

### 同步怎麼運作

每台裝置只往自己的 `ops/<主機名>-<裝置id>.jsonl` 追加一行行操作，不改別台的檔案，所以多台裝置用 git 同步時不會有衝突。`sync` 會拉回別台的新操作並重播進資料庫。SQLite 只是從操作紀錄算出來的快取，資料庫遺失或損壞時才需要 `rebuild`；程式更新後資料庫格式版本不同時，開啟時會自動清空重建。取代事實時，舊的標成失效而不刪除；也不會自動合併人物。

兩台裝置把同一個人物合併到不同對象時，兩次合併都保留、狀態標成「待決定」（pending），這個人物暫時不指向任何一方。用 MCP 的 `list_merges`（`status: 'pending'`）列出來給使用者看，選定後用 `resolve_merge` 保留其中一次，其餘標成已還原。

資料庫格式版本變了（例如這一版加了索引，版本 3）時，第一次開啟會自動清空重建，資料從操作紀錄重播，不需要手動處理。

操作紀錄的每一行可以有 `v` 欄（操作格式版本，沒有就是 1）。從 `0.1.1` 起，程式讀到自己看不懂的操作（明示的 `v` 不是 1 到自己支援的最高版本的整數，或不認得的操作類型）會停下來，`Store` 開啟與 `sync` 都會報「看不懂操作……可能需要升級 mycelium 再開啟」，訊息會指出是哪個檔第幾行，不會略過，也不會記成已處理。遇到這個訊息：先把這台裝置的 mycelium 升到較新的版本再開啟，不要刪操作檔，也不要手動改資料庫；升級後那筆操作會自動補套。若升級後仍報錯，表示那一行不是較新版本寫的，而是資料有誤，要修復那一行（訊息有檔名與行號）。常駐的服務要在下一次寫入或同步時才會發現新格式操作；發現後這個程序的讀寫都會停下（同一個錯），升級並重啟即可。升級順序：同一份記憶用到的每一台裝置，都要先升到 `0.1.1` 以上，之後才能升到會寫出新格式操作的版本。發布會提高資料庫格式版本的新版本之前，所有共用同一個庫的程序都要先升到含這道防護（`0.1.2` 以上）的版本並重啟。

升級說明（故事記憶 1a 起）：`setChapters` 與帶 `chapters` 的 `createSpace` 一律寫成版本 2 的操作（`v: 2`），其他寫入在小說空間或需要核對引用時也會寫版本 2。只支援版本 1 的較舊程式讀到這些操作會停下來，報「看不懂操作……可能需要升級 mycelium 再開啟」，不會略過、也不會改壞資料。所以同一份記憶用到的每一台裝置，都要先升到這一版，才在任何一台上設章節清單或建帶清單的空間；停下來的裝置升級後重開，那幾筆操作會自動補套。

升級說明（故事記憶 1a 第五輪起，操作格式版本 3）：插入、移動時間點時用 `before` 指定位置，以及建立、移動敘事單位時用 `after` 指定排在哪個單位之後，寫出的操作會另外記下所指的對象（`before`、`afterUnit`、`afterUnitGen`），這種操作寫成版本 3（`v: 3`）。只支援到版本 2 的程式會停下來（同上面的「看不懂操作」訊息），不會忽略這些欄位照套。沒用到這幾個參數的寫入仍寫版本 1 或 2。所以寫出第一筆版本 3 的操作之前，同一份記憶用到的每一台裝置都要先升到這一版。

升級說明（`0.2.0`，故事記憶 1a 完成）：資料庫格式版本升到 4，操作格式版本最高到 4（之後的說詞與信念是 5）。第一次用 `0.2.0` 開啟舊的資料庫時，會印「資料庫格式版本 N 與程式的 4 不同，清空重建」，從操作紀錄自動重建，不需要手動處理，也不要刪操作檔。社交空間裡沒有用到新功能的既有寫入（建人物、別名、紀錄、`remember`（含 `supersedes`）、失效、合併）照舊寫版本 1、欄位跟以前逐位元相同，現有查詢的結果逐筆不變。社交空間用到新功能時一樣會寫新格式：章節清單（`setChapters`、帶清單的 `createSpace`）、時間點操作（章節軸）、`supersede` 工具、`resolve_conflict` 寫版本 2（插入、移動時間點用 `before` 時 3），`correct` 與批次匯入（`import_story`、命令列 `import`）寫版本 4。小說空間的出處等級、作品範圍、出處位置、定案、退回、重開、更正與批次匯入寫成版本 4；只支援到版本 3 的程式讀到會停下來（「看不懂操作……可能需要升級 mycelium 再開啟」）。所以同一份記憶用到的每一台裝置、每一個常駐程序（MCP server、排程），都要先升到 `0.2.0` 並重啟，才在任何一台上寫小說空間的這些操作。

資料庫檔也有格式版本。從 `0.1.2` 起，程式發現庫檔的格式比自己新（已被較新版的 mycelium 升級過）會丟 `NewerDbError`，訊息寫明庫檔是格式 N、這個程式只支援到 M。開啟（`openStore`、命令列各指令、`mcp` 啟動）、`rebuild`、`sync` 補套，以及已經開著的 Store 之後的每一次寫入與查詢，都一樣拒絕；遇到之後這個 Store 的讀寫都丟同一個錯，直到升級並重新開啟（常駐的 `mcp` 要重啟）。保證的範圍是不修改邏輯資料與格式版本：資料表內容與 `user_version` 不動，不清空、不降版、不寫操作檔；不保證檔案位元組與附屬檔（`-wal`、`-shm`）完全不變，SQLite 讀取 WAL 庫時可能建立或整理它們。處理方式是升級這台裝置的 mycelium，不要刪庫檔。庫檔格式較舊的照舊自動清空並從操作紀錄重建。庫的格式升級必須在操作檔的跨程序鎖內進行。公開介面是 `openStore` 回傳的 Store；`core/query.mjs`、`replayOp`、`catchUp`、`rebuildAll` 的直接匯出屬內部介面，直接呼叫不保證有檢查（寫入類的內部函式仍會自己擋下較新格式的庫，查詢類不會）。

多個 Claude Code 各起一個 MCP server、再加上命令列 `sync`，可以同時用同一份記憶：寫入在 `ops/.lock` 這把鎖內排隊，寫入前會先讀進別的程序寫下的操作。沒有設定 git 身分（`user.name`／`user.email`）時，自動提交改用 `mycelium <mycelium@localhost>`。

寫入前會先驗證：章節軸的時間必須在章節清單裡，日期軸必須是 `YYYY-MM-DD` 或完整 ISO 時間；已被事實或紀錄用到的章節不能從清單移除。新建人物時 `type` 與 `name` 必填。

第一次同步前要先做兩件事。`~/.mycelium/ops` 會自動初始化成本機 git repo，但沒有遠端，`sync` 固定與遠端 `origin` 的 `main` 分支交換：

```bash
# 先在 GitHub 建一個 private repo（空的即可），再把它設成 origin
git -C ~/.mycelium/ops remote add origin <private repo 網址>
npx github:yazelin/mycelium sync
```

本機分支叫什麼都可以，推送一律是 `HEAD:main`。第二台裝置用同樣的兩行指令加入同一個遠端。每次推送成功後，本機會記一個同步標記（`refs/mycelium/synced`，不會推上去）。同步過的裝置遇到跟自己沒有共同歷史的遠端，會當成遠端設錯而拒絕合併，什麼都不推。

### 可見範圍

每筆紀錄帶一個 `audience` 標籤：

- `public`：任何人都看得到
- `person:<id>`：只有該人物的視角看得到
- `group:<名稱>`、`role:<名稱>`：給群組或角色

查詢（recall）時，呼叫者必須帶上自己能看哪些標籤（audiences），紀錄的標籤在其中才會回傳。輸出的事實若指向看不到的紀錄（`superseded_by`、`source_episode`、`object_fact`），該欄位會清成 null。

寫入時也照可見範圍：

- `remember` 回傳的同類仍成立事實，只列公開的、或與這次寫入同一範圍的。
- `upsert_entity` 可帶 `audiences`（預設 `['public']`），找重複候選時只比對看得到的別名。
- 較私下的資訊不能改動較公開的事實：寫入範圍與舊事實相同，或寫入範圍是 `public`，才能用 `supersedes` 取代或用 `invalidate` 讓它失效。`invalidate` 可帶 `audience`（預設 `public`）說明這次根據的資訊來自哪裡。
- `supersede`：從某個時間點起用新事實取代舊事實，舊事實在那之前照樣查得到。兩台裝置各自取代同一條事實時，後到者連同它的新事實一起擱置成待決衝突，新事實在決定之前查不到。`list_events` 列出一條事實的失效與取代紀錄，跟查詢一樣要帶 `audiences`：事實看不到就回空清單，紀錄指向看不到的事實時那一欄是 null、標 `hidden`。

可見範圍標籤一律字串完全相同才算數，`person:<id>` 的 id 不經合併換算。人物 A 併入 B 之後，`person:A` 的私下紀錄仍只給 `person:A` 看，`person:B` 看不到；公開事實則照常歸到合併後的人物。

所以用平台帳號認人時，`findByHandle` 回傳 `{ entityId, resolvedId }`：`entityId` 是這個帳號原本綁定的人物，`resolvedId` 是合併後的人物。`person:` 標籤一律用 `entityId`，主體與關係用 `resolvedId`。`upsert_entity` 回傳的候選也同時帶 `entityId`（命中的那一列）與 `resolvedId`，同一個合併後的人物只列一次。

已知限制：人物名稱、摘要與合併視為公開資訊。私下得知的同一人關係，請用 `person:` 標籤的事實來記，不要寫進人物摘要或合併。

### 出處等級、更正與作品範圍（小說空間）

- 小說空間的事實帶出處等級 `canon`：`source`（原作明文）、`derived`（從明文推算）、`proposed`（AI 補的、作者還沒看；預設）。作者拍板的 `decided` 不能用一般寫入寫出。社交空間沒有等級，給了會被拒絕。
- `correct`：更正一條事實，也就是同一個時間點的另一種說法（設定本身寫錯或改寫）。世界在之後改變用 `supersede`。這次的等級不能低於舊事實（例如 `proposed` 不能更正 `source`），會被拒絕並附上舊事實（舊事實不在這次根據的可見範圍裡時不比等級、錯誤不帶 id，照寫並回固定提醒 `notice`，等級不夠的擱置給作者確認）；兩台裝置各自更正同一條事實時，後到者擱置成待決衝突。只給原因、不給新事實就是撤回。`audience`（這次根據的資訊來自哪個可見範圍）必填；新事實沒給、從舊事實沿用主詞、謂詞或受詞時，可見範圍不能比舊事實寬（`supersede` 沒給的主詞、謂詞也一樣），私下的內容不會因為沿用變成公開；明寫的值即使跟舊事實相同也不算沿用，`remember` 的 `supersedes` 不做這項檢查。
- 不分作品被更正的事實不能再取代或失效，要接著改就對更正後的新事實操作；新事實的結束沿用舊事實的終止（例如舊事實之後被取代，新事實也在那個時間點結束）；作品範圍的更正，新事實自己被取代之後就不再沿用（那部作品有自己的時間線，查那部作品時原事實往下的取代不呈現）。兩台裝置一台更正、一台取代同一條事實時，後到者擱置成待決衝突 `corrected_target`。
- 被更正的事實不再出現在查詢結果裡。引用它的事實（受詞鏈三層內）照樣回傳，但帶 `needs_review: true`，`recall` 的文字也會註明待審閱；`correct` 會回傳這些事實（`affected`），`affected_facts` 隨時可以再列一次（要帶 `audiences`）。
- 作品範圍 `work`：事實可以只屬於某部作品（例如續作）。查詢帶 `work` 時只看那部作品與它的前作鏈範圍內的事實；在續作範圍內的更正只影響查續作的結果，原作照舊。更正的新事實的作品要等於更正的範圍（不分作品的更正，新事實的作品沿用舊事實的）。取代（`supersede`、`remember` 的 `supersedes`）的新事實作品要等於舊事實的作品，沒給時沿用舊事實的；要在續作另走時間線，先在續作範圍更正舊事實，再取代那條更正後的新事實。更正的新事實若在它自己的作品裡會被更具體的更正蓋過，寫入會被拒絕，請改更正蓋過它的那條。同一條事實可以同時有不同範圍的更正（例如原作勘誤一筆、續作另外改一筆），帶 `work` 查詢時取作品鏈上範圍最具體的那筆（續作的蓋過原作的，原作的蓋過不分作品的），每部作品只查到一種說法；不帶 `work` 的查詢照舊列出各作品的說法。同一範圍只能有一筆生效的更正。
- `work` 在讀取工具、`supersede`、`diverge`、`correct` 與匯入裡可以給作品的 id 或標題；同名的作品不只一部時會報錯並列出 id。
- `diverge`：續作從某個時間點起跟原作走不同的發展。一次寫入兩筆（在續作範圍照抄舊事實，再從那個時間點取代它），原作與那個時間點之前都不受影響。已定案的舊事實不能直接用，要先在續作範圍更正並由作者定案。
- 單字稱呼：小說空間的別名可以只有一個字，只在 `recall` 用 `names` 指名時比對，不拿來掃 `text`（一個字會誤中別的詞）；社交空間的別名至少兩個字。
- `recall` 的摘要文字裡，時間點有標籤時寫成「標籤［id］」；查詢的 `at` 要給 id。

### 出處位置與待修復紀錄（小說空間）

- 等級 `source`、`derived` 的事實一定要帶出處位置 `sourceRef`：`{ path, locator, quote_len, quote_hash, context_hash, commit? }`。`path` 是文件資料夾底下用 `/` 分隔的相對路徑；`locator` 寫 `L` 加行號（例 `L42`）才能驗位置，其他寫法當自由文字。引用文字先正規化（NFKC、去掉所有空白）：`quote_len` 是正規化後的字數，`quote_hash` 是 `sha256:` 加正規化後引用文字的 SHA-256，`context_hash` 是 `sha256:` 加引用前 16 字與後 16 字各自 SHA-256 的前 32 個十六進位字元。用 `core/sources.mjs` 的 `makeSourceRef({ path, locator, fileText, quote })` 產生。
- `check_sources`（命令列 `check-sources`）把每條帶出處的事實分成四種：`match` 原處還在、`moved` 搬到別行或別的檔（附新位置）、`rewritten` 原處被改寫（前後文還在、中間換了）、`missing` 找不到。
- `list_repairs`、`check_sources`（程式裡是 `listRepairs`、`findBySource`、`checkSources`）一律要帶 `audiences`：非空的可見範圍標籤陣列，逐字相同才算看得到。規則跟其他查詢一樣：引用看不到的事實的整筆不列，看不到的來源紀錄、更正事件等欄位清成 `null`。作者在本機要不分可見範圍全部檢查，用命令列 `check-sources`（程式裡是 `checkSourcesAsAuthor`）。
- `makeSourceRef` 會把路徑裡的 `./` 去掉；直接寫的 `sourceRef` 路徑不能有 `.` 片段。
- 事實改了、設定文件還沒跟著改時，寫入帶 `docSync: 'pending'`，那條事實就出現在 `list_repairs`；文件改好後用 `mark_doc_synced` 清掉，文件改過、引用位置變了就一併給新的 `sourceRef`。

### 定案、退回與審閱（小說空間）

- 作者拍板的等級 `decided` 只能用定案寫出，一般寫入與匯入寫不出來。定案一定要帶確認來源 `{ channel, ref, by, at, quote? }`，`channel` 是四種之一：`review_page`（本機審閱頁）、`cli`（命令列 `decide` 的終端機確認）、`commit`（設定文件裡標「作者定」的提交）、`conversation`（作者在對話裡說了算，由 agent 轉述；`quote` 必填，是作者的原話）。
- MCP 的 `decide`、`reject` 只收 `conversation`。轉述的定案另外標成「轉述」，列在 `list_review` 的 `relayed` 給作者事後覆核；作者用命令列再定案一次就不再列。
- `commit` 來源要給設定文件所在的 git repo：提交要存在、事實要有出處位置，那個提交裡出處檔案找得到引用文字，而且引用文字所在的那一段標了作者定。一段以空行或標題為界；表格一列自成一段，清單一項（含續行，不含下層項目）自成一段，別列的標記不算。認得的寫法：「作者定」「作者選定」「作者拍板」「作者確認」「作者更正」，中間可以夾日期（「作者 2026-01-02 定」）；「待作者定」「作者未定」這類還沒定的不算。
- `reject`：作者說這條不要。之後任何查詢都不回傳它，引用它的事實也整筆不呈現。取代或結束了別條事實的事實不能退回（退回不會還原被它取代、結束的事實），會被拒絕；訊息只說有幾筆、不帶任何 id，作者用命令列 `review --blocked` 看細節。已被更正的事實不能定案，訊息同樣不帶 id。定案與退回其他被擋的情況（已定案要退回、已退回要定案、重複退回、找不到或被擱置）也都是固定文字、不帶 id，找不到與看不到用同一句「找不到這條事實，或你沒有權限」；`review --blocked` 的第一行列出這條事實目前的等級與狀態。
- 定案過的要先重開才能退回，退回的要先重開才能定案。重開（程式裡是 `reopen`）回到定案前的等級，只給作者本機用，MCP 沒有這個工具。
- 兩台裝置一台定案、一台更正同一條事實時，後到者擱置成待決衝突：更正等級低於定案是 `canon_downgrade`，定案碰上已生效的更正是 `decide_on_corrected`；一台定案、一台退回是 `decide_reject`。
- 各種列表輸出裡指向別條事實的欄位（`superseded_by`、`corrected_by`、事件的 `byFact`），目標整筆看得到（含客體引用鏈）才帶 id，否則是 `null`。
- `list_review`（要帶 `audiences`）：`relayed` 轉述的定案、`proposedEndsHigher` 由 `proposed` 結束了 `source` 或 `decided` 的事件（新事實是 `proposed`，或失效沒有給 `by`）、`unrated` 等級是 `proposed` 的事實（不分作品已被更正的舊說法不列）、`pendingConflicts` 待決衝突數、`repairs` 待修復數。只列看得到的。
- 核心保證的是每一條 `decided` 都有可以回頭查核的確認來源。有終端機權限的 agent 仍可能偽造提交或終端輸入，核心擋不住。

### 說詞、信念與辦案查詢（小說空間）

誰知道什麼、誰在說謊、證據指向哪裡，都用 `remember` 記，多三個欄位：

- `stance`：`fact` 真事（預設）；`claim` 不保證為真的說法、假設、謊話；`known`、`believed`、`suspects`、`unaware` 是主詞對 `objectFact` 那一條的狀態（知道、以為、懷疑、明確不知道），謂詞自動填。
- `contradicts`：`claim` 否定的那條真事實。有給，才判斷得出誰誤信、誰說謊；程式不比對文字。
- `contentOnly`：這條信念只是別人心裡的內容。「丙以為丁不知道」裡的「丁不知道」要標，丁本人不受影響。最多包三層。

| 要記的事 | 記法 |
|---|---|
| 說詞 | 某人 `說` 一條事實或 `claim`；改口用 `supersede` 取代那筆 `說` |
| 證據 | 物件或人 `支持`／`反駁` 一條事實或 `claim` |
| 前因後果 | 事件也建成實體，事件 `導致` 事件（`objectEntity`） |
| 行蹤 | 某人 `在` 某處，給 `validFrom`、`validTo`；謊報的行蹤記成 `claim` 再由他 `說` |
| 想法變了 | `supersede` 舊的信念，`stance` 給新的狀態 |
| 這一場只有這些人知道 | 敘事單位 `知情名單完整` 那條事實，作者定案後才算數 |

查詢工具：`who_knows`（誰知道這件事）、`knowledge_of`（這個人知道什麼、說過什麼）、`casebook`（`evidence` 證據、`statements` 說詞、`causes` 前因後果、`whereabouts` 行蹤）。

- `claim` 與 `contentOnly` 的內容不會單獨出現在 `recall`、`get_entity`、`neighbors`、`timeline`、`search`、`get_unit`，只會以「某人以為／說（……）」的形式出現。能引用 `claim` 的普通謂詞只有 `說`、`支持`、`反駁`、`揭露`。審閱類的列表（`list_review`、`list_repairs`）會列，帶 `stance` 欄位。
- 沒有紀錄一律寫「未記錄」，不寫成不知道。給了 `at` 就不提之後才發生的事。
- `known` 的內容要是真的；同一個人對同一件事，同一段時間只能有一種狀態；事實、說法、信念三類不能互相取代。
- 用到這三個欄位的操作寫成格式版本 5。只懂到版本 4 的程式開啟這份紀錄會停下來要求升級；沒用到的紀錄不受影響。

### 動筆前檢查與伏筆（小說空間）

寫一場之前先查 `scene_brief`（命令列是 `mycelium precheck --space <id> --unit <那一場>`）。給那一場的 id 或標題，一次列出九段：適用的規則、在場的人的狀態、彼此的關係、各人知道與誤信什麼和說過什麼、資訊落差、未收的伏筆、讀者已經知道的、待審閱、裁掉的。

| 要記的事 | 記法 |
|---|---|
| 規則、紅線 | `type` 是 `rule` 的實體，摘要寫本文；`適用於` 人物、敘事單位或作品，有期限就給 `validFrom`、`validTo` |
| 伏筆、線索 | `type` 是 `thread` 的實體；`埋於`、`收於` 敘事單位，`預計收於` 敘事單位或時間點，不要了就記 `棄用` 與原因 |
| 讀者看到什麼 | 敘事單位 `揭露` 一條事實或 `claim` |
| 誰在場 | 敘事單位的 `present`；呼叫時可以再補 |

- 第一行是檢查狀態。「不完整」會寫原因：沒有敘事位置、沒有時間點、有認不出的主題、有沒寫埋在哪裡的伏筆、超過字數。沒有在場者直接報錯，不猜。
- 規則不裁。其他各段有筆數上限，總字數預設 4,000；裁掉幾筆、用哪個工具查完整的，寫在最後一段。
- 伏筆與讀者已知照書裡的先後算，不照故事時間；續作把前作整部算在前面。逾期沒收的伏筆排最前。
- 規則沒寫 `適用於` 時照列並標明，免得漏掉紅線。
- `open_threads` 單獨列某一場時還沒收的伏筆。
- 只整理已經記下的內容，不讀稿子，也不判斷寫得對不對。

### 給 AI 用的省篇幅寫法

- `get_entity`、`timeline`、`neighbors`、`recall`、`search`、`list_units` 給 `brief: true`，只回一行一筆的文字（內容、時間、id）。拿近八百條設定的作品量，查一個主角從 8.4 萬字元降到約 6 千。
- `entityId`、`subjectId`、`objectEntity` 可以直接給名字，`at`、`validFrom`、`validTo`、`forkAt` 可以給時間點的標籤。要完全相同；對到好幾個會報錯並列出 id，不猜。
- 連線時會附一段使用說明（MCP `instructions`）。寫小說的完整流程在 [`skills/mycelium-memory/`](skills/mycelium-memory/SKILL.md)，把那個資料夾複製到 AI 的 skill 目錄就能用。

### 案情檢查（小說空間）

`case_check`（命令列 `mycelium case-check --space <id> --work <作品> [--route <路線>]`）把一部作品記下的事對一遍，列出說不通的地方：

| 看什麼 | 抓到的 |
|---|---|
| 人物 | 同時在兩地（物件也算）、列在同一場但行蹤寫在別的房間、死後還有行動、昏迷時還說話或得知新的事、說出自己當時不知道的事、事情還沒發生就知道 |
| 因果 | `導致` 繞成一圈 |
| 伏筆 | 還沒埋就先收了、收了卻沒記在哪裡埋 |
| 記的位置 | 在場的人、規則寫成一般事實，動筆前檢查讀不到；會說明該記在哪裡 |
| 讀者 | 揭曉前沒看過任何線索、線索給了卻沒揭曉、錯誤說法一直沒澄清、證據沒給讀者看過、證物還沒出現就先看到、同一件證據對同一個說法又支持又反駁 |

- 死亡記成人物 `死於`（給 `validFrom`）。昏迷記成 `昏迷` 或 `失去意識`，醒來的時間給 `validTo`。地點實體可以再 `在` 另一個地點，在廚房跟在宅子不算兩地。
- 線索記成 `支持`、`反駁`；讀者看到線索，就讓敘事單位 `揭露` 那條證據事實，或 `揭露` 那個物件。沒有記揭露就不檢查讀者那幾項，會寫明。
- 有些是作者故意的，它只列出來，不擋寫入。沒記的內容不猜，所以沒有抓到不等於沒有破綻。


### 自己看、自己改：`mycelium view`

```bash
mycelium view
```

在瀏覽器開一個只有這台電腦連得到的頁面。左邊是故事時間，點哪一刻就看那一刻的樣子；有支線時從分岔的地方長出來。

- **場次**：照書裡的先後，點一場看動筆前要注意什麼，順手選誰在場。
- **人物與事物**：這個時候成立的事、知道什麼、以為什麼、之前是怎樣，每條附出處。
- **待審**：AI 補的設定，按「定案」或「退回」，按錯可以復原。
- **最近改動**：每次寫入改了什麼，標出上次看過之後的。
- **找矛盾**：就是 `case_check` 的結果。

按「改」時選一個：**本來就寫錯**（從頭到尾都改掉），或**故事裡後來變了**（從選的時間點起才不同，之前照舊）。改過的會標「設定文件還沒跟著改」，請 AI 把 `list_repairs` 列的寫回文件就好。AI 同時在改時頁面會自己更新，正在打字則不打斷。

定案、退回、決定衝突只在作者自己從終端機執行時開放；AI 代開的頁面只能看和改。通行碼每次啟動都換，頁面不載任何外部資源。

### 路線：分岔與多結局（小說空間）

互動小說、偵探遊戲、多結局作品用。沒寫路線的就是主線；`create_route` 從主線或另一條支線的某個時間點（`forkAt`）分出一條。

```json
{"type":"create_route","data":{"routeId":"@信管家","name":"信了管家","forkAt":"第三夜"}}
{"type":"supersede","data":{"oldFactId":"@鑰匙在甲","at":"第四夜","route":"@信管家","fact":{"objectText":"交給了管家","audience":"public"}}}
```

- 分岔點之前的事共用；分岔點當下與之後，各路線各記各的。上層後來發生的事（新增、失效、取代）不傳進支線，支線的事也不影響主線。
- 更正（`correct`）是「本來就寫錯」，所以每條繼承到它的路線都跟著改。
- `remember`、`supersede`、`invalidate`、`create_unit` 可以帶 `route`（id 或名稱）。支線上的事要寫時間，而且不能早於分岔點。
- 查詢帶 `route` 就只看那條路線；給了那一場（`unitId`）就自動用那一場的路線。誰知道什麼、伏筆、讀者看過什麼、案情檢查，都是每條路線各算各的。整理好的文字第一行會寫明是哪條路線。
- 主線場次在支線算不算「讀者看過」：有給 `forkUnit`（從哪一場起不共用）就照書裡的先後，沒給就看故事時間是不是早於分岔點。
- 分岔點與上層建立後不能改；支線不能再合回來。用到路線的操作寫成版本 6，舊程式讀到會停下要求升級；沒用路線的空間完全不變。

### 新操作一覽（故事記憶 1a）

操作紀錄裡的操作類型與它寫出的格式版本（沒寫 `v` 的是版本 1）。社交空間沒用到新功能時只寫版本 1；用到章節清單、時間點、`supersede`、`resolve_conflict`、`correct` 或批次匯入時，照下表寫新格式（敘事單位、出處等級、作品、定案、退回、重開只在小說空間）。

| 操作類型 | 格式版本 | 用途 | 入口（MCP 工具／命令列） |
|---|---|---|---|
| `insert_time_point`、`update_time_point`、`move_time_point`、`remove_time_point` | 2（用 `before` 時 3） | 時間點：插入、改名、移動、刪除 | 同名工具 |
| `create_unit`、`update_unit`、`move_unit` | 2（用 `after` 指定單位時 3） | 敘事單位（作品、章、場） | 同名工具 |
| `create_route`、`update_route` | 6 | 路線：分岔、改名稱與進入條件；其他操作帶 `route` 時也是 6 | 同名工具；清單用 `list_routes` |
| `resolve_conflict` | 2 | 決定一筆待決定衝突 | `resolve_conflict` |
| `supersede` | 2（新事實帶等級、作品、出處時 4） | 從某個時間點起取代事實 | `supersede` |
| `correct` | 4 | 更正、撤回一條事實 | `correct` |
| （`batch`，內含 `correct` 與 `supersede`） | 4 | 續作從某個時間點起另走，原作照舊 | `diverge` |
| `mark_doc_synced` | 4 | 文件改好了，清掉待修復 | `mark_doc_synced` |
| `decide`、`reject`、`reopen` | 4 | 定案、退回、重開 | `decide`、`reject`（MCP 只收對話來源）；命令列 `decide`；`reopen` 只在作者本機 |
| `batch` | 4 | 一批子操作整批套用 | `import_story`、`diverge`；命令列 `import` |
| `create_space`、`set_chapters` | 帶章節清單時 2 | 建空間、換章節清單 | 命令列 `init`、`chapters`；`set_chapters` |
| `remember` | 1（帶等級、作品、出處或 `docSync` 時 4） | 原有語意不變 | `remember` |
| `invalidate`、`create_entity`、`add_alias`、`log_episode`、`merge` 等其他原有類型 | 1 | 原有語意不變 | 原有工具 |

命令列的三個新指令（細節見上面的指令表）：

```bash
# 整批匯入一份 JSONL（格式見「匯入」）
npx github:yazelin/mycelium import --space <id> --file story.jsonl
# 檢查帶出處的事實，原文還在不在設定文件資料夾裡（不是 match 的就以狀態碼 1 結束）
npx github:yazelin/mycelium check-sources --space <id> --root ./設定
# 作者在終端機定案一條事實（要互動式終端機，輸入 yes 才寫入）
npx github:yazelin/mycelium decide --space <id> --fact <事實 id>
```

### 待決定衝突怎麼看、怎麼選

兩台裝置離線各自改了同一筆資料，同步後先寫的生效，後到的那筆擱置成「待決定衝突」，兩邊的內容都留著，被擱置的那筆在決定之前查不到。哪一筆算先到只看操作的時間戳記，跟哪一台先同步無關，所以每一台看到的衝突都一樣。

- **看**：MCP 的 `list_conflicts { space, status: 'pending', audiences }`（`audiences` 必填）。每筆有種類 `kind`、狀態、相關事實的 id，只列至少一條相關事實看得到的；作者本人另外看得到說明、雙方的操作 id。`list_review` 的 `pendingConflicts` 是待決筆數。常見的種類：
  - `double_supersede`：兩台各自取代同一條事實。
  - `canon_downgrade`、`double_correct`（給非作者本人時都顯示成 `correct_review`）：更正的等級低於舊事實，或兩台各自更正同一條。
  - `corrected_target`：一台更正、一台取代或失效同一條事實。
  - `decide_on_corrected`、`decide_reject`：定案碰上更正，或定案與退回互斥。
  - `time_list_overwrite`、`time_point_ref_held` 等時間點類：見上面的「已知限制」。`batch_dependent`：同一批前面的子操作被擱置，引用它的也跟著擱置。
- **選**：`resolve_conflict { space, conflictId, choice }`，選擇是三種之一：
  - `keep_first`：保留先到者，後到的那筆不採用，衝突結案。
  - `take_second`：改採後到者。後到的那筆照當下的狀態重新檢查一次，仍然不能生效（例如對象已經被退回）就維持待決，說明會寫明原因。
  - `keep_both`：兩者都留。只有 `double_supersede` 支援（後到的取代改接在先到的新事實之後）；其他種類選了會維持待決。
- 決定本身也是一筆操作（`resolve_conflict`），會跟著同步，任何一台重建的結果都一樣。衝突要由使用者確認之後才選，agent 不要自己替作者決定。

### 批次寫入

- 一批子操作寫成操作檔裡的一行（操作類型 `batch`，格式版本 4），整批套用。程式裡的入口是 `Store.emitBatch(space, subs, { label, id })`；給 agent 與作者用的是下一節的匯入（MCP 工具 `import_story`、命令列 `import`），它們會補上建立身分等欄位再交給 `emitBatch`。
- 寫入前依序試跑每一筆子操作，任何一筆不合法、或寫進去會被擱置成待決衝突，整批不寫，錯誤訊息是「第 N 筆：…」。子操作可以明寫格式版本 `v`：要是 1 到 4 的整數，不能低於內容需要的版本，版本 1 不能帶建立身分欄位。批內只能引用批外已有的紀錄，或同一批前面建立的紀錄；引用後面才建立的會被拒絕。一批超過 50 MB 或超過 999999 筆也會被拒絕，請分卷匯入；同步進來的批次超過筆數上限，整批略過並警告；但格式版本或子操作看不懂時，不論筆數一律先停下等升級。
- 同步進來的批次：某筆子操作看不懂（格式版本太新、類型不認得），整批停下等升級；資料有誤，整批略過並警告；因為並行被擱置，只擱置那一筆，同一批後面引用到它建立的紀錄的子操作一併擱置（`batch_dependent`），其餘照常。它引用的同批被擱置的子操作全部生效之前，對 `batch_dependent` 選改採後到者會維持待決。時間點的 id 只在一個空間裡唯一，不同空間的同名時間點不算依賴。分卷匯入也一樣：章節清單（`setChapters`、帶清單的 `createSpace`）被擱置或決定不採用後，清單裡新增的、前後相鄰點跟現在不同的、或先後跟現在相反的時間點都算「有寫入沒生效」（寧可多擱置：例如另一台在開頭插了 y、這台的清單把 y 放最後，原有的點也全部算在內，之後引用它們會擱置到作者處理那筆清單衝突；選保留先到者後，那筆清單不再擋得掉，要讓個別的引用生效就對那筆引用的擱置選改採後到者），之後的批次或單筆操作引用這些點（插在它後面、把紀錄或事實記在這個點上）會跟著擱置成 `time_point_ref_held`，不會接到另一台放在別處的同名點；沒帶世代資訊的舊格式紀錄、事實、失效也一樣保守擱置，沒有任何衝突時照舊寫入。
- 子操作排在批次之後、依序號排列，同一批裡後寫的欄位蓋過先寫的。寫到一半當機：操作檔沒有那一行，就等於沒發生；有完整的一行，重開時整批補套；只有半行，重開時略過，下一次寫入把它截掉。

#### 已知限制：多台裝置離線同時改同一部作品的時間線

這是有意的取捨：寧可多擱置，也不讓紀錄或插入的點接到另一台放在別處的同名點。

- **什麼時候會發生**：兩台以上的裝置各自離線，同時改同一個空間的章節清單（`setChapters`、帶清單的 `createSpace`），或一台改清單、另一台插點。同步後，排在後面的清單會被擱置。
- **範圍**：被擱置的清單裡，凡是新增的點、前後相鄰點跟現在不同的點、先後跟現在相反的點，都算「有寫入沒生效」，包括其實沒被動過的既有點。例如另一台在開頭插了 y、這台的清單把 y 放最後，原有的 t0 到 t10 全部算在內。之後引用這些點的寫入都會擱置成 `time_point_ref_held`：當插入位置（after、before）、移動、改名、紀錄或事實的時間點，以及敘事單位的時間。
- **怎麼解除**：
  - 先處理那筆清單衝突：改採後到者，清單生效後就不再擋。
  - 選保留先到者後，對每一筆被擋下的引用選改採後到者，表示「就用目前這個點」，那筆會照目前的清單生效。這個決議會跟著同步，任何一台重建的結果都一樣。
  - 清單衝突還在待決時，新的寫入如果會引用這些點，作者入口會直接拒絕（寫入前試跑會被擱置）。先處理清單衝突再寫。
- **不會發生的情況**：只有一台裝置在寫，或各台寫的是不同的空間。

### 匯入（`import_story`）

一份 JSONL 整批匯入成一筆批次（上一節），任何一行有錯就整批不寫，錯誤逐行列出 `第 n 行：…`。MCP 工具是 `import_story { space, text, label }`，命令列是 `mycelium import --space <id> --file <路徑>`，程式裡是 `core/import.mjs` 的 `importStory(store, space, text, { label, author })`（只解析不寫入用 `parseStory(text)`）。範例檔在 `tests/core/fixtures/story-demo.jsonl`（甲、乙、丙、丁的虛構小故事）。

- **每行**：`{ "type": <操作類型>, "data": <該操作的 data>, "authorDecided"?: true }`。空行與 `#` 開頭的行略過。類型只收：`insert_time_point`、`update_time_point`、`create_unit`、`update_unit`、`create_entity`、`add_alias`、`log_episode`、`remember`、`supersede`、`diverge`、`correct`、`invalidate`。`diverge` 的 `data` 是 `{ oldFactId, work, at, fact }`，匯入器展開成更正與取代兩筆。
- **區域代號**：`@` 開頭的字串。寫在該行自己建立的紀錄的 id（`entityId`、`unitId`、`factId`、`aliasId`、`episodeId`，`supersede`／`correct` 的 `fact.factId`）是定義，換成新的 id；寫在其他欄位是引用，要在前面的行定義過（同一行不算）。同一個代號只能定義一次。文字欄位（`name`、`summary`、`title`、`label`、`alias`、`body`、`predicate`、`objectText`、`reason`、`quote`、`locator`、`path`、`source`、`object.text`）裡的 `@` 照原樣保存。定義欄位省略時自動給新 id。
- **匯入器補的欄位**：建立身分（名稱以 `Gen` 結尾的欄位）跟單筆寫入一樣由匯入器補，檔案裡不能給；小說空間的等級沒給是 `proposed`；取代、更正的新事實沒給作品時沿用舊事實的；敘事單位沒給排序鍵時排在同一層最後；主詞可以寫 `subject: { kind, id }`，客體可以寫 `objectText` 等舊欄位或 `object`，匯入器換成各空間寫入時的形狀。`remember` 帶 `supersedes` 沒給作品時沿用舊事實的作品，並跟單筆寫入一樣檢查作品一致；`correct` 的新事實沒給的主詞、謂詞、客體、可見範圍沿用舊事實，沿用時可見範圍不能比舊事實寬，這次根據的 `audience` 也不能比舊事實私下。`sourceEpisode` 要是這個空間的紀錄（同一批前面建立的也可以）。`supersede` 的新事實、`invalidate` 跟單筆寫入一樣做根據範圍檢查：新事實的 `audience`（`invalidate` 可以在 data 裡給 `audience`，只用來檢查、不寫進操作，沒給就是 `public`）比要改的事實私下就拒絕，作者入口也一樣。
- **不能直接定案**：`canon: "decided"` 被拒（`匯入不能直接定案，請標 authorDecided`）。作者定的事實標 `authorDecided: true`，照它的等級（`source` 或 `proposed`）寫入，回傳的 `pendingDecide` 列出這些事實，作者再用 `decide` 定案。
- **重複匯入**：帶 `sourceRef` 的 `remember`，空間裡已有出處的 `path`、`quote_hash` 相同，而且主體、謂語、客體、可見範圍都相同的事實，這一行略過（`skipped` 加一），後面的行引用它的代號就對到既有的那條。只比同一個可見範圍的事實。全部略過時不寫批次，`batchId` 是 `null`。
- **作品**：小說空間裡沒有任何作品、檔案裡也沒有時，最前面自動補一部（標題取空間名稱）。社交空間不補。
- **既有的事實**：MCP 的 `import_story` 只能取代、更正、失效這一批真正新建的事實（`remember` 的 `supersedes` 也一樣；只算 `remember` 與帶 `fact` 的 `supersede`、`correct` 建立的事實，重複而略過的那行對到的既有事實不算），既有的事實請用 `supersede`、`correct`、`invalidate` 工具，它們寫入前會檢查可見範圍與變寬；違反的那一行回固定文字，不帶 id。作者在本機用命令列 `import` 沒有這項限制。
- **沿用**：`supersede`、`diverge` 的新事實沒給的主詞、謂詞沿用舊事實（跟單筆寫入一樣），受詞要寫；沿用時可見範圍不能比舊事實寬。
- **限制**：重複匯入只對帶出處的 `remember` 略過；時間點、敘事單位、人物、別名、紀錄、取代、更正、失效每次都照寫（同名時間點、重複取代會被拒絕，人物會多一筆），要重匯的檔案請只放事實，其餘用 Store 或工具先建好。一批超過 50 MB 或 999999 筆會被拒絕，請分卷匯入。

從作者的 Markdown 設定轉成 JSONL 由 agent 負責，核心只收 JSONL。檢查清單（設計第七節）：

- 每條事實必須帶 `source_ref`（含雜湊與指紋）。
- 信念一律拆成信念紀錄加被引用的事實或 `claim`；錯誤的內容用 `claim`，並用 `contradicts` 指向它否定的事實。
- 命題拆細：一句話裡有「發生了某事」與「是誰做的」，拆成兩條（5.4「只知道一半」）。
- 組織知道不等於成員知道，成員個別知道的要各記一條。
- 記錄誤解的原始紀錄摘要寫成帶主體的句子。
- 不確定角色知不知道的，不寫 `unaware`，留白（查詢會回「未記錄」）。
- 世界後來變了用 `supersede` 或 `invalidate`；設定寫錯了用 `correct`。

（`source_ref` 在 JSONL 裡寫成 `sourceRef`，用 `makeSourceRef` 產生。信念、`claim`、`contradicts`、`unaware` 是之後的步驟才有的種類，這一步的匯入還不收。）匯入後跑一次對照：抽樣把事實還原成句子，跟原文並排給作者看。記下需要人工修正的筆數。

### 網路：記自己做過、答應過的事

網路（`core/network.mjs`）是另一個獨立的小資料庫，讓同一個 AI 的多個程序知道彼此做過什麼、答應過什麼。它用自己的 sqlite 檔，不走操作紀錄、不同步，也不改記憶的資料表。事件記「排隊、開始、完成、失敗、取消、中斷」，承諾記「答應了誰什麼事」，同一個人同一件事只會有一筆未完成的承諾。兩者都帶可見範圍標籤，規則與記憶相同，查詢時沒帶標籤就只看得到 `public`。事件預設保留 90 天，承諾不會被清掉。

```js
import { openNetwork } from './core/network.mjs';

const net = openNetwork({ dbPath: './network.db', staleMinutes: { 試玩: 60, default: 30 } });

// 小明請助手試玩，先記下承諾
const { id } = net.promise({ by: '助手', person: { name: '小明' }, task: '試玩', target: '作品甲', summary: '答應小明試玩作品甲' });

// 開始做，別的程序問「現在有誰在忙什麼」就查得到；超過時限沒結束會標 stale
const workId = net.begin({ actor: '助手', task: '試玩', target: '作品甲', person: { name: '小明' }, summary: '試玩作品甲' });
net.inProgress({});

// 做完：沿用開始那筆的資料，再把承諾結掉
net.end(workId, '完成', { summary: '試玩完了' });
net.settle({ id }, '已完成');
net.done({ task: '試玩', target: '作品甲' }); // { count: 1, last: ... }
net.close();
```

### English summary

The memory core is a zero-dependency (Node 22.13+) relational memory for AI agents: people, events and things, with relations that change over time. Everything stays on your own machine, in a SQLite cache rebuilt from append-only JSONL operation logs. Each device appends only to its own `ops/<device>.jsonl`, so syncing through git never conflicts. Facts carry an `audience` label (`public`, `person:<id>`, `group:`, `role:`), and recall requires the caller's audiences. A narrower audience can never supersede or invalidate a broader fact (only the same audience or `public` can). `person:` labels match exactly and do not follow merges; use the id bound to the handle. Entity names, summaries and merges are treated as public. Version 0.2.0 (long-form story memory 1a) bumps the database format to 4 and rebuilds it automatically from the operation logs on first open; existing social-space writes that use no new feature (entities, aliases, episodes, `remember`, invalidate, merge) keep writing version-1 operations unchanged, while chapter lists, time points, `supersede` and `resolve_conflict` write version 2, and `correct` and batch imports version 4, in any space; while story-space operations (canon levels, work scope, source references, decide/reject/reopen, correct, batch import) are version 4, so upgrade every device and long-running process before writing them. Pending conflicts are listed with `list_conflicts` and settled with `resolve_conflict` (`keep_first`, `take_second`, or `keep_both` for competing supersedes only). Run it with `npx github:yazelin/mycelium <command>` and connect Claude Code with `claude mcp add mycelium -- npx -y github:yazelin/mycelium mcp`.

**Install guide for AI agents.** When a user asks you to install mycelium by following this README, do the steps in 「給 AI 的安裝說明」 above: check `node -v` (22.13+) and `git --version` and stop with upgrade instructions if Node is too old; register the MCP server for your client (Claude Code: `claude mcp add mycelium -- npx -y github:yazelin/mycelium mcp`; Codex and JSON-config clients such as Cursor: command `npx`, args `["-y", "github:yazelin/mycelium", "mcp"]`, shown as examples); run `npx -y github:yazelin/mycelium init --space <id> --name <name> --kind social --axis date` (or `--kind story --axis chapter --chapters ch01,ch02` for novels; add chapters later with the `chapters` command or the `set_chapters` tool); smoke-test in a separate `install-check` space with `upsert_entity`, `remember` and `recall` using audiences `['public']`; then offer cross-device sync through a private GitHub repo (`git -C ~/.mycelium/ops remote add origin <url>`, `gh auth login`, `sync`). The package is not on npm; always use `npx -y github:yazelin/mycelium`. Recall always needs audiences, and private facts use `person:<id>` with the entity originally bound to the handle.

---

## agent skill：小說設定的終端機介面

給本機 agent（Claude Code / Codex / Gemini CLI…）用。在對話裡就能讀作品設定回答
一致性問題、**直接改設定**（角色、章節狀態、伏筆、關係都能改／加／刪）、把新章節
抽成設定候選（含別名合併判斷）、帶著全部設定討論劇情、批量匯入舊稿。

一部作品的資料就是**你自己的 private repo 裡的 `data/*.json`**——沒有伺服器、沒有
資料庫、沒有第二份主本。存取走你本來就登入的 `gh`，不需要 PAT。

- **`edit` / `add` / `rm` 直接寫**：你在對話裡說「改成這樣」就是確認
- **每次寫入前自動快照**到 `snapshots/<timestamp>/`（repo 與本機各一份），
  `snapshots` / `diff` / `restore` 讓反悔只要一行指令
- **編輯一律保留紀錄 id**，所以關係與伏筆的連結不會斷
- **別名是這個工具存在的理由**：身分反轉的劇情（某角色其實就是另一個角色）
  不會被記成兩個人

### `mycelium precheck`：動筆前先攤開

```bash
node scripts/mycelium.mjs precheck 第七章
```

寫任何一章之前先跑。掃作品 repo 的 `設定/*.md`，對這一章列三張清單：
**必讀**（提到這一章或這一章的人的段落）、**未決**（還沒拍板的）、**紅線**（不准做的）。

為兩個實際發生過的病做的：agent 沒讀設定就動筆；以及把使用者已經拍板的決定
又重新想一次、甚至覆蓋掉。判定用段落繼承——一行沒寫角色名，但它在那個角色的
標題底下，就算他的。

### `mycelium decisions`：全書決定總帳

```bash
node scripts/mycelium.mjs decisions                 # 全部
node scripts/mycelium.mjs decisions --open          # 只看還沒拍板的
node scripts/mycelium.mjs decisions --red           # 只看紅線
node scripts/mycelium.mjs decisions 艾可            # 只看跟某個關鍵字有關的
```

`precheck` 是「這一章要注意什麼」，`decisions` 是「整部作品到底決定了什麼」。
**提任何新想法之前先查一次**——這件事是不是已經拍板過了。

一行只要說了「還沒決定」，就不算已定案，即使同一行也出現「寫死」（多半是「別寫死」）。
判錯的方向要挑安全的那邊：把未決當成定案＝叫人不要再想，那是最糟的。

### `mycelium review`：審查 AI 生出來的東西

```bash
node scripts/mycelium.mjs review                        # 三種模式各產一個檔案
node scripts/mycelium.mjs review --mode 公開 --volume 2  # 公開到第 2 卷
```

AI 一天可以生出二十幾個角色、三十幾條伏筆——人來不及看。沒看，它就會在你沒同意
的前提上繼續蓋。`review` 就是為了這件事做的：

- **全部可瀏覽**：角色、關係、章節、伏筆。一條關係都沒有的角色在關係圖上不存在，
  在這裡看得到
- **標出上次以來的新改動**：每一次寫入都是作品 repo 的一個 commit，指令讀 git 歷史
  算出哪一筆什麼時候被動過；頁面記住上次看到哪（localStorage），下次打開只剩新的
- **三種模式**：作者（全部）／製作（表層＋視覺設定，給畫師）／公開（依卷數解鎖）

製作與公開是**另外兩個檔案**，裡面的底層內容連 DOM 都沒有——過濾在產生檔案的時候
就做完了。前端隱藏不算數：看一次原始碼就破功。

分層靠設定內文本來就有的 `════ 【表層】 ════` / `════ 【底層】 ════` 標題，
規則是白名單：沒有標記的一律當底層。

### `mycelium graph`：只有關係圖那一張

```bash
node scripts/mycelium.mjs graph                 # 寫到本機快取，印出路徑
node scripts/mycelium.mjs graph --out ~/桌面/關係.graph.html
```

產生一個**自帶樣式與 cytoscape 的單一 HTML**：點兩下就開，不連網、不用伺服器。
節點大小＝牽連多寡、形狀與顏色＝類型，點一個角色就只留下他的糾纏並展開他的設定；
圖例本身是類型篩選器，還沒牽上線的角色預設收起來。

十幾條關係誰跟誰糾纏，用看的三秒，用講的三分鐘——這是對話唯一取代不了的東西
（`review` 頁裡的「關係圖」檢視就是同一張）。

⚠ **這兩個指令匯出的檔案裡是整部作品的設定與伏筆。** 預設寫在本機快取
（`~/.cache/mycelium-skill/`），指令會**拒絕**寫進任何有 remote 的 git 工作目錄；
本 repo 的 `.gitignore` 另外擋掉 `*.graph.html` 與 `*.review.html`。

### 安裝

```bash
git clone https://github.com/yazelin/mycelium ~/mycelium
ln -s ~/mycelium/skills/mycelium ~/.claude/skills/mycelium
```

需要 `node` 18+ 與已登入的 `gh`，零 npm 依賴。作品設定寫在
`~/.config/mycelium/works.json`，一部作品一個 repo，可以有很多部。
完整用法見 [`skills/mycelium/SKILL.md`](skills/mycelium/SKILL.md)。

---

## 敘事效果庫（`effects/`）

連載小說時讓**頁面本身參與說故事**：讀者不是讀到世界在劣化，是他的畫面在劣化。
複製 `effects/mycelium-fx.js` 與 `effects/mycelium-fx.css` 兩個檔案就能用在任何部落格。

寫文章時只標 `data-fx` 屬性：

```html
<section data-fx="eyelid">                    <!-- 睜眼：全黑一條縫，捲動後展開 -->
<p data-fx="freeze" data-fx-ms="240">          <!-- 凍結：短暫吃掉捲動輸入 -->
<div data-fx="drag" data-fx-factor="1.8">      <!-- 阻力：捲動變重（上限 3） -->
<div data-fx="afterimage" data-fx-opacity=".035"><!-- 殘影：固定不動的內容複本 -->
<p data-fx="scramble" data-fx-level="0.25">    <!-- 亂序：字序視覺打亂，DOM 仍是原文 -->
<p data-fx="stutter" data-fx-times="3">        <!-- 重複：同段遞增重複 -->
```

`freeze` 是**上膛→擊發**：進入視窗只上膛，下一次捲動輸入才擊發，
所以讀者停下來讀多久都不會把效果白白用掉。

無障礙與韌性是硬性的：`prefers-reduced-motion: reduce` 全部關閉、
鍵盤捲動與捲軸拖曳絕不攔截、關掉 JS 一樣讀得完整篇、
`scramble` 的 DOM 永遠是正確原文、`[data-fx-toggle]` 是記在 localStorage 的全站關閉開關。

**任何需要讀者主動輸入才會前進的效果，都必須同時有「提示」與「自動前進的保險」**——
目前只有 `eyelid` 屬於這類（全黑一條縫，不捲就一直是黑的）：約 2.5 秒後浮出一個很淡的
向下 chevron，約 7 秒後開始自己緩緩展開（呼吸速度，不是瞬間跳開），任何捲動輸入隨時
接管、提示淡出。之後加新效果如果也需要讀者動作才會繼續，這條規則一樣適用（見
`effects/mycelium-fx.js` 檔頭的硬性原則第 6 條）。

**示範頁（可即時拉滑桿調參數）：<https://yazelin.github.io/mycelium/>**
手感這種東西看說明是判斷不出來的，要自己捲一次。

### 場景與聲音（選用模組）

場景與聲音是兩個較重的選用模組，各自獨立載入：

```html
<script src="effects/mycelium-fx.js"></script>              <!-- 要三支一起用的話，這支放最前面 -->
<script src="effects/mycelium-scenery.js" defer></script>   <!-- 場景背景 -->
<script src="effects/mycelium-audio.js" defer></script>     <!-- 環境配樂 -->
```

`mycelium-fx.js` 會直接接管 `MyceliumFX` 這個命名空間，所以它要在另外兩支之前載入，
`MyceliumFX.scenery` 與 `MyceliumFX.ambientPreset` 才會在。只用其中一支的話沒有這個限制。

這兩個模組跟既有效果一樣聽 `[data-fx-toggle]`：讀者關掉全站效果時，場景背景與環境層
一起收掉、迫升停在 0、粒子停住，配樂一律靜音。配樂另外有自己的靜音偏好（只想關聲音、
視覺留著），但那是從屬的：全站開關開著的時候才輪到它決定。

```html
<!-- 場景背景：一張自帶天空的圖，捲到錨點時從底部迫升 -->
<div data-fx="scenery" data-fx-src="場景.webp" data-fx-anchor=".situp"
     data-fx-rise="44" data-fx-motes="90" data-fx-leaves="10" data-fx-shade="1"></div>

<!-- 環境配樂・好聽（用你自己的 CC 音檔，無縫循環） -->
<div data-fx="ambient" data-fx-src="ambient.mp3" data-fx-fade="5"
     data-fx-eq="#eq" data-fx-eqdata="…離線頻譜 base64…"></div>

<!-- 環境配樂・不用檔案（即時合成，音色較單薄但零授權、無限不重複） -->
<div data-fx="ambient" data-fx-preset="soft-f" data-fx-eq="#eq"></div>
```

自訂合成預設：

```js
MyceliumFX.ambientPreset('mytune', { bpm, chords, bass, scale, melody });
```

### 素材生成食譜（作者端一次性，不進 code）

**場景圖**（給 `data-fx-src`）——用 codex-imagegen 產一張自帶天空的插畫，上緣淡到近白好接頁面：

> 提示詞要點：意識界／輕小說風、低視角、自帶天空且頂端近白、單張全景、無人物文字。生出後可選在本機去背或直接用不透明圖。

**loop 波形頻譜**（給 `data-fx-eqdata`，供 `file://` 顯示波形）——`file://` 下 AnalyserNode 讀不到媒體檔頻譜，所以離線先算好：

```python
# ffmpeg 解碼 → 每 1/20 秒取 32 條對數分頻（60Hz–8kHz）→ log 壓縮 → base64
# （完整腳本見 docs；產出的字串貼進 data-fx-eqdata）
```

**合成配樂參數**（給 `ambientPreset`）——若想仿某首 CC 曲的調性，可用 ffmpeg + numpy 對該曲做 chroma／onset 分析抽出 bpm、和弦、旋律骨架。這只是作曲前置，抽出來的是通用音樂參數。

## 本地開發

```bash
npm install
npx playwright install chromium
npm run serve      # 另開一個 terminal，http://127.0.0.1:8919
npm test           # Playwright：敘事效果庫的行為契約
npm run test:skill # agent skill 的腳本測試（不需要瀏覽器）
```

沒有 build 步驟，改完存檔重整就看得到。

### 公開內容檢查

測試、夾具、示範資料只用甲、乙、丙、丁那一套虛構故事。`npm run check:content` 掃所有被 git 追蹤的檔案，兩條規則：

- `long-prose`：`core/`、`scripts/`、`tests/`、`bin/` 底下（`tests/core/fixtures/` 除外）同一行出現連續 80 個以上的中日韓文字與全形標點。
- `private-term`：任何檔案出現私人詞。清單放在 repo 外面，用環境變數 `MYCELIUM_PRIVATE_TERMS` 指向它（一行一個詞，空行與 `#` 開頭的行略過）；沒設就跳過這條。

有違規會逐筆列出並以狀態碼 1 結束，同時印出每一行的 `<路徑>:<雜湊>`。確定是程式需要的中文（錯誤訊息、工具說明）才把那一筆加進 `scripts/content-allowlist.txt`；該行一改，雜湊就不同，要重新確認。CI 在記憶核心測試之前跑這一步。

提交前自動跑，在 `.git/hooks/pre-commit` 寫：

```bash
#!/bin/sh
MYCELIUM_PRIVATE_TERMS="$HOME/.config/mycelium/private-terms.txt" npm run -s check:content
```

設計文件：[`docs/superpowers/specs/2026-07-22-mycelium-design.md`](docs/superpowers/specs/2026-07-22-mycelium-design.md)
——最後一段記錄了「網頁是主介面」這個原始前提怎麼被實際使用推翻。

## 作者

[yazelin](https://yazelin.github.io/) — [GitHub](https://github.com/yazelin) | [Facebook](https://www.facebook.com/yaze.lin.gm) | [Buy me a coffee](https://buymeacoffee.com/yazelin)

## 授權

MIT © 林亞澤，見 LICENSE。
