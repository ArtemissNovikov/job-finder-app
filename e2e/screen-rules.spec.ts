// Правила экрана: данные подставлены ответом сервера, смотрим на то, что видит человек.
import { expect, test } from '@playwright/test';
import type { Locator, Page, Route } from '@playwright/test';
import type { Filter } from '../src/shared/filters.ts';
import type { ResumeDoc, ResumeView } from '../src/shared/resume.ts';
import type { ReviewView } from '../src/shared/review.ts';
import type { AppState, ApplicationRow, Reason, TitleDroppedRow, VacancyFacts, VacancyRow, VacancyStatus } from '../src/shared/types.ts';
import { held } from './page.ts';
import { briefOf, caughtUp, meeting, peopleOf, row, tab, withList, withState } from './fixtures.ts';

const titles = (page: Page) => page.locator('tr.row .row-title');

test('после «Пропустить» открывается следующая непросмотренная, а не соседняя', async ({ page }) => {
  await withList(page, [row(1), row(2), row(3), row(4, { seen: false })]);
  await page.goto('/');
  await page.locator('tr', { hasText: 'Вакансия 2' }).click();
  await page.locator('.card-actions').getByRole('button', { name: 'Пропустить' }).click();
  await expect(page.locator('.card h2')).toContainText('Вакансия 4');
});

/** Часы стоят: второй щелчок приходит сразу после ответа, как бы медленно ни работал компьютер. */
async function stopClock(page: Page): Promise<void> {
  await page.clock.install();
  await page.goto('/');
  await page.clock.pauseAt(Date.now() + 60_000);
}

test('второй щелчок после быстрого ответа не добавляет найденный контакт ещё раз; соседняя кнопка срабатывает сразу', async ({ page }) => {
  await withList(page, [row(1, { status: 'applied' })]);
  await page.route('**/people', (r) => r.fulfill({ json: peopleOf() }));
  await page.route('**/apply-check', (r) => r.fulfill({ json: [] }));
  const added: string[] = [];
  await page.route('**/contacts', (r) => (added.push(String(r.request().postDataJSON().value)), r.fulfill({ json: { event: 1 } })));
  await stopClock(page);
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  const add = (name: string) => page.getByRole('button', { name: `Написал — добавить: ${name}` });
  await add('Telegram').click();
  await expect(page.locator('.toast')).toContainText('@demo_found');
  await add('Telegram').click();
  await add('почта').click();
  await expect(page.locator('.toast')).toContainText('demo@example.com');
  expect(added).toEqual(['@demo_found', 'demo@example.com']);
});

test('второй щелчок не решает следующее в списке — ни «Как прошло?», ни «Всё-таки проверить»', async ({ page }) => {
  const dropped = (title: string): TitleDroppedRow => ({ sourceId: 'linkedin', externalId: title, title, company: null, url: null, decision: 'drop_grade', role: null, grade: null, decidedAt: '2026-12-01T10:00:00Z' });
  let titles = ['Первая', 'Вторая'];
  const asked: string[] = [];
  await page.route('**/api/title-dropped', (r) => r.fulfill({ json: titles.map(dropped) }));
  await page.route('**/api/title-dropped/restore', (r) => {
    const title = String(r.request().postDataJSON().externalId);
    asked.push(title);
    titles = titles.filter((t) => t !== title);
    return r.fulfill({ json: { ok: true } });
  });
  let pending = [meeting(1, '2026-12-01T10:00:00Z'), meeting(2, '2026-12-02T10:00:00Z')];
  await page.route('**/api/interviews', (r) => r.fulfill({ json: { interviews: [], next: [], pending } }));
  await page.route('**/api/interviews/*/outcome', (r) => {
    const id = Number(r.request().url().split('/').at(-2));
    asked.push(`отказ ${id}`);
    pending = pending.filter((i) => i.id !== id);
    return r.fulfill({ json: { ok: true } });
  });
  await stopClock(page);
  await tab(page, /^Отсеянные/);
  await page.getByText(/^По названию/).click();
  const check = page.getByRole('button', { name: 'Всё-таки проверить' });
  await check.first().click();
  await expect(check).toHaveCount(1);
  await check.click();
  await caughtUp(page);
  expect(asked).toEqual(['Первая']);
  await tab(page, /^Календарь/);
  const declined = page.locator('.side-box.pending').getByRole('button', { name: 'Отказ' });
  await declined.first().click();
  await expect(declined).toHaveCount(1);
  await declined.click();
  await caughtUp(page);
  expect(asked).toEqual(['Первая', 'отказ 1']);
  await page.clock.runFor(700);
  await declined.click();
  await expect(declined).toHaveCount(0);
  expect(asked).toEqual(['Первая', 'отказ 1', 'отказ 2']);
});

/** Двойной щелчок мышью: второй приходит в ту же точку, что бы там ни оказалось. */
async function twice(page: Page, button: Locator, between: () => Promise<unknown>): Promise<void> {
  const box = await button.boundingBox();
  if (!box) throw new Error('кнопки нет на экране');
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x, y);
  await between();
  await page.mouse.click(x, y);
  await caughtUp(page);
}

test('«Я откликнулся» дважды — отклик записан один, на следующую вакансию второй щелчок не действует', async ({ page }) => {
  await page.addInitScript(() => ['message', 'resume'].forEach((id) => localStorage.setItem(`jf.fold.${id}`, 'closed')));
  await withList(page, [row(1, { working: ['message'] }), row(2, { working: ['message'] })]);
  const applied: string[] = [];
  await page.route('**/api/vacancies/*/apply', (r) => (applied.push(r.request().url().split('/').at(-2) ?? ''), r.fulfill({ json: { event: 1 } })));
  await page.route('**/apply-check', (r) => r.fulfill({ json: [] }));
  await page.route('**/people', (r) => r.fulfill({ json: null }));
  await page.route('**/resume', (r) => r.fulfill({ status: 409, json: { error: 'нет данных' } }));
  await stopClock(page);
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  const button = page.getByRole('button', { name: 'Я откликнулся' });
  await expect(button).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.panel.apply')).toContainText('нет данных');
  await page.clock.runFor(1000);
  await twice(page, button, async () => {
    await expect(page.locator('.card h2')).toContainText('Вакансия 2');
    await expect(button).toBeInViewport({ ratio: 1 });
  });
  expect(applied).toEqual(['1']);
  await expect(page.locator('.toast')).toContainText('Отклик отмечен');
  await expect(page.locator('.card h2')).toContainText('Вакансия 2');
  await page.clock.runFor(700);
  await button.click();
  await expect.poll(() => applied).toEqual(['1', '2']);
});

test('с клавиатуры соседняя кнопка срабатывает сразу после первой', async ({ page }) => {
  await withList(page, [row(1, { status: 'applied' })]);
  await page.route('**/people', (r) => r.fulfill({ json: peopleOf() }));
  await page.route('**/apply-check', (r) => r.fulfill({ json: [] }));
  const added: string[] = [];
  await page.route('**/contacts', (r) => (added.push(String(r.request().postDataJSON().value)), r.fulfill({ json: { event: 1 } })));
  await stopClock(page);
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  for (const [name, value] of [['Telegram', '@demo_found'], ['почта', 'demo@example.com']] as const) {
    await page.getByRole('button', { name: `Написал — добавить: ${name}` }).press('Enter');
    await expect(page.locator('.toast')).toContainText(value);
  }
  expect(added).toEqual(['@demo_found', 'demo@example.com']);
});

test('второй щелчок не запускает разбор ещё раз и не отменяет отменённое — отказа на экране нет', async ({ page }) => {
  const asked: string[] = [];
  const once = (name: string) => (r: Route) => (asked.push(name), r.fulfill(asked.filter((x) => x === name).length > 1 ? { status: 409, json: { error: `отказ: ${name}` } } : { json: {} }));
  const { analysis: _, turns: __, durationSec: ___, myShare: ____, ...brief } = ready;
  const interviews = [meeting(5, '2026-11-30T10:00:00Z'), meeting(6, '2026-12-01T10:00:00Z'), meeting(7, '2026-12-02T10:00:00Z')];
  await withList(page, [row(1, { status: 'screen' })], 'inbox', { interviews });
  const reviews = '**/api/vacancies/*/reviews';
  await page.route(reviews, (r) => r.fulfill({ json: [briefOf(5, { state: 'who', speakers: ready.speakers }), briefOf(6), brief] }));
  await page.route('**/api/interviews/5/review/me', once('это я'));
  await page.route('**/api/interviews/6/review/run', once('разобрать'));
  await page.route('**/api/interviews/7/review', (r) => r.fulfill({ json: ready }));
  await page.route('**/api/interviews/7/review/run', once('заново'));
  await page.route('**/api/edits', (r) => r.fulfill({ json: [{ id: 3, kind: 'settings', summary: 'Настройки', createdAt: '2026-12-01T10:00:00Z', undoneAt: null, vacancyTitle: null }] }));
  await page.route('**/api/edits/3/undo', once('отменить'));
  await stopClock(page);
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  for (const name of [/^Анна/, 'Разобрать']) await twice(page, page.locator('.card-interviews').getByRole('button', { name, exact: true }), () => page.waitForResponse(reviews));
  await page.getByRole('button', { name: 'Открыть разбор' }).click();
  await twice(page, page.getByRole('button', { name: 'Разобрать заново' }), () => page.waitForResponse('**/api/interviews/7/review'));
  await tab(page, /^Настройки/);
  const undo = page.locator('.settings').getByRole('button', { name: 'Отменить', exact: true });
  await undo.scrollIntoViewIfNeeded();
  await twice(page, undo, () => page.waitForResponse('**/api/edits'));
  expect(asked).toEqual(['это я', 'разобрать', 'заново', 'отменить']);
  await expect(page.getByText(/отказ:/)).toHaveCount(0);
});

const REFUSED = 'разбор уже идёт';
const ready: ReviewView = { interviewId: 7, state: 'ready', message: null, fileName: 'созвон.txt', diarized: true, speakers: [{ name: 'Анна', turns: 1 }, { name: 'Борис', turns: 1 }], me: 'Анна', hasAnalysis: true, questions: 0, weak: 0, analysis: { summary: 'Итог разговора', questions: [], mismatches: [], learned: [], nextSteps: [], proposals: [] }, turns: [], durationSec: null, myShare: null };

test('разбор интервью — отказ остаётся на экране, когда разбор перечитан, до следующего действия', async ({ page }) => {
  const { analysis: _, turns: __, durationSec: ___, myShare: ____, ...brief } = ready;
  await withList(page, [row(1, { status: 'screen' })], 'inbox', { interviews: [meeting(7, '2026-12-01T10:00:00Z')] });
  await page.route('**/api/vacancies/*/reviews', (r) => r.fulfill({ json: [brief] }));
  await page.route('**/api/interviews/7/review', (r) => r.fulfill({ json: ready }));
  const refuse = (r: Route) => r.fulfill({ status: 409, json: { error: REFUSED } });
  await page.route('**/api/interviews/7/review/*', refuse);
  await page.goto('/');
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  await page.getByRole('button', { name: 'Открыть разбор' }).click();
  await expect(page.getByText('Итог разговора')).toBeVisible();
  const error = page.locator('.review-head .warn-text');
  for (const act of [() => page.getByRole('button', { name: 'Разобрать заново' }).click(), () => page.locator('.review-head select').selectOption('Борис')]) {
    const reread = page.waitForResponse((r) => r.url().endsWith('/api/interviews/7/review'));
    await act();
    await reread;
    await caughtUp(page);
    await expect(error).toHaveText(REFUSED);
  }
  await page.unroute('**/api/interviews/7/review/*', refuse);
  await page.route('**/api/interviews/7/review/*', (r) => r.fulfill({ json: brief }));
  // Раньше 0,6 с — второй щелчок двойного, а не новое действие.
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'Разобрать заново' }).click();
  await expect(error).toHaveCount(0);
});

test('календарь — «Как прошло?» не записалось: ошибка переживает фоновую перезагрузку', async ({ page }) => {
  let inbox = 1;
  await withState(page, (state) => ({ counts: { ...state.counts, inbox } }));
  await page.route('**/api/interviews', (r) => r.fulfill({ json: { interviews: [], next: [], pending: [meeting(1, '2026-12-01T10:00:00Z')] } }));
  await page.route('**/api/interviews/*/outcome', (r) => r.fulfill({ status: 500, json: { error: 'диск занят' } }));
  await page.goto('/');
  await tab(page, /^Календарь/);
  await page.getByRole('button', { name: 'Отказ' }).click();
  const error = page.locator('.calendar .warn-text');
  await expect(error).toHaveText('диск занят');
  const reread = page.waitForResponse((r) => r.url().endsWith('/api/interviews'));
  inbox++;
  await reread;
  await caughtUp(page);
  await expect(error).toHaveText('диск занят');
});

test('вставленный транскрипт стирается только после загрузки', async ({ page }) => {
  await withList(page, [row(1, { status: 'screen' })], 'inbox', { interviews: [meeting(7, '2026-12-01T10:00:00Z')] });
  let state: 'none' | 'loaded' = 'none';
  await page.route('**/api/vacancies/*/reviews', (r) => r.fulfill({ json: [briefOf(7, { state })] }));
  let answer = () => {};
  let refused = true;
  await page.route('**/api/interviews/7/transcript', async (r) => {
    await new Promise<void>((go) => (answer = go));
    if (refused) return r.fulfill({ status: 413, json: { error: 'файл или текст слишком большой' } });
    state = 'loaded';
    return r.fulfill({ json: briefOf(7) });
  });
  await page.goto('/');
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  await page.getByRole('button', { name: 'или вставить текст' }).click();
  const field = page.locator('.transcript-paste textarea');
  const load = async () => {
    const sent = page.waitForRequest('**/api/interviews/7/transcript');
    await page.getByRole('button', { name: 'Загрузить', exact: true }).click();
    await sent;
    await expect(field).toHaveValue('Анна: добрый день');
    answer();
  };
  await field.fill('Анна: добрый день');
  await load();
  await expect(page.locator('.interview-box')).toContainText('слишком большой');
  await expect(field).toHaveValue('Анна: добрый день');
  refused = false;
  await load();
  await expect(field).toHaveCount(0);
});

test('новое интервью записано, а транскрипт — нет: он загружается ещё раз без вставки; разборы не ответили — «транскрипта нет» не пишется', async ({ page }) => {
  const interviews = [meeting(7, '2026-12-01T10:00:00Z')];
  await withList(page, [row(1, { status: 'screen' })], 'inbox', { interviews });
  await page.route('**/api/vacancies/*/reviews', (r) => (interviews.length > 1 ? r.fulfill({ status: 409, json: { error: 'база занята' } }) : r.fulfill({ json: [briefOf(7)] })));
  await page.route('**/api/vacancies/1/interviews/past', (r) => (interviews.push(meeting(8, '2026-12-05T10:00:00Z', { stage: 'tech' })), r.fulfill({ json: { interviewId: 8 } })));
  const sent: string[] = [];
  await page.route('**/api/interviews/8/transcript', (r) => {
    sent.push(String(r.request().postDataJSON().text));
    return sent.length > 1 ? r.fulfill({ json: briefOf(8) }) : r.fulfill({ status: 500, json: { error: 'диск занят' } });
  });
  await page.goto('/');
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  await expect(page.getByText('созвон.txt')).toBeVisible();
  await page.getByRole('button', { name: /интервью, которого здесь нет/ }).click();
  const form = page.locator('.interview-box.unrecorded');
  await form.locator('input[type=date]').fill('2026-12-05');
  await form.getByRole('button', { name: 'или вставить текст' }).click();
  await form.locator('textarea').fill('Анна: добрый день');
  await form.getByRole('button', { name: 'Загрузить', exact: true }).click();
  await form.getByRole('button', { name: 'Записать и разобрать' }).click();
  const section = page.locator('.card-interviews');
  await expect(section).toContainText('Интервью записано, но транскрипт не загружен: диск занят');
  await expect(section.locator('.interview-box')).toHaveCount(2);
  await expect(section.locator('.load-failed')).toBeVisible();
  await expect(section.getByText('транскрипта нет')).toHaveCount(0);
  await expect(section.getByText('созвон.txt')).toBeVisible();
  await section.getByRole('button', { name: 'Загрузить ещё раз' }).click();
  await expect(section).not.toContainText('транскрипт не загружен');
  expect(sent).toEqual(['Анна: добрый день', 'Анна: добрый день']);
});

/** Карточка с прошедшим интервью 7; новое записывается, а его транскрипт сервер не берёт, пока не сказано `work()`. */
async function unsentCard(page: Page) {
  const interviews = [meeting(7, '2026-12-01T10:00:00Z')];
  const states = new Map<number, 'none' | 'loaded'>([[7, 'loaded']]);
  await withList(page, [row(1, { status: 'screen' }), row(2)], 'inbox', { interviews });
  await page.route('**/api/vacancies/*/reviews', (r) => r.fulfill({ json: interviews.map((i) => briefOf(i.id, { state: states.get(i.id) ?? 'none' })) }));
  await page.route('**/api/vacancies/*/interviews/past', (r) => {
    const id = interviews.length + 7;
    interviews.push(meeting(id, `2026-12-0${id - 3}T10:00:00Z`));
    return r.fulfill({ json: { interviewId: id } });
  });
  const sent: string[] = [];
  let works = false;
  await page.route('**/api/interviews/*/transcript', (r) => {
    const id = Number(r.request().url().split('/').at(-2));
    sent.push(`${id}: ${r.request().postDataJSON().text}`);
    if (!works) return r.fulfill({ status: 500, json: { error: 'диск занят' } });
    states.set(id, 'loaded');
    return r.fulfill({ json: briefOf(id) });
  });
  await page.route('**/api/interviews/7/review', (r) => r.fulfill({ json: { ...ready, state: 'loaded', analysis: null, hasAnalysis: false } }));
  const open = () => page.locator('tr', { hasText: 'Вакансия 1' }).click();
  await page.goto('/');
  await open();
  const add = async (text: string) => {
    await page.getByRole('button', { name: /интервью, которого здесь нет/ }).click();
    const form = page.locator('.interview-box.unrecorded');
    await form.locator('input[type=date]').fill('2026-12-05');
    await form.getByRole('button', { name: 'или вставить текст' }).click();
    await form.locator('textarea').fill(text);
    await form.getByRole('button', { name: 'Загрузить', exact: true }).click();
    await form.getByRole('button', { name: 'Записать и разобрать' }).click();
    await expect(form).toHaveCount(0);
  };
  const section = page.locator('.card-interviews');
  return { sent, add, open, section, again: section.getByRole('button', { name: 'Загрузить ещё раз' }), work: (now = true) => (works = now) };
}

test('незагруженный транскрипт — у своего интервью: второе интервью, чужой разбор, другая вакансия и обновление страницы его не стирают', async ({ page }) => {
  const { sent, add, open, section, again, work } = await unsentCard(page);
  await add('ПЕРВЫЙ');
  await expect(section).toContainText('транскрипт не загружен: диск занят');
  await add('ВТОРОЙ');
  await expect(again).toHaveCount(2);
  work();
  await add('ТРЕТИЙ');
  await expect(section.locator('.interview-box')).toHaveCount(4);
  await expect(again).toHaveCount(2);

  await section.getByRole('button', { name: 'Открыть разговор' }).first().click();
  await page.getByRole('button', { name: '← к отклику' }).click();
  await expect(again).toHaveCount(2);
  await page.locator('tr', { hasText: 'Вакансия 2' }).click();
  await expect(page.locator('.card h2')).toContainText('Вакансия 2');
  await open();
  await expect(again).toHaveCount(2);
  await page.reload();
  await open();
  await expect(again).toHaveCount(2);

  sent.length = 0;
  for (const left of [1, 0]) {
    await again.first().click();
    await expect(again).toHaveCount(left);
    await page.waitForTimeout(700);
  }
  expect(sent).toEqual(['8: ПЕРВЫЙ', '9: ВТОРОЙ']);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('transcript')))).toEqual([]);
});

test('у интервью загрузили другой транскрипт — прежний незагруженный не предлагается и новый не затирает', async ({ page }) => {
  const { sent, add, section, again, work } = await unsentCard(page);
  await add('СТАРЫЙ');
  await expect(again).toBeVisible();
  await section.getByRole('button', { name: 'или вставить текст' }).click();
  const paste = section.locator('.transcript-paste');
  await paste.locator('textarea').fill('НОВЫЙ');
  work();
  await page.route('**/api/vacancies/*/reviews', (r) => r.fulfill({ status: 409, json: { error: 'база занята' } }));
  await paste.getByRole('button', { name: 'Загрузить', exact: true }).click();
  await expect(section.locator('.load-failed')).toBeVisible();
  await expect(again).toHaveCount(0);
  expect(sent).toEqual(['8: СТАРЫЙ', '8: НОВЫЙ']);
});

test('транскрипт у интервью уже есть — незагруженный убирается, в браузере его тоже нет', async ({ page }) => {
  const { add, again, open } = await unsentCard(page);
  await add('СТАРЫЙ');
  await expect(again).toBeVisible();
  await page.route('**/api/vacancies/*/reviews', (r) => r.fulfill({ json: [briefOf(7), briefOf(8)] }));
  await page.reload();
  await open();
  await expect(page.locator('.interview-box[data-review=loaded]')).toHaveCount(2);
  await expect(again).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('transcript')))).toEqual([]);
});

test('отказ обоих видов — в «По условию»; «Отметить все просмотренными» есть только у этой группы', async ({ page }) => {
  const no = (assessment: Reason['assessment']): Reason => ({ level: 'refusal', requirement: String(assessment), quote: '', assessment });
  const refused = (id: number, reasons: Reason[]): VacancyRow => row(id, { status: 'rejected', verdict: 'no', seen: false, reasons });
  await withList(page, [refused(1, [no('far'), no('condition')]), refused(2, [no('far')])], 'rejected');
  await page.goto('/');
  await tab(page, /^Отсеянные/);
  await expect(page.getByText(/^По условию/)).toContainText('1');
  await expect(page.getByRole('button', { name: /Отметить все просмотренными/ })).toHaveText(['Отметить все просмотренными (1)']);
});

test('«пора написать ещё раз» — от семи дней; статус сортируется по воронке', async ({ page }) => {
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

test('окна — рабочие часы минус интервью, только будущее; текст — в поясе получателя; кнопки календаря, пока события нет', async ({ page }) => {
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

test('интервью не загрузились — свободные окна не предлагаются: занятое время выглядело бы свободным', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2027-01-04T11:00:00Z'));
  await withState(page, () => ({ settings: { timeZone: 'UTC', workHours: { days: [1], from: 10, to: 18 } } }));
  const list = [meeting(1, '2027-01-04T12:00:00.000Z')];
  let works = false;
  await page.route('**/api/interviews*', (r) => r.fulfill(works ? { json: { interviews: list, next: list, pending: [] } } : { status: 409, json: { error: 'диск занят' } }));
  await page.goto('/');
  await tab(page, /^Календарь/);
  const notice = page.locator('.load-failed', { hasText: '«Календарь»' });
  await expect(notice).toBeVisible();
  await expect(page.locator('.free')).toHaveCount(0);
  works = true;
  await notice.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.locator('.free')).toHaveText(['11:00–12:00', '13:00–18:00']);
});

/** Понедельник, 11:00; интервью и сбой меняются на ходу, `reread` — календарь перечитывается. */
async function liveCalendar(page: Page) {
  await page.clock.setFixedTime(new Date('2027-01-04T11:00:00Z'));
  const now = { interviews: [meeting(1, '2027-01-04T12:00:00.000Z')], fails: false, inbox: 1 };
  await withState(page, (state) => ({ counts: { ...state.counts, inbox: now.inbox }, settings: { timeZone: 'UTC', workHours: { days: [1], from: 10, to: 18 } } }));
  await page.route('**/api/interviews*', (r) => r.fulfill(now.fails ? { status: 409, json: { error: 'диск занят' } } : { json: { interviews: now.interviews, next: now.interviews, pending: [] } }));
  const reread = async (change: Partial<typeof now>) => {
    Object.assign(now, change);
    now.inbox++;
    await page.waitForResponse('**/api/interviews');
  };
  return { reread, free: page.locator('.free'), text: page.locator('.slots-text'), failed: page.locator('.load-failed') };
}

test('ответа ещё нет или календарь не перечитался — окон нет; прежние интервью под сообщением остаются', async ({ page }) => {
  const { reread, free, failed } = await liveCalendar(page);
  const answer = await held(page, '**/api/interviews', 'GET');
  await page.goto('/');
  await tab(page, /^Календарь/);
  await expect(page.locator('.week')).toBeVisible();
  await caughtUp(page);
  await expect(free).toHaveCount(0);
  await expect(failed).toHaveCount(0);
  answer();
  await expect(free).toHaveText(['11:00–12:00', '13:00–18:00']);
  await reread({ fails: true });
  await expect(failed).toContainText('Ниже — прежние данные');
  await expect(page.locator('.event')).toHaveCount(1);
  await expect(free).toHaveCount(0);
});

test('текст для HR — отмеченные окна минус нынешние интервью; календарь не загрузился — текста нет, вернулся — отметки на месте', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => undefined } }));
  const { reread, free, text, failed } = await liveCalendar(page);
  await page.goto('/');
  await tab(page, /^Календарь/);
  await page.locator('.slots select').first().selectOption('Europe/London');
  await free.nth(1).click();
  const lines = async (...slots: string[]) => {
    await expect(page.locator('.free.picked')).toHaveText(slots);
    await expect.poll(async () => (await text.count()) ? (await text.innerText()).match(/\d\d:\d\d–\d\d:\d\d/g) : []).toEqual(slots);
  };
  await lines('13:00–18:00');
  await page.getByRole('button', { name: 'Скопировать' }).click();
  await expect(page.getByRole('button', { name: 'Скопировано' })).toBeVisible();

  const first = meeting(1, '2027-01-04T12:00:00.000Z');
  await reread({ interviews: [first, meeting(2, '2027-01-04T14:00:00.000Z')] });
  await lines('13:00–14:00', '15:00–18:00');
  await expect(page.getByRole('button', { name: 'Скопировать' }), 'скопирован был прежний текст').toBeVisible();

  await reread({ fails: true });
  await expect(failed).toBeVisible();
  await expect(text).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Скопир/ })).toHaveCount(0);
  await reread({ fails: false });
  await lines('13:00–14:00', '15:00–18:00');

  await free.nth(1).click();
  await lines('15:00–18:00');
  await reread({ interviews: [first, meeting(2, '2027-01-04T13:00:00.000Z'), meeting(3, '2027-01-04T15:00:00.000Z', { durationMin: 180 })] });
  await expect(free).toHaveText(['11:00–12:00', '14:00–15:00']);
  await expect(text).toHaveCount(0);
});

const NO_FACTS: VacancyFacts = { language: null, roleType: null, grade: null, teamLeadRequired: null, workFormat: null, country: null, remoteRestriction: null, relocation: null, salary: null, publisher: null, agencyClient: null, contact: null };

test('в вакансии указан Telegram — сразу открыт Telegram, иначе письмо', async ({ page }) => {
  for (const [contact, format] of [['@acme_hr', 'Telegram'], ['linkedin.com/in/acme-hr', 'Письмо']] as const) {
    await withList(page, [row(1)], 'inbox', { details: { summary: null, mapProposals: [], model: null, effort: null, durationMs: null, facts: { ...NO_FACTS, contact } } });
    await page.goto('/');
    await page.locator('tr', { hasText: 'Вакансия 1' }).click();
    await page.locator('.card-actions').getByRole('button', { name: 'Откликаться' }).click();
    await expect(page.locator('.panel.apply .segmented button.active', { hasText: new RegExp(format) }), contact).toBeVisible();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('сворачиваются только выключенные поиски без роли; включённый без роли на виду', async ({ page }) => {
  const filter = (id: string, enabled: boolean): Filter => ({ id, source: 'linkedin', roleIds: [], keywords: `поиск-${id}`, place: { kind: 'anywhere' }, remote: true, approved: true, enabled, reset: null, countryFlagged: false, level: null, geoId: null, feed: null });
  await withState(page, () => ({ settings: { enabledSources: ['linkedin'], linkedinLoggedIn: true, filters: [filter('on', true), filter('off', false)] } }));
  await page.route('**/api/sources', (r) => r.fulfill({ json: [{ id: 'linkedin', name: 'LinkedIn', enabled: true }] }));
  await page.goto('/');
  await tab(page, /^Настройки/);
  await expect(page.getByText('поиск-on')).toBeVisible();
  await expect(page.getByText('не по вашим ролям (1)')).toBeVisible();
  await expect(page.getByText('поиск-off')).toBeHidden();
});

test('добавить название к роли предлагается только после «не моя роль»', async ({ page }) => {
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

test('«Выключить» — с вопросом, в нём число анализируемых вакансий и что прервётся; «Нет» ничего не выключает', async ({ page }) => {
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
    header: look.header, lang: look.lang, style: look.style, status: 'ready', missing: [], summaryMaxChars: 600, summaryFacts: { years: null, numbers: [] }, error: null, history: { index: 2, total: 2, canUndo: true, canRedo: false },
    draft: { id: 1, doc: docOf(1, 1), edited: false, stale: false, createdAt: '2026-12-01T10:00:00.000Z' }, ...change,
  };
}

for (const [layout, pages, least] of [['page', 1, 8], ['flow', 2, 24]] as const) {
  test(`печатная страница, «${layout}» — пункты убираются, пока опыт не поместится на ${pages} стр., и не дальше`, async ({ page }) => {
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

test('сборка стартует сама, только когда резюме ещё нет', async ({ page }) => {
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

test('резюме: неудачная пересборка, чужие цифры в сводке, пункт, которого нет, и «не помещается» — видны рядом с резюме', async ({ page }) => {
  await withList(page, [row(1)]);
  const doc: ResumeDoc = { ...docOf(5, 12), summary: 'Аналитик, 20+ лет в платежах, сократил сроки на 40%', coverage: [{ requirement: 'Kafka', covered: null }] };
  const view = await resumeOf(page, { error: 'лимит Claude', summaryFacts: { years: 6, numbers: [3] }, draft: { id: 1, doc, edited: false, stale: false, createdAt: '2026-12-01T10:00:00.000Z' } });
  await page.route('**/api/vacancies/*/resume', (r) => r.fulfill({ json: view }));
  await page.goto('/');
  await page.locator('tr', { hasText: 'Вакансия 1' }).click();
  await page.locator('.card-actions').getByRole('button', { name: 'Откликаться' }).click();
  const side = page.locator('.resume-side');
  for (const text of ['Пересобрать не удалось: лимит Claude. Здесь прежнее резюме.', 'полных лет: 6', '20+ лет', 'чисел нет в ваших историях: 40', 'Нет пункта под: Kafka', 'Не помещается на страницу']) await expect(side).toContainText(text);
});

test('к другой версии резюме с несохранённой правкой — только с вопросом', async ({ page }) => {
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
