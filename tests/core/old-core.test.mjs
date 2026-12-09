// 取舊程式的輔助（helpers/old-core.mjs）：混用版本、舊庫升級的測試靠它，在本 repo 不能靜默略過（7a 第七輪）。
// 只有拿不到那個提交（淺層複製、沒有 git）才回 null 讓呼叫端略過；提交在、卻取不出或載入失敗，要丟錯讓測試失敗。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oldCore, hasRev } from './helpers/old-core.mjs';

test('本 repo 拿得到混用版本與舊庫升級要用的舊提交，載入得到 openStore', async () => {
  for (const rev of ['a18c4b7', 'f045fce', '8065cb8']) {
    assert.equal(hasRev(rev), true, `本 repo 應該有 ${rev}（淺層複製請先 git fetch --unshallow）`);
    const old = await oldCore(rev);
    assert.equal(typeof old?.openStore, 'function', rev);
  }
});

test('提交在、卻沒有 core/ 可載入：丟錯，不回 null（不會變成略過）', async () => {
  // 27766a5：core/store.mjs 加入之前的提交
  assert.equal(hasRev('27766a5'), true);
  await assert.rejects(() => oldCore('27766a5'));
});

test('沒有的提交：回 null，由呼叫端略過', async () => {
  assert.equal(hasRev('0000000deadbeef'), false);
  assert.equal(await oldCore('0000000deadbeef'), null);
});
