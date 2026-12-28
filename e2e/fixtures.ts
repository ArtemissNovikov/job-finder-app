// Ответы сервера для правил экрана: данные подставлены, смотрим на то, что видит человек.
import type { Page } from '@playwright/test';
import type { AppState, Interview, Settings, VacancyCard, VacancyRow } from '../src/shared/types.ts';

export const row = (id: number, more: Partial<VacancyRow> = {}): VacancyRow => ({
  id, title: `Вакансия ${id}`, company: `Компания ${id}`, client: null, sourceId: 'demo', url: 'https://example.com', publishedAt: null, status: 'to_decide', verdict: 'ok', userVerdict: null,
  analysisError: null, reasons: [], copies: 0, summary: null, statusOwner: 'system', seen: true, channel: null, lastContactAt: null, working: [], ready: null, interrupted: [], ...more,
});
export const cardOf = (r: VacancyRow, more: Partial<VacancyCard> = {}): VacancyCard => ({
  row: r, description: 'Текст', hints: null, details: null, contacts: [], messages: [], history: [], warnings: [], interviews: [], stale: [], rechecking: false, ...more,
});
export const meeting = (id: number, startsAt: string, more: Partial<Interview> = {}): Interview => ({
  id, vacancyId: 1, title: `Встреча ${id}`, company: 'Acme', status: 'screen', stage: 'screen', stageName: null, startsAt, durationMin: 60, employerTz: 'UTC', link: null, inCalendar: false, outcome: null, ...more,
});
export const tab = (page: Page, name: RegExp) => page.locator('nav.tabs').getByRole('button', { name }).click();

export async function withList(page: Page, rows: VacancyRow[], list = 'inbox', more: Partial<VacancyCard> = {}): Promise<void> {
  await page.route(`**/api/vacancies?list=${list}*`, (r) => r.fulfill({ json: rows }));
  await page.route(/\/api\/vacancies\/\d+$/, (r) => r.fulfill({ json: cardOf(rows.find((x) => r.request().url().endsWith(`/${x.id}`)) ?? rows[0], more) }));
  await page.route(/\/api\/vacancies\/\d+\/(seen|skip)$/, (r) => r.fulfill({ json: { ok: true, event: 1 } }));
}
export async function withState(page: Page, change: (state: AppState) => Partial<Omit<AppState, 'settings'>> & { settings?: Partial<Settings> }): Promise<void> {
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch();
    const state: AppState = await response.json();
    const { settings, ...rest } = change(state);
    await route.fulfill({ response, json: { ...state, ...rest, settings: { ...state.settings, ...settings } } });
  });
}
