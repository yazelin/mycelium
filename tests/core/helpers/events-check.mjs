// 主線快取跟事件表一致的檢查（Task 7b，計畫 Task 7「7b 設計補充」第 7 點）。測試自己從事件算，不呼叫實作的 refreshCache。
// 輸入是 dumpDb 的傾印（facts、fact_events、spaces）。回傳問題清單（空陣列表示一致）。
//   valid_to：等於「active、route 為空的 end、supersede 事件的 at，加上 own_valid_to」裡最早的一個（平手時事件優先，事件之間依 hlc、id）。
//   superseded_by：等於那一個的 by_fact（own_valid_to 是 null）。例外：事實有 active 的 end 事件時，invalidate 的 UPDATE 是
//     COALESCE(by, superseded_by)（舊程式的語意），superseded_by 可以是 null 或任一筆 active 事件的 by_fact。
// skipSpaces：不檢查的空間（版本 1 的整份清單換序過的，舊語意允許快取跟事件的最早者不同）。
const blank = (v) => v == null || v === '';

export function rankIn(space) {
  if (space?.time_axis !== 'chapter') return null;
  const list = space.chapters_json ? JSON.parse(space.chapters_json) : [];
  const m = new Map();
  list.forEach((c, i) => { if (typeof c === 'string' && !m.has(c)) m.set(c, i); });
  return m;
}

// 時間點的排序鍵：章節軸用清單排名（不在清單的排最後，再比字串）；日期軸比字串。
export function timeKey(rank, t) {
  if (rank == null) return [0, 0, String(t)];
  const r = rank.get(t);
  return r === undefined ? [1, 0, String(t)] : [0, r, ''];
}
const cmpKey = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
};

export function expectedCache(fact, events, rank) {
  const terms = events.filter((e) => e.fact_id === fact.id && e.status === 'active' && blank(e.route) && (e.kind === 'end' || e.kind === 'supersede')
    && !blank(e.at))
    .map((e) => ({ at: e.at, by: e.by_fact ?? null, key: [...timeKey(rank, e.at), 0, e.hlc ?? '', e.id] }));
  if (!blank(fact.own_valid_to)) terms.push({ at: fact.own_valid_to, by: null, key: [...timeKey(rank, fact.own_valid_to), 1, '', ''] });
  terms.sort((a, b) => cmpKey(a.key, b.key));
  return terms[0] ?? { at: null, by: null };
}

// skipV1Only：只有版本 1 事件的事實不檢查（時間點被移動過時，版本 1 的快取照 7a 留在 UPDATE 寫的值，不隨清單重算）。
export function cacheProblems(d, { skipSpaces = [], skipV1Only = false } = {}) {
  const spaces = new Map((d.spaces ?? []).map((s) => [s.id, s]));
  const skip = new Set(skipSpaces);
  const v2 = new Set(d.fact_events.filter((e) => e.src === 'v2').map((e) => e.fact_id));
  const out = [];
  for (const f of d.facts) {
    if (skip.has(f.space)) continue;
    if (skipV1Only && !v2.has(f.id)) continue;
    const rank = rankIn(spaces.get(f.space));
    const want = expectedCache(f, d.fact_events, rank);
    const have = blank(f.valid_to) ? null : f.valid_to;
    if (have !== want.at) out.push(`${f.id}：valid_to 是 ${have}，事件算出來是 ${want.at}`);
    const sb = f.superseded_by ?? null;
    if (sb === want.by) continue;
    const mine = d.fact_events.filter((e) => e.fact_id === f.id && e.status === 'active' && blank(e.route));
    const coalesce = mine.some((e) => e.kind === 'end') && (sb === null || mine.some((e) => e.by_fact === sb));
    if (!coalesce) out.push(`${f.id}：superseded_by 是 ${sb}，事件算出來是 ${want.by}`);
  }
  return out;
}
