// Сбои на экране: истёкший вход Claude, отклонённый ключ hirify, нет связи. Состояние подменено в ответе сервера: сами сбои — test/failures.test.ts.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AppState, HirifyStatus } from '../src/shared/types.ts';
import { sanitizeFilters } from '../src/shared/filters.ts';
import type { OnboardingView } from '../src/shared/setup.ts';
import { E2E_EMPTY_PORT } from './data.ts';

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
