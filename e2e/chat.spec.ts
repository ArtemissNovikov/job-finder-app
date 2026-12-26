import { expect, test } from '@playwright/test';
import type { ProximityEntry } from '../src/shared/types.ts';
import { VACANCIES } from './data.ts';

test('ADR 0012: «Да» у каждого предложения и «Да» у последнего — записано, отменяется', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  // Зета остаётся во «Входящих»: другие тесты её не решают.
  await page.locator('tr', { hasText: VACANCIES[5].title }).click();
  await page.locator('.card').getByRole('button', { name: /Агент/ }).click();
  const chat = page.locator('.chat');
  await chat.getByPlaceholder('Наговорите или напишите…').fill('предложи две записи');
  await chat.getByRole('button', { name: 'Отправить' }).click();
  await expect(chat.getByRole('button', { name: 'Да, всё · 2' })).toBeVisible();
  await expect(chat.locator('.applied')).toHaveCount(0);

  await chat.getByRole('button', { name: /^Да: Карта · Temporal/ }).click();
  await expect(chat.locator('.applied')).toContainText('Карта · Temporal');
  await expect(chat.getByRole('button', { name: /^Да/ })).toHaveCount(1);
  await chat.getByRole('button', { name: 'Да', exact: true }).click();
  await expect(chat.locator('.applied')).toHaveCount(2);
  await expect(chat.getByRole('button', { name: /^Да/ })).toHaveCount(0);

  const map: ProximityEntry[] = await (await page.request.get('/api/profile/map')).json();
  expect(map.map((e) => e.subject)).toEqual(expect.arrayContaining(['Redpanda', 'Temporal']));
  await chat.getByRole('button', { name: 'Отменить' }).first().click();
  await expect(chat.locator('.applied.undone')).toContainText('Temporal');
  expect(errors, 'ошибки в консоли браузера').toEqual([]);
});
