// 盤點表：每一種操作裡「用 id 指向既有對象」的欄位，各自有沒有保護。
// tests/core/ref-inventory.test.mjs 用它核對：操作類型、Store 的寫入方法、MCP 工具、操作裡出現的每個欄位，沒登記在這裡的就紅。
// 新增操作或欄位時要回來補一列，並寫明它被擱置、被決定不採用、被並行移除或移動時的結局。
//
// 每種操作：
//   writers：寫出它的 Store 方法；tools：對應的 MCP 工具。
//   v：Store 寫出的格式版本。story、social 各寫 1、2，或 'refs'（帶了下面任何一個身分欄位、或 v2Fields 的欄位就是 2，否則 1）、
//     'list'（清單裡有 { id, label } 物件就是 2）、'chapters'（帶清單就是 2：新版 Store 的 createSpace，第三輪 2）。社交空間的 remember、invalidate 平常都是 1：只有引用的 id 有寫入被擱置過（同 id 相撞）才帶身分。
//   creates：這筆操作建立的對象的 id 欄位（值是同 id 再寫一次時的結局）。
//   refs：指向既有對象的欄位。每列：
//     to       指向什麼（entity、fact、time_point、unit、episode、merge、conflict）
//     gen      帶身分或擺放的欄位名（沒有就是 null）；genIn 是哪些空間種類的 Store 寫入會帶（預設只有 story）
//     check    套用層做的核對
//     held     對象的寫入被擱置、被決定不採用時的結局
//     gone     對象被並行移除、移動、同 id 重建時的結局
//     guard    原本是例外、後來補上的防線說明（字串）。
//     open     已知、這一輪不補、要主控裁定的（字串）。exception：裁定為明確例外（{ why, worst, visible }）。每一列的狀態（status：已防護、待裁定、不適用）由下面的 statusOf 推出，
//              ref-inventory.test 把每一列的狀態整份釘住：任何一列的狀態變了都要回來改測試。不再用「缺口為零」表示沒有漏報。
//   plain：其餘不指向任何對象的欄位。
// 結局的用語：擱置（留待決定衝突）、略過（丟錯、重播時警告）、較晚者勝、靜默生效（漏報）、懸空（漏報）。

const ENTITY_NOTE = '實體沒有建立身分：同 id 的建立併成同一個實體（逐欄位較晚者勝），沒有刪除、不會被擱置';

export const INVENTORY = {
  create_space: {
    writers: ['createSpace'], tools: [],
    v: { story: 'chapters', social: 'chapters' },
    creates: { space: '同 id 再建立：名稱等欄位覆寫（較晚者勝）' },
    refs: {
      chapters: { to: 'time_point', gen: null, check: '整份清單（timepoints.mjs 的 applyList）：少了被引用的點就擱置；版本 2 的清單換序讓任何事實或敘事單位新變成倒置也擱置', held: '不適用（清單本身就是擺放）',
        gone: '擱置成 time_list_overwrite；用過增量操作後只能加點',
        exception: { why: '舊程式寫的版本 1 清單要照舊重播（fixtures/v3-lists 與 compat 預期值不改）；新版 Store 寫的清單一律版本 2 並檢查倒置（第三輪 2）', worst: '舊資料裡事實或敘事單位的開始晚於結束', visible: '只存在舊程式寫的歷史資料；查詢結果照原樣顯示那個區間（開始晚於結束）' }, note: '新版 Store 帶清單一律寫版本 2（第三輪 2）；套用層對舊程式寫的清單仍是「有 { id, label } 物件才算版本 2」' },
    },
    plain: ['name', 'kind', 'timeAxis'],
  },
  set_chapters: {
    writers: ['setChapters'], tools: ['set_chapters'],
    v: { story: 2, social: 2 },
    creates: {},
    refs: {
      chapters: { to: 'time_point', gen: null, check: '同 create_space；Store 一律寫版本 2，換序讓任何事實或敘事單位新變成倒置就擱置', held: '不適用', gone: '擱置成 time_list_overwrite',
        exception: { why: '舊程式寫的版本 1 清單要照舊重播（fixtures/v3-lists 與 compat 預期值不改）；新版 Store 寫的清單一律版本 2 並檢查倒置（第三輪 2）', worst: '舊資料裡事實或敘事單位的開始晚於結束', visible: '只存在舊程式寫的歷史資料；查詢結果照原樣顯示那個區間（開始晚於結束）' } },
    },
    plain: [],
  },
  insert_time_point: {
    writers: ['insertTimePoint'], tools: ['insert_time_point'],
    v: { story: 2, social: 2 },
    v3Fields: ['before'], // 第五輪 I2：這些欄位有值就寫版本 3
    creates: { id: '同 id 再插入：內容相同視為同一筆；不同就擱置成 time_point_clash' },
    refs: {
      after: { to: 'time_point', gen: null, check: '錨點要在清單裡；錨點 id 有一筆插入被擱置或不採用就連鎖擱置（只認 id，偏保守）',
        held: '連鎖擱置成 time_point_ref_held（7a 第二輪；以前會接到先到者的同 id 點上、沒有紀錄）',
        gone: '錨點不在：擱置成 time_point_violation；錨點被移動：跟著錨點現在的位置（設計 5.1：位置相對於錨點）' },
      before: { to: 'time_point', gen: null, check: 'Store 換算成 after 之外原樣寫進操作；套用層核對：指的點有一筆插入被擱置、不在清單、移除後重插過就擱置（第四輪 I4）',
        held: '連鎖擱置成 time_point_ref_held', gone: '不在：time_point_violation；移除後重插：time_point_reinserted' },
    },
    plain: ['label'],
  },
  update_time_point: {
    writers: ['updateTimePoint'], tools: ['update_time_point'],
    v: { story: 2, social: 2 },
    creates: {},
    refs: {
      id: { to: 'time_point', gen: null, check: '點要在清單裡；同 id 有被擱置的插入就連鎖擱置', held: '連鎖擱置成 time_point_ref_held', gone: '不在：擱置成 time_point_violation',
        guard: '第四輪 I3：移除後同 id 重插過的點，沒帶世代資訊的引用擱置成 time_point_reinserted（只有重插那台、排在重插之後寫的照套；作者選改採後到者照套）' },
    },
    plain: ['label'],
  },
  move_time_point: {
    writers: ['moveTimePoint'], tools: ['move_time_point'],
    v: { story: 2, social: 2 },
    v3Fields: ['before'], // 第五輪 I2：這些欄位有值就寫版本 3
    creates: {},
    refs: {
      id: { to: 'time_point', gen: 'fromNode', genIn: ['story', 'social'], check: '比對擺放（fromNode）', held: '不適用', gone: '不在：time_point_violation；被重新擺放：time_point_moved' },
      after: { to: 'time_point', gen: null, check: '錨點要在清單裡；錨點 id 有一筆插入被擱置或不採用就連鎖擱置', held: '連鎖擱置成 time_point_ref_held',
        gone: '錨點不在：time_point_violation；錨點被移動：跟著錨點現在的位置' },
      before: { to: 'time_point', gen: null, check: 'Store 換算成 after 之外原樣寫進操作；套用層核對：指的點有一筆插入被擱置、不在清單、移除後重插過就擱置（第四輪 I4）',
        held: '連鎖擱置成 time_point_ref_held', gone: '不在：time_point_violation；移除後重插：time_point_reinserted' },
    },
    plain: ['fromNode'],
  },
  remove_time_point: {
    writers: ['removeTimePoint'], tools: ['remove_time_point'],
    v: { story: 2, social: 2 },
    creates: {},
    refs: {
      id: { to: 'time_point', gen: 'fromNode', genIn: ['story', 'social'], check: '比對擺放（fromNode）；被引用就擱置', held: '不適用', gone: '已經不在：不算衝突；被重新擺放：time_point_moved' },
    },
    plain: ['fromNode'],
  },
  create_unit: {
    writers: ['createUnit'], tools: ['create_unit'],
    v: { story: 2 },
    v3Fields: ['afterUnit', 'afterUnitGen'], // 第五輪 I2：這些欄位有值就寫版本 3
    creates: { unitId: '同 id 再建立：內容指紋相同視為同一筆；不同就擱置成 unit_clash' },
    refs: {
      route: { to: 'route', gen: 'routeGen', check: 'routes.mjs 的 refRoute：核對建立身分；上層單位的路線要在這條路線的鏈上', held: '連鎖擱置成 route_ref_held', gone: '路線沒有刪除；同 id 另一次建立：route_ref_held' },
      parent: { to: 'unit', gen: 'parentGen', check: 'refUnit 核對建立身分', held: '連鎖擱置成 unit_ref_held', gone: '單位沒有刪除；同 id 另一次建立：unit_ref_held' },
      basedOn: { to: 'unit', gen: 'basedOnGen', check: 'refUnit 核對建立身分', held: '連鎖擱置成 unit_ref_held', gone: '同上' },
      timeFrom: { to: 'time_point', gen: null, check: '在清單裡、開始不晚於結束；同 id 有被擱置的插入就連鎖擱置', held: '連鎖擱置成 time_point_ref_held', gone: '不在：unit_time_missing；倒置：unit_time_inverted',
        guard: '第四輪 I3：移除後同 id 重插過的點，沒帶世代資訊的引用擱置成 time_point_reinserted（只有重插那台、排在重插之後寫的照套；作者選改採後到者照套）' },
      timeTo: { to: 'time_point', gen: null, check: '同 timeFrom', held: '同 timeFrom', gone: '同 timeFrom', guard: '第四輪 I3：移除後同 id 重插過的點，沒帶世代資訊的引用擱置成 time_point_reinserted（只有重插那台、排在重插之後寫的照套；作者選改採後到者照套）' },
      present: { to: 'entity', gen: null, check: '在場的實體要在這個空間（不在就略過整筆）', held: '不適用', gone: '不適用', note: ENTITY_NOTE },
      afterUnit: { to: 'unit', gen: 'afterUnitGen', check: 'Store 換算成排序鍵之外，指的單位與建立身分也寫進操作；套用層 refUnit 核對（第四輪 I4）',
        held: '連鎖擱置成 unit_ref_held', gone: '同 id 另一次建立：unit_ref_held' },
    },
    plain: ['kind', 'title', 'ord', 'status', 'source', 'parentGen', 'basedOnGen'],
  },
  // 路線（routes.mjs）：用到路線的操作一律版本 6（op-check.mjs 的 usesRoute）
  create_route: {
    writers: ['createRoute'], tools: ['create_route'],
    v: { story: 6 },
    creates: { routeId: '同 id 再建立：擱置成 route_clash' },
    refs: {
      parent: { to: 'route', gen: 'parentGen', check: 'refRoute 核對建立身分；分岔點不能早於上層的', held: '連鎖擱置成 route_ref_held', gone: '路線沒有刪除；同 id 另一次建立：route_ref_held' },
      forkAt: { to: 'time_point', gen: 'forkAtGen', check: 'pointWhy：在清單裡、比對擺放', held: '不適用', gone: '不在：route_time_missing；被移動、同 id 重新插入：route_time_moved' },
      forkUnit: { to: 'unit', gen: 'forkUnitGen', check: 'refUnit 核對建立身分；要在上層路線看得到的地方', held: '連鎖擱置成 unit_ref_held', gone: '單位沒有刪除；同 id 另一次建立：unit_ref_held' },
    },
    plain: ['name', 'condition'],
  },
  update_route: {
    writers: ['updateRoute'], tools: ['update_route'],
    v: { story: 6 },
    creates: {},
    refs: {
      routeId: { to: 'route', gen: 'routeGen', check: 'refRoute 核對建立身分', held: '連鎖擱置成 route_ref_held', gone: '路線沒有刪除；同 id 另一次建立：route_ref_held' },
    },
    plain: ['field', 'value'],
  },
  update_unit: {
    writers: ['updateUnit'], tools: ['update_unit'],
    v: { story: 2 },
    creates: {},
    refs: {
      unitId: { to: 'unit', gen: 'unitGen', check: 'refUnit 核對建立身分', held: '連鎖擱置成 unit_ref_held', gone: '同 id 另一次建立：unit_ref_held' },
      value: { to: 'time_point｜entity（依 field）', gen: null, check: 'time_from、time_to：在清單裡、不倒置，同 id 有被擱置的插入就連鎖擱置；present：實體要在', held: '時間欄位：連鎖擱置成 time_point_ref_held',
        gone: '不在：unit_time_missing；倒置：unit_time_inverted', guard: '第四輪 I3：移除後同 id 重插過的點，沒帶世代資訊的引用擱置成 time_point_reinserted（只有重插那台、排在重插之後寫的照套；作者選改採後到者照套）' },
    },
    plain: ['field', 'unitGen'],
  },
  move_unit: {
    writers: ['moveUnit'], tools: ['move_unit'],
    v: { story: 2 },
    v3Fields: ['afterUnit', 'afterUnitGen'], // 第五輪 I2：這些欄位有值就寫版本 3
    creates: {},
    refs: {
      unitId: { to: 'unit', gen: 'unitGen', check: 'refUnit＋比對擺放（fromParent、fromPlaced）', held: '連鎖擱置成 unit_ref_held', gone: '被另一台移動過：unit_moved' },
      parent: { to: 'unit', gen: 'parentGen', check: 'refUnit；成環就擱置', held: '連鎖擱置成 unit_ref_held', gone: '同 id 另一次建立：unit_ref_held' },
      fromParent: { to: 'unit', gen: 'fromPlaced', check: '比對寫入當下的上層與擺放', held: '不適用', gone: 'unit_moved' },
      afterUnit: { to: 'unit', gen: 'afterUnitGen', check: 'Store 換算成排序鍵之外，指的單位與建立身分也寫進操作；套用層 refUnit 核對（第四輪 I4）',
        held: '連鎖擱置成 unit_ref_held', gone: '同 id 另一次建立：unit_ref_held' },
    },
    plain: ['ord', 'unitGen', 'parentGen', 'fromPlaced'],
  },
  create_entity: {
    writers: ['upsertEntity'], tools: ['upsert_entity'],
    v: { story: 1, social: 1 },
    creates: { entityId: '同 id 再建立：併成同一個實體，逐欄位較晚者勝，被蓋掉的值進 overwrites' },
    refs: {},
    plain: ['type', 'name', 'summary'],
  },
  update_entity: {
    writers: ['upsertEntity'], tools: ['upsert_entity'],
    v: { story: 1, social: 1 },
    creates: {},
    refs: {
      entityId: { to: 'entity', gen: null, check: '不存在就先建空殼（比建立更早到的更新不會遺失）', held: '不適用', gone: '不適用', note: ENTITY_NOTE },
    },
    plain: ['field', 'value'],
  },
  add_alias: {
    writers: ['addAlias'], tools: ['add_alias'],
    v: { story: 1, social: 1 },
    creates: { aliasId: '同 id 再寫：內容相同視為同一筆；不同就擱置成 alias_clash（7a 第二輪）。資料表與全文索引都留先到者' },
    refs: {
      entityId: { to: 'entity', gen: null, check: '不核對', held: '不適用', gone: '不適用', note: ENTITY_NOTE,
        guard: '第四輪 I5：Store 拒絕不存在或在別的空間的人物；歷史操作照舊寫入並 console.warn' },
    },
    plain: ['alias', 'platform', 'isHandle', 'audience'],
  },
  log_episode: {
    writers: ['logEpisode'], tools: ['log_episode'],
    v: { story: 'refs', social: 1 },
    creates: { episodeId: '同 id 再寫：版本 1 內容相同視為同一筆、不同就擱置成 episode_clash；版本 2 一律擱置成 episode_clash。全文索引維持先到者' },
    refs: {
      at: { to: 'time_point', gen: 'atGen', check: '版本 2（小說空間的章節軸）：比對擺放；版本 1 不核對（歷史語意）', held: '不適用',
        gone: '不在：episode_time_missing；被移動、同 id 重新插入、沒帶節點：episode_time_moved',
        guard: '第四輪 I3：版本 1 碰到移除後重插過的點擱置成 time_point_reinserted；只移除不重插時，recall 排除相關紀錄與事實並 console.warn 一次' },
      entityIds: { to: 'entity', gen: null, check: '不核對', held: '不適用', gone: '不適用', note: ENTITY_NOTE },
    },
    plain: ['source', 'audience', 'body'],
  },
  remember: {
    writers: ['remember'], tools: ['remember'],
    // Task 8：小說空間一律帶 canon（缺省 proposed），一律寫版本 4；社交空間不能帶 v4Fields（Store 丟錯）
    v: { story: 4, social: 'refs' },
    v2Fields: ['subjectKind', 'object'],
    v4Fields: ['canon', 'work', 'workGen', 'sourceRef', 'docSync'],
    creates: { factId: '同 id 再寫：版本 2 一律擱置成 fact_clash；版本 1 內容相同視為同一筆、不同就擱置成 fact_clash。全文索引維持先到者' },
    refs: {
      route: { to: 'route', gen: 'routeGen', check: 'routes.mjs 的 refRoute：核對建立身分；事實的開始不能早於分岔點（route_before_fork）', held: '連鎖擱置成 route_ref_held', gone: '路線沒有刪除；同 id 另一次建立：route_ref_held' },
      subjectId: { to: 'entity｜unit', gen: 'subjectGen', check: '版本 2：實體要在這個空間，單位用 refUnit；版本 1 不核對', held: '單位：連鎖擱置成 fact_ref_held', gone: '同 id 另一次建立的單位：fact_ref_held',
        note: `主體是實體時沒有身分欄位。${ENTITY_NOTE}`, genWhen: 'subjectKind' },
      objectEntity: { to: 'entity', gen: null, check: '版本 1 不核對（歷史語意）；版本 2 的操作改用 object', held: '不適用', gone: '不適用', note: ENTITY_NOTE },
      objectFact: { to: 'fact', gen: 'objectGen', check: '只出現在版本 1（社交空間；小說空間的 Store 一律改寫成 object＋objectGen）：那個 id 有寫入被擱置、不採用、或同 id 相撞過，就連鎖擱置',
        held: '連鎖擱置成 fact_ref_held', gone: '事實沒有刪除；同 id 相撞過：fact_ref_held；從來不存在：照舊寫入（歷史語意）', socialOnly: true },
      object: { to: 'entity｜unit｜time_point｜fact', gen: 'objectGen', check: 'checkRef：單位、事實核對建立身分，時間點比對擺放', held: '連鎖擱置成 fact_ref_held',
        gone: '時間點不在：fact_time_missing；被重新擺放：fact_time_moved；單位或事實同 id 另一次建立：fact_ref_held', genWhen: 'objectRef' },
      supersedes: { to: 'fact', gen: 'supersedesGen', check: '版本 2：逐條 refFact＋舊區間（supersedeProblem）；版本 1（社交空間）：那個 id 有寫入被擱置、不採用、同 id 相撞過就連鎖擱置，只改同一個空間的事實',
        held: '連鎖擱置成 fact_ref_held', gone: '同 id 另一條：fact_ref_held；會讓舊事實倒置：fact_time_inverted' },
      validFrom: { to: 'time_point', gen: 'validFromGen', check: '版本 2：在清單裡、不倒置、比對擺放；版本 1 不核對（歷史語意）', held: '不適用',
        gone: '不在：fact_time_missing；被移動、同 id 重新插入、沒帶節點：fact_time_moved；倒置：fact_time_inverted',
        guard: '第四輪 I3：版本 1 碰到移除後重插過的點擱置成 time_point_reinserted；只移除不重插時，recall 排除相關紀錄與事實並 console.warn 一次' },
      validTo: { to: 'time_point', gen: 'validToGen', check: '同 validFrom', held: '不適用', gone: '同 validFrom', guard: '第四輪 I3：版本 1 碰到移除後重插過的點擱置成 time_point_reinserted；只移除不重插時，recall 排除相關紀錄與事實並 console.warn 一次' },
      sourceEpisode: { to: 'episode', gen: 'sourceEpisodeGen', check: 'Store 寫入前要在這個空間；版本 2：refEpisode 核對建立身分；版本 1：那筆紀錄有寫入被擱置、不採用就連鎖擱置',
        held: '連鎖擱置成 fact_ref_held', gone: '紀錄沒有刪除；同 id 相撞：fact_ref_held；從來不存在：版本 2 略過並警告，版本 1 照舊寫入（歷史語意）並警告' },
      // Task 8：作品範圍（版本 4）
      contradicts: { to: 'fact', gen: 'contradictsGen', check: 'beliefs.mjs 的 stanceWhy：checkRef 核對建立身分；指到的不是 stance = fact 就丟錯', held: '連鎖擱置成 fact_ref_held', gone: '同 id 另一條：fact_ref_held；從來不存在、在別的空間：略過並警告' },
      work: { to: 'unit', gen: 'workGen', check: 'canon.mjs 的 workWhy：REF_KINDS.unit.check 核對建立身分；指到的不是作品、不存在、或在社交空間就丟錯', held: '連鎖擱置成 fact_ref_held',
        gone: '單位沒有刪除；同 id 另一次建立：fact_ref_held' },
    },
    plain: ['predicate', 'audience', 'author', 'confidence', 'objectText', 'subjectKind', 'canon', 'sourceRef', 'docSync', 'stance', 'contentOnly'],
  },
  invalidate: {
    writers: ['invalidate'], tools: ['invalidate'],
    v: { story: 2, social: 'refs' },
    creates: {},
    refs: {
      route: { to: 'route', gen: 'routeGen', check: 'routes.mjs 的 refRoute：核對建立身分；失效的時間點不能早於分岔點；事實要在這條路線上看得到', held: '連鎖擱置成 route_ref_held', gone: '路線沒有刪除；同 id 另一次建立：route_ref_held' },
      factId: { to: 'fact', gen: 'factGen', check: '版本 2：refFact 核對建立身分、檢查改完的區間；版本 1（社交空間）：那個 id 有寫入被擱置、不採用、相撞過就連鎖擱置，只改同一個空間的事實',
        held: '連鎖擱置成 fact_ref_held', gone: '同 id 另一條：fact_ref_held；會讓事實倒置：fact_time_inverted；從來不存在：版本 2 略過並警告，版本 1 無聲略過（歷史語意）' },
      at: { to: 'time_point', gen: 'atGen', check: '版本 2：比對擺放；版本 1 不核對（歷史語意）', held: '不適用',
        gone: '不在：fact_time_missing；被移動、同 id 重新插入、沒帶節點：fact_time_moved', guard: '第四輪 I3：版本 1 碰到移除後重插過的點擱置成 time_point_reinserted；只移除不重插時，recall 排除相關紀錄與事實並 console.warn 一次' },
      by: { to: 'fact', gen: 'byGen', check: 'Store 寫入前要在這個空間；版本 2：refFact；版本 1：同 factId', held: '連鎖擱置成 fact_ref_held',
        gone: '同 id 另一條：fact_ref_held；從來不存在：版本 2 略過並警告，版本 1 照舊寫入（歷史語意）' },
    },
    plain: [],
  },
  // 7b：版本 2 的取代（計畫 Task 7「7b 設計補充」）。新事實 fact 的形狀同 remember 的 data，裡面的引用（主體、客體、validTo、sourceEpisode）
  // 跟版本 2 的 remember 一樣帶身分、由 factV2Check 核對（Store 寫入時一律帶；ref-inventory.test 另外核對巢狀的身分欄位）。
  supersede: {
    writers: ['supersede'], tools: ['supersede'],
    // Task 8：小說空間的新事實一律帶 canon（缺省 proposed），寫版本 4
    v: { story: 4, social: 2 },
    creates: { fact: '新事實：同 id 已存在擱置成 fact_clash；被擱置（任何種類）時衝突表登記它的 id（HELD_TARGET），之後只憑 id 的引用連鎖擱置；被 double_supersede 擱置時資料列在、status = held，帶身分的引用由 refFact 擋下' },
    refs: {
      route: { to: 'route', gen: 'routeGen', check: 'routes.mjs 的 refRoute：核對建立身分；取代的時間點不能早於分岔點；同一條路線重複取代擱置成 route_double_supersede', held: '連鎖擱置成 route_ref_held', gone: '路線沒有刪除；同 id 另一次建立：route_ref_held' },
      oldFactId: { to: 'fact', gen: 'oldFactGen', genIn: ['story', 'social'], check: 'refFact：核對建立身分、status = held 也擋；at 要嚴格晚於它的開始；已被取代或在 at 已不成立就擱置成 double_supersede',
        held: '連鎖擱置成 fact_ref_held', gone: '同 id 另一條：fact_ref_held；at 被並行移到它的開始之前：fact_time_inverted；從來不存在、在別的空間：略過並警告' },
      at: { to: 'time_point', gen: 'atGen', check: 'pointWhy：在清單裡、比對擺放（日期軸比字串）', held: '不適用',
        gone: '不在：fact_time_missing；被移動、同 id 重新插入、沒帶節點：fact_time_moved（改採後到者放行）' },
    },
    plain: [],
  },
  // Task 8：更正。新事實（fact，可省略＝只撤回）的欄位由 op-check.mjs 的 COR_FACT_FIELDS 核對
  correct: {
    writers: ['correct'], tools: ['correct'],
    v: { story: 4, social: 4 },
    creates: { fact: '新事實：同 id 已存在擱置成 fact_clash；被擱置（任何種類）時衝突表登記它的 id（HELD_TARGET），之後只憑 id 的引用連鎖擱置；被 double_correct、canon_downgrade 擱置時資料列在、status = held' },
    refs: {
      oldFactId: { to: 'fact', gen: 'oldFactGen', genIn: ['story', 'social'], check: 'refFact：核對建立身分、status = held 也擋；同一範圍已有生效的更正擱置成 double_correct；等級較低擱置成 canon_downgrade',
        held: '連鎖擱置成 fact_ref_held', gone: '同 id 另一條：fact_ref_held；從來不存在、在別的空間：略過並警告' },
      work: { to: 'unit', gen: 'workGen', check: 'canon.mjs 的 workWhy', held: '連鎖擱置成 fact_ref_held', gone: '單位沒有刪除；同 id 另一次建立：fact_ref_held' },
    },
    plain: ['reason', 'audience', 'canon'],
  },
  set_no_proactive: {
    writers: ['setNoProactive'], tools: ['set_no_proactive'],
    v: { story: 4, social: 4 },
    creates: {},
    refs: {
      refId: { to: 'fact 或 episode（依 kind）', gen: 'refGen', genIn: ['story', 'social'],
        check: 'refFact 或 refEpisode 核對建立身分，並核對可見範圍', held: '連鎖擱置成 fact_ref_held',
        gone: '同 id 另一次建立：fact_ref_held；從來不存在或在別的空間：略過並警告' },
    },
    plain: ['kind', 'active', 'reason', 'audience'],
  },
  // Task 9：文件已經跟著事實改好（清掉待修復、可換出處）。只用在小說空間；一律版本 4。
  mark_doc_synced: {
    writers: ['markDocSynced'], tools: ['mark_doc_synced'],
    v: { story: 4 },
    creates: {},
    refs: {
      factId: { to: 'fact', gen: 'factGen', check: 'refFact：核對建立身分、status = held 也擋', held: '連鎖擱置成 fact_ref_held',
        gone: '同 id 另一條：fact_ref_held；從來不存在、在別的空間、社交空間：略過並警告' },
    },
    plain: ['sourceRef'],
  },
  // Task 11：批次操作（設計 5.11）。一律版本 4；子操作各自是本表的一列，emitBatch 試跑時逐筆過 op-check（子操作的欄位、版本照各自那一列核對）。
  // 批內的依賴用 core/oprefs.mjs 的 producedIds／referencedIds：引用到同批被擱置的子操作建立的紀錄，一併擱置成 batch_dependent。
  batch: {
    writers: ['emitBatch', 'diverge'], tools: ['import_story', 'diverge'],
    v: { story: 4, social: 4 },
    creates: {},
    refs: {},
    plain: ['label', 'ops'],
  },
  // Task 10：定案、退回、重開（decide.mjs）。只用在小說空間；一律版本 4。確認來源不合格：略過並警告。
  decide: {
    writers: ['decide'], tools: ['decide'],
    v: { story: 4 },
    creates: {},
    refs: {
      factId: { to: 'fact', gen: 'factGen', check: 'decide.mjs 的 targetOf：refFact 核對建立身分、status = held 也擋（已退回的身分對得上照樣認得）', held: '連鎖擱置成 fact_ref_held',
        gone: '同 id 另一條：fact_ref_held；從來不存在、在別的空間、社交空間：略過並警告' },
    },
    plain: ['confirmation'],
  },
  reject: {
    writers: ['reject'], tools: ['reject'],
    v: { story: 4 },
    creates: {},
    refs: {
      factId: { to: 'fact', gen: 'factGen', check: 'decide.mjs 的 targetOf：refFact 核對建立身分、status = held 也擋（已退回的身分對得上照樣認得）', held: '連鎖擱置成 fact_ref_held',
        gone: '同 id 另一條：fact_ref_held；從來不存在、在別的空間、社交空間：略過並警告' },
    },
    plain: ['confirmation'],
  },
  reopen: {
    writers: ['reopen'], tools: [],
    v: { story: 4 },
    creates: {},
    refs: {
      factId: { to: 'fact', gen: 'factGen', check: 'decide.mjs 的 targetOf：refFact 核對建立身分、status = held 也擋（已退回的身分對得上照樣認得）', held: '連鎖擱置成 fact_ref_held',
        gone: '同 id 另一條：fact_ref_held；從來不存在、在別的空間、社交空間：略過並警告' },
    },
    plain: [],
  },
  merge: {
    writers: ['mergeEntities'], tools: ['merge_entities'],
    v: { story: 1, social: 1 },
    creates: { mergeId: '同 id 再寫：內容（空間、from、to、reason）相同照舊補欄位；不同就擱置成 merge_clash（7a 第二輪；以前靜默覆寫 merges、from 的 merged_into 卻留著）。先到的 unmerge 留下的墓碑：補欄位、維持已還原' },
    refs: {
      fromId: { to: 'entity', gen: null, check: '不核對（Store 寫入前檢查存在與同空間）', held: '不適用', gone: '不適用', note: ENTITY_NOTE },
      toId: { to: 'entity', gen: null, check: '同 fromId；同一人被併到不同對象：全部 pending，由 resolve_merge 選', held: '不適用', gone: '不適用', note: ENTITY_NOTE },
    },
    plain: ['reason'],
  },
  unmerge: {
    writers: ['unmerge'], tools: ['unmerge'],
    v: { story: 1, social: 1 },
    creates: {},
    refs: {
      mergeId: { to: 'merge', gen: null, check: '不存在就留墓碑（之後到的同 id 合併維持已還原）；同 id 有合併被擱置或不採用就連鎖擱置', held: '連鎖擱置成 merge_ref_held', gone: '不適用（合併沒有刪除）' },
    },
    plain: [],
  },
  resolve_merge: {
    writers: ['resolveMerge'], tools: ['resolve_merge'],
    v: { story: 1, social: 1 },
    creates: {},
    refs: {
      keepMergeId: { to: 'merge', gen: null, check: '不存在就略過並警告；同 id 有合併被擱置或不採用就連鎖擱置', held: '連鎖擱置成 merge_ref_held', gone: '不適用',
        exception: { why: '合併不會被移除，缺少只會是資料有誤；改成擱置會改變歷史重播結果', worst: '這筆選定沒有作用', visible: '第三輪 6 起留警告（console.warn，含合併 id 與操作 id）' } },
    },
    plain: [],
  },
  resolve_conflict: {
    writers: ['resolveConflict'], tools: ['resolve_conflict'],
    v: { story: 2, social: 2 },
    creates: {},
    refs: {
      conflictId: { to: 'conflict', gen: null, check: '同一個空間、還在待決定', held: '不適用',
        gone: '找不到或已解決：不生效並警告（設計 5.9：重建後衝突的對象換了，新的衝突會再出現）；保留先到者跨重播有效（declinedOps）' },
    },
    plain: ['choice'],
  },
};

// 每一列的狀態：有 open 就是「待裁定」；有 exception（why 為何不補、worst 最壞情況、visible 作者怎麼看得到）就是「明確例外」；結局全是「不適用」（實體這類沒有建立身分、不會被擱置的對象）就是「不適用」；其餘「已防護」。
export function statusOf(r) {
  if (r.open) return '待裁定';
  if (r.exception) return '明確例外';
  if (r.held?.startsWith('不適用') && r.gone?.startsWith('不適用')) return '不適用';
  return '已防護';
}

// Store／MCP 收到之後「先轉換」才寫進操作的引用：寫出的操作裡看不到原本的欄位，所以另外列。
//   writer：Store 方法；arg：收到的參數；becomes：轉成操作裡的什麼；protect：轉換後受什麼保護；status：同上。
export const CONVERSIONS = [
  { writer: 'insertTimePoint', arg: 'before', becomes: 'after（before 前一個點的 id；before 是第一個點時 after = null）',
    protect: '第四輪 I4：before 也原樣寫進版本 2 操作，套用層核對（被擱置的插入、不在、重插過就擱置）。轉成 after 之後同 insert_time_point.after：錨點要在、錨點 id 有被擱置的插入就連鎖擱置。before 本身不帶擺放：另一台並行在 before 前面插了點，新點會排在那個點之後、before 之前的位置就變了',
    status: '已防護' },
  { writer: 'moveTimePoint', arg: 'before', becomes: 'after（同上）', protect: '第四輪 I4：before 也原樣寫進版本 2 操作，核對同 insertTimePoint；after 同 move_time_point.after', status: '已防護' },
  { writer: 'createUnit', arg: 'after', becomes: 'ord（排序鍵，用寫入當下同層單位的排序鍵算出）',
    protect: '第四輪 I4：after 指的單位與建立身分（afterUnit、afterUnitGen）也寫進操作，refUnit 核對，被擱置或同 id 另一次建立就擱置。排序鍵是值、不指向對象：另一台並行移動或刪不掉 after 指的單位，新單位照排序鍵排（排序鍵相同時依 id）。after 指的單位被擱置或不存在時 Store 寫入前就拒絕', status: '已防護' },
  { writer: 'moveUnit', arg: 'after', becomes: 'ord（同上）', protect: '同 createUnit.after（afterUnit、afterUnitGen）；移動本身另有 fromParent、fromPlaced 比對擺放', status: '已防護' },
];

// MCP 工具 → 它寫出的操作類型（只讀的工具是空陣列）。
export const TOOL_OPS = {
  log_episode: ['log_episode'], upsert_entity: ['create_entity', 'update_entity'], add_alias: ['add_alias'], remember: ['remember'],
  create_route: ['create_route'], update_route: ['update_route'], list_routes: [],
  invalidate: ['invalidate'], case_check: [], scene_brief: [], open_threads: [], who_knows: [], knowledge_of: [], casebook: [], supersede: ['supersede'], diverge: ['batch'], correct: ['correct'], affected_facts: [], list_events: [], merge_entities: ['merge'], unmerge: ['unmerge'], list_merges: [], resolve_merge: ['resolve_merge'],
  list_conflicts: [], resolve_conflict: ['resolve_conflict'], set_chapters: ['set_chapters'], list_time_points: [],
  insert_time_point: ['insert_time_point'], update_time_point: ['update_time_point'], move_time_point: ['move_time_point'],
  remove_time_point: ['remove_time_point'], create_unit: ['create_unit'], update_unit: ['update_unit'], move_unit: ['move_unit'],
  list_units: [], get_unit: [], recall: [], get_entity: [], search: [], timeline: [], neighbors: [], list_spaces: [],
  mark_doc_synced: ['mark_doc_synced'], list_repairs: [], check_sources: [], set_no_proactive: ['set_no_proactive'],
  decide: ['decide'], reject: ['reject'], list_review: [],
  import_story: ['batch'],
};

// 盤點表攤成 Markdown（報告用）。
export function toMarkdown() {
  const out = ['| 操作 | 欄位 | 指向 | Store 寫的版本（小說／社交） | 身分或擺放欄位 | 套用層的核對 | 對象被擱置、不採用 | 對象被移除、移動、同 id 重建 | 狀態 |',
    '|---|---|---|---|---|---|---|---|---|'];
  const ver = (v) => (v === undefined ? '不能寫' : v === 'refs' ? '有身分欄位就 2，否則 1' : v === 'list' ? '清單有物件就 2，否則 1' : v === 'chapters' ? '帶清單就 2，否則 1' : String(v));
  for (const [type, e] of Object.entries(INVENTORY)) {
    const v = `${ver(e.v.story)}／${ver(e.v.social)}`;
    for (const [f, why] of Object.entries(e.creates)) {
      if (f === 'open') continue;
      out.push(`| ${type} | ${f}（建立） | — | ${v} | — | ${why} | — | — | ${e.creates.open ? `待裁定：${e.creates.open}` : '已防護'} |`);
    }
    for (const [f, r] of Object.entries(e.refs)) {
      out.push(`| ${type} | ${f} | ${r.to} | ${v} | ${r.gen ?? '無'} | ${r.check}${r.note ? `（${r.note}）` : ''} | ${r.held} | ${r.gone} | ${statusOf(r)}${r.open ? `：${r.open}` : ''}${r.guard ? `：${r.guard}` : ''}${r.exception ? `：為何不補：${r.exception.why}；最壞：${r.exception.worst}；作者怎麼看到：${r.exception.visible}` : ''} |`);
    }
  }
  out.push('', '先轉換才寫進操作的引用：', '', '| Store 方法 | 參數 | 轉成 | 轉換後的保護 | 狀態 |', '|---|---|---|---|---|');
  for (const c of CONVERSIONS) out.push(`| ${c.writer} | ${c.arg} | ${c.becomes} | ${c.protect} | ${c.status}${c.exception ? `：為何不補：${c.exception.why}；最壞：${c.exception.worst}；作者怎麼看到：${c.exception.visible}` : ''} |`);
  return out.join('\n');
}
