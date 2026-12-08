// 主線快取跟事件表一致的檢查（Task 7b，計畫 Task 7「7b 設計補充」第 7 點）。測試自己從事件算，不呼叫實作的 refreshCache。
// 輸入是 dumpDb 的傾印（facts、fact_events、spaces）。回傳問題清單（空陣列表示一致）。
//   valid_to：等於「active、route 為空的 end、supersede 事件的 at，加上 own_valid_to」裡最早的一個（平手時事件優先，事件之間依 hlc、id）。
//   superseded_by：等於那一個的 by_fact（own_valid_to 是 null）；沒有任何有時間的終止時，等於沒有時間的生效取代的 by_fact。
//   每條事實最多一筆生效的取代事件（不論有沒有時間）；例外是全是版本 1 的事件（舊程式的語意）。例外：事實有 active 的 end 事件時，invalidate 的 UPDATE 是
//     COALESCE(by, superseded_by)（舊程式的語意），superseded_by 可以是 null 或任一筆 active 事件的 by_fact。
//   Task 8：corrected_by 等於唯一一筆 work 為空、生效的更正事件；同一條事實、同一個 work 值最多一筆生效的更正。
//   Task 8 第二輪 I3：同一條事實兩筆生效更正的範圍不能互相包含。
//   Task 8 第二輪 C1：更正的新事實（生效的更正事件的 by_fact）另把被更正那條存下的 valid_to、superseded_by 當成一個終止（平手時排在事件之前）。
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

// inh：Task 8 第二輪 C1，更正的新事實沿用的終止 { at, by }（被更正那條存下的 valid_to、superseded_by），或 null。
export function expectedCache(fact, events, rank, inh = null) {
  const terms = events.filter((e) => e.fact_id === fact.id && e.status === 'active' && blank(e.route) && (e.kind === 'end' || e.kind === 'supersede')
    && !blank(e.at))
    .map((e) => ({ at: e.at, by: e.by_fact ?? null, key: [...timeKey(rank, e.at), 0, e.hlc ?? '', e.id] }));
  if (!blank(fact.own_valid_to)) terms.push({ at: fact.own_valid_to, by: null, key: [...timeKey(rank, fact.own_valid_to), 1, '', ''] });
  if (inh && !blank(inh.at)) terms.push({ at: inh.at, by: inh.by, key: [...timeKey(rank, inh.at), 0, '', ''] });
  terms.sort((a, b) => cmpKey(a.key, b.key));
  if (terms.length) return terms[0];
  // 沒有任何有時間的終止：沒有時間的生效取代（舊格式的 remember 不給 validFrom）讓 superseded_by 指向它的新事實
  // 版本 1 允許好幾筆沒有時間的取代各改一次（valid_to 一直是空的），舊程式的 UPDATE 留下最後一筆（依 hlc、id）
  const undated = events.filter((e) => e.fact_id === fact.id && e.status === 'active' && blank(e.route) && e.kind === 'supersede' && blank(e.at))
    .sort((a, b) => cmpKey([a.hlc ?? '', a.id], [b.hlc ?? '', b.id])).at(-1);
  return { at: null, by: undated?.by_fact ?? inh?.by ?? null };
}

// skipV1Only：只有版本 1 事件的事實不檢查（時間點被移動過時，版本 1 的快取照 7a 留在 UPDATE 寫的值，不隨清單重算）。
export function cacheProblems(d, { skipSpaces = [], skipV1Only = false } = {}) {
  const spaces = new Map((d.spaces ?? []).map((s) => [s.id, s]));
  const skip = new Set(skipSpaces);
  const v2 = new Set(d.fact_events.filter((e) => e.src === 'v2').map((e) => e.fact_id));
  const out = [];
  // 生效的事件不能指向不生效的事實（對象或 by_fact；第三輪 3）
  const status = new Map(d.facts.map((f) => [f.id, f.status]));
  for (const e of d.fact_events) {
    if (e.status !== 'active' || skip.has(e.space)) continue;
    for (const id of [e.fact_id, e.by_fact]) {
      if (id != null && status.has(id) && status.get(id) !== 'active') out.push(`生效的事件 ${e.id} 指向不生效的事實 ${id}`);
    }
  }
  const basedOn = new Map((d.units ?? []).map((u) => [u.id, u.based_on ?? null]));
  const chainOf = (w) => {
    const out = [];
    for (let cur = w; cur != null && basedOn.has(cur) && !out.includes(cur); cur = basedOn.get(cur)) out.push(cur);
    return out;
  };
  // Task 8：更正的主線快取。corrected_by 等於那條事實唯一一筆 work 為空、生效的更正事件的 id（沒有就是空）；
  // 同一條事實、同一個 work 值最多一筆生效的更正。這兩條不受 skipV1Only 影響（更正一律是版本 4）。
  for (const f of d.facts) {
    if (skip.has(f.space)) continue;
    const cors = d.fact_events.filter((e) => e.fact_id === f.id && e.kind === 'correct' && e.status === 'active');
    const byWork = new Map();
    for (const e of cors) byWork.set(e.work ?? null, [...(byWork.get(e.work ?? null) ?? []), e.id]);
    for (const [w, ids] of byWork) if (ids.length > 1) out.push(`${f.id}：作品範圍 ${w} 有兩筆以上生效的更正（${ids.join('、')}）`);
    // 第二輪 I3：兩筆生效更正的範圍互相包含（一筆不分作品，或一部作品的 based_on 鏈含另一部）
    const works = [...byWork.keys()];
    for (let i = 0; i < works.length; i++) {
      for (let j = i + 1; j < works.length; j++) {
        const [x, y] = [works[i], works[j]];
        if (x == null || y == null || chainOf(x).includes(y) || chainOf(y).includes(x)) out.push(`${f.id}：生效的更正範圍互相包含（${x} 與 ${y}）`);
      }
    }
    const want = byWork.get(null)?.[0] ?? null;
    if ((f.corrected_by ?? null) !== want) out.push(`${f.id}：corrected_by 是 ${f.corrected_by ?? null}，事件算出來是 ${want}`);
  }
  // C1：更正的新事實沿用被更正那條的快取（生效的更正事件，依 hlc、id 取第一筆）
  const byId = new Map(d.facts.map((f) => [f.id, f]));
  const heirOf = new Map();
  for (const e of [...d.fact_events].filter((x) => x.kind === 'correct' && x.status === 'active' && x.by_fact != null)
    .sort((a, b) => cmpKey([a.hlc ?? '', a.id], [b.hlc ?? '', b.id]))) {
    if (!heirOf.has(e.by_fact)) heirOf.set(e.by_fact, e.fact_id);
  }
  const inhOf = (f) => {
    const x = byId.get(heirOf.get(f.id));
    if (!x || (blank(x.valid_to) && x.superseded_by == null)) return null;
    return { at: blank(x.valid_to) ? null : x.valid_to, by: x.superseded_by ?? null };
  };
  for (const f of d.facts) {
    if (skip.has(f.space)) continue;
    if (skipV1Only && !v2.has(f.id) && !heirOf.has(f.id)) continue;
    const rank = rankIn(spaces.get(f.space));
    // 涉及版本 2 事件的事實：own_valid_to 要在清單裡（第二輪 I2，章節軸）
    // （第三輪 4：版本 2 以上建立的事實也算，不論有沒有事件）
    if (rank != null && (v2.has(f.id) || f.created_v >= 2) && !blank(f.own_valid_to) && !rank.has(f.own_valid_to)) {
      out.push(`${f.id}：own_valid_to 是 ${f.own_valid_to}，不在清單裡`);
    }
    // 每條事實最多一筆生效的取代（不論有沒有時間；第二輪 I1）
    const sups = d.fact_events.filter((e) => e.fact_id === f.id && e.status === 'active' && blank(e.route) && e.kind === 'supersede');
    // 例外：全是版本 1 的事件時（舊程式允許沒有時間的取代之後再被取代），不算
    if (sups.length > 1 && sups.some((e) => e.src === 'v2')) out.push(`${f.id}：有兩筆以上生效的取代（${sups.map((e) => e.id).join('、')}）`);
    const want = expectedCache(f, d.fact_events, rank, inhOf(f));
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
