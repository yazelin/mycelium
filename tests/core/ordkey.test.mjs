// 排序鍵：兩鍵之間可以無限次再取中間值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyBetween, isOrdKey } from '../../core/ordkey.mjs';

test('keyBetween：落在兩鍵之間，連續取 200 次中間值仍嚴格遞增', () => {
  let lo = keyBetween(null, null); const hi = keyBetween(lo, null);
  assert.ok(lo < hi);
  for (let i = 0; i < 200; i++) { const m = keyBetween(lo, hi); assert.ok(lo < m && m < hi && /^[0-9a-z]+$/.test(m)); lo = m; }
});

test('keyBetween：往前、往後、往同一個鍵的兩側各取 300 次，都嚴格落在界線內，而且結果可以再當界線', () => {
  let hi = keyBetween(null, null);
  for (let i = 0; i < 300; i++) { const m = keyBetween(null, hi); assert.ok(m < hi && isOrdKey(m), `${m} < ${hi}`); hi = m; }
  let lo = keyBetween(null, null);
  for (let i = 0; i < 300; i++) { const m = keyBetween(lo, null); assert.ok(lo < m && isOrdKey(m), `${lo} < ${m}`); lo = m; }
  const a = 'g'; let b = 'h';
  for (let i = 0; i < 300; i++) { const m = keyBetween(a, b); assert.ok(a < m && m < b && isOrdKey(m)); b = m; }
});

test('keyBetween：固定種子亂數插入 2000 次，排序後的鍵跟插入位置算出的順序相同', () => {
  let seed = 20261208;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
  const keys = [];
  for (let i = 0; i < 2000; i++) {
    const at = rnd(keys.length + 1);
    keys.splice(at, 0, keyBetween(keys[at - 1] ?? null, keys[at] ?? null));
  }
  assert.deepEqual(keys.slice().sort(), keys);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every(isOrdKey));
});

test('keyBetween：邊界值', () => {
  assert.ok(keyBetween(null, '1') < '1');
  assert.ok(keyBetween(null, '01') < '01');
  assert.ok(keyBetween('z', null) > 'z');
  assert.ok(keyBetween('zz', null) > 'zz');
  const m = keyBetween('a', 'a1');
  assert.ok('a' < m && m < 'a1');
});

test('keyBetween：不合法的鍵（空字串、大寫、結尾是 0）或界線顛倒、相等，丟錯', () => {
  for (const [a, b] of [['', null], ['A', null], [null, 'a0'], ['a0', null], ['b', 'a'], ['a', 'a'], [1, null], ['a-', null]]) {
    assert.throws(() => keyBetween(a, b), /排序鍵/, JSON.stringify([a, b]));
  }
  assert.ok(isOrdKey('a') && isOrdKey('0i') && !isOrdKey('a0') && !isOrdKey('') && !isOrdKey(null) && !isOrdKey('é'));
});
