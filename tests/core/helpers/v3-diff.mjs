// 格式 3 快照之後，刻意改了的行為只有一項：小說空間裡正式名稱（或別名）只有一個字的人物，用 names 指名 recall 查得到了（以前一律回空的）。
// 快照不重做：把這一項挑出來另外核對，其餘查詢照樣要逐筆相同。回 { queries（換回舊結果，拿去跟快照比）, changed（換掉幾筆）}。
import assert from 'node:assert/strict';

export function undoSingleCharRecall(store, queries, old) {
  const kind = new Map(store.listSpaces().map((s) => [s.id, s.kind]));
  let changed = 0;
  const out = queries.map((g, i) => {
    const w = old[i];
    const m = /^([^|]+)\|.*\|([^|]+)\|recall$/.exec(g.q);
    if (!m || w?.q !== g.q || kind.get(m[1]) !== 'story' || JSON.stringify(g.result) === JSON.stringify(w.result)) return g;
    const name = store.db.prepare('SELECT name FROM entities WHERE id = ?').get(m[2])?.name;
    if ([...(name ?? '')].length !== 1) return g;
    assert.deepEqual(w.result, { entities: [], facts: [], episodes: [], text: '' }, `${g.q}：以前應該是空的`);
    assert.ok(g.result.entities.some((e) => e.id === store.resolve(m[2])), `${g.q}：現在要找得到這個人`);
    changed++;
    return w;
  });
  return { queries: out, changed };
}
