// Первичная настройка по шагам (22, разделы 4–5; 25 UC-01…UC-19): пустой профиль проходит шесть шагов до «Входящих».
// Сервер — e2e/server-empty.ts: подставной агент и источники макета. Один тест: шаги идут подряд на одном профиле.
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { sanitizeFilters } from '../src/shared/filters.ts';
import { STEP_BUTTON, STEP_TITLE } from '../src/shared/setup.ts';
import type { FilterRow, OnboardingView } from '../src/shared/setup.ts';
import type { Conversation } from '../src/shared/types.ts';
import { pdfOf } from '../test/pdf.ts';
import { E2E_EMPTY_PORT } from './data.ts';
import { caughtUp } from './fixtures.ts';

test.use({ baseURL: `http://127.0.0.1:${E2E_EMPTY_PORT}` });

const RESUME = `Alex Demin
alex.demo@example.com · +374 55 000 000 · linkedin.com/in/demo-alex

Business analyst with 6 years in payments.
Lumen Pay — Business Analyst, 2019–2024
- Designed payment reconciliation with three partner banks.
- Wrote API specifications for integrations.`;

test('NFR-41: настройка — приложение пропало и вернулось: ошибка уходит сама', async ({ page }) => {
  await page.goto('/');
  const error = page.locator('.onb-error');
  await expect(page.locator('.onb-steps')).toBeVisible();
  await page.route('**/api/onboarding', (route) => route.abort('connectionreset'));
  await expect(error).toContainText('приложение не отвечает');
  await page.unroute('**/api/onboarding');
  await expect(error).toHaveCount(0);
});

/** Шаг настройки с подставленным содержимым; часы стоят — второй щелчок приходит сразу после ответа. */
async function atStep(page: Page, step: OnboardingView['openStep'], content: (view: OnboardingView) => Partial<OnboardingView>, ready = '.onb-object') {
  await page.route('**/api/onboarding', async (route) => {
    const response = await route.fetch();
    const view: OnboardingView = await response.json();
    const steps = view.steps.map((s) => ({ ...s, available: true, closed: s.id !== step }));
    await route.fulfill({ response, json: { ...view, openStep: step, far: step, steps, ...content(view) } });
  });
  await page.clock.install();
  await page.goto('/');
  await expect(page.locator(ready)).toBeVisible();
  await page.clock.pauseAt(Date.now() + 60_000);
}

test('UX-26: второй щелчок не снимает «Подходит» и не удаляет следующий фильтр', async ({ page }) => {
  let filters: FilterRow[] = sanitizeFilters(['один', 'два', 'три'].map((keywords) => ({ id: keywords, source: 'linkedin', roleIds: ['r1'], keywords, place: { kind: 'anywhere' }, geoId: '1' }))).map((filter) => ({
    filter, title: `поиск ${filter.keywords}`, state: 'checked', numbers: null, reset: null, mismatch: null, noRole: null, blocked: null, error: null,
  }));
  const asked: string[] = [];
  await page.route('**/api/onboarding/filters/**', (route) => {
    const [id, approve] = decodeURIComponent(new URL(route.request().url()).pathname).split('/').slice(4);
    const approved = approve ? route.request().postDataJSON().approved === true : null;
    asked.push(`${approved === null ? 'удалить' : approved ? 'подходит' : 'снять'} ${id}`);
    filters = approved === null ? filters.filter((f) => f.filter.id !== id) : filters.map((f) => (f.filter.id === id ? { ...f, state: approved ? 'approved' : 'checked' } : f));
    return route.fulfill({ json: {} });
  });
  await atStep(page, 'sources', () => ({ filters }));
  const line = (title: string) => page.locator('.onb-filters tr', { hasText: `поиск ${title}` });
  const fits = line('два').getByRole('button', { name: /Подходит/ });
  await fits.click();
  await expect(fits).toHaveText('✓ Подходит');
  await fits.click();
  await line('три').getByRole('button', { name: /Подходит/ }).click();
  await expect(line('три')).toContainText('✓ Подходит');
  expect(asked).toEqual(['подходит два', 'подходит три']);
  await expect(line('два')).toContainText('✓ Подходит');

  asked.length = 0;
  const remove = page.locator('.onb-filters').getByRole('button', { name: /^Удалить фильтр/ });
  await remove.first().click();
  await expect(remove).toHaveCount(2);
  await remove.first().click();
  await caughtUp(page);
  expect(asked).toEqual(['удалить один']);
  await page.clock.runFor(700);
  await remove.first().click();
  await expect(remove).toHaveCount(1);
  expect(asked).toEqual(['удалить один', 'удалить два']);
});

test('UX-26: второй щелчок не убирает следующую страну', async ({ page }) => {
  let anyFormat = ['RS', 'ES', 'IT'];
  let asked = 0;
  await page.route('**/api/onboarding/countries', (route) => {
    asked++;
    anyFormat = anyFormat.filter((code) => code !== route.request().postDataJSON().country);
    return route.fulfill({ json: {} });
  });
  await atStep(page, 'conditions', (view) => ({ conditions: { ...view.conditions, anyFormat } }));
  const remove = page.getByRole('button', { name: /^Убрать / });
  await expect(remove).toHaveCount(3);
  const box = await remove.first().boundingBox();
  const click = () => page.mouse.click((box?.x ?? 0) + (box?.width ?? 0) / 2, (box?.y ?? 0) + (box?.height ?? 0) / 2);
  await click();
  await expect(remove).toHaveCount(2);
  await click();
  await caughtUp(page);
  expect(asked).toBe(1);
});

/** Второй щелчок — в ту же точку, что бы там ни оказалось. */
async function twice(page: Page, name: string | RegExp, between: () => Promise<unknown>): Promise<void> {
  const box = await page.locator('.onb-pane').getByRole('button', { name, exact: true }).boundingBox();
  if (!box) throw new Error('кнопки нет на экране');
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x, y);
  await between();
  await page.mouse.click(x, y);
  await caughtUp(page);
}

test('UX-26: второй щелчок по кнопке шага «Резюме» не закрывает шаг «Роль»', async ({ page }) => {
  let openStep: OnboardingView['openStep'] = 'resume';
  let shown: Partial<OnboardingView> = {};
  const asked: string[] = [];
  await page.route('**/api/onboarding/close', async (route) => {
    const { step } = route.request().postDataJSON();
    asked.push(step);
    openStep = step === 'resume' ? 'role' : 'did';
    await route.fulfill({ json: { ...shown, openStep } });
  });
  await atStep(page, 'resume', (view) => {
    const steps = view.steps.map((s) => ({ ...s, available: true, closed: true, canClose: true, blocker: null }));
    shown = { ...view, openStep, far: 'sources', steps, resume: { fileName: 'cv.pdf', lang: 'en', pages: 1, uploadedAt: '2026-12-01T10:00:00Z' } };
    return shown;
  }, '.onb-drop');
  await twice(page, STEP_BUTTON.resume, () => expect(page.locator('.onb-head h1')).toHaveText(STEP_TITLE.role));
  expect(asked).toEqual(['resume']);
  await expect(page.locator('.onb-head h1')).toHaveText(STEP_TITLE.role);
  await page.clock.runFor(700);
  await page.getByRole('button', { name: STEP_BUTTON.role, exact: true }).click();
  await expect.poll(() => asked).toEqual(['resume', 'role']);
});

test('UX-26, ADR 0012: второй щелчок по «Да» не соглашается с предложением, вставшим на его место; «да» словами — с номером последнего показанного', async ({ page }) => {
  let shown = 1;
  const talk = (): Conversation => ({
    vacancyId: null, historyLimit: 30, interrupted: false, answering: false, awaiting: [shown],
    messages: [{ id: 40 + shown, role: 'agent', text: 'Записать?', proposals: [{ id: shown, type: 'role_set', summary: 'Роль', detail: `Роль ${shown}`, params: {} }], applied: [], errors: [], recheck: null, createdAt: '2026-12-01T10:00:00Z' }],
  });
  const agreed: number[] = [];
  const said: unknown[] = [];
  const answer = async (route: Route) => {
    shown++;
    await route.fulfill({ json: {} });
  };
  await page.route('**/api/onboarding/confirm', (route) => (agreed.push(route.request().postDataJSON().proposals[0].id), answer(route)));
  await page.route('**/api/onboarding/say', (route) => (said.push(route.request().postDataJSON()), answer(route)));
  await atStep(page, 'role', () => ({ conversation: talk(), thinking: false, agentFailed: false }));
  await twice(page, 'Да', () => expect(page.locator('.onb-proposal')).toContainText('Роль 2'));
  expect(agreed).toEqual([1]);
  await page.getByRole('textbox', { name: 'Ответ агенту' }).fill('да');
  await page.getByRole('button', { name: 'Ответить' }).click();
  await expect.poll(() => said).toEqual([{ step: 'role', text: 'да', seen: 42 }]);
});

test('25: пустой профиль проходит настройку — резюме, роль, опыт, условия, источники — и попадает во «Входящие»', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');

  const steps = page.locator('.onb-steps');
  const pane = page.locator('.onb-pane');
  const chat = page.locator('.onb-chat');
  const say = async (text: string) => {
    await pane.getByLabel('Ответ агенту').fill(text);
    await pane.getByRole('button', { name: 'Ответить' }).click();
  };
  const next = (name: string) => pane.getByRole('button', { name });

  // UC-01: пустой шаг «Резюме» — приветствие текстом, остальное приложение недоступно, вперёд по шагам нельзя.
  await expect(pane.getByRole('heading', { name: 'Резюме' })).toBeVisible();
  await expect(pane).toContainText('Здравствуйте.');
  await expect(page.locator('nav.tabs')).toHaveCount(0);
  await expect(steps.getByRole('button', { name: /2\. Роль/ })).toBeDisabled();
  await expect(next('Контакты верны, дальше')).toBeDisabled();

  // UC-05: файл → пять контактов на проверку; ненайденное поле пусто.
  await page.locator('input[type=file]').setInputFiles({ name: 'cv.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdfOf(RESUME.replace(/[·–—]/g, '-').split('\n'))) });
  await expect(pane.locator('.onb-drop')).toContainText('cv.pdf · язык: английский');
  await expect(pane.locator('.onb-form input').nth(1)).toHaveValue('alex.demo@example.com');
  await expect(pane.locator('.onb-form input').nth(4)).toHaveValue('');
  await next('Контакты верны, дальше').click();

  // UC-07: агент сам предлагает таблицу ролей; после «да» — смежная роль по номеру.
  await expect(pane.getByRole('heading', { name: 'Роль' })).toBeVisible();
  await expect(chat).toContainText('По резюме предлагаю такую роль', { timeout: 20_000 });
  // UC-06: контакта нет в новом файле — в поле прежний; ушли с шага без кнопки — действует прежнее резюме.
  await steps.getByRole('button', { name: /1\. Резюме/ }).click();
  await page.locator('input[type=file]').setInputFiles({ name: 'cv-2.txt', mimeType: 'text/plain', buffer: Buffer.from(RESUME.replace(' · +374 55 000 000', ''), 'utf8') });
  await expect(pane.locator('.onb-drop')).toContainText('cv-2.txt');
  await expect(pane.locator('.onb-form input').nth(2)).toHaveValue('+374 55 000 000');
  await steps.getByRole('button', { name: /2\. Роль/ }).click();
  await expect(next('Роль готова, дальше')).toBeDisabled();
  await chat.getByRole('button', { name: 'Да' }).click();
  await expect(pane.locator('.onb-table')).toContainText('Бизнес- и системный аналитик');
  // Страницу обновили, пока агент отвечает, — ответ появляется сам.
  await say('беру первую, не торопись');
  await expect(chat).toContainText('Агент отвечает…');
  await page.reload();
  await expect(chat).toContainText('Агент отвечает…');
  await expect(pane.locator('.onb-table')).toContainText('Product Owner', { timeout: 20_000 });
  // UC-08: галочка грейда — сразу, серой строкой в разговоре. Галочка рисуется по ответу сервера, поэтому click, а не
  // check: check сверяет состояние сразу после щелчка и на медленной машине падает раньше ответа.
  await pane.getByLabel(/Lead и выше у роли «Product Owner»/).click();
  await expect(pane.getByLabel(/Lead и выше у роли «Product Owner»/)).toBeChecked();
  await expect(chat.locator('.onb-event')).toContainText('Вы включили Lead и выше у роли «Product Owner»');
  // 25 ER-MOD: приложение закрывали, пока агент отвечал, — причина и «Повторить» на месте.
  await page.route('**/api/onboarding', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), agentFailed: true } });
  });
  await expect(pane).toContainText('Ответ агента прервался');
  await expect(pane.getByRole('button', { name: 'Повторить' })).toBeVisible();
  await page.unroute('**/api/onboarding');
  await expect(pane).not.toContainText('Ответ агента прервался');
  await next('Роль готова, дальше').click();

  // UC-09: записи из резюме одним списком; одна реплика на весь список.
  await expect(pane.getByRole('heading', { name: 'Опыт: что делали' })).toBeVisible();
  await expect(pane.locator('.onb-table')).toContainText('Kafka');
  // Второй щелчок двойного приходится на кнопку уже следующего шага — и его не закрывает.
  await steps.getByRole('button', { name: /2\. Роль/ }).click();
  await expect(next('Роль готова, дальше')).toBeEnabled();
  await page.evaluate(() => {
    const button = () => document.querySelector<HTMLButtonElement>('.onb-foot button');
    // detail: 1 — щелчок мышью; у click() он 0, как у клавиатуры.
    const click = () => button()?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    click();
    return new Promise<void>((done) => {
      const again = () => {
        if (!button()?.textContent?.includes('Список верен') || button()?.disabled) return void requestAnimationFrame(again);
        click();
        done();
      };
      again();
    });
  });
  await expect(next('Список верен, дальше')).toBeEnabled();
  await say('шестое только видел');
  await expect(pane.locator('.onb-table')).not.toContainText('Kafka');
  await next('Список верен, дальше').click();

  // UC-10: частые требования — отметки номерами.
  await expect(pane.getByRole('heading', { name: 'Опыт: чего не делали' })).toBeVisible();
  await expect(pane.locator('.onb-table')).toContainText('gRPC');
  await say('Делал: 3, 5. Похожее: 1. Остальное не делал');
  await expect(pane.locator('.onb-foot')).toContainText('Отмечено 12 из 12');
  await next('Отметки верны, дальше').click();

  // UC-11, UC-12: страны — два списка с регионами; страна убирается щелчком, у метки региона «!».
  await expect(pane.getByRole('heading', { name: 'Условия' })).toBeVisible();
  await expect(chat).toContainText('Где готовы жить и работать в любом формате');
  // FL-01: языка нет — шаг не закрыть, причина рядом с кнопкой.
  await expect(pane.locator('.onb-foot')).toContainText('Нужен хотя бы один язык — назовите его агенту');
  await expect(next('Условия верны, дальше')).toBeDisabled();
  await say('В любом формате — ЕС и Сербия, без Франции. Удалённо — Португалия и страны Залива. Гемблинг не рассматриваю');
  await expect(pane.locator('.country-list').nth(1)).toContainText('В любом формате · 26');
  await expect(pane.locator('.region-mark', { hasText: 'ЕС' })).toContainText('25 из 27');
  await expect(pane).toContainText('гемблинг — не подходит');
  await pane.getByRole('button', { name: 'Убрать Германия' }).click();
  await expect(pane.locator('.region-mark', { hasText: 'ЕС' })).toContainText('24 из 27');
  await expect(chat.locator('.onb-event').last()).toContainText('Вы убрали Германия из «В любом формате»');
  await next('Условия верны, дальше').click();

  // UC-14: шаг открывается пустым; вход в LinkedIn — и агент сам предлагает фильтры; поля для адреса поиска нет.
  await expect(pane.getByRole('heading', { name: 'Источники' })).toBeVisible();
  await expect(pane.locator('.onb-hint')).toContainText('Подключите источник');
  await expect(pane.getByRole('button', { name: 'Проверить фильтры' })).toBeDisabled();
  await expect(next('Закончить настройку')).toBeDisabled();
  await expect(pane.locator('input[placeholder*="linkedin.com"]')).toHaveCount(0);
  await pane.getByRole('button', { name: 'Войти в LinkedIn' }).click();
  await expect(chat).toContainText('предлагаю такие фильтры', { timeout: 20_000 });
  await expect(chat.locator('.onb-event')).toContainText('Вы вошли в LinkedIn');
  await chat.getByRole('button', { name: 'Да' }).click();
  const rows = pane.locator('.onb-filters tbody tr:not(.g)');
  await expect(rows.filter({ hasText: 'business analyst · Middle, Senior · Serbia' })).toContainText('не проверен');
  await expect(rows.filter({ hasText: 'European Union' })).toHaveCount(1);

  // UC-16: проверка — числа у каждого фильтра, агент сам разбирает их.
  await pane.getByRole('button', { name: 'Проверить фильтры · 4' }).click();
  await expect(pane.locator('.onb-hint')).toContainText('Идёт проверка');
  await expect(steps.getByRole('button', { name: /5\. Условия/ })).toBeDisabled();
  await expect(chat).toContainText('Проверены новые фильтры: 4', { timeout: 30_000 });
  await expect(chat).toContainText('Проверил:', { timeout: 20_000 });
  // UC-17, UC-19: «Подходит» у одного — и можно закончить; остальные останутся выключенными.
  await rows.filter({ hasText: 'Serbia' }).getByRole('button', { name: 'Подходит' }).click();
  await expect(rows.filter({ hasText: 'Serbia' })).toContainText('✓ Подходит');
  await expect(pane.locator('.onb-foot')).toContainText('Подходит 1 из 4. Остальные 3 останутся выключенными.');
  await next('Закончить настройку').click();

  // Настройка пройдена: открываются «Входящие», экран настройки больше не показывается.
  await expect(page.locator('nav.tabs')).toBeVisible();
  await expect(page.locator('.onb')).toHaveCount(0);
  // RS-19: оформление файла разобрано, пока шла настройка, — «Агент» предлагает его, без «Да» ничего не меняется.
  await page.getByRole('button', { name: /Агент/ }).first().click();
  const offer = page.locator('.chat .msg.agent').first();
  await expect(offer).toContainText('Посмотрел, как оформлено ваше резюме');
  await expect(offer).toContainText('Шрифт: Georgia — с засечками → Calibri — без засечек');
  await expect(page.locator('.chat-log')).toContainText('контакты и личные данные писать не нужно');
  await page.locator('.chat').getByRole('button', { name: 'Да', exact: true }).click();
  await expect(page.locator('.chat .applied')).toContainText('Оформление резюме');
  expect(errors, 'ошибки в консоли браузера').toEqual([]);
  // После перезагрузки страницы — тоже «Входящие»: пройденная настройка обратно не открывается.
  await page.reload();
  await expect(page.locator('nav.tabs')).toBeVisible();
  await expect(page.locator('.onb')).toHaveCount(0);
});
