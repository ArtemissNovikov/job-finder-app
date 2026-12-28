// Действие касается той вакансии, что на экране, и его неудача видна (UX-26). Сервер общий на все файлы.
import { expect, test } from '@playwright/test';
import type { AppState, VacancyCard, VacancyRow } from '../src/shared/types.ts';
import { ALPHA, BETA, EPSILON, action, card, chatField, failing, goTo, held, idOf, open, toast, withLetter } from './page.ts';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

test('UX-26: набранное и ответ агента остаются у своей вакансии', async ({ page }) => {
  await open(page, ALPHA);
  await action(page, 'Агент').click();
  await chatField(page).fill('Вопрос про Альфу');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/api/agent/'));
  await page.getByRole('button', { name: 'Отправить' }).click();
  await chatField(page).fill('Ещё про Альфу');
  await goTo(page, BETA);
  await expect(chatField(page)).toHaveValue('');
  await answered;
  await expect(page.locator('.chat .msg')).toHaveCount(0);

  await page.route('**/api/agent/*', failing('POST'));
  await chatField(page).fill('Вопрос про Бету');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await expect(chatField(page)).toHaveValue('Вопрос про Бету');
  await goTo(page, ALPHA);
  await expect(chatField(page)).toHaveValue('Ещё про Альфу');
  await expect(page.locator('.chat .msg.agent')).toContainText('Тестовый ответ агента.');
});

test('UX-26: ушли и вернулись, пока агент думает, — его ответ появляется сам', async ({ page }) => {
  await open(page, ALPHA);
  await action(page, 'Агент').click();
  const answers = page.locator('.chat .msg.agent');
  await expect(page.locator('.chat-hints')).toBeVisible();
  const before = await answers.count();
  const release = await held(page, '**/api/agent/*', 'POST');
  await chatField(page).fill('Ещё вопрос про Альфу');
  await page.getByRole('button', { name: 'Отправить' }).click();
  await goTo(page, BETA);
  await expect(page.locator('.chat-wait')).toHaveCount(0);
  await goTo(page, ALPHA);
  await expect(page.locator('.chat-wait')).toBeVisible();
  release();
  await expect(answers).toHaveCount(before + 1);
  await expect(page.locator('.chat-wait')).toHaveCount(0);
});

test('UX-26: подсказка из карточки остаётся у своей вакансии', async ({ page }) => {
  await page.route('**/api/vacancies/*', async (route) => {
    const response = await route.fetch();
    const body: VacancyCard = await response.json();
    await route.fulfill({ response, json: { ...body, messages: body.messages.map((m) => ({ ...m, gaps: ['BPMN'] })) } });
  });
  await withLetter(page, ALPHA);
  await card(page).getByRole('button', { name: 'Рассказать про этот опыт' }).click();
  await expect(chatField(page)).toHaveValue('Расскажу про опыт под «BPMN»: ');
  await goTo(page, BETA);
  await expect(chatField(page)).toHaveValue('');
});

test('UX-26: подсказка чата не стирает набранное и не переходит к другой вакансии', async ({ page }) => {
  await open(page, ALPHA);
  await action(page, 'Агент').click();
  await page.locator('.chat-hints').getByRole('button', { name: 'Добавить опыт' }).click();
  await expect(chatField(page)).toHaveValue('Добавить опыт: ');
  await goTo(page, BETA);
  await expect(chatField(page)).toHaveValue('');
  await chatField(page).fill('Своё');
  await page.locator('.chat-hints').getByRole('button', { name: 'Добавить опыт' }).click();
  await expect(chatField(page)).toHaveValue('Своё\nДобавить опыт: ');
  await action(page, 'Агент').click();
  await expect(chatField(page)).toHaveValue('Своё\nДобавить опыт: ');
});

test('UX-26: двойной щелчок по «Пропустить» пропускает одну вакансию; поздний ответ не уводит с открытой карточки', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await page.clock.pauseAt(Date.now() + 60_000);
  const before: VacancyRow[] = await (await page.request.get('/api/vacancies?list=inbox')).json();
  await open(page, EPSILON);
  let skips = 0;
  page.on('request', (request) => (skips += Number(request.url().endsWith('/skip'))));
  await action(page, 'Пропустить').click();
  await expect(card(page).locator('h2')).not.toContainText(EPSILON);
  // Часы стоят: второй щелчок приходит сразу после первого, как бы медленно ни работал компьютер.
  await action(page, 'Пропустить').click();
  await expect(toast(page)).toContainText(EPSILON);
  expect(skips).toBe(1);
  await page.clock.runFor(1000);
  const after: VacancyRow[] = await (await page.request.get('/api/vacancies?list=inbox')).json();
  expect(before.length - after.length).toBe(1);

  const release = await held(page, '**/skip', 'POST');
  await open(page, ALPHA);
  await action(page, 'Пропустить').click();
  await open(page, BETA);
  release();
  await expect(toast(page)).toContainText(ALPHA);
  await expect(card(page).locator('h2')).toContainText(BETA);
  for (const row of before.filter((r) => [ALPHA, EPSILON].includes(r.title))) await page.request.post(`/api/vacancies/${row.id}/undo`);
});

test('UX-26: двойной щелчок добавляет контакт один раз — свой и найденный', async ({ page }) => {
  const id = await idOf(page, BETA);
  await page.request.post(`/api/vacancies/${id}/apply`, { data: { contacts: [] } });
  const found = { id: 1, name: 'Demo Recruiter', role: null, priority: 1, why: '', linkedinUrl: null, email: null, emailKind: null, emailPattern: null, emailEvidenceUrl: null, telegram: '@demo_found', sourceUrl: 'https://example.com/team', confidence: 'high', foundAt: '2026-12-01T10:00:00.000Z' };
  await page.route('**/people', (route) => route.fulfill({ json: { company: 'Бета', companyLinkedinUrl: null, notes: null, searchedAt: found.foundAt, people: [found] } }));
  await page.locator('nav.tabs').getByRole('button', { name: /^Мои отклики/ }).click();
  await open(page, BETA);
  await card(page).getByRole('button', { name: 'Написать ещё одному рекрутеру' }).click();
  await card(page).getByPlaceholder('@ник, почта или ссылка').fill('@demo_recruiter');
  await card(page).getByRole('button', { name: /^Добавить — написал/ }).dblclick();
  await expect(card(page).locator('.contact-list li')).toHaveCount(1);
  const release = await held(page, '**/contacts', 'POST');
  await card(page).getByRole('button', { name: 'Написал — добавить: Telegram' }).dblclick();
  release();
  await expect(card(page).locator('.contact-list li')).toHaveCount(2);
  const { contacts }: VacancyCard = await (await page.request.get(`/api/vacancies/${id}`)).json();
  expect(contacts.map((c) => c.value).sort()).toEqual(['@demo_found', '@demo_recruiter']);
  for (let i = 0; i < 3; i++) await page.request.post(`/api/vacancies/${id}/undo`);
});

test('UX-26: отказ сервера виден — «проверка уже идёт»', async ({ page }) => {
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch();
    const state: AppState = await response.json();
    await route.fulfill({ response, json: { ...state, settings: { ...state.settings, enabledSources: ['hirify'] } } });
  });
  await page.route('**/api/check', (route) => route.fulfill({ status: 409, json: { error: 'проверка уже идёт' } }));
  await page.reload();
  await page.getByRole('button', { name: 'Проверить', exact: true }).click();
  await expect(toast(page)).toContainText('проверка уже идёт');
});

test('UX-26: неудача предела расхода видна; источники, включённые подряд, включены оба', async ({ page }) => {
  await page.route('**/api/settings', failing('PUT'));
  await page.getByLabel('не больше').fill('5');
  await page.getByLabel('не больше').blur();
  await expect(toast(page)).toContainText('диск занят');
  await page.unroute('**/api/settings');

  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
  const sources = page.locator('.sources-list input');
  await expect(sources).toHaveCount(2);
  for (const box of await sources.all()) await expect(box).not.toBeChecked();
  await held(page, '**/api/state', 'GET');
  for (const box of await sources.all()) {
    await box.click();
    await expect(box).toBeChecked();
  }
  const { settings }: AppState = await (await page.request.get('/api/state')).json();
  expect(settings.enabledSources).toHaveLength(2);
  await page.request.put('/api/settings', { data: { enabledSources: [], perWindowCap: null } });
});

test('UX-26: действие не удалось, когда человек уже на другой вакансии, — сказано, какое и с какой', async ({ page }) => {
  const skip = await held(page, '**/skip', 'POST', failing('POST'));
  await open(page, ALPHA);
  await action(page, 'Пропустить').click();
  await open(page, BETA);
  skip();
  await expect(toast(page)).toContainText(ALPHA);
  await expect(toast(page)).toContainText('диск занят');

  const apply = await held(page, '**/apply', 'POST', failing('POST'));
  await action(page, 'Откликаться').click();
  await card(page).getByRole('button', { name: 'Я откликнулся' }).click();
  await goTo(page, ALPHA);
  apply();
  await expect(toast(page)).toContainText(`Отклик не отмечен: «${BETA}» — диск занят`);
});

test('UX-26: к другой вакансии под чатом — фокус не прыгает в поле: Enter чужого не отправит', async ({ page }) => {
  await open(page, ALPHA);
  await action(page, 'Агент').click();
  await expect(chatField(page)).toBeFocused();
  await goTo(page, BETA);
  await expect(page.locator('.chat-hints')).toBeVisible();
  await expect(chatField(page)).not.toBeFocused();
});

test('UX-26: двойной щелчок по «Отменить» отменяет одно действие; источник, включённый в другом месте, остаётся', async ({ page }) => {
  await open(page, ALPHA);
  await action(page, 'Пропустить').click();
  let undone = 0;
  page.on('request', (request) => (undone += Number(request.url().endsWith('/undo'))));
  const release = await held(page, '**/undo', 'POST');
  await toast(page).getByRole('button', { name: 'Отменить' }).dblclick();
  release();
  await expect(card(page).locator('h2')).toContainText(ALPHA);
  expect(undone).toBe(1);

  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
  const sources = page.locator('.sources-list input');
  await expect(sources).toHaveCount(2);
  await page.request.put('/api/settings', { data: { enabledSources: ['hirify'] } });
  await page.locator('.sources-list label', { hasText: 'LinkedIn' }).click();
  await expect(sources.nth(0)).toBeChecked();
  await expect(sources.nth(1)).toBeChecked();
  await page.request.put('/api/settings', { data: { enabledSources: [] } });
});

test('UX-26: неудача действия остаётся на экране, пока человек не сделает следующее', async ({ page }) => {
  await open(page, ALPHA);
  const error = card(page).locator('.card-head .warn-text');
  let cut = true;
  await page.route('**/skip', (route) => (cut ? route.abort('connectionreset') : route.fulfill({ status: 500, json: { error: 'диск занят' } })));
  const back = page.waitForResponse((r) => r.url().endsWith('/api/state'));
  await action(page, 'Пропустить').click();
  await expect(error).toContainText('приложение не отвечает');
  await back;
  const other = await idOf(page, EPSILON);
  let event = 0;
  for (const act of ['skip', 'undo']) {
    const reread = page.waitForResponse((r) => /\/api\/vacancies\/\d+$/.test(r.url()));
    ({ event } = await (await page.request.post(`/api/vacancies/${other}/${act}`, { data: { event } })).json());
    await reread;
  }
  await expect(error).toContainText('приложение не отвечает');
  cut = false;
  await action(page, 'Пропустить').click();
  await expect(error).toContainText('диск занят');
});

test('ST-02: после отклика сделали другое — «Отменить» в окошке ничего не стирает и говорит почему', async ({ page }) => {
  const id = await idOf(page, ALPHA);
  const now = async (): Promise<VacancyCard> => (await page.request.get(`/api/vacancies/${id}`)).json();
  await open(page, ALPHA);
  await action(page, 'Откликаться').click();
  await card(page).getByRole('button', { name: 'Я откликнулся' }).click();
  await expect(toast(page)).toContainText('Отклик отмечен');
  const wrote = await (await page.request.post(`/api/vacancies/${id}/contacts`, { data: { type: 'telegram', value: '@demo_recruiter' } })).json();
  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await expect(toast(page)).toContainText('уже сделали другое');
  const { contacts, history } = await now();
  expect(contacts.map((c) => c.value)).toContain('@demo_recruiter');
  expect(history.map((h) => h.status).slice(-2)).toEqual(['applied', 'applied']);
  await page.request.post(`/api/vacancies/${id}/undo`, { data: wrote });
  await page.request.post(`/api/vacancies/${id}/undo`, { data: { event: wrote.event - 1 } });
});

test('UX-26: «Отменить» ответило поздно — открытая карточка и чужое сообщение на месте', async ({ page }) => {
  await open(page, EPSILON);
  await action(page, 'Пропустить').click();
  await expect(toast(page)).toContainText(EPSILON);
  const release = await held(page, '**/undo', 'POST');
  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await open(page, BETA);
  await page.waitForTimeout(700);
  await action(page, 'Пропустить').click();
  await expect(toast(page)).toContainText(BETA);
  await open(page, ALPHA);
  const undone = page.waitForResponse((r) => r.url().endsWith('/undo'));
  release();
  await undone;
  await expect(page.locator('tr', { hasText: EPSILON })).toBeVisible();
  await expect(card(page).locator('h2')).toContainText(ALPHA);
  await expect(toast(page)).toContainText(BETA);
  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await expect(card(page).locator('h2')).toContainText(BETA);
});

test('UX-26: сборка резюме и реплика агенту не удались, когда человек ушёл, — сказано один раз и с какой вакансии', async ({ page }) => {
  const id = await idOf(page, ALPHA);
  const view = { status: 'none', missing: [], lang: 'ru', header: null, style: {}, summaryMaxChars: 600, error: null, history: { index: 0, total: 0, canUndo: false, canRedo: false }, draft: null };
  await page.route(`**/api/vacancies/${id}/resume`, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: view }) : route.fallback()));
  const failed = await held(page, `**/api/vacancies/${id}/resume`, 'POST', (route) => route.fulfill({ status: 500, json: { error: 'диск занят' } }));
  await open(page, ALPHA);
  const asked = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/resume'));
  await action(page, 'Откликаться').click();
  await asked;
  await open(page, BETA);
  failed();
  await expect(toast(page)).toContainText(`Резюме: «${ALPHA}» — диск занят`);
  await toast(page).getByRole('button', { name: 'Закрыть' }).click();

  await open(page, ALPHA);
  await action(page, 'Агент').click();
  await expect(page.locator('.chat-hints')).toBeVisible();
  const release = await held(page, '**/api/agent/*', 'POST', failing('POST'));
  await chatField(page).fill('Вопрос');
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  await goTo(page, BETA);
  await goTo(page, ALPHA);
  await expect(page.locator('.chat-wait')).toBeVisible();
  release();
  await expect(page.locator('.chat .chat-input .warn-text')).toContainText('диск занят');
  await expect(chatField(page)).toHaveValue('Вопрос');
  await expect(toast(page)).toHaveCount(0);
  await chatField(page).fill('');
});
