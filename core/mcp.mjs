// MCP server：stdio、換行分隔的 JSON-RPC 2.0。stdout 只寫 JSON-RPC 行，日誌一律走 stderr。
import readline from 'node:readline';
import { checkSources } from './sources.mjs';
import { importStory } from './import.mjs';

const VERSION = '0.2.0';
const AUD_READ = "audiences 必填。公開場合只給 ['public']；跟某人私下對話時給 ['public','person:<對方 id>']。";
const PUBLIC_ONLY = '人物名稱、摘要與合併視為公開資訊，只能根據公開資訊寫。私下得知的事（含「某兩人是同一人」）請用 remember 記成 audience 為 person:<對象> 的事實，不要寫進摘要、也不要合併。';
const NARROW = '較私下的資訊不能改動較公開的事實：只有寫入範圍與舊事實相同，或寫入範圍是 public，才能取代（supersedes）或讓它失效。';
const AUD_WRITE = "可見範圍標籤：'public'、'person:<人物 id>'、'group:<名稱>'、'role:<名稱>'。";
const CANON = "canon 是出處等級（只用在小說空間；社交空間給了會被拒絕）：'source' 原作明文、'derived' 從明文推算、'proposed' AI 補的、作者還沒看（預設）。作者拍板的 decided 不能用這裡寫。";
const WORK_W = '作品範圍：作品的單位 id 或標題（可省；省略表示各作品共用）。只屬於某部作品（例如續作）的設定才給。';
const WORK_R = '作品的單位 id 或標題（可省）：給了只回這部作品（含它的前作鏈）範圍內的事實，續作的更正會蓋過原作的說法。';
const SOURCE_REF = { type: 'object', description: '出處位置：{ path, locator, quote_len, quote_hash, context_hash, commit? }。canon 是 source 或 derived 時必填，proposed 可省。path 是文件資料夾底下 / 分隔的相對路徑；locator 寫 L 加行號（例 L42）才能驗位置；quote_len 是引用文字正規化（NFKC、去掉所有空白）後的字數；quote_hash 是 sha256: 加正規化後引用文字的 sha256 十六進位；context_hash 是 sha256: 加前 16 字與後 16 字各自 sha256 的前 32 個十六進位字元。' };

const DOC_SYNC = { type: 'string', enum: ['pending'], description: "待修復紀錄（只用在小說空間）：給 'pending' 表示事實改了、設定文件還沒跟著改，會出現在 list_repairs；文件改好後用 mark_doc_synced 清掉。" };

const S = { type: 'string' };
const STANCE = { type: 'string', enum: ['fact', 'claim', 'known', 'believed', 'suspects', 'unaware'], description: '只用在小說空間。fact 真事（預設）；claim 不保證為真的說法、假設、謊話，只供別的紀錄引用；'
  + 'known、believed、suspects、unaware 是主詞（人物）對 objectFact 那一條的狀態：知道、以為、懷疑、明確不知道，謂詞自動填。想法變了用 supersede。沒有紀錄不等於不知道，不要補 unaware。' };
const CONTENT_ONLY = { type: 'boolean', description: '這條信念只是別人心裡或說詞裡的內容（例如「丙以為丁不知道」裡的「丁不知道」），不代表主詞真的這樣。' };
const CONTRADICTS = { ...{ type: 'string' }, description: 'claim 否定的那條真事實的 id（可省）。給了才判斷得出誰誤信、誰說謊。' };
const space = { type: 'string', description: '空間 id（必填）' };
const BRIEF = { type: 'boolean', description: '建議給 true：只回一行一筆的文字（內容、時間、id），省九成以上的篇幅；不給就回全部欄位' };
const MAX = { type: 'integer', description: 'brief 的字數上限，預設 6000' };
const ROUTE_R = { type: 'string', description: '路線的 id 或名稱（可省，省略是主線；給了敘事單位就用它所在的路線）' };
const ROUTE_W = { type: 'string', description: '只發生在這條支線（路線的 id 或名稱；可省，省略是主線）。時間不能早於分岔點' };
const audiences = { type: 'array', items: S, description: AUD_READ };
const obj = (properties, required) => ({ type: 'object', properties, required });
// Task 10：定案、退回的確認來源。MCP 只收對話來源。
const CONFIRMATION = { type: 'object', description: '確認來源：{ channel: "conversation", ref: 對話識別, by: 誰說的, at: 時間, quote: 作者的原話（必填） }',
  properties: { channel: { type: 'string', enum: ['conversation'] }, ref: S, by: S, at: S, quote: S }, required: ['channel', 'ref', 'quote'] };

// 縮排的單位清單：種類、標題、時間、在場的人、路線、id
function unitsBrief(st, space, units) {
  const label = new Map(st.listSpaces().find((x) => x.id === space)?.time_axis === 'chapter' ? st.listTimePoints(space).map((t) => [t.id, t.label || t.id]) : []);
  const routes = new Map(st.listSpaces().find((x) => x.id === space)?.kind === 'story' ? st.listRoutes(space).map((r) => [r.id, r.name]) : []);
  const name = (id) => st.db.prepare('SELECT name FROM entities WHERE id = ?').get(st.resolve(id))?.name ?? id;
  const depth = new Map();
  const lines = units.map((u) => {
    const d = depth.has(u.parent) ? depth.get(u.parent) + 1 : 0;
    depth.set(u.id, d);
    const t = [u.timeFrom, u.timeTo].filter(Boolean).map((x) => label.get(x) ?? x);
    return `${'  '.repeat(d)}- ${u.kind}　${u.title ?? '（沒有標題）'}${t.length ? `（${[...new Set(t)].join('～')}）` : ''}${u.present.length ? `　在場：${u.present.map(name).join('、')}` : ''}${u.route ? `　路線：${routes.get(u.route) ?? u.route}` : ''} [${u.id}]`;
  });
  return { count: units.length, text: lines.join('\n') || '沒有敘事單位' };
}

// 人物、時間可以直接給名稱：不是現有的 id 時，拿完全相同的名稱（或公開別名）、時間點標籤去對，剛好一個才換成 id；
// 對到好幾個就報錯並列出來，不猜；一個都對不到就原樣交下去，由 Store 照原本的規則報錯。
const ENTITY_KEYS = ['entityId', 'subjectId', 'objectEntity'];
const TIME_KEYS = ['at', 'validFrom', 'validTo', 'forkAt'];
function byName(st, args) {
  if (typeof args.space !== 'string') return args;
  const sp = st.listSpaces().find((x) => x.id === args.space);
  if (!sp) return args;
  const fix = (o) => {
    const out = { ...o };
    for (const k of ENTITY_KEYS) {
      const v = out[k];
      if (typeof v !== 'string' || v === '' || st.db.prepare('SELECT 1 AS x FROM entities WHERE id = ?').get(v)) continue;
      const ids = [...new Set(st.db.prepare(`SELECT id FROM entities WHERE space = ? AND name = ?
        UNION SELECT entity_id FROM aliases WHERE space = ? AND alias = ? AND audience = 'public'`).all(sp.id, v, sp.id, v).map((r) => st.resolve(r.id)))];
      if (ids.length > 1) throw new Error(`「${v}」對到 ${ids.length} 個人事物，請給 id：${ids.join('、')}`);
      if (ids.length === 1) out[k] = ids[0];
    }
    if (sp.time_axis === 'chapter') {
      const points = TIME_KEYS.some((k) => typeof out[k] === 'string') ? st.listTimePoints(sp.id) : [];
      for (const k of TIME_KEYS) {
        const v = out[k];
        if (typeof v !== 'string' || v === '' || points.some((t) => t.id === v)) continue;
        const hit = points.filter((t) => t.label === v);
        if (hit.length > 1) throw new Error(`「${v}」對到 ${hit.length} 個時間點，請給 id：${hit.map((t) => t.id).join('、')}`);
        if (hit.length === 1) out[k] = hit[0].id;
      }
    }
    return out;
  };
  const out = fix(args);
  if (out.fact && typeof out.fact === 'object' && !Array.isArray(out.fact)) out.fact = fix(out.fact);
  return out;
}

// 連線時給 AI 的說明（MCP 的 instructions）：不讀文件也能用對
export const INSTRUCTIONS = `mycelium 是會記住「什麼時候成立」的關聯記憶。
- 不確定空間就先 list_spaces。查詢都要給 audiences；公開場合只給 ["public"]。
- 讀內容一律給 brief: true。entityId、subjectId、objectEntity 可以直接給名字，at、validFrom 可以給時間點的標籤。
- 開口前 recall；查一個人 get_entity；不知道在哪裡 search（只比對字面，查不到就換個說法再查一次）。
- 寫入：新的事 remember；後來變了 supersede（從某個時間起取代）；本來就寫錯 correct；不再成立 invalidate。不要用 remember 蓋掉舊的。
- 小說空間（kind = story）：動筆前先 scene_brief；誰知道什麼用 who_knows、knowledge_of；證據、說詞、因果、行蹤用 casebook；寫完用 case_check 找說不通的地方。
- 原文沒寫的不要當成事實：AI 補的留 canon: "proposed"，等作者定案；查不到就說沒有紀錄。`;

export const TOOLS = [
  {
    name: 'set_no_proactive',
    description: `設定事實或紀錄為不主動提。active 預設為 true，給 false 可解除標記。原始記憶會保留。${AUD_WRITE}`,
    inputSchema: obj({ space, kind: { ...S, enum: ['fact', 'episode'] }, ref_id: S,
      active: { type: 'boolean', default: true }, reason: S, audience: { ...S, description: AUD_WRITE } },
    ['space', 'kind', 'ref_id', 'audience']),
    run: (st, { space, kind, ref_id, active, reason, audience }) =>
      st.setNoProactive(space, { kind, refId: ref_id, active, reason, audience }),
  },
  {
    name: 'log_episode',
    description: '記錄一段原始對話或事件（情節片段）。事實的來源紀錄；之後 remember 可用 sourceEpisode 指回它。',
    inputSchema: obj({ space, at: { ...S, description: '發生時間（日期或章節）' }, source: { ...S, description: '來源，例如平台或對話名稱' },
      audience: { ...S, description: AUD_WRITE }, body: { ...S, description: '內容' }, entityIds: { type: 'array', items: S } },
    ['space', 'at', 'source', 'audience', 'body']),
    run: (st, a) => ({ episodeId: st.logEpisode(a.space, a) }),
  },
  {
    name: 'upsert_entity',
    description: `建立或更新人物／地點／物件。不帶 entityId 為新建（type、name 必填），會回傳可能重複的候選（每個候選帶 entityId＝命中的那一列、resolvedId＝合併後的人物；person: 標籤用 entityId，主體與關係用 resolvedId）；帶 entityId 為更新名稱或摘要。回傳的候選或同類事實要自己判斷，系統不會自動合併。${PUBLIC_ONLY}`,
    // 「新建時 type、name 必填」寫在說明裡、由 Store 檢查；不用頂層 anyOf，有些模型 API 的工具 schema 不接受。
    inputSchema: obj({ space, type: { ...S, description: '種類，例如 person（新建時必填）' }, name: { ...S, description: '名稱（新建時必填）' },
      summary: S, entityId: { ...S, description: '要更新的人物 id' },
      audiences: { type: 'array', items: S, description: "找重複候選時能比對哪些可見範圍的別名，預設 ['public']。跟某人私下對話時給 ['public','person:<對方 id>']。" } }, ['space']),
    run: (st, a) => st.upsertEntity(a.space, a),
  },
  {
    name: 'add_alias',
    description: '替人物加別名、綽號或平台帳號（isHandle）。社交空間的別名至少兩個字；小說空間可以加單字稱呼，只有 recall 用 names 指名時比對，不會拿來掃 text。私下得知的綽號請把 audience 設成 person:<對象>。',
    inputSchema: obj({ space, entityId: S, alias: S, platform: S, isHandle: { type: 'boolean' }, audience: { ...S, description: AUD_WRITE } },
      ['space', 'entityId', 'alias']),
    run: (st, a) => ({ aliasId: st.addAlias(a.space, a.entityId, a.alias, a) }),
  },
  {
    name: 'remember',
    description: `記下一筆事實（主詞、謂詞、受詞）。主詞用 subjectId（人物），或 subject 指定種類（例如敘事單位：{"kind":"unit","id":"..."}），兩者擇一。受詞擇一：objectEntity、objectText、objectFact，或用 object 指定種類（{"kind":"unit"｜"time_point"｜"entity"｜"fact","id":"..."}，或 {"kind":"text","text":"..."}）。例：某一章向讀者揭露一件事，subject 給那一章、predicate「揭露」、object 給那條事實；伏筆預計在哪裡收，object 給敘事單位或時間點。引用的對象要在同一個空間；敘事單位、時間點只能用在小說空間。回傳的候選或同類事實要自己判斷，系統不會自動合併；舊的要取代就用 supersedes 或 invalidate。${NARROW}${AUD_WRITE}`,
    inputSchema: obj({ space, route: ROUTE_W, subjectId: S, subject: { type: 'object', description: '主詞的引用：{"kind":"entity"｜"unit","id":"..."}（跟 subjectId 擇一）' },
      predicate: S, objectEntity: S, objectText: S, objectFact: S,
      object: { type: 'object', description: '受詞的引用：{"kind":"entity"｜"unit"｜"time_point"｜"fact","id":"..."}，或 {"kind":"text","text":"..."}（跟 objectEntity、objectText、objectFact 擇一）' },
      validFrom: { ...S, description: '從什麼時候起成立（必填；主詞或受詞是敘事單位時可省）' }, validTo: S,
      audience: { ...S, description: AUD_WRITE }, sourceEpisode: S, confidence: { type: 'number' }, author: S, supersedes: { type: 'array', items: S },
      canon: { ...S, description: CANON }, work: { ...S, description: WORK_W }, sourceRef: SOURCE_REF, docSync: DOC_SYNC,
      stance: STANCE, contentOnly: CONTENT_ONLY, contradicts: CONTRADICTS },
    ['space', 'predicate', 'audience', 'author']),
    run: (st, a) => {
      // 主詞與 validFrom 的必填規則跟以前相同；只有主詞是敘事單位時 validFrom 可省（「某一章揭露某事」沒有故事時間）
      const miss = [];
      if (a.subjectId == null && a.subject == null) miss.push('subjectId');
      if (a.validFrom == null && a.subject?.kind !== 'unit' && a.object?.kind !== 'unit') miss.push('validFrom');
      if (miss.length) throw new Error(`缺少必填參數：${miss.join('、')}`);
      return st.remember(a.space, a);
    },
  },
  {
    name: 'invalidate',
    description: `把一筆事實標為從某時間起失效（不刪除）。事實改變時用，例如人物搬家、換武器。${NARROW}`,
    inputSchema: obj({ space, route: ROUTE_W, factId: S, at: { ...S, description: '失效時間' }, by: { ...S, description: '取代它的事實 id（可省）' },
      audience: { ...S, description: `這次根據的資訊來自哪個可見範圍，預設 'public'。${AUD_WRITE}` } }, ['space', 'factId', 'at']),
    run: (st, a) => { st.invalidate(a.space, a.factId, a.at, a.by, a.audience ?? 'public', { route: a.route }); return { ok: true }; },
  },
  {
    name: 'supersede',
    description: `從 at 起用一條新事實取代舊事實（舊事實保留、在 at 之前照樣查得到）。新事實沒給的主詞、謂詞沿用舊事實，受詞要給。`
      + `at 要晚於舊事實的開始；同一時間點的改寫是更正，不是取代。舊事實已被取代、或在 at 已不成立就會被拒絕。`
      + `兩台裝置各自取代同一條事實時，後到者會被擱置成待決衝突（list_conflicts）。${NARROW}${AUD_WRITE}`,
    inputSchema: obj({ space, route: ROUTE_W, oldFactId: S, at: { ...S, description: '從什麼時候起被取代（必填）' }, predicate: S, subjectId: S,
      subject: { type: 'object', description: '新事實的主詞引用（跟 subjectId 擇一，可省）' },
      objectEntity: S, objectText: S, objectFact: S, object: { type: 'object', description: '新事實的受詞引用，格式同 remember' },
      validTo: S, audience: { ...S, description: AUD_WRITE }, sourceEpisode: S, confidence: { type: 'number' }, author: S,
      canon: { ...S, description: CANON }, work: { ...S, description: `${WORK_W}省略時沿用舊事實的作品。` }, sourceRef: SOURCE_REF, docSync: DOC_SYNC,
      stance: { ...STANCE, description: `${STANCE.description}省略時沿用舊的；事實、說法、信念三類不能互相取代。` }, contentOnly: CONTENT_ONLY, contradicts: CONTRADICTS },
    ['space', 'oldFactId', 'at', 'audience', 'author']),
    run: (st, a) => st.supersede(a.space, a.oldFactId, a),
  },
  {
    name: 'diverge',
    description: '續作從某個時間點起，跟原作的發展不同（原作照舊、那個時間點之前續作也照舊）。只用在小說空間。work 必填：以原作為本的那部作品；'
      + '其他參數同 supersede。一次寫入兩筆：在續作範圍照抄舊事實，再從 at 起取代它。從頭就不同（同一個時間點的另一種說法）用 correct 給 work。'
      + `已定案的舊事實不能用。回傳 { factId, copyFactId }。${NARROW}`,
    inputSchema: obj({ space, oldFactId: S, work: { ...S, description: '續作的單位 id 或標題（必填）' }, at: { ...S, description: '從什麼時候起不同（必填）' },
      predicate: S, subjectId: S, subject: { type: 'object', description: '新事實的主詞引用（可省，沿用舊事實）' },
      objectEntity: S, objectText: S, objectFact: S, object: { type: 'object', description: '新事實的受詞引用，格式同 remember' },
      validTo: S, reason: S, audience: { ...S, description: AUD_WRITE }, sourceEpisode: S, confidence: { type: 'number' }, author: S,
      canon: { ...S, description: CANON }, sourceRef: SOURCE_REF, docSync: DOC_SYNC },
    ['space', 'oldFactId', 'work', 'at', 'audience', 'author']),
    run: (st, a) => st.diverge(a.space, a.oldFactId, a),
  },
  {
    name: 'correct',
    description: `更正一條事實：同一個時間點的另一種說法（設定本身寫錯或改寫，不是世界在之後改變；之後的改變用 supersede）。`
      + `fact 是新事實（格式同 remember 的欄位，沒給的主詞、謂詞、受詞、可見範圍沿用舊事實，開始一律沿用舊事實）；省略 fact 是只撤回舊事實。`
      + `work 給了表示只在那部作品（例如續作）的範圍內更正，原作照舊。小說空間裡這次的等級不能低於舊事實（例如 proposed 不能更正 source），會被拒絕並附上舊事實；舊事實不在這次根據的可見範圍裡時不比等級，照寫並回 notice，是否生效由作者確認。`
      + `回傳 affected：客體鏈（三層內）引用到舊事實、在這次範圍裡的事實，之後在這個範圍查詢時會標 needs_review，請逐條確認。新事實的作品要等於 work（省略 work 時等於舊事實的作品）；同一範圍已經被更正就會被拒絕（改更正那筆更正的新事實）；範圍不同的更正（不分作品與續作、原作與續作）可以同時生效，帶作品查詢時作品鏈上最具體的那筆勝出。${CANON}${NARROW}`,
    inputSchema: obj({ space, oldFactId: S, reason: { ...S, description: '為什麼更正（必填）' },
      fact: { type: 'object', description: '新事實：{ subjectId?, subject?, predicate?, objectEntity?, objectText?, objectFact?, object?, validTo?, audience?, canon?, work?, sourceRef?, docSync?, stance?, contentOnly?, contradicts?, sourceEpisode?, confidence?, author? }（可省＝只撤回）' },
      work: { ...S, description: '這次更正的作品範圍（可省；省略表示不分作品）' },
      canon: { ...S, description: `只撤回（不給 fact）時這次的等級。${CANON}` },
      audience: { ...S, description: `這次根據的資訊來自哪個可見範圍（必填）。${AUD_WRITE}新事實沒給可見範圍時沿用舊事實的；新事實沒給而沿用舊事實的主詞、謂詞或受詞時不能比舊事實寬（明寫的不算沿用）。` } },
    ['space', 'oldFactId', 'reason', 'audience']),
    run: (st, a) => st.correct(a.space, a.oldFactId, a),
  },
  {
    name: 'affected_facts',
    description: `列出目前待審閱的事實 id：它們的受詞（三層內）引用了已被更正的事實。${AUD_READ}`,
    inputSchema: obj({ space, work: { ...S, description: WORK_R }, audiences }, ['space', 'audiences']),
    run: (st, a) => st.affectedFacts(a.space, a),
  },
  {
    name: 'mark_doc_synced',
    description: '設定文件已經跟著事實改好：清掉這條事實的待修復紀錄。文件改過、引用的位置也變了時，一併給新的 sourceRef。只用在小說空間。',
    inputSchema: obj({ space, factId: S, sourceRef: SOURCE_REF }, ['space', 'factId']),
    run: (st, a) => { st.markDocSynced(a.space, a.factId, { sourceRef: a.sourceRef }); return { ok: true }; },
  },
  {
    name: 'list_repairs',
    description: `列出待修復的事實（docSync 標了 pending、文件還沒跟著改的），只回看得到的。${AUD_READ}`,
    inputSchema: obj({ space, audiences }, ['space', 'audiences']),
    run: (st, a) => st.listRepairs(a.space, { audiences: a.audiences }),
  },
  {
    name: 'check_sources',
    description: '檢查帶出處的事實，原文還在不在設定文件裡。root 是文件資料夾（只讀它底下的 .md，略過 .git 與 node_modules）。'
      + `每筆回 { factId, state, path, line }：match 原處還在、moved 搬到別行或別的檔（帶新位置）、rewritten 原處被改寫、missing 找不到（path 是原本記的檔案）。只回看得到的事實。${AUD_READ}`,
    inputSchema: obj({ space, root: { ...S, description: '設定文件所在的資料夾（絕對路徑）' }, audiences }, ['space', 'root', 'audiences']),
    run: (st, a) => checkSources(st, a.space, { root: a.root, audiences: a.audiences }),
  },
  {
    name: 'decide',
    description: '定案一條事實（只用在小說空間）。只有作者在對話裡明確說了「這條就這樣定」才可以用：confirmation 的 channel 一定是 conversation，'
      + 'quote 填作者的原話（逐字），ref 填這段對話的識別。轉述的定案會列在 list_review 的 relayed 讓作者覆核。已被退回的要作者在本機先重開。',
    inputSchema: obj({ space, factId: S, confirmation: CONFIRMATION }, ['space', 'factId', 'confirmation']),
    run: (st, a) => { st.decide(a.space, a.factId, a.confirmation, { via: 'mcp' }); return { ok: true }; },
  },
  {
    name: 'reject',
    description: '退回一條事實（只用在小說空間）：作者在對話裡明確說這條不要。之後任何查詢都不回傳它。confirmation 規則同 decide。已定案的要作者在本機先重開。',
    inputSchema: obj({ space, factId: S, confirmation: CONFIRMATION }, ['space', 'factId', 'confirmation']),
    run: (st, a) => { st.reject(a.space, a.factId, a.confirmation, { via: 'mcp' }); return { ok: true }; },
  },
  {
    name: 'list_review',
    description: '審閱清單（只用在小說空間）：relayed 對話轉述的定案、proposedEndsHigher 由 proposed 結束了 source 或 decided 的事件、'
      + `unrated 等級是 proposed 的事實、pendingConflicts 待決衝突數、repairs 待修復數。只回看得到的。${AUD_READ}`,
    inputSchema: obj({ space, audiences }, ['space', 'audiences']),
    run: (st, a) => st.listReview(a.space, { audiences: a.audiences }),
  },
  {
    name: 'list_events',
    description: `列出一條事實的失效與取代事件（依寫入先後），含被擱置、不採用的。status：active 生效、held 被擱置待決、ignored 不採用。`
      + `事件指向看不到的事實時 byFact 是 null、hidden 為 true；事實本身看不到就回空清單。${AUD_READ}`,
    inputSchema: obj({ space, factId: S, audiences }, ['space', 'factId', 'audiences']),
    run: (st, a) => st.listEvents(a.space, a.factId, a),
  },
  {
    name: 'merge_entities',
    description: `確定兩個人物是同一人時，把 fromId 併入 toId（可用 unmerge 復原）。${PUBLIC_ONLY}`,
    inputSchema: obj({ space, fromId: S, toId: S, reason: S }, ['space', 'fromId', 'toId']),
    run: (st, a) => ({ mergeId: st.mergeEntities(a.space, a.fromId, a.toId, a.reason) }),
  },
  {
    name: 'unmerge',
    description: '復原一次合併（給 mergeId）。',
    inputSchema: obj({ space, mergeId: S }, ['space', 'mergeId']),
    run: (st, a) => { st.unmerge(a.space, a.mergeId); return { ok: true }; },
  },
  {
    name: 'list_merges',
    description: '列出合併紀錄，附兩邊名稱。status 可給 pending（同一人物被併到不同對象、待人決定）、active、undone；不給就全列。pending 的要給使用者看過再用 resolve_merge 決定。',
    inputSchema: obj({ space, status: { ...S, description: 'pending、active 或 undone（可省）' } }, ['space']),
    run: (st, a) => st.listMerges(a.space, a),
  },
  {
    name: 'resolve_merge',
    description: '同一人物被合併到不同對象（pending）時，選定保留哪一次合併（keepMergeId），其餘標成已還原。要由使用者確認後才呼叫。',
    inputSchema: obj({ space, keepMergeId: S }, ['space', 'keepMergeId']),
    run: (st, a) => { st.resolveMerge(a.space, a.keepMergeId); return { ok: true }; },
  },
  {
    name: 'list_conflicts',
    description: '列出待決定的衝突（兩台裝置各自合法、合併後違規的操作；後到者被擱置、兩邊資料都還在）。status 可給 pending 或 resolved；不給就全列。要給使用者看過再用 resolve_conflict 決定。'
      + `audiences 涵蓋全部可見範圍（作者本人）時回完整欄位；否則只回種類、狀態、決議、看得到的相關事實（facts）、看不到的數量（hiddenFacts）與固定樣板說明，`
      + `不回衝突 id 與說明原文，至少一個相關事實看得到才列。${AUD_READ}`,
    inputSchema: obj({ space, status: { ...S, description: 'pending 或 resolved（可省）' }, audiences }, ['space', 'audiences']),
    run: (st, a) => st.listConflicts(a.space, a),
  },
  {
    name: 'resolve_conflict',
    description: '決定一筆待決定衝突：keep_first 保留先到者；take_second 改採後到者；keep_both 兩者都留（只有部分種類支援）。選了之後衝突的條件若仍成立，會維持 pending。要由使用者確認後才呼叫。',
    inputSchema: obj({ space, conflictId: S, choice: { type: 'string', enum: ['keep_first', 'take_second', 'keep_both'] } },
      ['space', 'conflictId', 'choice']),
    run: (st, a) => { st.resolveConflict(a.space, a.conflictId, a.choice); return { ok: true }; },
  },
  {
    name: 'set_chapters',
    description: '設定章節軸空間的章節（故事時間點）清單（依故事順序，例如 ["序章","ch01","ch02"]）。章節軸的時間只能用清單裡的章節；已被事實或紀錄用到的章節不能移除。新增章節時給完整清單。每項也可以是 {"id","label"}（label 是給人看的名稱）。空間用過 insert_time_point 等增量操作之後，這裡只能送「現有全部的點、順序不變、再加新的點」；要在中間加一個點，用 insert_time_point 比較方便。',
    inputSchema: obj({ space, chapters: { type: 'array', items: { type: ['string', 'object'] }, description: '完整的章節清單，依順序；每項是字串，或 {"id":"...","label":"..."}' } }, ['space', 'chapters']),
    run: (st, a) => { st.setChapters(a.space, a.chapters); return { ok: true, chapters: st.listTimePoints(a.space).map((p) => p.id) }; },
  },
  {
    name: 'list_time_points',
    description: '依故事順序列出章節軸空間的時間點（id 與給人看的 label）。',
    inputSchema: obj({ space }, ['space']),
    run: (st, a) => st.listTimePoints(a.space),
  },
  {
    name: 'insert_time_point',
    description: '在故事時間清單裡插入一個時間點，不必重送整份清單。after 與 before 擇一：after 是「緊接在哪個點之後」，before 是「在哪個點之前」；要排在最前，用 before 指目前的第一個點（清單是空的就給 after: null）。',
    inputSchema: obj({ space, id: { ...S, description: '新時間點的 id（事實的 validFrom、validTo 用它）' }, label: { ...S, description: '給人看的名稱，省略時等於 id' },
      after: { type: ['string', 'null'], description: '錨點 id：插在它之後' }, before: { ...S, description: '插在這個點之前' } }, ['space', 'id']),
    run: (st, a) => { st.insertTimePoint(a.space, a); return { ok: true, timePoints: st.listTimePoints(a.space) }; },
  },
  {
    name: 'update_time_point',
    description: '改時間點給人看的名稱（label）。id 不能改。',
    inputSchema: obj({ space, id: S, label: S }, ['space', 'id', 'label']),
    run: (st, a) => { st.updateTimePoint(a.space, a.id, a); return { ok: true }; },
  },
  {
    name: 'move_time_point',
    description: '把時間點移到另一個位置（after 與 before 擇一，同 insert_time_point）。移動後若有事實會變成生效點晚於失效點，會被拒絕。',
    inputSchema: obj({ space, id: S, after: { type: ['string', 'null'], description: '移到這個點之後' }, before: { ...S, description: '移到這個點之前' } }, ['space', 'id']),
    run: (st, a) => { st.moveTimePoint(a.space, a.id, a); return { ok: true, timePoints: st.listTimePoints(a.space) }; },
  },
  {
    name: 'remove_time_point',
    description: '移除一個時間點。已被事實或紀錄引用的時間點不能移除。',
    inputSchema: obj({ space, id: S }, ['space', 'id']),
    run: (st, a) => { st.removeTimePoint(a.space, a.id); return { ok: true }; },
  },
  {
    name: 'create_route',
    description: '小說空間：建一條支線（分岔劇情、多結局）。從 parent（省略是主線）在 forkAt 分出來：之前的事共用，分岔點當下與之後各記各的。分岔點與上層建立後不能改。不能再合回去。',
    inputSchema: obj({ space, name: { ...S, description: '名稱，例如「信了管家」' }, parent: { ...S, description: '上層路線的 id 或名稱（可省）' }, forkAt: { ...S, description: '分岔的故事時間點（必填）' },
      forkUnit: { ...S, description: '書裡從哪一場起不再共用（可省）；這一場與之後的主線場次，支線的讀者沒看過' }, condition: { ...S, description: '進入條件，給人看的文字（可省）' } }, ['space', 'name', 'forkAt']),
    run: (st, a) => ({ routeId: st.createRoute(a.space, a) }),
  },
  {
    name: 'update_route',
    description: '改路線的名稱或進入條件。',
    inputSchema: obj({ space, routeId: { ...S, description: '路線的 id 或名稱' }, name: S, condition: S }, ['space', 'routeId']),
    run: (st, a) => { st.updateRoute(a.space, a.routeId, { name: a.name, condition: a.condition }); return { ok: true }; },
  },
  {
    name: 'list_routes',
    description: '列出這個空間的支線：名稱、上層、分岔點、進入條件。主線不在清單裡。',
    inputSchema: obj({ space }, ['space']),
    run: (st, a) => st.listRoutes(a.space),
  },
  {
    name: 'create_unit',
    description: "建立敘事單位（作品、卷、章、幕、場）。最上層只能是作品：不給 parent 時 kind 要是 'work'；其他種類一定要給 parent。書裡的先後由 after 決定：同層某個單位的 id（排在它之後）、null（同層最前）、省略（同層最後）。兩台裝置同時在同一個位置各加一個單位時，這幾個單位的排序鍵相同、依 id 排；這時指定 after 為其中一個，新單位會排到這一組的最後一個之後，要插進這一組中間，再用 move_unit 把後面那個移開。timeFrom、timeTo 是這一段涵蓋的故事時間點；present 是在場者的實體 id（只表示在場，不表示知道發生的事）；basedOn 只給作品用，指向它以哪一部作品為本。",
    inputSchema: obj({ space, route: ROUTE_W, id: { ...S, description: '單位的 id，省略時自動產生' }, parent: { ...S, description: '上層單位的 id；作品不給' },
      kind: { ...S, description: "種類：最上層固定是 'work'，其餘自由文字（卷、章、幕、場）" }, title: S,
      after: { type: ['string', 'null'], description: '同層的單位 id：排在它之後；null：排在最前；省略：排在最後' },
      timeFrom: S, timeTo: S, status: { ...S, description: '例如 未寫、草稿、完稿、棄用' }, source: { ...S, description: '原作的卷章或檔案位置' },
      present: { type: 'array', items: S, description: '在場者的實體 id' }, basedOn: { ...S, description: '以哪一部作品為本（只有作品能給）' } }, ['space', 'kind']),
    run: (st, a) => ({ unitId: st.createUnit(a.space, a) }),
  },
  {
    name: 'update_unit',
    description: '改敘事單位的屬性：title、kind、status、source、present、timeFrom、timeTo，只給要改的欄位；給 null 表示清掉。多台同時改同一欄時較晚的生效，被蓋掉的值留有紀錄。不要的單位把 status 標成棄用（沒有刪除）。調順序、換上層用 move_unit。',
    inputSchema: obj({ space, unitId: S, title: { type: ['string', 'null'] }, kind: S, status: { type: ['string', 'null'] }, source: { type: ['string', 'null'] },
      present: { type: ['array', 'null'], items: S }, timeFrom: { type: ['string', 'null'] }, timeTo: { type: ['string', 'null'] } }, ['space', 'unitId']),
    run: (st, a) => {
      const patch = {};
      for (const k of ['title', 'kind', 'status', 'source', 'present', 'timeFrom', 'timeTo']) if (Object.hasOwn(a, k)) patch[k] = a[k];
      st.updateUnit(a.space, a.unitId, patch);
      return { ok: true };
    },
  },
  {
    name: 'move_unit',
    description: '把敘事單位移到另一個上層（parent），或在同層調順序（after：同層的單位 id、null 表示最前、省略表示最後；parent 省略表示留在原來的上層）。作品只能在最上層調順序（不給 parent），不能移到別的單位底下；其他單位不能移到最上層、不能移到自己底下。after 指到排序鍵相同的一組單位時，會排到這一組之後（見 create_unit）。',
    inputSchema: obj({ space, unitId: S, parent: { ...S, description: '新的上層單位 id（省略：不換上層）' },
      after: { type: ['string', 'null'], description: '排在同層哪個單位之後' } }, ['space', 'unitId']),
    run: (st, a) => {
      const to = {};
      for (const k of ['parent', 'after']) if (Object.hasOwn(a, k)) to[k] = a[k];
      st.moveUnit(a.space, a.unitId, to);
      return { ok: true };
    },
  },
  {
    name: 'list_units',
    description: '依書裡的先後列出敘事單位（跟故事時間無關）。什麼都不給：整個空間（作品、卷、章依序展開）；top: true：只列最上層的作品；給 parent：只列它的直接下層。top 與 parent 不能同時給。',
    inputSchema: obj({ space, brief: { type: 'boolean', description: '建議給 true：縮排的清單，一行一個單位' }, parent: { ...S, description: '只列這個單位的直接下層（可省）' },
      top: { type: 'boolean', description: 'true：只列最上層的作品' } }, ['space']),
    run: (st, a) => {
      if (a.top === true && a.parent != null) throw new Error('top 與 parent 不能同時給');
      const units = st.listUnits(a.space, a.top === true ? { parent: null } : a.parent == null ? {} : { parent: a.parent });
      return a.brief ? unitsBrief(st, a.space, units) : units;
    },
  },
  {
    name: 'get_unit',
    description: `取得單一敘事單位（作品、卷、章、場）：它的欄位、在場者（附名稱）、掛在它上面的事實（主詞或受詞是這個單位，例如這一章揭露了什麼、哪些伏筆埋在這裡或要在這裡收）。at 省略時只列還沒失效的事實。work：給了就只在這個單位屬於那部作品時回傳，事實也只回那部作品範圍內的。找不到回 null。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, unitId: S, at: S, audiences, work: { ...S, description: WORK_R } }, ['space', 'unitId', 'audiences']),
    run: (st, a) => st.getUnit(a.space, a.unitId, a),
  },
  {
    name: 'recall',
    description: `開口前先喚醒記憶：依文字或人物名稱取回相關人物、事實與片段，並附一段可直接放進上下文的摘要（時間點有標籤時寫成「標籤［id］」，at 要給 id）。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, brief: { type: 'boolean', description: '建議給 true：只回人物清單與那段摘要，不附每筆原始欄位' }, text: S, names: { type: 'array', items: S }, at: S, audiences, hops: { type: 'integer' }, maxChars: { type: 'integer' },
      work: { ...S, description: WORK_R },
      noProactive: { ...S, enum: ['exclude', 'include', 'mentioned'], default: 'exclude',
        description: 'exclude 略過不主動提的記憶，include 可供檢視，mentioned 只在這次文字提到時帶出。' } }, ['space', 'audiences']),
    run: (st, a) => st.recall(a.space, a),
  },
  {
    name: 'scene_brief',
    description: '小說空間：動筆寫一場之前先查。列出規則、在場者的狀態與關係、各人知道什麼、資訊落差、未收的伏筆、讀者已知、待審閱。'
      + '檢查狀態是「不完整」時先看原因；最後一段寫裁掉幾筆、去哪查。'
      + '「未記錄」不等於不知道，要用到就先問作者。'
      + '給 unitId 就從那一場取時間與在場者；'
      + `沒有單位時給 at、present，另給 beforeUnitId 才查得了伏筆與讀者已知。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, unitId: { ...S, description: '要寫的那一場（id 或標題）' }, beforeUnitId: { ...S, description: '寫在哪個敘事單位之前（跟 unitId 擇一）' },
      at: { ...S, description: '時間點 id（預設是那一場的 time_from）' }, present: { type: 'array', items: S, description: '在場者的 id 或名稱（會加上那一場已記的）' },
      topics: { type: 'array', items: S, description: '這一場的主題：人物、地點、物件、事件的 id 或名稱' }, factIds: { type: 'array', items: S, description: '特別關注的事實' },
      audiences, work: { ...S, description: WORK_R }, maxChars: { type: 'integer', description: '摘要字數上限，預設 4000' } }, ['space', 'audiences']),
    run: (st, a) => st.sceneBrief(a.space, a),
  },
  {
    name: 'case_check',
    description: '小說空間：把一部作品記下的事對一遍，抓說不通的地方。人物：同時在兩地、同一場的人行蹤對不上、死後還有行動、說出自己不知道的事、還沒發生就知道。因果：繞成一圈。'
      + '讀者：真相揭曉前沒看過線索、線索給了卻沒揭曉、錯誤說法一直沒澄清、證據沒給讀者看過。'
      + `死亡記成人物「死於」（給 validFrom）；線索記成「支持」「反駁」；讀者看到什麼記成敘事單位「揭露」。沒記的不猜。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, audiences, work: { ...S, description: WORK_R } }, ['space', 'audiences']),
    run: (st, a) => st.caseCheck(a.space, a),
  },
  {
    name: 'open_threads',
    description: '小說空間：寫到某一場時還沒收的伏筆，逾期的在前。記法：伏筆是 type 為 thread 的實體，用 remember 記「埋於」「收於」（object 是敘事單位）、'
      + `「預計收於」（敘事單位或時間點）、「棄用」（原因）；改預計就 supersede 或 correct 那一條。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, unitId: { ...S, description: '哪一場（id 或標題）' }, audiences, work: { ...S, description: WORK_R } }, ['space', 'unitId', 'audiences']),
    run: (st, a) => st.openThreads(a.space, a),
  },
  {
    name: 'who_knows',
    description: '小說空間：某個時間點誰知道一件事。分成知道、以為、誤信相反的說法、懷疑、明確不知道、'
      + `確定不知道（作者定案過這一場的知情名單完整）、未記錄。未記錄不等於不知道，不要自己推論。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, factId: { ...S, description: '那件事（事實或說法）的 id' }, at: S, unitId: { ...S, description: '哪一場（可省）：在場者與預設時間點取自它' },
      present: { type: 'array', items: S, description: '另外要列的人物 id（可省）' }, audiences, work: { ...S, description: WORK_R } }, ['space', 'factId', 'audiences']),
    run: (st, a) => st.whoKnows(a.space, a),
  },
  {
    name: 'knowledge_of',
    description: `小說空間：一個人物在某個時間點知道、以為、懷疑、明確不知道哪些事，加上他到那時為止說過的話（標出跟事實不符、明知不符的）。寫他的台詞與推理前先查。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, entityId: S, at: S, audiences, work: { ...S, description: WORK_R } }, ['space', 'entityId', 'audiences']),
    run: (st, a) => st.knowledgeOf(a.space, a),
  },
  {
    name: 'casebook',
    description: '小說空間：辦案用的查詢。view：evidence 一個命題（factId）的支持、反駁、誰說的、相反的說法；statements 說詞清單（entityId 可省），標出不符事實、說謊、改口；'
      + 'causes 沿「導致」查一件事（entityId，事件也是實體）的前因（direction: back）或後果（forward）；whereabouts 某個時間點（at 必填）每個人實際在哪、各人說在哪（asOf 限定只算到何時為止說出口的）。'
      + `記法：說詞是「某人 說 claim」、證據是「某物 支持／反駁 claim 或事實」，都用 remember 加 objectFact；因果是「事件 導致 事件」；行蹤是「某人 在 某處」並給 validFrom、validTo。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, view: { ...S, enum: ['evidence', 'statements', 'causes', 'whereabouts'] }, factId: S, entityId: S, entityIds: { type: 'array', items: S },
      at: S, asOf: S, direction: { ...S, enum: ['back', 'forward'] }, depth: { type: 'integer' }, audiences, work: { ...S, description: WORK_R } }, ['space', 'view', 'audiences']),
    run: (st, a) => st.casebook(a.space, a),
  },
  {
    name: 'get_entity',
    description: `取得單一人物的完整資料（別名、事實、關係）。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, brief: BRIEF, maxChars: MAX, entityId: S, at: S, audiences, work: { ...S, description: WORK_R } }, ['space', 'entityId', 'audiences']),
    run: (st, a) => st.getEntity(a.space, a.entityId, a),
  },
  {
    name: 'search',
    description: `全文搜尋人物、別名、事實與片段（比對字面，換個說法的詞要另外搜）。要讀內容時給 brief: true，一行一筆，省很多篇幅。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, query: S, audiences, limit: { type: 'integer' }, brief: BRIEF, maxChars: MAX, work: { ...S, description: WORK_R } }, ['space', 'query', 'audiences']),
    run: (st, a) => st.search(a.space, a.query, a),
  },
  {
    name: 'timeline',
    description: `依故事時間（valid_from）排列事實，可限定某個人物（主詞或受詞是他）。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, brief: BRIEF, maxChars: MAX, entityId: S, audiences, work: { ...S, description: WORK_R } }, ['space', 'audiences']),
    run: (st, a) => st.timeline(a.space, a),
  },
  {
    name: 'neighbors',
    description: `列出與某人物有關係的其他人物（可指定跳數）。${AUD_READ}`,
    inputSchema: obj({ space, route: ROUTE_R, brief: BRIEF, maxChars: MAX, entityId: S, hops: { type: 'integer' }, at: S, audiences, work: { ...S, description: WORK_R } }, ['space', 'entityId', 'audiences']),
    run: (st, a) => st.neighbors(a.space, a.entityId, a),
  },
  {
    name: 'import_story',
    description: '整批匯入一份 JSONL（設計第七節）：每行 {"type": 操作類型, "data": 該操作的 data, "authorDecided"?: true}，空行與 # 開頭的行略過。'
      + '類型：insert_time_point、update_time_point、create_unit、update_unit、create_entity、add_alias、log_episode、remember、supersede、diverge、correct、invalidate。'
      + '區域代號用 @ 開頭（例 @甲、@f1）：寫在該行自己的 entityId、unitId、factId、aliasId、episodeId 或 fact.factId 是定義，其他欄位是引用（要先定義）。'
      + '整批一次寫入，任何一行有錯就整批不寫，錯誤逐行列出「第 n 行：…」。不能直接寫 decided：作者定的事實標 authorDecided，回傳的 pendingDecide 交給作者定案。'
      + '帶 sourceRef 的 remember 已有內容相同的事實（同一個可見範圍）就略過。這裡只能取代、更正、失效同一份檔案裡新建的事實；既有的事實用 supersede、correct、invalidate。'
      + '小說空間沒有作品時自動補一部。回傳 { batchId, written, skipped, pendingDecide }。',
    inputSchema: obj({ space, text: { ...S, description: 'JSONL 全文' }, label: { ...S, description: '批次的說明（給人看，可省）' } }, ['space', 'text']),
    run: (st, a) => importStory(st, a.space, a.text, { label: a.label }),
  },
  {
    name: 'list_spaces',
    description: '列出所有空間（story 或 social）。不確定 space id 時先呼叫。',
    inputSchema: obj({}, []),
    run: (st) => st.listSpaces(),
  },
];

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// 第二輪 I2：照 inputSchema 驗頂層參數的型別（string、array 與它的 items 是 string）。沒給的不驗（必填另外檢查）；
// 其他型別交給 Store 驗。只靠 JSON Schema 描述擋不住呼叫端傳錯型別。
function checkArgTypes(schema, args) {
  for (const [k, sch] of Object.entries(schema.properties ?? {})) {
    const v = args[k];
    if (v == null) continue;
    if (sch.type === 'string' && typeof v !== 'string') throw new Error(`參數 ${k} 要是字串`);
    if (sch.type === 'array' && (!Array.isArray(v) || (sch.items?.type === 'string' && v.some((x) => typeof x !== 'string')))) {
      throw new Error(`參數 ${k} 要是${sch.items?.type === 'string' ? '字串' : ''}陣列`);
    }
  }
}

async function handle(store, msg) {
  const { id, method, params } = msg;
  const isNote = id === undefined || id === null;
  if (method === 'initialize') {
    return ok(id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mycelium', version: VERSION }, instructions: INSTRUCTIONS });
  }
  if (method === 'ping') return ok(id, {});
  if (method === 'tools/list') {
    return ok(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return ok(id, { isError: true, content: [{ type: 'text', text: `找不到工具：${params?.name}` }] });
    try {
      const args = params.arguments ?? {};
      if (tool.inputSchema.required.length) {
        const miss = tool.inputSchema.required.filter((k) => args[k] == null);
        if (miss.length) throw new Error(`缺少必填參數：${miss.join('、')}`);
      }
      checkArgTypes(tool.inputSchema, args);
      const result = await tool.run(store, byName(store, args));
      return ok(id, { content: [{ type: 'text', text: JSON.stringify(result ?? null, null, 2) }] });
    } catch (e) {
      return ok(id, { isError: true, content: [{ type: 'text', text: `錯誤：${e.message}` }] });
    }
  }
  if (isNote) return null; // 未知通知（含 notifications/initialized）不回應
  return fail(id, -32601, `未知的方法：${method}`);
}

export async function runMcp(store, { input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const send = (m) => output.write(JSON.stringify(m) + '\n');
  // 依序處理每一行，前一個完成才處理下一個
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch { return send(fail(null, -32700, '無法解析 JSON')); }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return send(fail(null, -32600, '無效的請求'));
      try {
        const res = await handle(store, msg);
        if (res && msg.id !== undefined && msg.id !== null) send(res);
      } catch (e) {
        process.stderr.write(`mcp 內部錯誤：${e.stack ?? e}\n`);
        if (msg.id !== undefined && msg.id !== null) send(fail(msg.id, -32603, `內部錯誤：${e.message}`));
      }
    });
  });
  await new Promise((resolve) => rl.once('close', resolve));
  await chain;
}
