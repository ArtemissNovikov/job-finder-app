// Правила экрана: данные подставлены ответом сервера, смотрим на то, что видит человек.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Filter } from '../src/shared/filters.ts';
import type { ResumeDoc, ResumeView } from '../src/shared/resume.ts';
import type { AppState, ApplicationRow, Reason, TitleDroppedRow, VacancyFacts, VacancyRow, VacancyStatus } from '../src/shared/types.ts';
import { meeting, row, tab, withList, withState } from './fixtures.ts';

const titles = (page: Page) => page.locator('tr.row .row-title');

test('UX-20: после «Пропустить» открывается следующая непросмотренная, а не соседняя', async ({ page }) => {
  await withList(page, [row(1), row(2), row(3), row(4, { seen: false })]);
  await page.goto('/');
  await page.locator('tr', { hasText: 'Вакансия 2' }).click();
  await page.locator('.card-actions').getByRole('button', { name: 'Пропустить' }).click();
  await expect(page.locator('.card h2')).toContainText('Вакансия 4');
});

test('BR-06: отказ обоих видов — в «По условию»; «Отметить все просмотренными» есть только у этой группы', async ({ page }) => {
  const no = (assessment: Reason['assessment']): Reason => ({ level: 'refusal', requirement: String(assessment), quote: '', assessment });
  const refused = (id: number, reasons: Reason[]): VacancyRow => row(id, { status: 'rejected', verdict: 'no', seen: false, reasons });
  await withList(page, [refused(1, [no('far'), no('condition')]), refused(2, [no('far')])], 'rejected');
  await page.goto('/');
  await tab(page, /^Отсеянные/);
  await expect(page.getByText(/^По условию/)).toContainText('1');
  await expect(page.getByRole('button', { name: /Отметить все просмотренными/ })).toHaveText(['Отметить все просмотренными (1)']);
});

test('CR-06, UX-20: «пора написать ещё раз» — от семи дней; статус сортируется по воронке', async ({ page }) => {
  const application = (id: number, status: VacancyStatus, daysWithoutReply: number | null): ApplicationRow => ({ ...row(id, { status, title: `${status} ${daysWithoutReply}` }), updatedAt: '2027-01-01T00:00:00Z', contacts: [], daysWithoutReply });
  const rows = [application(1, 'declined', null), application(2, 'applied', 6), application(3, 'offer', null), application(4, 'applied', 7), application(5, 'tech', null)];
  await page.route('**/api/applications?*', (r) => r.fulfill({ json: rows }));
  await page.goto('/');
  await tab(page, /^Мои отклики/);
  await expect(page.locator('tr', { hasText: 'applied 7' })).toContainText('пора написать ещё раз');
  await expect(page.locator('tr', { hasText: 'applied 6' })).toContainText('6');
  await expect(page.locator('tr', { hasText: 'applied 6' })).not.toContainText('пора написать');
  await page.locator('th.sortable', { hasText: 'Статус' }).click();
  await expect(titles(page)).toHaveText(['offer null', 'tech null', 'applied 6', 'applied 7', 'declined null']);
});

test('IV-04, IV-08, IV-09: окна — рабочие часы минус интервью, только будущее; текст — в поясе получателя; кнопки календаря, пока события нет', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2027-01-04T11:00:00Z'));
  const at = (hour: number) => `2027-01-04T${hour}:00:00.000Z`;
  const list = [meeting(1, at(12), { inCalendar: true }), meeting(2, at(12), { durationMin: 30, inCalendar: true }), meeting(3, at(15), { durationMin: 90 })];
  await page.route('**/api/interviews*', (r) => r.fulfill({ json: { interviews: list, next: list, pending: [] } }));
  await withState(page, () => ({ settings: { timeZone: 'UTC', workHours: { days: [1], from: 10, to: 18 } } }));
  await page.goto('/');
  await tab(page, /^Календарь/);
  await expect(page.locator('.free')).toHaveText(['11:00–12:00', '13:00–15:00', '16:30–18:00']);
  await page.locator('.free').nth(1).click();
  await expect(page.locator('.slots-text')).toContainText('14:00–16:00');
  await expect(page.getByText('В Google')).toHaveCount(1);
});

const NO_FACTS: VacancyFacts = { language: null, roleType: null, grade: null, teamLeadRequired: null, workFormat: null, country: null, remoteRestriction: null, relocation: null, salary: null, publisher: null, agencyClient: null, contact: null };

test('08 TP-3: в вакансии указан Telegram — сразу открыт Telegram, иначе письмо', async ({ page }) => {
  for (const [contact, format] of [['@acme_hr', 'Telegram'], ['linkedin.com/in/acme-hr', 'Письмо']] as const) {
    await withList(page, [row(1)], 'inbox', { details: { summary: null, mapProposals: [], model: null, effort: null, durationMs: null, facts: { ...NO_FACTS, contact } } });
    await page.goto('/');
    await page.locator('tr', { hasText: 'Вакансия 1' }).click();
    await page.locator('.card-actions').getByRole('button', { name: 'Откликаться' }).click();
    await expect(page.locator('.panel.apply .segmented button.active', { hasText: new RegExp(format) }), contact).toBeVisible();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('05 DS-10: сворачиваются только выключенные поиски без роли; включённый без роли на виду', async ({ page }) => {
  const filter = (id: string, enabled: boolean): Filter => ({ id, source: 'linkedin', roleIds: [], keywords: `поиск-${id}`, place: { kind: 'anywhere' }, remote: true, approved: true, enabled, reset: null, countryFlagged: false, level: null, geoId: null, feed: null });
  await withState(page, () => ({ settings: { enabledSources: ['linkedin'], linkedinLoggedIn: true, filters: [filter('on', true), filter('off', false)] } }));
  await page.route('**/api/sources', (r) => r.fulfill({ json: [{ id: 'linkedin', name: 'LinkedIn', enabled: true }] }));
  await page.goto('/');
  await tab(page, /^Настройки/);
  await expect(page.getByText('поиск-on')).toBeVisible();
  await expect(page.getByText('не по вашим ролям (1)')).toBeVisible();
  await expect(page.getByText('поиск-off')).toBeHidden();
});

test('UX-25: добавить название к роли предлагается только после «не моя роль»', async ({ page }) => {
  const dropped = (decision: TitleDroppedRow['decision']): TitleDroppedRow => ({ sourceId: 'linkedin', externalId: decision, title: decision, company: null, url: null, decision, role: null, grade: null, decidedAt: '2026-12-01T10:00:00Z' });
  await page.route('**/api/title-dropped', (r) => r.fulfill({ json: [dropped('drop_role'), dropped('drop_grade')] }));
  await page.route('**/api/title-dropped/restore', (r) => r.fulfill({ json: { ok: true } }));
  await page.goto('/');
  await tab(page, /^Отсеянные/);
  await page.getByText(/^По названию/).click();
  const check = (title: string) => page.locator('tr', { hasText: title }).getByRole('button', { name: 'Всё-таки проверить' }).click();
  await check('drop_role');
  await expect(page.locator('.title-suggest')).toContainText('«drop_role» — это тоже ваша роль?');
  await check('drop_grade');
  await expect(page.locator('.title-suggest')).toHaveCount(0);
});

test('08: «Выключить» — с вопросом, в нём число анализируемых вакансий и что прервётся; «Нет» ничего не выключает', async ({ page }) => {
  let now: AppState['tasks']['now'] = [];
  await withState(page, (state) => ({ queue: { ...state.queue, running: 3 }, tasks: { ...state.tasks, now } }));
  const asked: string[] = [];
  let stopped = 0;
  await page.route('**/api/shutdown', (r) => (stopped++, r.fulfill({ json: { ok: true } })));
  page.once('dialog', (question) => (asked.push(question.message()), void question.dismiss()));
  await page.goto('/');
  await page.getByRole('button', { name: 'Выключить' }).click();
  await expect.poll(() => asked[0]).toContain('Сейчас анализируется вакансий: 3');
  expect(asked[0]).not.toContain('Прервётся');
  expect(stopped).toBe(0);
  now = ['message', 'resume', 'contacts', 'review', 'agent'];
  page.once('dialog', (question) => (asked.push(question.message()), void question.dismiss()));
  await page.getByRole('button', { name: 'Выключить' }).click();
  await expect.poll(() => asked[1]).toContain('Прервётся: письмо, резюме, поиск контактов, разбор интервью, ответ агента');
  page.once('dialog', (question) => void question.accept());
  await page.getByRole('button', { name: 'Выключить' }).click();
  await expect.poll(() => stopped).toBe(1);
});

const LONG = 'Подробный пункт резюме о платежах, сверках и отчётности для регулятора, который занимает на листе не меньше двух строк. ';
const docOf = (places: number, bullets: number): ResumeDoc => ({
  summary: 'Аналитик платежей', skills: [], languages: 'English', education: '', coverage: [],
  places: Array.from({ length: places }, (_, p) => ({ title: `Должность ${p}`, company: `Компания ${p}`, domain: 'платежи', dates: '2020 — 2024', bullets: Array.from({ length: bullets }, (_, b) => `${p}.${b} ${LONG}`) })),
});
async function resumeOf(page: Page, change: Partial<ResumeView>): Promise<ResumeView> {
  const look: Pick<ResumeView, 'header' | 'lang' | 'style'> = await (await page.request.get('/api/resume-preview')).json();
  return {
    header: look.header, lang: look.lang, style: look.style, status: 'ready', missing: [], summaryMaxChars: 600, error: null, history: { index: 2, total: 2, canUndo: true, canRedo: false },
    draft: { id: 1, doc: docOf(1, 1), edited: false, stale: false, createdAt: '2026-12-01T10:00:00.000Z' }, ...change,
  };
}

for (const [layout, pages, least] of [['page', 1, 8], ['flow', 2, 24]] as const) {
  test(`08 RV-05: печатная страница, «${layout}» — пункты убираются, пока опыт не поместится на ${pages} стр., и не дальше`, async ({ page }) => {
    const view = await resumeOf(page, { draft: { id: 1, doc: docOf(5, 12), edited: false, stale: false, createdAt: '2026-12-01T10:00:00.000Z' } });
    await page.route('**/api/vacancies/*/resume', (r) => r.fulfill({ json: { ...view, style: { ...view.style, layout } } }));
    await page.goto('/?print=resume&vacancy=1&fit=1');
    await expect(page.locator('body[data-resume-ready]')).toBeAttached();
    const left = await page.evaluate(() => {
      const sheets = [...document.querySelectorAll('.resume-page:not(.resume-measure)')];
      return { count: sheets.flatMap((sheet) => [...sheet.querySelectorAll('.r-place li')]).length, last: sheets.findLastIndex((sheet) => sheet.querySelector('.r-place')) + 1 };
    });
    expect(left.count, 'часть пунктов убрана').toBeLessThan(60);
    expect(left.last, 'лист, на котором кончается опыт').toBe(pages);
    expect(left.count, 'лишнего не убрано').toBeGreaterThan(least);
  });
}

test('RV-01, RV-12: сборка стартует сама, только когда резюме ещё нет', async ({ page }) => {
  await withList(page, [row(1)]);
  let built = 0;
  for (const [status, times] of [['ready', 0], ['error', 0], ['missing', 0], ['building', 0], ['none', 1]] as const) {
    built = 0;
    const view = await resumeOf(page, { status, ...(status === 'ready' ? {} : { draft: null }) });
    await page.route('**/api/vacancies/*/resume', (r) => {
      if (r.request().method() === 'POST') built++;
      return r.fulfill({ json: view });
    });
    await page.goto('/');
    await page.locator('tr', { hasText: 'Вакансия 1' }).click();
    const seen = page.waitForResponse(/\/resume$/);
    await page.locator('.card-actions').getByRole('button', { name: 'Откликаться' }).click();
    await seen;
    await expect.poll(() => built, status).toBe(times);
    await page.waitForTimeout(300);
    expect(built, status).toBe(times);
    await page.unroute('**/api/vacancies/*/resume');
  }
});

test('RV-09: к другой версии резюме с несохранённой правкой — только с вопросом', async ({ page }) => {
  await withList(page, [row(1)]);
  const view = await resumeOf(page, {});
  let steps = 0;
  await page.route('**/api/vacancies/*/resume', (r) => r.fulfill({ json: view }));
  await page.route('**/api/vacancies/*/resume/undo', (r) => (steps++, r.fulfill({ json: view })));
  await page.goto('/');
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  await page.locator('.card-actions').getByRole('button', { name: 'Откликаться' }).click();
  const edit = page.locator('aside.card').getByRole('button', { name: 'Править', exact: true });
  await expect(page.locator('.panel.apply')).toBeVisible();
  if (!(await edit.isVisible())) await page.locator('aside.card').getByText('Резюме', { exact: true }).first().click();
  await edit.click();
  const dialog = page.getByRole('dialog', { name: 'Правка резюме' });
  await dialog.getByText('Аналитик платежей').fill('Моя сводка');
  const asked: string[] = [];
  page.once('dialog', (question) => (asked.push(question.message()), void question.dismiss()));
  await dialog.getByRole('button', { name: 'Отменить изменения' }).click();
  expect(asked.join()).toContain('Несохранённые правки пропадут');
  await expect(dialog).toContainText('Моя сводка');
  expect(steps).toBe(0);
  page.once('dialog', (question) => void question.accept());
  await dialog.getByRole('button', { name: 'Отменить изменения' }).click();
  await expect.poll(() => steps).toBe(1);
});
