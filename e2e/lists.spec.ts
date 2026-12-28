// UX-27: раздел не загрузился — сказано, что и почему; пустое место не выдаётся за «ничего нет».
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { DuplicateRow, EditRow, ProximityEntry, StoriesView, TitleDroppedRow, UsageSummary } from '../src/shared/types.ts';
import { briefOf, caughtUp, meeting, peopleOf, row, tab, withList, withState } from './fixtures.ts';
import { held } from './page.ts';

const WHY = 'база занята';
const edit: EditRow = { id: 1, kind: 'map', summary: 'Правка карты', createdAt: '2026-12-01T10:00:00Z', undoneAt: null, vacancyId: null, vacancyTitle: null };
const dropped: TitleDroppedRow = { sourceId: 'linkedin', externalId: '1', title: 'Повар', company: null, url: null, decision: 'drop_role', role: null, grade: null, decidedAt: '2026-12-01T10:00:00Z' };
const usage: UsageSummary[] = [{ hours: 24, totalCostUsd: 1, groups: [] }];
const copy: DuplicateRow = { publicationId: 1, title: 'Копия вакансии', company: null, sourceId: 'linkedin', url: 'https://example.com', reason: 'почти буквальная копия текста', similarity: 1, original: { vacancyId: 1, title: 'Вакансия 1', company: null } };
const entry: ProximityEntry = { id: 1, subject: 'BPMN', kind: 'skill', level: 'have', evidence: null, aliases: null, source: 'seeker', section: null, updatedAt: '2026-12-01T10:00:00Z' };
const stories: StoriesView = { updatedAt: null, places: [{ heading: 'Lumen Pay', intro: [], stories: [{ code: 'PR-01', title: 'Сверка', short: null, fields: [], bullets: [] }] }], general: [] };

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
  'Кому написать': { url: '**/api/vacancies/*/people', json: peopleOf([]), open: openFirst, loaded: 'Никого не нашли.' },
  'Разборы интервью': { url: '**/api/vacancies/*/reviews', json: [briefOf(7)], open: openFirst, loaded: 'созвон.txt', untrue: 'транскрипта нет' },
  'Карта близости': { url: '**/api/profile/map', json: [entry], open: async (page) => (await page.goto('/'), await tab(page, /^Настройки/)), loaded: '1 запись · есть 1', untrue: 'Карта пуста' },
  'Список историй': { url: '**/api/profile/stories', json: stories, open: async (page) => (await page.goto('/'), await tab(page, /^Настройки/)), loaded: '1 история · 1 место', untrue: 'Историй нет' },
  'Календарь': { url: '**/api/interviews', json: { interviews: [], next: [], pending: [] }, open: async (page) => (await page.goto('/'), await tab(page, /^Календарь/)), loaded: 'Интервью нет. Вставьте сообщение HR' },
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

test('UX-27: таблицу не удалось перечитать — прежняя остаётся под сообщением', async ({ page }) => {
  let duplicates = 1;
  await withState(page, (state) => ({ counts: { ...state.counts, duplicates } }));
  await withList(page, [], 'rejected');
  for (const [name, json, shown] of [['Дубли', [copy], 'Копия вакансии'], ['Отсеянные по названию', [dropped], 'По названию · 1']] as const) {
    const { url, open } = SECTIONS[name];
    await page.route(url, (r) => r.fulfill({ json }));
    await open(page);
    await expect(page.getByText(shown)).toBeVisible();
    await page.unroute(url);
    await page.route(url, (r) => r.fulfill({ status: 409, json: { error: WHY } }));
    duplicates++;
    await expect(page.locator('.load-failed', { hasText: `«${name}»` })).toContainText('Ниже — прежние данные');
    await expect(page.getByText(shown)).toBeVisible();
  }
});

test('UX-27: пока карта и истории не пришли, «Карта пуста» и «Историй нет» не пишется', async ({ page }) => {
  const release = [await held(page, '**/api/profile/map', 'GET'), await held(page, '**/api/profile/stories', 'GET')];
  await page.goto('/');
  await tab(page, /^Настройки/);
  await expect(page.locator('.profile-tile').first()).toContainText('Карта близости');
  await expect(page.locator('.profile-tile .warn-text', { hasText: /Карта пуста|Историй нет/ })).toHaveCount(0);
  for (const go of release) go();
  await expect(page.locator('.profile-tile').first()).toContainText(/\d+ запис/);
});

test('UX-27: поиск по откликам не ответил — прежние строки не выдаются за найденные', async ({ page }) => {
  const reply = (title: string) => [{ ...row(1, { status: 'applied', title }), updatedAt: '2026-12-01T10:00:00Z', contacts: [], daysWithoutReply: 1 }];
  await page.route('**/api/applications?*', (r) => (decodeURIComponent(r.request().url()).includes('Зета') ? r.abort() : r.fulfill({ json: reply('Аналитик рисков') })));
  await page.goto('/');
  await tab(page, /^Мои отклики/);
  await expect(page.locator('tr', { hasText: 'Аналитик рисков' })).toBeVisible();
  await page.getByPlaceholder(/Поиск по всем откликам/).fill('Зета');
  await expect(page.locator('.load-failed')).toContainText('приложение не отвечает. Ниже — прежние данные.');
});

test('UX-27: поздний ответ на прежний поиск не заменяет найденное по новому', async ({ page }) => {
  const reply = (title: string) => [{ ...row(1, { status: 'applied', title }), updatedAt: '2026-12-01T10:00:00Z', contacts: [], daysWithoutReply: 1 }];
  const held: (() => Promise<void>)[] = [];
  await page.route('**/api/applications?*', (r) => {
    const url = decodeURIComponent(r.request().url());
    if (url.includes('Альфа')) return void held.push(() => r.fulfill({ json: reply('Нашлось по Альфа') }));
    return r.fulfill({ json: reply(url.includes('Бета') ? 'Нашлось по Бета' : 'Все отклики') });
  });
  await page.goto('/');
  await tab(page, /^Мои отклики/);
  const search = page.getByPlaceholder(/Поиск по всем откликам/);
  await search.fill('Альфа');
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await search.fill('Бета');
  await expect(page.locator('tr', { hasText: 'Нашлось по Бета' })).toBeVisible();
  const late = page.waitForResponse((r) => decodeURIComponent(r.url()).includes('Альфа'));
  for (const answer of held) await answer();
  await (await late).finished();
  await caughtUp(page);
  await expect(page.locator('tr.row .row-title')).toHaveText(['Нашлось по Бета']);
});

test('CR-04, UX-27: проверка «уже писали» не ответила — об этом сказано у контакта', async ({ page }) => {
  await withList(page, [row(1)]);
  await page.route('**/apply-check', (r) => r.fulfill({ status: 409, json: { error: WHY } }));
  await openFirst(page);
  await page.locator('.card-actions').getByRole('button', { name: 'Откликаться' }).click();
  await page.getByPlaceholder('@ник, почта или ссылка').first().fill('@recruiter');
  const form = page.locator('.panel.apply');
  await expect(form).toContainText(`Не проверено, писали ли вы этому контакту и в эту компанию раньше: ${WHY}`);
  await page.unroute('**/apply-check');
  await page.route('**/apply-check', (r) => r.fulfill({ json: [{ kind: 'contact', text: 'Этому контакту уже писали' }] }));
  await form.getByRole('button', { name: 'Повторить' }).click();
  await expect(form).toContainText('Этому контакту уже писали');
  await expect(form).not.toContainText('Не проверено');
});

test('CR-04, NFR-41: проверка «уже писали» не дошла — приложение вернулось, и она повторяется сама', async ({ page }) => {
  await withList(page, [row(1)]);
  await page.route('**/apply-check', (r) => r.abort('connectionreset'));
  await openFirst(page);
  await page.locator('.card-actions').getByRole('button', { name: 'Откликаться' }).click();
  const form = page.locator('.panel.apply');
  await expect(form).toContainText('Не проверено, писали ли вы');
  await page.unroute('**/apply-check');
  await page.route('**/apply-check', (r) => r.fulfill({ json: [] }));
  await expect(form).not.toContainText('Не проверено');
});

test('CR-04, UX-27: проверка «уже писали» не ответила — найденный контакт записывается, и сказано, что не проверено', async ({ page }) => {
  await withList(page, [row(1, { status: 'applied' })]);
  await page.route('**/people', (r) => r.fulfill({ json: peopleOf() }));
  await page.route('**/apply-check', (r) => r.fulfill({ status: 409, json: { error: WHY } }));
  await page.route('**/contacts', (r) => r.fulfill({ json: { event: 1 } }));
  await openFirst(page);
  await page.getByRole('button', { name: 'Написал — добавить: Telegram' }).click();
  await expect(page.locator('.toast')).toContainText('Добавлен контакт: @demo_found.');
  await expect(page.locator('.toast')).toContainText(`Не проверено, писали ли вы этому контакту и в эту компанию раньше: ${WHY}`);
});
