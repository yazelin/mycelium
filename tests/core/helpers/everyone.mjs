// 作者本人（全部可見範圍）：這個資料庫裡出現過的所有 audience，含被擱置的操作寫的。列衝突的舊測試用它（7b 第三輪 5 起 listConflicts 要帶 audiences）。
export function everyone(store) {
  const set = new Set(['public']);
  for (const r of store.db.prepare('SELECT DISTINCT audience FROM facts').all()) if (r.audience) set.add(r.audience);
  for (const r of store.db.prepare('SELECT held_json FROM conflicts').all()) {
    try {
      const o = JSON.parse(r.held_json);
      for (const a of [o?.data?.audience, o?.data?.fact?.audience]) if (typeof a === 'string') set.add(a);
    } catch { /* 略過 */ }
  }
  return [...set];
}
