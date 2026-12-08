// 可插入的排序鍵：只含 0-9a-z 的字串，照字串大小排序；任意相鄰兩鍵之間都能再取一個中間值，可以無限次。
// 把鍵看成 36 進位的小數（'i' 是 0.i），結尾不准是 '0'：'a' 與 'a0' 之間沒有別的字串，
// 結尾有 0 的鍵會讓它前面再也插不進去。純函式，不讀時間與亂數。
const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';
const KEY_RE = /^[0-9a-z]*[1-9a-z]$/;

export const isOrdKey = (k) => typeof k === 'string' && KEY_RE.test(k);

// a < b；a 可以是空字串（0），b 為 null 表示上界 1。
function midpoint(a, b) {
  if (b != null) {
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a ? DIGITS.indexOf(a[0]) : 0;
  const dbb = b != null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (dbb - da > 1) return DIGITS[Math.round((da + dbb) / 2)];
  if (b != null && b.length > 1) return b.slice(0, 1);
  return DIGITS[da] + midpoint(a.slice(1), null);
}

// 回傳嚴格介於 a、b 之間的鍵（字串比較）；null 表示那一側沒有界線。
export function keyBetween(a, b) {
  for (const k of [a, b]) {
    if (k != null && !isOrdKey(k)) throw new Error(`排序鍵只能含 0-9a-z，而且結尾不能是 0：${JSON.stringify(k)}`);
  }
  if (a != null && b != null && !(a < b)) throw new Error(`排序鍵的前後界線顛倒或相同：${a}、${b}`);
  return midpoint(a ?? '', b ?? null);
}
