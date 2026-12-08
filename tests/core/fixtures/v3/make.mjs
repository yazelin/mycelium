// 產生格式 3 相容夾具：手寫的操作物件，固定 id 與 hlc，不經 Store、不讀系統時鐘與亂數。
// 重跑結果逐位元相同。內容全是虛構的甲、乙、丙、丁。
// 用法：node tests/core/fixtures/v3/make.mjs  （寫到同目錄的 ops/）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DROP_OP_ID = 'A-0031'; // 負控制要拿掉的那筆：有效果的 invalidate

const BASE = 1760000000000;

export function buildOps() {
  const out = { A: [], B: [] };
  let tick = 0;
  const label = {};
  const emit = (dev, type, space, data, name) => {
    tick += 1;
    const hlc = `${String(BASE + tick * 1000).padStart(13, '0')}-0000-${dev}`;
    const id = `${dev}-${String(out[dev].length + 1).padStart(4, '0')}`;
    out[dev].push({ id, dev, hlc, type, space, data });
    if (name) label[name] = id;
    return id;
  };
  const A = (type, space, data, name) => emit('A', type, space, data, name);
  const B = (type, space, data, name) => emit('B', type, space, data, name);

  // ---- 社交空間（日期軸）----
  A('create_space', 'soc', { name: '社交', kind: 'social', timeAxis: 'date' });
  for (const [id, name, summary] of [['s-jia', '甲', '常在城東出入'], ['s-yi', '乙', null], ['s-bing', '丙', '話不多'], ['s-ding', '丁', null]]) {
    A('create_entity', 'soc', summary ? { entityId: id, type: 'person', name, summary } : { entityId: id, type: 'person', name });
  }
  B('create_entity', 'soc', { entityId: 's-ding2', type: 'person', name: '丁丁' });
  B('create_entity', 'soc', { entityId: 's-yi2', type: 'person', name: '乙二' });
  // 兩台各自改同一人物的名稱，留下 overwrites
  A('update_entity', 'soc', { entityId: 's-bing', field: 'summary', value: '話很少' });
  B('update_entity', 'soc', { entityId: 's-bing', field: 'summary', value: '話不太多' });
  // 別名：公開、私下、同平台同帳號撞名（isHandle 衝突）
  A('add_alias', 'soc', { aliasId: 'al-1', entityId: 's-jia', alias: '阿甲' });
  A('add_alias', 'soc', { aliasId: 'al-2', entityId: 's-yi', alias: '小乙乙', audience: 'person:s-yi' });
  A('add_alias', 'soc', { aliasId: 'al-3', entityId: 's-bing', alias: 'bing_handle', platform: 'chat', isHandle: true });
  B('add_alias', 'soc', { aliasId: 'al-4', entityId: 's-ding', alias: 'bing_handle', platform: 'chat', isHandle: true });
  B('add_alias', 'soc', { aliasId: 'al-5', entityId: 's-ding', alias: '丁老師', audience: 'group:g1' });
  // 紀錄
  A('log_episode', 'soc', { episodeId: 'ep-1', at: '2026-01-02', source: 'chat', audience: 'public', body: '甲和乙在城東喝茶聊了很久', entityIds: ['s-jia', 's-yi'] });
  B('log_episode', 'soc', { episodeId: 'ep-2', at: '2026-02-03', source: 'chat', audience: 'group:g1', body: '丁在群組裡提到想搬家', entityIds: ['s-ding'] });
  A('log_episode', 'soc', { episodeId: 'ep-3', at: '2026-03-04', source: 'dm', audience: 'person:s-yi', body: '乙私下跟我說她想換工作', entityIds: ['s-yi'] });

  // ---- 事實：remember 帶 supersedes ----
  A('remember', 'soc', { factId: 'f-1', subjectId: 's-jia', predicate: '住在', objectText: '城東', validFrom: '2026-01-01', audience: 'public', author: 'test', sourceEpisode: 'ep-1', confidence: 0.9 });
  A('remember', 'soc', { factId: 'f-2', subjectId: 's-jia', predicate: '住在', objectText: '城西', validFrom: '2026-03-01', audience: 'public', author: 'test', supersedes: ['f-1'] });
  // 兩台各自取代同一條事實：先到的取得效果，後到的不改動
  A('remember', 'soc', { factId: 'f-3', subjectId: 's-yi', predicate: '喜歡', objectText: '茶', validFrom: '2026-01-05', audience: 'public', author: 'test' });
  A('remember', 'soc', { factId: 'f-4', subjectId: 's-yi', predicate: '喜歡', objectText: '咖啡', validFrom: '2026-02-01', audience: 'public', author: 'test', supersedes: ['f-3'] });
  B('remember', 'soc', { factId: 'f-5', subjectId: 's-yi', predicate: '喜歡', objectText: '果汁', validFrom: '2026-02-10', audience: 'public', author: 'test', supersedes: ['f-3'] });
  // 取代的是已經被取代過的事實（valid_to 非空，不覆蓋）
  B('remember', 'soc', { factId: 'f-5b', subjectId: 's-yi', predicate: '喜歡', objectText: '汽水', validFrom: '2026-02-20', audience: 'public', author: 'test', supersedes: ['f-4', 'f-3'] });
  // 丙：先失效在 06-01，再失效在更早的 04-01（較早者勝）；丁的相反（較晚者不動）
  A('remember', 'soc', { factId: 'f-6', subjectId: 's-bing', predicate: '待在', objectText: '學校', validFrom: '2026-01-01', audience: 'public', author: 'test' });
  A('remember', 'soc', { factId: 'f-7', subjectId: 's-ding', predicate: '待在', objectText: '工地', validFrom: '2026-01-01', audience: 'public', author: 'test' });
  A('invalidate', 'soc', { factId: 'f-6', at: '2026-06-01', by: 'f-18' });
  B('invalidate', 'soc', { factId: 'f-7', at: '2026-04-01' });
  B('invalidate', 'soc', { factId: 'f-7', at: '2026-06-01', by: 'f-5' });
  // 不直觀案例：先被取代，之後又被「較早時間、不帶 by」的失效碰到：valid_to 往前移，superseded_by 保留前一個值
  A('remember', 'soc', { factId: 'f-8', subjectId: 's-ding', predicate: '養', objectText: '貓', validFrom: '2026-01-01', audience: 'public', author: 'test' });
  A('remember', 'soc', { factId: 'f-9', subjectId: 's-ding', predicate: '養', objectText: '狗', validFrom: '2026-02-01', audience: 'public', author: 'test', supersedes: ['f-8'] });
  // 其他欄位填充，讓有效果的 invalidate 落在 A-0031
  A('add_alias', 'soc', { aliasId: 'al-6', entityId: 's-jia', alias: '甲先生' });
  B('add_alias', 'soc', { aliasId: 'al-7', entityId: 's-bing', alias: '丙同學', audience: 'person:s-bing' });
  // 私下範圍：乙的私下事實與同範圍的取代
  A('remember', 'soc', { factId: 'f-10', subjectId: 's-yi', predicate: '打算', objectText: '轉職', validFrom: '2026-03-04', audience: 'person:s-yi', author: 'test', sourceEpisode: 'ep-3' });
  A('remember', 'soc', { factId: 'f-11', subjectId: 's-yi', predicate: '打算', objectText: '留任', validFrom: '2026-05-01', audience: 'person:s-yi', author: 'test', supersedes: ['f-10'] });
  A('log_episode', 'soc', { episodeId: 'ep-4', at: '2026-04-10', source: 'chat', audience: 'public', body: '丙在城南的市集遇到丁', entityIds: ['s-bing', 's-ding'] });
  A('remember', 'soc', { factId: 'f-15', subjectId: 's-yi', predicate: '住在', objectText: '城南', validFrom: '2026-01-01', validTo: '2026-12-31', audience: 'public', author: 'test', sourceEpisode: 'ep-4' });
  A('remember', 'soc', { factId: 'f-16', subjectId: 's-bing', predicate: '朋友', objectEntity: 's-ding', validFrom: '2026-04-10', audience: 'public', author: 'test', sourceEpisode: 'ep-4' });
  A('add_alias', 'soc', { aliasId: 'al-8', entityId: 's-ding', alias: '老丁' });
  A('update_entity', 'soc', { entityId: 's-jia', field: 'summary', value: '常在城東與城西出入' });
  A('remember', 'soc', { factId: 'f-17', subjectId: 's-jia', predicate: '興趣', objectText: '下棋', validFrom: '2026-01-01', audience: 'public', author: 'test' });
  A('remember', 'soc', { factId: 'f-18', subjectId: 's-bing', predicate: '興趣', objectText: '養花', validFrom: '2026-01-01', audience: 'public', author: 'test' });
  A('invalidate', 'soc', { factId: 'f-6', at: '2026-04-01' }, 'effect');
  A('invalidate', 'soc', { factId: 'f-8', at: '2026-01-15' }, 'trap');
  B('remember', 'soc', { factId: 'f-12', subjectId: 's-ding', predicate: '打算', objectText: '搬到北邊', validFrom: '2026-02-03', audience: 'group:g1', author: 'test', sourceEpisode: 'ep-2' });
  A('remember', 'soc', { factId: 'f-13', subjectId: 's-jia', predicate: '朋友', objectEntity: 's-yi', validFrom: '2026-01-02', audience: 'public', author: 'test' });
  B('remember', 'soc', { factId: 'f-14', subjectId: 's-yi', predicate: '朋友', objectEntity: 's-bing', validFrom: '2026-01-10', audience: 'public', author: 'test' });

  // ---- 待決定合併：丁丁被兩台併到不同對象 ----
  A('merge', 'soc', { mergeId: 'm-1', fromId: 's-ding2', toId: 's-ding', reason: '同一人' });
  B('merge', 'soc', { mergeId: 'm-2', fromId: 's-ding2', toId: 's-bing', reason: '也許是丙' });
  // 已生效的合併，之後又有人 unmerge 另一筆
  A('merge', 'soc', { mergeId: 'm-3', fromId: 's-yi2', toId: 's-yi', reason: '同一人' });
  B('merge', 'soc', { mergeId: 'm-4', fromId: 's-yi2', toId: 's-yi', reason: '同一人（重複）' });
  B('unmerge', 'soc', { mergeId: 'm-4' });

  // ---- 故事空間（章節軸）----
  A('create_space', 'nov', { name: '示範故事', kind: 'story', timeAxis: 'chapter' });
  A('set_chapters', 'nov', { chapters: ['第一章', '第二章', '第三章'] });
  for (const [id, name, summary] of [['n-jia', '甲', '年輕的學徒'], ['n-yi', '乙', '甲的師姊'], ['n-bing', '丙', '路過的商人'], ['n-ding', '丁', '山上的守門人'], ['n-ding2', '丁老', null]]) {
    B('create_entity', 'nov', summary ? { entityId: id, type: 'person', name, summary } : { entityId: id, type: 'person', name });
  }
  A('add_alias', 'nov', { aliasId: 'nal-1', entityId: 'n-jia', alias: '小甲' });
  B('log_episode', 'nov', { episodeId: 'nep-1', at: '第一章', source: 'draft', audience: 'public', body: '甲在山門前遇見乙', entityIds: ['n-jia', 'n-yi'] });
  A('log_episode', 'nov', { episodeId: 'nep-2', at: '第二章', source: 'draft', audience: 'role:author', body: '作者備註：丙其實是丁的舊識', entityIds: ['n-bing', 'n-ding'] });
  A('remember', 'nov', { factId: 'nf-1', subjectId: 'n-jia', predicate: '身分', objectText: '學徒', validFrom: '第一章', audience: 'public', author: 'test' });
  A('remember', 'nov', { factId: 'nf-2', subjectId: 'n-jia', predicate: '身分', objectText: '掌門', validFrom: '第三章', audience: 'public', author: 'test', supersedes: ['nf-1'] });
  // 謂語「知道」且客體是另一條事實
  B('remember', 'nov', { factId: 'nf-3', subjectId: 'n-yi', predicate: '知道', objectFact: 'nf-2', validFrom: '第三章', audience: 'public', author: 'test' });
  // 章節軸的第二次 set_chapters：只加長，不移除章節
  A('set_chapters', 'nov', { chapters: ['第一章', '第二章', '第三章', '第四章'] });
  A('remember', 'nov', { factId: 'nf-4', subjectId: 'n-bing', predicate: '住在', objectText: '渡口', validFrom: '第二章', validTo: '第四章', audience: 'public', author: 'test' });
  A('remember', 'nov', { factId: 'nf-5', subjectId: 'n-ding', predicate: '計畫', objectText: '關閉山門', validFrom: '第二章', audience: 'role:author', author: 'test', sourceEpisode: 'nep-2' });
  // 公開的「知道」指向看不到的事實：整條不呈現
  B('remember', 'nov', { factId: 'nf-6', subjectId: 'n-bing', predicate: '知道', objectFact: 'nf-5', validFrom: '第三章', audience: 'public', author: 'test' });
  B('remember', 'nov', { factId: 'nf-7', subjectId: 'n-ding', predicate: '守著', objectEntity: 'n-jia', validFrom: '第三章', audience: 'public', author: 'test' });
  A('invalidate', 'nov', { factId: 'nf-7', at: '第四章', by: 'nf-4' });
  A('invalidate', 'nov', { factId: 'nf-2', at: '第四章' });
  B('merge', 'nov', { mergeId: 'nm-1', fromId: 'n-ding2', toId: 'n-ding', reason: '同一人' });
  B('merge', 'nov', { mergeId: 'nm-2', fromId: 'n-ding2', toId: 'n-bing', reason: '另一種說法' });
  A('resolve_merge', 'nov', { keepMergeId: 'nm-1' });
  A('update_entity', 'nov', { entityId: 'n-ding', field: 'summary', value: '山上的守門老人' });

  return { ops: out, label };
}

export function serialize(ops) {
  return Object.fromEntries(Object.entries(ops).map(([dev, list]) => [`dev-${dev}.jsonl`, list.map((o) => JSON.stringify(o)).join('\n') + '\n']));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ops, label } = buildOps();
  if (label.effect !== DROP_OP_ID) throw new Error(`有效果的 invalidate 應是 ${DROP_OP_ID}，實際 ${label.effect}`);
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ops');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(serialize(ops))) fs.writeFileSync(path.join(dir, name), text);
}
