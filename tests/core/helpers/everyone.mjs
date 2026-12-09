// 作者本人（全部可見範圍）：這個資料庫裡出現過的所有 audience（每一張帶 audience 欄位的表，以及被擱置的操作寫的）。
// 列衝突的舊測試用它（7b 第三輪 5 起 listConflicts 要帶 audiences；第五輪 1 起作者本人要涵蓋每一張表）。
export function everyone(store) {
  const db = store.db;
  const set = new Set(['public']);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    .filter((t) => db.prepare(`PRAGMA table_info("${t}")`).all().some((c) => c.name === 'audience'));
  for (const t of tables) for (const r of db.prepare(`SELECT DISTINCT audience FROM "${t}"`).all()) if (r.audience) set.add(r.audience);
  const walk = (o) => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) (k === 'audience' && typeof v === 'string') ? set.add(v) : walk(v);
  };
  for (const r of db.prepare('SELECT held_json FROM conflicts').all()) {
    try { walk(JSON.parse(r.held_json)); } catch { /* 略過 */ }
  }
  return [...set];
}
