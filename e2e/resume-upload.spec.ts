// Резюме файлом в общем разговоре (08 ON-04; 25 UC-06): что в форме, то и в шапке резюме. Данные вымышленные.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Settings } from '../src/shared/types.ts';
import { chatField, held } from './page.ts';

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

test('08 ON-04: резюме отправлено, чат закрыли и открыли — агент всё ещё отвечает, вторую реплику не послать, ответ появляется сам', async ({ page }) => {
  await page.request.delete('/api/agent/settings');
  await page.goto('/');
  const chat = page.locator('.chat');
  const open = () => page.getByRole('button', { name: /Агент/ }).first().click();
  await open();
  await chat.locator('input[type=file]').setInputFiles({ name: 'cv.txt', mimeType: 'text/plain', buffer: Buffer.from(`Alex Demin\nalex.demo@example.com\n\n${EXPERIENCE}`, 'utf8') });
  const release = await held(page, '**/api/resume-upload/*/confirm', 'POST');
  await chat.getByRole('button', { name: 'Отправить агенту' }).click();
  await expect(chat).toContainText('Агент отвечает…');
  await chat.getByRole('button', { name: /закрыть/ }).click();
  await expect(chat).toHaveCount(0);
  await open();
  await expect(chat).toContainText('Агент отвечает…');
  await chatField(page).fill('вторая реплика');
  await expect(chat.getByRole('button', { name: 'Отправить', exact: true })).toBeDisabled();
  release();
  await expect(chat.locator('.msg.agent')).toContainText('Тестовый ответ агента.', { timeout: 20_000 });
  await expect(chat.locator('.msg.user')).toContainText('Моё резюме из файла');
  await expect(chat).not.toContainText('Агент отвечает…');
  await expect(chat.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled();
  await chatField(page).fill('');
  await page.request.put('/api/settings', { data: { resumeHeaders: { en: null, ru: null } } });
  await page.request.delete('/api/agent/settings');
});

test('NFR-41: резюме не записалось — форма на месте; записалось, а ответ упал — форма закрыта, второй раз резюме не уйдёт', async ({ page }) => {
  await page.request.delete('/api/agent/settings');
  await page.goto('/');
  await page.getByRole('button', { name: /Агент/ }).first().click();
  const chat = page.locator('.chat');
  const send = chat.getByRole('button', { name: 'Отправить агенту' });
  await chat.locator('input[type=file]').setInputFiles({ name: 'cv.txt', mimeType: 'text/plain', buffer: Buffer.from(`Alex Demin\nalex.demo@example.com\n\n${EXPERIENCE}`, 'utf8') });
  let recorded = false;
  await page.route('**/api/resume-upload/*/confirm', async (route) => {
    if (recorded) await route.fetch();
    await route.fulfill({ status: 500, json: { error: 'диск занят' } });
  });
  await send.click();
  await expect(chat.locator('.chat-input .warn-text')).toContainText('диск занят');
  await expect(send).toBeEnabled();
  recorded = true;
  await send.click();
  await expect(chat.locator('.msg.user')).toHaveCount(1);
  await expect(send).toHaveCount(0);
  await page.request.put('/api/settings', { data: { resumeHeaders: { en: null, ru: null } } });
  await page.request.delete('/api/agent/settings');
});

test('NFR-41: резюме отправлено, приложение пропало до ответа и вернулось — записанное второй раз не просит, незаписанное ждёт в форме', async ({ page }) => {
  await page.request.delete('/api/agent/settings');
  await page.goto('/');
  await page.getByRole('button', { name: /Агент/ }).first().click();
  const chat = page.locator('.chat');
  const send = chat.getByRole('button', { name: 'Отправить агенту' });
  const pick = () => chat.locator('input[type=file]').setInputFiles({ name: 'cv.txt', mimeType: 'text/plain', buffer: Buffer.from(`Alex Demin\nalex.demo@example.com\n\n${EXPERIENCE}`, 'utf8') });
  await pick();
  await send.click();
  await expect(chat.locator('.msg.agent')).toHaveCount(1);
  await expect(send).toHaveCount(0);
  await pick();
  let down = false;
  let recorded = false;
  await page.route('**/api/**', async (route) => {
    if (!down && !route.request().url().endsWith('/confirm')) return route.fallback();
    if (!down && recorded) await route.fetch();
    down = true;
    await route.abort('connectionreset');
  });
  const crash = async () => {
    await send.click();
    await expect(chat.locator('.chat-input .warn-text')).toContainText('приложение не отвечает');
    await expect(page.locator('.offline')).toBeVisible();
    const back = page.waitForResponse((r) => r.url().endsWith('/api/agent/settings') && r.ok());
    down = false;
    await back;
    await expect(page.locator('.offline')).toHaveCount(0);
  };
  await crash();
  await expect(chat.locator('.msg.user')).toHaveCount(1);
  await expect(send, 'сервер новое резюме не получил — форма на месте, хотя прежнее в ленте есть').toBeVisible();
  await chatField(page).fill('вопрос, пока форма открыта');
  await chat.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect(chat.locator('.msg.agent')).toHaveCount(2);
  await expect(send).toBeVisible();
  recorded = true;
  await crash();
  await expect(chat.locator('.msg.user')).toHaveCount(3);
  await expect(send).toHaveCount(0);
  await expect(chat.getByRole('button', { name: '📎 Резюме' })).toBeEnabled();
  await page.request.put('/api/settings', { data: { resumeHeaders: { en: null, ru: null } } });
  await page.request.delete('/api/agent/settings');
});
