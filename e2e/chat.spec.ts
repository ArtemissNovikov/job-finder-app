import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ProximityEntry } from '../src/shared/types.ts';
import { VACANCIES } from './data.ts';
import { chatField, idOf } from './page.ts';

test('25 ER-MOD: приложение закрыли, пока агент отвечал, — реплика на месте, «Повторить» приносит ответ', async ({ page }) => {
  await page.goto('/');
  await page.locator('tr', { hasText: VACANCIES[5].title }).click();
  await page.locator('.card').getByRole('button', { name: /Агент/ }).click();
  const log = page.locator('.chat-log');
  await expect(log).toContainText('Что в этой вакансии главное?');
  await expect(log).toContainText('Ответ агента прервался');
  await log.getByRole('button', { name: 'Повторить' }).click();
  await expect(log).toContainText('Агент отвечает…');
  await expect(log).toContainText('Тестовый ответ агента.');
  await expect(log.getByRole('button', { name: 'Повторить' })).toHaveCount(0);
  await expect(log.getByText('Что в этой вакансии главное?')).toHaveCount(1);
});

for (const where of ['общий чат', 'чат вакансии']) {
  test(`ADR 0012: страницу обновили, пока агент отвечает, — ответ появляется сам: ${where}`, async ({ page }) => {
    const chat = page.locator('.chat');
    const open = async () => {
      if (where === 'общий чат') return page.getByRole('button', { name: /Агент/ }).first().click();
      await page.locator('tr', { hasText: VACANCIES[5].title }).click();
      await page.locator('.card').getByRole('button', { name: /Агент/ }).click();
    };
    await page.goto('/');
    const talk = `/api/agent/${where === 'общий чат' ? 'settings' : await idOf(page, VACANCIES[5].title)}`;
    await page.request.delete(talk);
    await open();
    await chat.getByPlaceholder('Наговорите или напишите…').fill('подумай, не торопись');
    await chat.getByRole('button', { name: 'Отправить' }).click();
    // До сервера реплика ещё не дошла — обновление её оборвёт, и она вернётся в поле: это другой случай (unsaved.spec.ts).
    await expect.poll(async () => (await (await page.request.get(talk)).json()).answering).toBe(true);
    await expect(chat).toContainText('Агент отвечает…');
    await page.reload();
    await open();
    await expect(chat).toContainText('подумай, не торопись');
    await expect(chat).toContainText('Агент отвечает…');
    await expect(chat).not.toContainText('Ответ агента прервался');
    await chat.getByPlaceholder('Наговорите или напишите…').fill('ещё вопрос');
    await expect(chat.getByRole('button', { name: 'Отправить' })).toBeDisabled();

    await expect(chat).toContainText('Ответ на долгий вопрос.', { timeout: 20_000 });
    await expect(chat).not.toContainText('Агент отвечает…');
    await expect(chat.getByText('подумай, не торопись')).toHaveCount(1);
    await expect(chat.getByRole('button', { name: 'Отправить' })).toBeEnabled();
  });
}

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
  // Правка записи: прежнее и новое значение видны до «Да», длинный текст разворачивается.
  await chat.getByPlaceholder('Наговорите или напишите…').fill('уточни основание');
  await chat.getByRole('button', { name: 'Отправить' }).click();
  const proposal = chat.locator('.proposal');
  await expect(proposal.last()).toContainText('Чем подтверждается, было: два года');
  await expect(proposal.last()).toContainText('Чем подтверждается, станет: два года: очереди событий');
  await expect(proposal.last()).not.toContainText('последнее слово');
  await proposal.last().getByRole('button', { name: 'Показать полностью' }).click();
  await expect(proposal.last()).toContainText('последнее слово');
  await expect(chat.getByRole('button', { name: 'Да', exact: true })).toBeVisible();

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

test('ADR 0012: «да» словами — о том, что на экране: предложение из другой вкладки не записывается, показанное — записывается', async ({ page, context }) => {
  const map = async () => {
    const entries: ProximityEntry[] = await (await page.request.get('/api/profile/map')).json();
    return entries.map((e) => e.subject);
  };
  await page.request.delete('/api/agent/settings');
  const other = await context.newPage();
  const say = async (at: Page, text: string, answers: number) => {
    await chatField(at).fill(text);
    await at.getByRole('button', { name: 'Отправить', exact: true }).click();
    await expect(at.locator('.chat .msg.agent')).toHaveCount(answers);
  };
  for (const at of [page, other]) {
    await at.goto('/');
    await at.getByRole('button', { name: /Агент/ }).first().click();
  }
  await say(page, 'сколько у меня откликов?', 1);
  await say(other, 'предложи записать Pulsar', 2);
  await say(page, 'да', 3);
  expect(await map()).not.toContain('Pulsar');
  await say(page, 'предложи записать Pulsar', 4);
  await say(page, 'да', 5);
  expect(await map()).toContain('Pulsar');
  await page.request.delete('/api/agent/settings');
});
