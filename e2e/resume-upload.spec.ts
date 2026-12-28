// Резюме файлом в общем разговоре (08 ON-04; 25 UC-06): что в форме, то и в шапке резюме. Данные вымышленные.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Settings } from '../src/shared/types.ts';

const EXPERIENCE = 'Business analyst with 6 years in payments.\nLumen Pay — Business Analyst, 2019–2024: payment reconciliation.';
const headers = async (page: Page) => {
  const { settings }: { settings: Settings } = await (await page.request.get('/api/state')).json();
  return settings.resumeHeaders;
};

test('25 UC-06: контакта нет в новом файле — в форме прежний; стёртое в форме стирается в шапке, шапка на другом языке не задета', async ({ page }) => {
  await page.request.delete('/api/agent/settings');
  const filled = { city: '', email: '', phone: '', linkedin: '', availability: '', languages: '', education: '' };
  await page.request.put('/api/settings', { data: { resumeHeaders: { en: null, ru: { ...filled, name: 'Алекс Демин', telegram: '@demo_ru' } } } });
  await page.goto('/');
  await page.getByRole('button', { name: /Агент/ }).first().click();
  const chat = page.locator('.chat');
  const form = chat.locator('.resume-contacts');
  const field = (label: string) => form.getByLabel(label);
  const pick = (lines: string) => chat.locator('input[type=file]').setInputFiles({ name: 'cv.txt', mimeType: 'text/plain', buffer: Buffer.from(`Alex Demin\n${lines}\n\n${EXPERIENCE}`, 'utf8') });
  const send = async (answers: number) => {
    await form.getByRole('button', { name: 'Отправить агенту' }).click();
    await expect(chat.locator('.msg.agent')).toHaveCount(answers);
    await expect(form).toHaveCount(0);
  };

  await pick('alex.demo@example.com · +374 55 000 000 · Telegram: @demo_alex');
  await send(1);
  await pick('alex.demo@example.com · Telegram: @demo_alex');
  await expect(field('Телефон')).toHaveValue('+374 55 000 000');
  await field('Telegram').fill('');
  await send(2);
  expect((await headers(page)).en).toMatchObject({ name: 'Alex Demin', email: 'alex.demo@example.com', phone: '+374 55 000 000', telegram: '' });

  await pick('alex.demo@example.com');
  await field('Язык резюме').selectOption('ru');
  await expect(field('Telegram')).toHaveValue('@demo_ru');
  await send(3);
  expect((await headers(page)).ru).toMatchObject({ email: 'alex.demo@example.com', telegram: '@demo_ru' });
  await page.request.put('/api/settings', { data: { resumeHeaders: { en: null, ru: null } } });
  await page.request.delete('/api/agent/settings');
});
