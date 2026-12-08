// 故事時間比較：date 軸用 ISO 字串，chapter 軸用時間點清單的排名。
// 排名表（id → 第幾個）每個空間物件只建一次，比較時查表，不反覆呼叫 indexOf。
// 清單裡同一個 id 出現兩次（舊程式寫得出來）時取第一次出現的位置，跟原本的 indexOf 相同。
const RANKS = new WeakMap();

export function rankOf(space) {
  let rank = RANKS.get(space);
  if (!rank) {
    rank = new Map();
    (space.chapters ?? []).forEach((c, i) => { if (!rank.has(c)) rank.set(c, i); });
    RANKS.set(space, rank);
  }
  return rank;
}

function idx(space, x) {
  const i = rankOf(space).get(x);
  if (i === undefined) throw new Error(`未知的章節：${x}`);
  return i;
}

export function cmpTime(space, a, b) {
  let x = a;
  let y = b;
  if (space.time_axis === 'chapter') {
    x = idx(space, a);
    y = idx(space, b);
  }
  return x < y ? -1 : x > y ? 1 : 0;
}

// at 為 null 表示「現在」：只看 valid_to 是否為空。失效點不含。
export function activeAt(space, fact, at) {
  if (at == null) return fact.valid_to == null || fact.valid_to === '';
  if (fact.valid_from != null && fact.valid_from !== '' && cmpTime(space, fact.valid_from, at) > 0) return false;
  if (fact.valid_to != null && fact.valid_to !== '' && cmpTime(space, at, fact.valid_to) >= 0) return false;
  return true;
}
