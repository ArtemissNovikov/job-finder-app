// Набранное не теряется. Сервер у файла свой, на все его тесты один.
import { expect, test } from '@playwright/test';
import type { Route } from '@playwright/test';
import type { ResumeDoc, ResumeView } from '../src/shared/resume.ts';
import type { Conversation } from '../src/shared/types.ts';
import { ALPHA, BETA, EPSILON, FAKE_MIC, MINE, action, card, chatField, failing, goTo, held, idOf, letter, letterIn, open, recorded, talk, toast, unanswered, withLetter } from './page.ts';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

test('письмо не сохранилось — об этом сказано, правка остаётся и сохраняется при следующем открытии карточки', async ({ page }) => {
  const id = await withLetter(page, ALPHA);
  await page.route('**/messages/email', failing('PUT'));
  await letter(page).fill(MINE);
  await letter(page).blur();
  await expect(card(page).getByText('Правка не сохранена')).toBeVisible();
  await expect(toast(page)).toContainText('диск занят');
  await expect(letter(page)).toHaveValue(MINE);

  await open(page, BETA);
  await page.unroute('**/messages/email');
  await page.reload();
  expect(await letterIn(page, id)).toBe(`Письмо: ${ALPHA}`);
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await expect(letter(page)).toHaveValue(MINE);
  await expect.poll(() => letterIn(page, id)).toBe(MINE);
  await expect(card(page).getByText('Правка не сохранена')).toHaveCount(0);
});

test('пока человек печатает, карточка перечитывается и приложение пропадает — набранное на месте', async ({ page }) => {
  const id = await withLetter(page, ALPHA);
  await action(page, 'Агент').click();
  await chatField(page).fill('Реплика про Альфу');
  await letter(page).fill(MINE);
  await card(page).locator('.message-draft .subject').fill('Моя тема');
  const other = await idOf(page, EPSILON);
  const written = recorded(page);
  written.note(await page.request.post(`/api/vacancies/${other}/skip`));
  await page.waitForResponse((r) => r.url().endsWith(`/api/vacancies/${id}`));
  await expect(letter(page)).toHaveValue(MINE);

  let missed = 0;
  const miss = (route: Route) => (missed++ < 3 ? route.abort('connectionreset') : route.fallback());
  await page.route('**/api/state', miss);
  await expect(page.locator('.offline')).toBeVisible({ timeout: 8000 });
  await expect(page.locator('.offline')).toHaveCount(0, { timeout: 8000 });
  await expect(letter(page)).toHaveValue(MINE);
  await expect(card(page).locator('.message-draft .subject')).toHaveValue('Моя тема');
  await expect(chatField(page)).toHaveValue('Реплика про Альфу');
  await written.undo();
});

test('один неответ приложения экрана не меняет', async ({ page }) => {
  await expect(page.locator('nav.tabs')).toBeVisible();
  let missed = false;
  await page.route('**/api/state', (route) => (missed ? route.fallback() : ((missed = true), route.abort('connectionreset'))));
  const flashed = page.locator('.offline').waitFor({ timeout: 2500 }).then(() => true, () => false);
  await expect.poll(() => missed).toBe(true);
  expect(await flashed).toBe(false);
});

test('письмо написали заново, а правка не сохранилась — её можно вернуть', async ({ page, context }) => {
  const id = await withLetter(page, ALPHA);
  await page.route('**/messages/email', failing('PUT'));
  await letter(page).fill(MINE);
  await letter(page).blur();
  await expect(card(page).getByText('Правка не сохранена')).toBeVisible();
  await page.unroute('**/messages/email');
  await page.request.put(`/api/vacancies/${id}/messages/email`, { data: { text: 'Написано заново', subject: 'Тема' } });
  // Вторая вкладка открыта на другой вакансии: удалённую правку она не возвращает.
  const other = await context.newPage();
  await other.goto('/');
  await expect(other.locator('tr', { hasText: ALPHA })).toBeVisible();
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.includes('message.'));
    if (key) localStorage.setItem(key, localStorage.getItem(key)?.replace('добрый день', 'добрый вечер') ?? '');
  });
  await page.reload();
  await other.evaluate(() => {
    Object.assign(window, { heard: 0 });
    window.addEventListener('storage', () => Object.assign(window, { heard: Number(Reflect.get(window, 'heard')) + 1 }));
  });
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await expect(letter(page)).toHaveValue('Написано заново');
  await expect.poll(() => other.evaluate(() => Number(Reflect.get(window, 'heard')))).toBeGreaterThan(1);
  await page.waitForTimeout(500);
  expect(await other.evaluate(() => Number(Reflect.get(window, 'heard')))).toBeLessThan(10);
  await card(page).getByRole('button', { name: 'Вернуть мою правку' }).click();
  await expect(letter(page)).toHaveValue(MINE.replace('добрый день', 'добрый вечер'));
  await expect.poll(() => letterIn(page, id)).toBe(MINE.replace('добрый день', 'добрый вечер'));
});

test('надиктованное не пропадает — распознаётся ещё раз, остаётся у своей вакансии, запись не длиннее пяти минут', async ({ page }) => {
  await page.addInitScript({ content: FAKE_MIC });
  await page.clock.install();
  await page.reload();
  let heard = 0;
  await page.route('**/api/stt', (route) => (heard++ ? route.fulfill({ json: { text: `рассказ ${heard}` } }) : route.fulfill({ status: 400, json: { error: 'распознавание не удалось' } })));
  const mic = page.locator('.chat button.mic');
  await open(page, ALPHA);
  await action(page, 'Агент').click();
  await mic.click();
  await expect(mic).toContainText('Стоп');
  await mic.click();
  await expect(page.locator('.chat .warn-text')).toContainText('распознавание не удалось');
  await page.getByRole('button', { name: 'Распознать ещё раз' }).click();
  await expect(chatField(page)).toHaveValue('рассказ 2');

  await mic.click();
  await expect(mic).toContainText('Стоп');
  await goTo(page, BETA);
  await expect(mic).toHaveText('🎤');
  await expect(chatField(page)).toHaveValue('');
  await goTo(page, ALPHA);
  await expect(chatField(page)).toHaveValue('рассказ 2 рассказ 3');

  await mic.click();
  await expect(mic).toContainText('Стоп');
  await page.clock.fastForward(5 * 60_000 + 1000);
  await expect(chatField(page)).toHaveValue('рассказ 2 рассказ 3 рассказ 4');
});

test('письмо сохранено, а ответ не дошёл — это не «написано заново», набранное потом сохраняется', async ({ page }) => {
  const id = await withLetter(page, ALPHA);
  await page.route('**/messages/email', async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  });
  await letter(page).fill(MINE);
  await letter(page).blur();
  await expect(card(page).getByText('Правка не сохранена')).toBeVisible();
  await letter(page).fill(`${MINE} И ещё.`);
  await page.unroute('**/messages/email');
  // Уходя со страницы, поле теряет фокус и сохраняется: до сервера это дойти не должно.
  await page.route('**/messages/email', failing('PUT'));
  await page.reload();
  await page.unroute('**/messages/email');
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await expect(letter(page)).toHaveValue(`${MINE} И ещё.`);
  await expect.poll(() => letterIn(page, id)).toBe(`${MINE} И ещё.`);
  await expect(card(page).getByText('написано заново')).toHaveCount(0);

  await letter(page).fill(MINE);
  await page.reload();
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await expect(letter(page)).toHaveValue(MINE);
  await expect.poll(() => letterIn(page, id)).toBe(MINE);
  await expect(card(page).getByText('написано заново')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('message')))).toEqual([]);
});

test('прежняя правка ждёт решения, даже если человек правит новое письмо', async ({ page }) => {
  const id = await withLetter(page, ALPHA);
  await page.route('**/messages/email', failing('PUT'));
  await letter(page).fill(MINE);
  await letter(page).blur();
  await expect(card(page).getByText('Правка не сохранена')).toBeVisible();
  await page.unroute('**/messages/email');
  await page.request.put(`/api/vacancies/${id}/messages/email`, { data: { text: 'Написано заново', subject: 'Тема' } });
  await page.reload();
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await letter(page).fill('Написано заново, с точкой.');
  await letter(page).blur();
  await expect.poll(() => letterIn(page, id)).toBe('Написано заново, с точкой.');
  await card(page).getByRole('button', { name: 'Вернуть мою правку' }).click();
  await expect.poll(() => letterIn(page, id)).toBe(MINE);
  await expect(card(page).getByText('написано заново')).toHaveCount(0);
});

test('пока письмо пишется, править можно только другое; набранное не затирается', async ({ page }) => {
  const id = await withLetter(page, ALPHA);
  await page.request.put(`/api/vacancies/${id}/messages/telegram`, { data: { text: 'Коротко' } });
  await page.reload();
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await card(page).getByRole('button', { name: /^Письмо/ }).click();
  await card(page).getByRole('button', { name: 'Перегенерировать' }).click();
  await goTo(page, BETA);
  await goTo(page, ALPHA);
  await card(page).getByRole('button', { name: /^Письмо/ }).click();
  await expect(card(page).getByRole('button', { name: 'Пишется письмо…' })).toBeVisible();
  await expect(letter(page)).not.toBeEditable();
  await card(page).getByRole('button', { name: /^Telegram/ }).click();
  await expect(letter(page)).toBeEditable();
  await letter(page).fill('Коротко, но по делу');
  await letter(page).blur();
  await expect.poll(() => letterIn(page, id, 'telegram')).toBe('Коротко, но по делу');
  await expect(card(page).getByRole('button', { name: 'Перегенерировать' })).toBeVisible();
  await expect(letter(page)).toHaveValue('Коротко, но по делу');
});

test('страницу обновили, пока агент отвечает, — реплика не задваивается; не дошедшая возвращается в поле', async ({ page }) => {
  await open(page, BETA);
  await action(page, 'Агент').click();
  const id = await idOf(page, BETA);
  await chatField(page).fill('Вопрос перед обновлением');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await expect.poll(async () => (await (await page.request.get(`/api/agent/${id}`)).json()).messages.length).toBeGreaterThan(0);
  await page.reload();
  await open(page, BETA);
  await action(page, 'Агент').click();
  await expect(page.locator('.chat .msg.user').last()).toHaveText('Вопрос перед обновлением');
  await expect(chatField(page)).toHaveValue('');

  await page.route('**/api/agent/*', (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.fallback()));
  await chatField(page).fill('Не дойдёт');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await expect(chatField(page)).toHaveValue('Не дойдёт');
  await page.reload();
  await open(page, BETA);
  await action(page, 'Агент').click();
  await expect(chatField(page)).toHaveValue('Не дойдёт');
  await chatField(page).fill('');
});

test('диктовка дополняет подсказку; нераспознанное ждёт у своей вакансии; микрофон не остаётся включённым', async ({ page }) => {
  await page.addInitScript({ content: FAKE_MIC });
  await page.reload();
  const mics = () => page.evaluate('window.mics');
  const mic = page.locator('.chat button.mic');
  let works = true;
  await page.route('**/api/stt', (route) => (works ? route.fulfill({ json: { text: 'два года' } }) : route.fulfill({ status: 400, json: { error: 'распознавание не удалось' } })));
  await open(page, ALPHA);
  await action(page, 'Агент').click();
  await page.locator('.chat-hints').getByRole('button', { name: 'Добавить опыт' }).click();
  await mic.click();
  await expect(mic).toContainText('Стоп');
  await mic.click();
  await expect(chatField(page)).toHaveValue('Добавить опыт: два года');

  works = false;
  await mic.click();
  await expect(mic).toContainText('Стоп');
  await goTo(page, BETA);
  await expect(toast(page)).toContainText('распознавание не удалось');
  await expect(page.getByRole('button', { name: 'Распознать ещё раз' })).toHaveCount(0);
  await goTo(page, ALPHA);
  works = true;
  await page.getByRole('button', { name: 'Распознать ещё раз' }).click();
  await expect(chatField(page)).toHaveValue('Добавить опыт: два года два года');

  await mic.dblclick();
  await expect(mic).toContainText('Стоп');
  expect(await mics()).toBe(1);
  await mic.click();
  await expect.poll(mics).toBe(0);
  await page.evaluate('window.MediaRecorder = class { constructor() { throw new Error("нет кодека"); } }');
  await mic.click();
  await expect(page.locator('.chat .warn-text')).toContainText('нет кодека');
  expect(await mics()).toBe(0);
});

test('предел расхода, набранный во время сохранения прежнего, не пропадает', async ({ page }) => {
  const cap = page.getByLabel('не больше');
  const release = await held(page, '**/api/settings', 'PUT');
  await cap.fill('5');
  await cap.blur();
  await cap.fill('50');
  release();
  await page.waitForResponse((r) => r.url().endsWith('/api/state'));
  await page.waitForResponse((r) => r.url().endsWith('/api/state'));
  await expect(cap).toHaveValue('50');
  await cap.blur();
  await expect.poll(async () => (await (await page.request.get('/api/state')).json()).settings.perWindowCap).toBe(50);
  await page.request.put('/api/settings', { data: { perWindowCap: null } });
});

test('приложение вернулось — списки, карточка и чат, открытые без него, загружаются сами', async ({ page }) => {
  await expect(page.locator('tr', { hasText: ALPHA })).toBeVisible();
  let off = true;
  await page.route('**/api/**', (route) => (off ? route.abort('connectionreset') : route.fallback()));
  await page.locator('tr', { hasText: ALPHA }).locator('td').first().click();
  await expect(card(page)).toContainText('приложение не отвечает');
  off = false;
  await expect(card(page).locator('h2')).toContainText(ALPHA);
  await action(page, 'Агент').click();
  await expect(page.locator('.chat-log')).not.toContainText('Загрузка');

  off = true;
  await page.locator('nav.tabs').getByRole('button', { name: /^Мои отклики/ }).click();
  await page.locator('nav.tabs').getByRole('button', { name: /^Входящие/ }).click();
  await expect(page.locator('.offline')).toBeVisible();
  off = false;
  await expect(page.locator('tr', { hasText: ALPHA })).toBeVisible();
  await expect(page.locator('.offline')).toHaveCount(0);
});

test('подсказка настроек ставится в чат один раз', async ({ page }) => {
  const tab = (name: RegExp) => page.locator('nav.tabs').getByRole('button', { name });
  await tab(/^Настройки/).click();
  await page.getByRole('button', { name: /через агента/ }).first().click();
  const text = 'Фильтры источников: ';
  await expect(chatField(page)).toHaveValue(text);
  await chatField(page).fill(`${text}добавь Берлин`);
  await tab(/^Входящие/).click();
  await tab(/^Настройки/).click();
  await expect(chatField(page)).toHaveValue(`${text}добавь Берлин`);
  await expect(page.locator('.chat-hints')).toBeVisible();
  await expect(chatField(page)).toHaveValue(`${text}добавь Берлин`);
  await chatField(page).fill('');
});

test('письмо открыто в двух вкладках — сохраняется то, что напечатано последним', async ({ page, context }) => {
  const id = await withLetter(page, ALPHA);
  await letter(page).fill('Начало');
  const other = await context.newPage();
  await other.goto('/');
  await open(other, ALPHA);
  await action(other, 'Откликаться').click();
  await expect(letter(other)).toHaveValue('Начало');
  await expect.poll(() => letterIn(page, id)).toBe('Начало');
  const release = await held(other, '**/messages/email', 'PUT');
  await letter(other).fill('Правка второй вкладки');
  await expect(letter(page)).toHaveValue('Правка второй вкладки');
  await letter(other).blur();
  await letter(page).fill('Начало и конец');
  const stored = other.waitForResponse((r) => r.request().method() === 'PUT');
  release();
  await stored;
  await expect(letter(page)).toHaveValue('Начало и конец');
  await letter(page).blur();
  await expect.poll(() => letterIn(page, id)).toBe('Начало и конец');
  for (const tab of [page, other]) {
    await expect(letter(tab)).toHaveValue('Начало и конец');
    await expect(card(tab).getByText('написано заново')).toHaveCount(0);
  }
});

test('окно правки резюме не закрывается без вопроса — ни щелчком мимо листа, ни Esc, ни уходом к агенту', async ({ page }) => {
  const preview: Pick<ResumeView, 'header' | 'lang' | 'style'> & { doc: ResumeDoc } = await (await page.request.get('/api/resume-preview')).json();
  const { doc, ...look } = preview;
  const view: ResumeView = {
    ...look, status: 'ready', missing: [], summaryMaxChars: 600, summaryFacts: { years: null, numbers: [] }, error: null, history: { index: 1, total: 1, canUndo: false, canRedo: false },
    draft: { id: 1, doc: { ...doc, summary: 'Аналитик платежей', coverage: [{ requirement: 'Kafka', covered: null }] }, edited: false, stale: false, createdAt: '2026-12-01T10:00:00.000Z' },
  };
  await page.route('**/api/vacancies/*/resume', (route) => route.fulfill({ json: view }));
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  const edit = card(page).getByRole('button', { name: 'Править', exact: true });
  await expect(card(page).locator('.panel.apply')).toBeVisible();
  await edit.click();
  const dialog = page.getByRole('dialog', { name: 'Правка резюме' });
  await dialog.getByText('Аналитик платежей').fill('Моя сводка');
  let asked = '';
  page.on('dialog', (question) => {
    asked = question.message();
    void question.dismiss();
  });
  const leave: Record<string, () => Promise<void>> = {
    // Первым: правка ещё не записана — курсор в тексте.
    Esc: () => page.keyboard.press('Escape'),
    'щелчок мимо листа': () => dialog.locator('.resume-dialog-pages').click({ position: { x: 3, y: 3 } }),
    '«Рассказать про этот опыт»': () => dialog.getByRole('button', { name: 'Рассказать про этот опыт' }).click(),
  };
  for (const [name, go] of Object.entries(leave)) {
    asked = '';
    await dialog.getByText('Моя сводка').focus();
    await page.keyboard.type(`(${name}) `);
    await go();
    await expect(dialog).toContainText(`(${name})`);
    expect(asked, name).toMatch(/правки/i);
  }
});

test('«Обновить PDF» сохраняет набранное; не сохранилось — окно и текст на месте', async ({ page }) => {
  const { doc, ...look }: Pick<ResumeView, 'header' | 'lang' | 'style'> & { doc: ResumeDoc } = await (await page.request.get('/api/resume-preview')).json();
  const viewOf = (summary: string): ResumeView => ({
    ...look, status: 'ready', missing: [], summaryMaxChars: 600, summaryFacts: { years: null, numbers: [] }, error: null, history: { index: 1, total: 1, canUndo: false, canRedo: false },
    draft: { id: 1, doc: { ...doc, summary }, edited: false, stale: false, createdAt: '2026-12-01T10:00:00.000Z' },
  });
  let refuse = true;
  let saved = '';
  await page.route('**/api/vacancies/*/resume', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: viewOf(saved || 'Аналитик платежей') });
    if (refuse) return route.fulfill({ status: 500, json: { error: 'диск полон' } });
    const sent: { summary: string } = route.request().postDataJSON().doc;
    saved = sent.summary;
    return route.fulfill({ json: viewOf(saved) });
  });
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await expect(card(page).locator('.panel.apply')).toBeVisible();
  const edit = card(page).getByRole('button', { name: 'Править', exact: true });
  await edit.click();
  const dialog = page.getByRole('dialog', { name: 'Правка резюме' });
  await dialog.getByText('Аналитик платежей').fill('Моя сводка');
  await dialog.getByRole('button', { name: 'Обновить PDF' }).click();
  await expect(dialog).toContainText('диск полон');
  await expect(dialog).toContainText('Моя сводка');
  refuse = false;
  await dialog.getByRole('button', { name: 'Обновить PDF' }).click();
  await expect(dialog).toHaveCount(0);
  expect(saved).toBe('Моя сводка');
});

test('реплика дошла, а ответ потерялся — в поле она не возвращается, ни сразу, ни в другой вкладке', async ({ page, context }) => {
  const id = await idOf(page, ALPHA);
  // База одна на весь прогон: в разговоре уже есть реплики соседних тестов.
  await page.request.delete(`/api/agent/${id}`);
  await open(page, ALPHA);
  await action(page, 'Агент').click();
  const say = page.getByRole('button', { name: 'Отправить', exact: true });
  await page.route('**/api/agent/*', unanswered('POST'));
  await chatField(page).fill('Дошедший вопрос');
  await say.click();
  await expect(page.locator('.chat .chat-input .warn-text')).toContainText('приложение не отвечает');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('chat.')))).toEqual([]);
  await expect(chatField(page)).toHaveValue('');
  expect(await talk(page, id)).toEqual(['Дошедший вопрос']);
  await page.unroute('**/api/agent/*');

  const release = await held(page, '**/api/agent/*', 'POST');
  await chatField(page).fill('Вопрос в пути');
  await say.click();
  await expect(page.locator('.chat-wait')).toBeVisible();
  const other = await context.newPage();
  await other.goto('/');
  await open(other, ALPHA);
  await action(other, 'Агент').click();
  await expect(other.locator('.chat .msg.user')).toHaveCount(1);
  await expect(chatField(other)).toHaveValue('');
  release();
  await expect(page.locator('.chat-wait')).toHaveCount(0);
  for (const tab of [page, other]) await expect(chatField(tab)).toHaveValue('');
  expect(await talk(page, id)).toEqual(['Дошедший вопрос', 'Вопрос в пути']);
  await page.request.delete(`/api/agent/${id}`);
});

test('реплика записана, а ответ упал — она в ленте одна: в поле не возвращается ни сразу, ни после «Повторить»', async ({ page }) => {
  const id = await idOf(page, ALPHA);
  await page.request.delete(`/api/agent/${id}`);
  const talked: Conversation = await (await page.request.get(`/api/agent/${id}`)).json();
  const add = (role: 'user' | 'agent', text: string) => talked.messages.push({ id: talked.messages.length + 1, role, text, proposals: [], applied: [], errors: [], recheck: null, createdAt: new Date().toISOString() });
  let full = false;
  await page.route(`**/api/agent/${id}`, async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: talked });
    if (!full) add('user', 'Записанный вопрос');
    talked.interrupted = !full;
    await route.fulfill({ status: 500, json: { error: 'диск занят' } });
  });
  await page.route(`**/api/agent/${id}/retry`, async (route) => {
    add('agent', 'Ответ со второго раза.');
    talked.interrupted = false;
    await route.fulfill({ json: talked });
  });
  await open(page, ALPHA);
  await action(page, 'Агент').click();
  const said = page.locator('.chat .msg.user');
  const say = page.getByRole('button', { name: 'Отправить', exact: true });
  await chatField(page).fill('Записанный вопрос');
  await say.click();
  await expect(page.locator('.chat .chat-input .warn-text')).toContainText('диск занят');
  await expect(page.locator('.chat-log')).toContainText('Ответ агента прервался');
  await expect(chatField(page)).toHaveValue('');
  await expect(say).toBeDisabled();
  await page.locator('.chat-log').getByRole('button', { name: 'Повторить' }).click();
  await expect(page.locator('.chat-log')).toContainText('Ответ со второго раза.');
  await expect(chatField(page)).toHaveValue('');
  await expect(said).toHaveText(['Записанный вопрос']);

  // Тот же текст ещё раз, но теперь сервер его не записал: прежняя такая же реплика — не она.
  full = true;
  await page.waitForTimeout(1100);
  await chatField(page).fill('Записанный вопрос');
  await say.click();
  await expect(chatField(page)).toHaveValue('Записанный вопрос');
  await expect(said).toHaveCount(1);
  await chatField(page).fill('');
});

test('«Вернуть мою правку» не стирает новую несохранённую — они меняются местами', async ({ page }) => {
  const id = await withLetter(page, ALPHA);
  await page.route('**/messages/email', failing('PUT'));
  await letter(page).fill(MINE);
  await letter(page).blur();
  await expect(card(page).getByText('Правка не сохранена')).toBeVisible();
  await page.request.put(`/api/vacancies/${id}/messages/email`, { data: { text: 'Написано заново', subject: 'Тема' } });
  await page.reload();
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await expect(letter(page)).toHaveValue('Написано заново');
  await letter(page).fill('Написано заново и дополнено');
  await letter(page).blur();
  await expect(card(page).getByText('Правка не сохранена')).toBeVisible();
  const back = card(page).getByRole('button', { name: 'Вернуть мою правку' });
  await back.click();
  await expect(letter(page)).toHaveValue(MINE);
  await back.click();
  await expect(letter(page)).toHaveValue('Написано заново и дополнено');
});

test('вернулись, пока речь распознаётся, — текст не задваивается; найденные контакты догружаются сами', async ({ page }) => {
  await page.addInitScript({ content: FAKE_MIC });
  await page.reload();
  const release = await held(page, '**/api/stt', 'POST', (route) => route.fulfill({ json: { text: 'три года в банке' } }));
  let off = true;
  const found = { company: 'Бета', companyLinkedinUrl: null, notes: null, searchedAt: '2026-12-01T10:00:00.000Z', people: [] };
  await page.route('**/people', (route) => (off ? route.abort('connectionreset') : route.fulfill({ json: found })));
  await open(page, BETA);
  await action(page, 'Агент').click();
  const mic = page.locator('.chat button.mic');
  await mic.click();
  await expect(mic).toContainText('Стоп');
  off = false;
  await expect(card(page).locator('.people').getByRole('button', { name: 'Искать ещё' })).toBeAttached();
  await goTo(page, ALPHA);
  await goTo(page, BETA);
  await expect(mic).toContainText('Распознаю');
  await expect(page.getByRole('button', { name: 'Распознать ещё раз' })).toHaveCount(0);
  release();
  await expect(chatField(page)).toHaveValue('три года в банке');
  await expect(mic).not.toContainText('Распознаю');
  await chatField(page).fill(' ');
  await page.locator('.chat-hints .chip').first().click();
  await expect(chatField(page)).not.toHaveValue(' ');
  await chatField(page).fill('');
});
