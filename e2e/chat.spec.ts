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

test('NFR-35: пустой чат предупреждает, что контакты и личные данные писать не нужно; в общем — советует приложить резюме файлом', async ({ page }) => {
  await page.request.delete('/api/agent/settings');
  await page.goto('/');
  await page.getByRole('button', { name: /Агент/ }).first().click();
  const log = page.locator('.chat-log');
  await expect(log).toContainText('контакты и личные данные писать не нужно');
  await expect(log).toContainText('Резюме добавьте файлом');
  await page.locator('.chat').getByRole('button', { name: /закрыть/ }).click();
  await page.locator('tr', { hasText: VACANCIES[4].title }).click();
  await page.locator('.card').getByRole('button', { name: /Агент/ }).click();
  await expect(log).toContainText('контакты и личные данные писать не нужно');
  await expect(log).not.toContainText('файлом');
});
