// 審閱頁測試用的虛構小案子：甲某、乙某、茶館，一條支線。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../../core/store.mjs';
import { importStory } from '../../core/import.mjs';

export function demoStory() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myc-view-'));
  const s = openStore({ dbPath: path.join(root, 'm.db'), opsDir: path.join(root, 'ops'), autoCommit: false });
  s.createSpace({ id: 'demo', name: '示範案', kind: 'story', timeAxis: 'chapter', chapters: [{ id: 't1', label: '第一夜' }, { id: 't2', label: '第二夜' }, { id: 't3', label: '第三夜' }] });
  const A = { audience: 'public' };
  const R = (o) => ({ type: 'remember', data: { ...A, ...o } });
  importStory(s, 'demo', [
    { type: 'create_entity', data: { entityId: '@甲', type: 'person', name: '甲某' } },
    { type: 'create_entity', data: { entityId: '@乙', type: 'person', name: '乙某' } },
    { type: 'create_entity', data: { entityId: '@茶館', type: 'place', name: '茶館' } },
    { type: 'create_unit', data: { unitId: '@作', kind: 'work', title: '示範作' } },
    { type: 'create_unit', data: { unitId: '@章', parent: '@作', kind: '章', title: '第一章' } },
    { type: 'create_unit', data: { unitId: '@場', parent: '@章', kind: '場', title: '茶館初遇', timeFrom: 't1' } },
    R({ factId: '@鑰匙', subjectId: '@甲', predicate: '帶著', objectText: '銅鑰匙', validFrom: 't1' }),
    R({ factId: '@身分', subjectId: '@甲', predicate: '身分', objectText: '帳房', validFrom: 't1' }),
    R({ factId: '@地點', subjectId: '@乙', predicate: '在', objectEntity: '@茶館', validFrom: 't1' }),
    { type: 'create_route', data: { routeId: '@線', name: '信了乙某', forkAt: 't2' } },
    { type: 'supersede', data: { oldFactId: '@鑰匙', at: 't2', route: '@線', fact: { ...A, objectText: '空口袋' } } },
  ].map((x) => JSON.stringify(x)).join('\n'));
  return { s, root, id: (name) => s.db.prepare('SELECT id FROM entities WHERE name = ?').get(name).id, done() { s.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
