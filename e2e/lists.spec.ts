// UX-27: раздел не загрузился — сказано, что и почему; пустое место не выдаётся за «ничего нет».
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ReviewBrief } from '../src/shared/review.ts';
import type { CompanyPeople, EditRow, TitleDroppedRow, UsageSummary } from '../src/shared/types.ts';
import { meeting, row, tab, withList } from './fixtures.ts';

const WHY = 'база занята';
const people: CompanyPeople = { company: 'Компания 1', searchedAt: '2026-12-01T10:00:00Z', notes: null, companyLinkedinUrl: null, people: [] };
const edit: EditRow = { id: 1, kind: 'map', summary: 'Правка карты', createdAt: '2026-12-01T10:00:00Z', undoneAt: null, vacancyId: null, vacancyTitle: null };
const dropped: TitleDroppedRow = { sourceId: 'linkedin', externalId: '1', title: 'Повар', company: null, url: null, decision: 'drop_role', role: null, grade: null, decidedAt: '2026-12-01T10:00:00Z' };
const usage: UsageSummary[] = [{ hours: 24, totalCostUsd: 1, groups: [] }];
const brief: ReviewBrief = { interviewId: 7, state: 'loaded', message: null, fileName: 'созвон.txt', diarized: true, speakers: [], me: null, hasAnalysis: false, questions: 0, weak: 0 };

/** `open` приводит к разделу; `loaded` видно, только когда ответ пришёл; `untrue` при отказе было бы неправдой. */
interface Section { url: string | RegExp; json: unknown; open: (page: Page) => Promise<void>; loaded: string; untrue?: string }
const openFirst = async (page: Page) => {
  await page.goto('/');
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
};
const SECTIONS: Record<string, Section> = {
  'Входящие': { url: '**/api/vacancies?list=inbox*', json: [row(1)], open: async (page) => { await page.goto('/'); }, loaded: 'Вакансия 1', untrue: 'Входящие разобраны.' },
  'Отсеянные': { url: '**/api/vacancies?list=rejected*', json: [row(1, { status: 'rejected', verdict: 'no' })], open: async (page) => (await page.goto('/'), await tab(page, /^Отсеянные/)), loaded: 'Вакансия 1' },
  'Мои отклики': { url: '**/api/applications?*', json: [{ ...row(1, { status: 'applied' }), updatedAt: '2026-12-01T10:00:00Z', contacts: [], daysWithoutReply: 1 }], open: async (page) => (await page.goto('/'), await tab(page, /^Мои отклики/)), loaded: 'Вакансия 1' },
  'Дубли': { url: '**/api/duplicates', json: [], open: async (page) => (await page.goto('/'), await tab(page, /^Дубли/)), loaded: 'Дублей нет.' },
  'Отсеянные по названию': { url: '**/api/title-dropped', json: [dropped], open: async (page) => (await page.goto('/'), await tab(page, /^Отсеянные/)), loaded: 'По названию · 1' },
  'Журнал правок': { url: '**/api/edits', json: [edit], open: async (page) => (await page.goto('/'), await tab(page, /^Настройки/)), loaded: 'Правка карты' },
  'Расход Claude': { url: '**/api/usage', json: usage, open: async (page) => (await page.goto('/'), await tab(page, /^Настройки/)), loaded: 'За сутки — $1.00' },
  'Кому написать': { url: '**/api/vacancies/*/people', json: people, open: openFirst, loaded: 'Никого не нашли.' },
  'Разборы интервью': { url: '**/api/vacancies/*/reviews', json: [brief], open: openFirst, loaded: 'созвон.txt', untrue: 'транскрипта нет' },
};

for (const [name, section] of Object.entries(SECTIONS)) {
  test(`UX-27: «${name}» — отказ виден вместе с причиной, «Повторить» загружает`, async ({ page }) => {
    await withList(page, [row(1, { status: 'applied' })], 'inbox', { interviews: [meeting(7, '2026-12-01T10:00:00Z')] });
    await page.route(section.url, (r) => r.fulfill({ status: 409, json: { error: WHY } }));
    await section.open(page);
    const notice = page.locator('.load-failed', { hasText: `«${name}»` });
    await expect(notice).toContainText(WHY, { timeout: 5000 });
    await expect(page.getByText(section.loaded)).toHaveCount(0);
    if (section.untrue) await expect(page.getByText(section.untrue)).toHaveCount(0);
    await page.unroute(section.url);
    await page.route(section.url, (r) => r.fulfill({ json: section.json }));
    await notice.getByRole('button', { name: 'Повторить' }).click();
    await expect(page.getByText(section.loaded).first()).toBeVisible();
    await expect(notice).toHaveCount(0);
  });
}

test('UX-27: поиск по откликам не ответил — прежние строки не выдаются за найденные', async ({ page }) => {
  const reply = (title: string) => [{ ...row(1, { status: 'applied', title }), updatedAt: '2026-12-01T10:00:00Z', contacts: [], daysWithoutReply: 1 }];
  await page.route('**/api/applications?*', (r) => (decodeURIComponent(r.request().url()).includes('Зета') ? r.abort() : r.fulfill({ json: reply('Аналитик рисков') })));
  await page.goto('/');
  await tab(page, /^Мои отклики/);
  await expect(page.locator('tr', { hasText: 'Аналитик рисков' })).toBeVisible();
  await page.getByPlaceholder(/Поиск по всем откликам/).fill('Зета');
  await expect(page.locator('.load-failed')).toContainText('приложение не отвечает. Ниже — прежние данные.');
});

test('CR-04, UX-27: проверка «уже писали» не ответила — об этом сказано у контакта', async ({ page }) => {
  await withList(page, [row(1)]);
  await page.route('**/apply-check', (r) => r.fulfill({ status: 409, json: { error: WHY } }));
  await openFirst(page);
  await page.locator('.card-actions').getByRole('button', { name: 'Откликаться' }).click();
  await page.getByPlaceholder('@ник, почта или ссылка').first().fill('@recruiter');
  await expect(page.locator('.panel.apply')).toContainText(`Не проверено, писали ли вы этому контакту и в эту компанию раньше: ${WHY}`);
});
