// 舊格式（不帶 v）的章節清單操作，含最早版本寫得出來的不規則清單：物件、重複、空字串、數字、空值、巢狀陣列。
// 每一組是一串操作；預期結果在 expected.json，由舊程式實際跑出來（見 make.mjs）。
// 這幾組都沒有「新清單少了已被引用的點」，那是設計 5.1 明文規定會擱置的例外，不在逐筆不變的範圍。
// 內容全是虛構的甲、乙與 a、b、c。
let k;
const op = (type, data, { space = 'nov', dev = 'A' } = {}) => {
  k++;
  return { id: `L-${String(k).padStart(3, '0')}`, dev, hlc: `${String(1770000000000 + k * 1000)}-0000-${dev}`, type, space, data };
};
const story = (extra = {}) => op('create_space', { name: '示範故事', kind: 'story', timeAxis: 'chapter', ...extra });
const person = () => op('create_entity', { entityId: 'e1', type: 'person', name: '甲' });
const fact = (factId, validFrom, validTo) => op('remember',
  { factId, subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom, ...(validTo ? { validTo } : {}), audience: 'public' });

export function buildCases() {
  const cases = {};
  const add = (name, build) => { k = 0; cases[name] = build(); };
  add('清單裡有物件（set_chapters）', () => [
    story({ chapters: ['a', 'b'] }), op('set_chapters', { chapters: ['a', { id: 'b', label: '乙日' }] })]);
  add('清單裡有物件（create_space），之後換回字串清單', () => [
    story({ chapters: [{ id: 'a', label: '甲日' }, 'b', { name: 'c' }] }), person(), fact('f1', 'b'),
    op('set_chapters', { chapters: ['a', 'b', 'c'] }), fact('f2', 'a', 'c')]);
  add('重複、空字串、數字、空值、巢狀陣列', () => [
    story({ chapters: ['a', 'b', 'a', '', 7, null, ['c'], 'c', 'b'] }), person(), fact('f1', 'a', 'c'),
    op('log_episode', { episodeId: 'p1', at: 'b', source: '示範', audience: 'public', body: '甲出門' }),
    op('invalidate', { factId: 'f1', at: 'b' })]);
  add('set_chapters 寫在空間建立之前；不帶 chapters 的 set_chapters', () => [
    op('set_chapters', { chapters: ['a', 'b'] }), story(), op('set_chapters', {}), op('set_chapters', { chapters: ['b', 'a'] })]);
  add('重送 create_space：不帶清單保留舊清單，帶清單整份換掉', () => [
    story({ chapters: ['a', 'b'] }), person(), fact('f1', 'a'),
    op('create_space', { name: '改名一', kind: 'story', timeAxis: 'chapter' }, { dev: 'B' }),
    op('create_space', { name: '改名二', kind: 'story', timeAxis: 'chapter', chapters: ['c', 'a', 'a'] }, { dev: 'B' })]);
  add('日期軸的空間也帶清單；清單可以整份換掉', () => [
    op('create_space', { name: '社群', kind: 'social', timeAxis: 'date', chapters: ['a', 'b'] }, { space: 'soc' }),
    op('create_entity', { entityId: 'e1', type: 'person', name: '甲' }, { space: 'soc' }),
    op('remember', { factId: 'f1', subjectId: 'e1', predicate: '住在', objectText: '城裡', validFrom: '2026-01-01', audience: 'public' }, { space: 'soc' }),
    op('set_chapters', { chapters: [] }, { space: 'soc' }), op('set_chapters', { chapters: ['b', { id: 'z' }] }, { space: 'soc' })]);
  add('加長、改順序、拿掉沒被引用的點；兩台交錯', () => [
    story({ chapters: ['a', 'b', 'c'] }), person(), fact('f1', 'a', 'b'),
    op('set_chapters', { chapters: ['b', 'a', 'd'] }, { dev: 'B' }), op('set_chapters', { chapters: ['a', 'b', 'd', 'e'] }),
    fact('f2', 'e'), op('set_chapters', { chapters: ['e', 'x', 'b', 'a'] }, { dev: 'B' })]);
  return cases;
}
