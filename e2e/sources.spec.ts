// Итог сбора LinkedIn на экране: сбой, предупреждение, вход и проверка LinkedIn — разные сообщения.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AppState, LinkedinState, SourceResult } from '../src/shared/types.ts';

/** Вход потерян — сервер снимает и отметку о нём; `linkedinLoggedIn: true` при `needs_login` — человек вошёл уже после сбора. */
async function show(page: Page, last: Partial<SourceResult>, linkedin: LinkedinState = 'idle', linkedinLoggedIn = last.blocked !== 'needs_login') {
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch();
    const state: AppState = await response.json();
    const result: SourceResult = { sourceId: 'linkedin', name: 'LinkedIn', newCount: 0, copies: 0, error: null, ...last };
    const settings = { ...state.settings, enabledSources: ['linkedin'], linkedinLoggedIn };
    await route.fulfill({ response, json: { ...state, linkedin, settings, check: { ...state.check, sources: [result] } } });
  });
  await page.goto('/');
}
const chip = (page: Page) => page.locator('.topbar .sources .source');

test('«+0» — только когда новых нет; пусто во всех фильтрах, часть не прочитана и сбой видны', async ({ page }) => {
  await show(page, {});
  await expect(chip(page)).toHaveText('LinkedIn: +0');
  await expect(chip(page)).not.toHaveClass(/problem/);
  await show(page, { warning: 'пусто во всех фильтрах' });
  await expect(chip(page)).toHaveText('LinkedIn: +0 · пусто во всех фильтрах');
  await expect(chip(page)).toHaveClass(/problem/);
  await show(page, { newCount: 3, warning: 'не прочитано фильтров: 1 из 2' });
  await expect(chip(page)).toHaveText('LinkedIn: +3 · не прочитано фильтров: 1 из 2');
  await show(page, { error: 'ни один фильтр не прочитан: net::ERR' });
  await expect(chip(page)).toHaveText('LinkedIn: ошибка');
  await expect(chip(page)).toHaveAttribute('title', /ни один фильтр не прочитан/);
});

test('LinkedIn просит проверку — «подождите», а не «нужен вход»; и сразу после сбора, и после перезапуска', async ({ page }) => {
  for (const [last, live] of [[{ blocked: 'challenge' }, 'challenge'], [{ blocked: 'challenge' }, 'idle'], [{}, 'challenge']] as const) {
    await show(page, last, live);
    await expect(chip(page)).toContainText('LinkedIn: просит проверку, подождите');
    await expect(chip(page)).not.toContainText('вход');
    await expect(chip(page).getByRole('button', { name: 'Открыть окно LinkedIn' })).toBeVisible();
  }
});

test('в «Настройках → Источники» остановка LinkedIn видна так же, как в верхней строке, и после перезапуска', async ({ page }) => {
  const linkedin = page.locator('.settings', { has: page.getByRole('heading', { name: 'LinkedIn', exact: true }) });
  const texts = { challenge: 'LinkedIn просит проверку, сбор остановлен', needs_login: 'Нужен вход.' } as const;
  for (const blocked of ['challenge', 'needs_login'] as const) {
    for (const live of [blocked, 'idle'] as const) {
      await show(page, { blocked }, live);
      await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
      await expect(linkedin.locator('strong')).toContainText(texts[blocked]);
    }
  }
});

test('в «Настройках» сказано заранее: вход через Google не сработает, а сверх лимита Claude может брать деньги', async ({ page }) => {
  await show(page, {});
  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
  await expect(page.locator('.settings', { has: page.getByRole('heading', { name: 'LinkedIn', exact: true }) })).toContainText('вход через Google в этом окне не сработает');
  await expect(page.locator('.settings', { has: page.getByRole('heading', { name: 'Расход Claude' }) })).toContainText('Claude может брать деньги сверх подписки');
});

test('человек вошёл, а сбор ещё не прошёл — «нужен вход» не возвращается, и это не «новых нет»', async ({ page }) => {
  await show(page, { blocked: 'needs_login' }, 'idle', true);
  await expect(chip(page)).toHaveText('LinkedIn: +0 · сбор не закончен');
  await expect(chip(page)).toHaveClass(/problem/);
  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
  await expect(page.getByRole('heading', { name: 'LinkedIn', exact: true })).toBeVisible();
  await expect(page.getByText('Нужен вход.')).toHaveCount(0);
});

test('вход истёк — «нужен вход» и кнопка окна', async ({ page }) => {
  await show(page, { blocked: 'needs_login' });
  await expect(chip(page)).toContainText('LinkedIn: нужен вход');
  await expect(chip(page).getByRole('button', { name: 'Открыть окно LinkedIn' })).toBeVisible();
});
