import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AppState, Settings } from '../src/shared/types.ts';

const section = (page: Page, heading: string) => page.locator('.settings', { has: page.getByRole('heading', { name: heading, exact: true }) });
async function saved(page: Page): Promise<Settings> {
  const state: AppState = await (await page.request.get('/api/state')).json();
  return state.settings;
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
});

test('NFR-39: «Сохранить» в моделях не стирает шапку резюме и правку агента, сделанные после', async ({ page }) => {
  const models = section(page, 'Анализ');
  const header = section(page, 'Шапка резюме');
  await models.getByLabel('Одновременно вакансий').fill('3');
  await header.getByLabel('Город').first().fill('Тбилиси');
  await header.getByRole('button', { name: 'Сохранить' }).click();
  await expect(header.getByText('Сохранено.')).toBeVisible();
  await page.request.put('/api/settings', { data: { resumeSummaryMaxChars: 777, emailMaxChars: 1777 } });

  await models.getByRole('button', { name: 'Сохранить' }).click();
  await expect(models.getByText('Сохранено.')).toBeVisible();
  const settings = await saved(page);
  expect(settings.concurrency).toBe(3);
  expect(settings.resumeHeaders).toMatchObject({ en: { city: 'Тбилиси' } });
  expect(settings).toMatchObject({ resumeSummaryMaxChars: 777, emailMaxChars: 1777 });
  await expect(models.getByLabel('Одновременно вакансий')).toHaveValue('3');
  await expect(models.getByLabel('Письмо — не больше символов')).toHaveValue('1777');
});

test('NFR-39: «Шапка резюме» отправляет свою правку поверх текущей шапки, а не той, что была при открытии', async ({ page }) => {
  const header = section(page, 'Шапка резюме');
  await header.getByLabel('Город').first().fill('Ереван');
  const { resumeHeaders } = await saved(page);
  await page.request.put('/api/settings', { data: { resumeHeaders: { ...resumeHeaders, en: { ...resumeHeaders.en, phone: '+000 000' } } } });
  await expect(header.getByLabel('Телефон').first()).toHaveValue('+000 000');
  await expect(header.getByLabel('Город').first()).toHaveValue('Ереван');
  await header.getByRole('button', { name: 'Сохранить' }).click();
  await expect(header.getByText('Сохранено.')).toBeVisible();
  expect((await saved(page)).resumeHeaders).toMatchObject({ en: { city: 'Ереван', phone: '+000 000' } });
});
