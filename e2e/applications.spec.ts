// «Мои отклики» и «Ваш отклик»: отмена смены статуса, повтор контакта, поиск, клиент агентства.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { VacancyCard } from '../src/shared/types.ts';
import { ALPHA, BETA, action, card, held, idOf, open, toast } from './page.ts';

const GAMMA = 'Аналитик (Логистика)';
const DELTA = 'Аналитик данных (Ритейл)';
const now = async (page: Page, id: number): Promise<VacancyCard> => (await page.request.get(`/api/vacancies/${id}`)).json();
async function applied(page: Page, title: string, contact: string): Promise<number> {
  const id = await idOf(page, title);
  await page.request.post(`/api/vacancies/${id}/apply`, { data: { contacts: [{ type: 'telegram', value: contact, name: '' }] } });
  await page.goto('/');
  await page.locator('nav.tabs').getByRole('button', { name: /^Мои отклики/ }).click();
  return id;
}
const yours = (page: Page) => card(page).locator('.panel', { has: page.getByRole('heading', { name: 'Ваш отклик' }) });

test('смена статуса отменяется — в карточке, в таблице и у нового контакта', async ({ page }) => {
  const id = await applied(page, ALPHA, '@first_recruiter');
  const status = async () => (await now(page, id)).row.status;
  await page.locator('tr', { hasText: ALPHA }).getByRole('combobox').selectOption('reply');
  await expect(toast(page)).toContainText('Ответ рекрутера');
  expect(await status()).toBe('reply');
  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await expect(page.locator('tr', { hasText: ALPHA }).getByRole('combobox')).toHaveValue('applied');

  await open(page, ALPHA);
  await yours(page).getByRole('combobox').first().selectOption('offer');
  await expect(toast(page)).toContainText('Оффер');
  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await expect(yours(page).getByRole('combobox').first()).toHaveValue('applied');

  await yours(page).getByRole('button', { name: 'Написать ещё одному рекрутеру' }).click();
  await yours(page).getByPlaceholder('@ник, почта или ссылка').fill('@second_recruiter');
  await yours(page).getByRole('button', { name: /^Добавить — написал/ }).click();
  await expect(toast(page)).toContainText('@second_recruiter');
  await toast(page).getByRole('button', { name: 'Отменить' }).click();
  await expect(yours(page).locator('.contact-list li')).toHaveCount(1);
  expect((await now(page, id)).contacts.map((c) => c.value)).toEqual(['@first_recruiter']);
});

test('в компанию уже откликались — форма отклика говорит об этом сразу и после проверки контакта', async ({ page }) => {
  const EPSILON = 'Системный аналитик (Страхование)';
  const text = `В Эпсилон уже есть ваш отклик от 01.12: «${ALPHA}».`;
  const warnings: VacancyCard['warnings'] = [{ kind: 'company', text }];
  await page.route(/\/api\/vacancies\/\d+$/, async (route) => {
    const response = await route.fetch();
    const body: VacancyCard = await response.json();
    await route.fulfill({ response, json: { ...body, warnings } });
  });
  const release = await held(page, '**/apply-check', 'POST', (route) => route.fulfill({ json: warnings }));
  await page.goto('/');
  await open(page, EPSILON);
  await action(page, 'Откликаться').click();
  const form = card(page).locator('.panel.apply');
  await expect(form).toContainText(text);
  const checked = page.waitForResponse((r) => r.url().endsWith('/apply-check'));
  release();
  await checked;
  await expect(form).toContainText(text);
});

test('контакт уже есть в другом отклике — «Ваш отклик» предупреждает до записи', async ({ page }) => {
  await applied(page, BETA, '@same_recruiter');
  await applied(page, GAMMA, '@other_recruiter');
  await open(page, GAMMA);
  await yours(page).getByRole('button', { name: 'Написать ещё одному рекрутеру' }).click();
  await yours(page).getByPlaceholder('@ник, почта или ссылка').fill('@same_recruiter');
  await expect(yours(page)).toContainText(`уже есть в отклике: «${BETA}»`);
  await yours(page).getByPlaceholder('@ник, почта или ссылка').fill('@brand_new');
  await expect(yours(page)).not.toContainText('уже есть в отклике');

  // Ответ про прежний контакт пришёл позже ответа про новый.
  let release = () => undefined as void;
  const late = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/apply-check', async (route) => {
    if (route.request().postData()?.includes('@same_recruiter')) await late;
    await route.continue();
  });
  const asked = page.waitForRequest((r) => r.url().endsWith('/apply-check'));
  await yours(page).getByPlaceholder('@ник, почта или ссылка').fill('@same_recruiter');
  await asked;
  const answered = page.waitForResponse((r) => r.url().endsWith('/apply-check'));
  await yours(page).getByPlaceholder('@ник, почта или ссылка').fill('@brand_new');
  await answered;
  const old = page.waitForResponse((r) => r.url().endsWith('/apply-check'));
  release();
  await old;
  await page.waitForTimeout(200);
  await expect(yours(page)).not.toContainText('уже есть в отклике');
});

test('поиск находит завершённый отклик с вкладки «Активные» и говорит, что ищет везде', async ({ page }) => {
  const id = await applied(page, DELTA, '@delta_recruiter');
  await page.request.put(`/api/vacancies/${id}/status`, { data: { status: 'declined' } });
  await page.reload();
  await page.locator('nav.tabs').getByRole('button', { name: /^Мои отклики/ }).click();
  await expect(page.locator('tr', { hasText: DELTA })).toHaveCount(0);
  await page.getByPlaceholder(/^Поиск по всем откликам/).fill('delta_recruiter');
  await expect(page.locator('tr', { hasText: DELTA })).toBeVisible();
  await expect(page.locator('.segmented button.active')).toHaveCount(0);
});

test('изменились роль или условия — карточка говорит, что вердикт мог устареть, и предлагает перепроверить', async ({ page }) => {
  const EPSILON = 'Системный аналитик (Страхование)';
  let stale: VacancyCard['stale'] = ['terms'];
  await page.route('**/api/vacancies/*', async (route) => {
    const response = await route.fetch();
    const body: VacancyCard = await response.json();
    await route.fulfill({ response, json: { ...body, stale } });
  });
  let asked: unknown = null;
  await page.route('**/api/recheck', (route) => {
    asked = route.request().postDataJSON();
    stale = [];
    return route.fulfill({ json: { queued: 1 } });
  });
  await page.goto('/');
  await open(page, EPSILON);
  await expect(card(page).locator('.banner')).toContainText('изменились: роль или условия — вердикт мог устареть');
  await card(page).getByRole('button', { name: 'Перепроверить' }).click();
  await expect(card(page).locator('.banner')).toHaveCount(0);
  expect(asked).toEqual({ vacancyIds: [await idOf(page, EPSILON)] });
});

test('анализ не прошёл — карточка говорит, что оценки нет, и предлагает перепроверить', async ({ page }) => {
  const ZETA = 'Бизнес-аналитик (Телеком)';
  let rechecking = false;
  await page.route('**/api/vacancies/*', async (route) => {
    const response = await route.fetch();
    const body: VacancyCard = await response.json();
    await route.fulfill({ response, json: { ...body, rechecking, row: { ...body.row, verdict: null, analysisError: 'ответ не по схеме' } } });
  });
  let asked: unknown = null;
  await page.route('**/api/recheck', (route) => {
    asked = route.request().postDataJSON();
    rechecking = true;
    return route.fulfill({ json: { queued: 1 } });
  });
  await page.goto('/');
  await open(page, ZETA);
  await expect(card(page).locator('.banner')).toContainText('Оценки нет: анализ не прошёл');
  await card(page).getByRole('button', { name: 'Перепроверить' }).click();
  await expect(card(page).locator('.banner')).toHaveText('Вакансия в очереди на перепроверку — вердикт обновится после анализа.');
  expect(asked).toEqual({ vacancyIds: [await idOf(page, ZETA)] });
});
