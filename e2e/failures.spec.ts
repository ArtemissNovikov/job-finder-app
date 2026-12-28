// Сбои на экране: истёкший вход Claude, отклонённый ключ hirify, нет связи. Состояние подменено в ответе сервера: сами сбои — test/failures.test.ts.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AppState, HirifyStatus } from '../src/shared/types.ts';
import { sanitizeFilters } from '../src/shared/filters.ts';
import type { OnboardingView } from '../src/shared/setup.ts';
import { E2E_EMPTY_PORT } from './data.ts';
import { briefOf, meeting, row, withList, withState } from './fixtures.ts';

const REJECTED = 'ключ hirify не подошёл: отказ (unauthorized)';
const OFFLINE = 'hirify не отвечает — проверьте интернет или повторите позже';

async function settingsWith(page: Page, status: HirifyStatus) {
  await page.route('**/api/sources/hirify', (route) => route.fulfill({ json: status }));
  const filters = sanitizeFilters([{ id: 'f1', source: 'hirify', roleIds: [], keywords: 'BA', place: { kind: 'anywhere' }, feed: { id: 7, name: 'BA', criteria: {} } }]);
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch();
    const state: AppState = await response.json();
    await route.fulfill({ response, json: { ...state, settings: { ...state.settings, filters } } });
  });
  await page.goto('/');
  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
  return page.locator('.settings', { has: page.getByRole('heading', { name: 'hirify', exact: true }) });
}

test('LM-01, S-10: вход в Claude истёк — в верхней строке причина и «Продолжить»', async ({ page }) => {
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch();
    const state: AppState = await response.json();
    await route.fulfill({ response, json: { ...state, queue: { ...state.queue, pending: 3, running: 0, pause: { reason: 'login', resetAt: null } } } });
  });
  await page.goto('/');
  const queue = page.locator('.queue');
  await expect(queue).toContainText('ожидают анализа: 3 · войдите в Claude: команда «claude auth login»');
  await expect(queue).not.toContainText('лимит');
  const resumed = page.waitForRequest((request) => request.method() === 'POST' && request.url().includes('resume'));
  await queue.getByRole('button', { name: 'Продолжить' }).click();
  await resumed;
});

test('LM-01: Claude не отвечает или не установлен — в верхней строке причина, что сделать и «Продолжить»', async ({ page }) => {
  let pause: AppState['queue']['pause'] = { reason: 'offline', resetAt: '2027-01-04T11:05:00Z' };
  await withState(page, (state) => ({ queue: { ...state.queue, pending: 3, running: 0, pause } }));
  await page.goto('/');
  const queue = page.locator('.queue');
  await expect(queue).toContainText('Claude не отвечает — проверьте интернет, следующая попытка в ');
  await expect(queue).not.toContainText('сброс');
  pause = { reason: 'missing', resetAt: null };
  await expect(queue).toContainText('Claude Code не найден: установите его');
  await expect(queue).not.toContainText('сброс');
  await expect(queue.getByRole('button', { name: 'Продолжить' })).toBeVisible();
});

test('08, S-09: прерванное закрытием приложения — в строке списка и в карточке, пока не нажато «Понятно»', async ({ page }) => {
  const rows = [row(1, { interrupted: ['message', 'contacts'] }), row(2)];
  await withList(page, rows);
  await page.route('**/api/vacancies/1/interrupted', (route) => {
    rows[0].interrupted = [];
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  const line = page.locator('tr', { hasText: 'Вакансия 1' });
  await expect(line).toContainText('прервано: письмо, поиск контактов');
  await expect(page.locator('tr', { hasText: 'Вакансия 2' })).not.toContainText('прервано');
  await line.locator('td').first().click();
  const banner = page.locator('.card .banner', { hasText: 'Приложение закрыли' });
  await expect(banner).toContainText('не закончено: письмо, поиск контактов');
  await banner.getByRole('button', { name: 'Понятно' }).click();
  await expect(banner).toHaveCount(0);
  await expect(line).not.toContainText('прервано');
});

test('08 ON-04, IR-02: файл больше предела — сказано, какого, а не «приложение не отвечает»', async ({ page }) => {
  const tooBig = { name: 'big.txt', mimeType: 'text/plain', buffer: Buffer.alloc(17 * 1024 * 1024, 'a') };
  await page.goto('/');
  await page.getByRole('button', { name: /Агент/ }).first().click();
  await page.locator('.chat input[type=file]').setInputFiles(tooBig);
  await expect(page.locator('.chat')).toContainText('big.txt: файл больше 15 МБ');
  await page.locator('.chat').getByRole('button', { name: '✕' }).first().click();

  await withList(page, [row(1, { status: 'screen' })], 'inbox', { interviews: [meeting(1, '2026-12-01T10:00:00.000Z')] });
  await page.route('**/api/vacancies/1/reviews', (route) => route.fulfill({ json: [briefOf(1, { state: 'none', fileName: null, diarized: false })] }));
  await page.reload();
  await page.locator('tr', { hasText: 'Вакансия 1' }).locator('td').first().click();
  const past = page.locator('.interview-box.past');
  await past.locator('input[type=file]').setInputFiles(tooBig);
  await expect(past).toContainText('big.txt: файл больше 3 МБ');
  await past.getByRole('button', { name: 'или вставить текст' }).click();
  await past.locator('textarea').evaluate((area: HTMLTextAreaElement) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(area, 'я'.repeat(5_000_000));
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await past.getByRole('button', { name: 'Загрузить', exact: true }).click();
  await expect(past).toContainText('вставленный текст: текст больше 8 МБ');

  await page.goto(`http://127.0.0.1:${E2E_EMPTY_PORT}/`);
  await page.locator('input[type=file]').setInputFiles(tooBig);
  await expect(page.locator('.onb-pane')).toContainText('big.txt: файл больше 15 МБ');
});

test('25 ER-HIR-03: ключ hirify отклонён — в настройках причина и поле для нового ключа', async ({ page }) => {
  const settings = await settingsWith(page, { hasKey: true, rejected: true, account: null, error: REJECTED });
  await expect(settings).toContainText(REJECTED);
  await expect(settings).toContainText('нет рабочего ключа hirify');
  await expect(settings.locator('input[type=password]')).toBeVisible();
});

test('25 ER-HIR-02: hirify не отвечает — ключ заново не спрашивается', async ({ page }) => {
  const settings = await settingsWith(page, { hasKey: true, rejected: false, account: null, error: OFFLINE });
  await expect(settings).toContainText(OFFLINE);
  await expect(settings.locator('input[type=password]')).toHaveCount(0);
  await expect(settings).toContainText('Фильтры — сохранённые поиски');
  await expect(settings).not.toContainText('нет рабочего ключа');
});

test('25 ER-HIR-02, ER-HIR-03: шаг «Источники» — строка о сбое hirify, пока «Повторить» не пройдёт', async ({ page }) => {
  let trouble: OnboardingView['hirifyTrouble'] = { kind: 'login', message: REJECTED };
  await page.route('**/api/onboarding', async (route) => {
    const response = await route.fetch();
    const view: OnboardingView = await response.json();
    const steps = view.steps.map((step) => ({ ...step, available: true, closed: step.id !== 'sources' }));
    const json: OnboardingView = { ...view, openStep: 'sources', far: 'sources', steps, hirifyTrouble: trouble, sources: { linkedin: false, hirify: trouble?.kind !== 'login' } };
    await route.fulfill({ response, json });
  });
  await page.route('**/api/sources/hirify', async (route) => {
    trouble = null;
    await route.fulfill({ json: { hasKey: true, rejected: false, account: null, error: null } satisfies HirifyStatus });
  });
  await page.goto(`http://127.0.0.1:${E2E_EMPTY_PORT}/`);
  const pane = page.locator('.onb-pane');
  await expect(pane).toContainText('ключ не подошёл');
  await expect(pane.getByRole('button', { name: 'Изменить ключ' })).toBeVisible();
  await expect(pane.getByRole('status')).toContainText(REJECTED);
  trouble = { kind: 'offline', message: OFFLINE };
  await expect(pane.getByRole('status')).toContainText(OFFLINE);
  await expect(pane).toContainText('ключ задан');
  await pane.getByRole('button', { name: 'Повторить' }).click();
  await expect(pane.getByText(OFFLINE)).toHaveCount(0);
});
