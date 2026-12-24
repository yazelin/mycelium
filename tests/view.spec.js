// 審閱頁：每個動作都在瀏覽器裡實際操作一次，並回頭查記憶核心真的改了。
import { test as base, expect } from '@playwright/test';

const test = base.extend({
  actionTimeout: 8000,
  app: [async ({ page }, use) => {
    // 記憶核心要 node:sqlite，用到才載入
    const { demoStory } = await import('./fixtures/demo-story.mjs');
    const { startView } = await import('../core/view.mjs');
    const d = demoStory();
    const v = await startView(d.s, { port: 0, canDecide: true });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(v.url);
    await expect(page.getByRole('heading', { name: '場次', level: 1 })).toBeVisible();
    const facts = (name, at, route) => d.s.getEntity('demo', d.id(name), { audiences: ['public'], at, route }).activeFacts.map((f) => `${f.predicate}:${f.object_text}:${f.canon}`);
    await use({ ...d, v, facts });
    expect(errors).toEqual([]);
    await v.close();
    d.done();
  }, { auto: true }],
});
const tab = (page, name) => page.locator('#tabs').getByRole('button', { name });
const row = (page, text) => page.locator('.fact', { hasText: text });

test('通行碼不留在網址；重新整理還在', async ({ page, app }) => {
  expect(page.url()).not.toContain(app.v.token);
  await page.reload();
  await expect(page.getByRole('heading', { name: '場次', level: 1 })).toBeVisible();
});

test('待審：定案、復原、退回、復原，數字跟著變', async ({ page, app }) => {
  await expect(tab(page, '待審')).toContainText('4');
  await tab(page, '待審').click();
  await row(page, '帳房').getByRole('button', { name: '定案' }).click();
  await expect(page.locator('#toast')).toContainText('已定案');
  await expect(tab(page, '待審')).toContainText('3');
  expect(app.facts('甲某', 't1')).toContain('身分:帳房:decided');
  await page.locator('#toast').getByRole('button', { name: '復原' }).click();
  await expect(tab(page, '待審')).toContainText('4');
  await row(page, '帳房').getByRole('button', { name: '退回' }).click();
  await expect(row(page, '帳房')).toHaveCount(0);
  expect(app.facts('甲某', 't1').join()).not.toContain('帳房');
  await page.locator('#toast').getByRole('button', { name: '復原' }).click();
  await expect(row(page, '帳房')).toHaveCount(1);
});

test('人物：改寫錯的、改成後來變了、選時間看那一刻、新增一條、取消', async ({ page, app }) => {
  await tab(page, '人物與事物').click();
  await page.locator('.cast').getByRole('button', { name: /甲某/ }).click();
  await row(page, '帳房').getByRole('button', { name: '改' }).click();
  await page.getByRole('button', { name: '儲存' }).click();
  await expect(page.getByRole('alert')).toContainText('跟原本一樣');
  await page.getByLabel('新的內容').fill('掌櫃');
  await page.getByRole('button', { name: '儲存' }).click();
  await expect(row(page, '掌櫃')).toContainText('已定案');
  expect(app.facts('甲某', 't1')).toContain('身分:掌櫃:decided');

  await row(page, '銅鑰匙').getByRole('button', { name: '改' }).click();
  await page.getByLabel('新的內容').fill('兩把鑰匙');
  await page.locator('.edit').getByLabel('時間', { exact: true }).selectOption({ label: '第三夜' });
  await expect(page.getByLabel(/故事裡後來變了/).first()).toBeChecked();
  await page.getByRole('button', { name: '儲存' }).click();
  await expect(row(page, '兩把鑰匙')).toBeVisible();
  await page.locator('#spine').getByRole('button', { name: '第二夜' }).click();
  await expect(page.getByRole('heading', { name: /第二夜的時候/ })).toBeVisible();
  await expect(row(page, '銅鑰匙')).toBeVisible();
  await expect(row(page, '兩把鑰匙')).toHaveCount(0);

  await page.getByRole('button', { name: '新增一條' }).click();
  await page.getByLabel('哪方面的事').fill('害怕');
  await page.getByLabel('內容', { exact: true }).fill('打雷');
  await page.getByRole('button', { name: '新增', exact: true }).click();
  await expect(row(page, '打雷')).toBeVisible();
  expect(app.facts('甲某', 't2')).toContain('害怕:打雷:decided');
  await row(page, '銅鑰匙').getByRole('button', { name: '改' }).click();
  await page.getByRole('button', { name: '取消' }).click();
  await expect(page.locator('.edit')).toHaveCount(0);
});

test('路線：切到支線看到支線的事，切回主線就看不到', async ({ page, app }) => {
  await tab(page, '人物與事物').click();
  await page.locator('.cast').getByRole('button', { name: /甲某/ }).click();
  await expect(row(page, '空口袋')).toHaveCount(0);
  await page.getByLabel('路線').selectOption({ label: '支線：信了乙某' });
  await expect(row(page, '空口袋')).toBeVisible();
  await page.getByLabel('路線').selectOption({ label: '主線' });
  await expect(row(page, '空口袋')).toHaveCount(0);
  await expect(page.locator('#spine path')).toHaveCount(2);
  expect(app.facts('甲某', 't2', '信了乙某').join()).toContain('空口袋');
});

test('場次：選在場的人之後列出動筆前檢查；人事物的連結與返回', async ({ page }) => {
  await page.getByRole('button', { name: /茶館初遇/ }).click();
  await expect(page.locator('.note')).toContainText('先選這一場有誰在場');
  await page.getByText('還沒記誰在場').click();
  await page.getByLabel('甲某').check();
  await page.getByLabel('乙某').check();
  await page.getByRole('button', { name: '儲存在場的人' }).click();
  await expect(page.locator('.brief')).toContainText('甲某');
  await page.locator('.fact').getByRole('button', { name: '茶館' }).first().click();
  await expect(page.getByRole('heading', { name: /茶館/, level: 1 })).toBeVisible();
  await page.getByRole('button', { name: '回到清單' }).click();
  await expect(page.getByRole('heading', { name: '人物與事物', level: 1 })).toBeVisible();
});

test('搜尋、最近改動、找矛盾都開得起來，矛盾寫明是哪一種', async ({ page, app }) => {
  const fact = { subjectId: app.id('乙某'), predicate: '在', audience: 'public', validFrom: 't1', author: 'AI' };
  // 茶館和碼頭同一夜：故意的矛盾
  const { importStory } = await import('../core/import.mjs');
  importStory(app.s, 'demo', JSON.stringify({ type: 'create_entity', data: { entityId: '@碼頭', type: 'place', name: '碼頭' } }));
  const entityId = app.id('碼頭');
  app.s.remember('demo', { ...fact, objectEntity: entityId });
  await page.getByLabel('搜尋').fill('銅鑰匙');
  await page.getByLabel('搜尋').press('Enter');
  await expect(row(page, '銅鑰匙')).toBeVisible();
  await tab(page, '最近改動').click();
  await expect(page.locator('main')).toContainText('銅鑰匙');
  await tab(page, '找矛盾').click();
  await expect(page.locator('main')).toContainText('同一個人同時在兩地');
  await expect(page.locator('.issue')).toContainText('碼頭');
});

test('AI 在旁邊改了，頁面自己更新；正在打字時不打斷', async ({ page, app }) => {
  await tab(page, '人物與事物').click();
  await page.locator('.cast').getByRole('button', { name: /甲某/ }).click();
  const add = (objectText) => app.s.remember('demo', { subjectId: app.id('甲某'), predicate: '學會', objectText, validFrom: 't1', audience: 'public', author: 'AI' });
  add('開鎖');
  await expect(row(page, '開鎖')).toBeVisible({ timeout: 9000 });
  await row(page, '開鎖').getByRole('button', { name: '改' }).click();
  await page.getByLabel('新的內容').fill('打到一半');
  add('認字');
  await page.waitForTimeout(4600);
  await expect(page.getByLabel('新的內容')).toHaveValue('打到一半');
});

test('手機寬度不會左右捲，時間改成下拉選單', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 720 });
  await page.locator('#when').selectOption({ label: '第二夜' });
  await tab(page, '待審').click();
  await expect(page.locator('.fact').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});
