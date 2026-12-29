// Основной сценарий карточки и отклика. Сервер общий на все тесты —
// каждый тест работает со своей вакансией, чтобы сообщения одного не мешали другому.
import { expect, test, type Page } from '@playwright/test';
import { VACANCIES } from './data.ts';
import { caughtUp, peopleOf } from './fixtures.ts';

const [ALPHA, BETA, GAMMA] = VACANCIES;

let consoleErrors: string[] = [];

test.beforeEach(async ({ page }) => {
  consoleErrors = [];
  // Предупреждения React (например, дубль ключей) приходят как console.error — тест падает.
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  page.on('pageerror', (e) => consoleErrors.push(e.message));
  await page.goto('/');
});

test.afterEach(() => {
  expect(consoleErrors, 'ошибки в консоли браузера').toEqual([]);
});

const row = (page: Page, title: string) => page.locator('tr', { hasText: title });

async function open(page: Page, title: string) {
  await row(page, title).click();
  await expect(page.locator('.card h2')).toContainText(title);
}

const applyButton = (page: Page) => page.locator('.card-actions').getByRole('button', { name: 'Откликаться', exact: true });
const applyPanels = (page: Page) => page.locator('.panel.apply');
const tab = (page: Page, name: string) => page.locator('.panel.apply .segmented button', { hasText: name });
const draft = (page: Page) => page.locator('.message-draft textarea');

test('форма отклика одна: открывается и скрывается, карточка прокручивается к ней', async ({ page }) => {
  await open(page, BETA.title);
  const card = page.locator('.card');
  for (let i = 0; i < 3; i++) {
    await card.evaluate((el) => (el.scrollTop = 1500));
    await applyButton(page).click();
    await expect(applyPanels(page)).toHaveCount(1);
    await expect.poll(() => card.evaluate((el) => el.scrollTop)).toBe(0);
    await applyButton(page).click();
    await expect(applyPanels(page)).toHaveCount(0);
  }
});

test('вкладки форматов переключаются, сгенерированный и поправленный текст сохраняется', async ({ page }) => {
  await open(page, ALPHA.title);
  await applyButton(page).click();

  await tab(page, 'Письмо').click();
  await page.getByRole('button', { name: 'Сгенерировать' }).click();
  await expect(draft(page)).toHaveValue(new RegExp(ALPHA.title.replace(/[()]/g, '\\$&')), { timeout: 10_000 });
  const email = await draft(page).inputValue();

  await tab(page, 'Telegram').click();
  await expect(tab(page, 'Telegram')).toHaveClass(/active/);
  await expect(draft(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Сгенерировать' }).click();
  await expect(draft(page)).not.toHaveValue('', { timeout: 10_000 });
  const telegram = await draft(page).inputValue();
  expect(telegram).not.toBe(email);

  await tab(page, 'Письмо').click();
  await expect(draft(page)).toHaveValue(email);

  // Правка руками сохраняется при уходе из поля.
  await draft(page).fill('Моя правка письма');
  await tab(page, 'LinkedIn').click();
  await expect(tab(page, 'LinkedIn')).toHaveClass(/active/);
  await tab(page, 'Письмо').click();
  await expect(draft(page)).toHaveValue('Моя правка письма');
  await tab(page, 'Telegram').click();
  await expect(draft(page)).toHaveValue(telegram);

  // Другая вакансия — свои сообщения, чужие не подтягиваются.
  await open(page, BETA.title);
  await applyButton(page).click();
  await expect(draft(page)).toHaveCount(0);
  await open(page, ALPHA.title);
  await applyButton(page).click();
  await expect(draft(page)).toHaveValue('Моя правка письма');
});

test('максимум символов поля на сайте не переходит на другие форматы; готовое письмо — в свою вкладку', async ({ page }) => {
  // Альфа: письма на ней уже пишутся в тесте выше; у других вакансий готовое письмо меняет порядок в списке.
  const counter = (page: Page) => page.locator('.message-draft .row-gap span').first();
  const generate = (page: Page) => page.getByRole('button', { name: /^(Сгенерировать|Перегенерировать)$/ });
  await open(page, ALPHA.title);
  await applyButton(page).click();

  await tab(page, 'Поле на сайте').click();
  await page.getByLabel('Максимум символов').fill('2000');
  await generate(page).click();
  // Пока пишется письмо для сайта, ушли во вкладку LinkedIn — текст для сайта сюда не попадает.
  await tab(page, 'LinkedIn').click();
  await expect(tab(page, 'Поле на сайте')).toContainText('✓', { timeout: 10_000 });
  await expect(draft(page)).toHaveCount(0);

  // У LinkedIn — лимит из настроек (300), а не 2000 от поля на сайте.
  await generate(page).click();
  await expect(counter(page)).toContainText('/ 300 символов', { timeout: 10_000 });
  await tab(page, 'Telegram').click();
  await generate(page).click();
  await expect(counter(page)).toContainText('/ 1000 символов', { timeout: 10_000 });

  // Вернулись к сайту — его максимум на месте, перегенерировать можно сразу.
  await tab(page, 'Поле на сайте').click();
  await expect(counter(page)).toContainText('/ 2000 символов');
  await expect(page.getByLabel('Максимум символов')).toHaveValue('2000');
  await expect(page.getByRole('button', { name: 'Перегенерировать' })).toBeEnabled();
});

test('письмо пишется в фоне: в чужую карточку не попадает, в списке загорается огонёк', async ({ page }) => {
  await open(page, GAMMA.title);
  await applyButton(page).click();
  await page.getByRole('button', { name: 'Сгенерировать' }).click();
  await expect(row(page, GAMMA.title).locator('td.stripe.working')).toBeVisible();

  await open(page, BETA.title);
  await applyButton(page).click();
  await expect(row(page, GAMMA.title).locator('td.stripe.ready')).toBeVisible({ timeout: 10_000 });
  await expect(draft(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Сгенерировать' })).toBeVisible();

  // Вакансия с готовым письмом открывается сразу на шаге отклика, огонёк гаснет.
  await open(page, GAMMA.title);
  await expect(applyPanels(page)).toHaveCount(1);
  await expect(draft(page)).toHaveValue(/Аналитик \(Логистика\)/);
  await expect(row(page, GAMMA.title).locator('td.stripe.ready')).toHaveCount(0);
});

test('людей ищут только по кнопке: ни открытие карточки, ни «Откликаться» поиск не запускают', async ({ page }) => {
  const searches: string[] = [];
  await page.route('**/people/search', (route) => {
    searches.push(route.request().method());
    return route.fulfill({ json: peopleOf() });
  });
  await open(page, BETA.title);
  const people = page.locator('.panel.people');
  await expect(people.getByRole('button', { name: 'Найти контакты' })).toBeEnabled();
  await applyButton(page).click();
  await expect(applyPanels(page)).toHaveCount(1);
  await caughtUp(page);
  expect(searches).toEqual([]);

  await people.getByRole('button', { name: 'Найти контакты' }).click();
  await expect(people).toContainText('Demo Recruiter');
  expect(searches).toEqual(['POST']);
});

test('у найденного человека видно, какая почта опубликована, а какая — предположение', async ({ page }) => {
  const [person] = peopleOf().people;
  await page.route('**/people', (route) =>
    route.fulfill({
      json: peopleOf([
        { ...person, id: 1, name: 'Demo Published', email: 'published@example.com', emailKind: 'published', emailEvidenceUrl: 'https://example.com/team' },
        { ...person, id: 2, name: 'Demo Guessed', email: 'guessed@example.com', emailKind: 'guessed', emailPattern: 'имя@example.com' },
      ]),
    }),
  );
  await open(page, BETA.title);
  const candidate = (name: string) => page.locator('.candidates li', { hasText: name });
  await expect(candidate('Demo Guessed')).toContainText('guessed@example.com — предположение по шаблону имя@example.com');
  await expect(candidate('Demo Guessed')).not.toContainText('опубликована');
  await expect(candidate('Demo Published')).toContainText('published@example.com — опубликована');
  await expect(candidate('Demo Published')).not.toContainText('предположение');
});

test('«Агент» открывает чат; подсказка «Не согласен с вердиктом» кладёт первую строку', async ({ page }) => {
  await open(page, BETA.title);
  await page.locator('.card-actions').getByRole('button', { name: 'Агент', exact: true }).click();
  await expect(page.locator('.chat')).toBeVisible();
  await page.locator('.chat-hints').getByRole('button', { name: 'Не согласен с вердиктом' }).click();
  await expect(page.locator('.chat-input textarea')).toHaveValue(/^Не согласен с вердиктом «Подходит с оговорками»/);
});

test('сортировка «Входящих»; после решения и стрелками — по списку на экране', async ({ page }) => {
  const [, , , DELTA, EPSILON, ZETA] = VACANCIES;
  const published = page.locator('th', { hasText: 'Опубликована' });
  const titles = () => page.locator('tbody tr .row-title span:last-child').allTextContents();

  await published.click(); // свежие сверху
  await expect(published).toContainText('▼');
  await published.click(); // старые сверху
  await expect(published).toContainText('▲');
  expect((await titles()).slice(0, 3)).toEqual([DELTA.title, EPSILON.title, ZETA.title]);

  // По умолчанию после Дельты шла бы Гамма; по экрану — Эпсилон.
  await open(page, DELTA.title);
  await page.locator('.card-actions').getByRole('button', { name: 'Пропустить' }).click();
  await expect(page.locator('.card h2')).toContainText(EPSILON.title);
  // Дельта ушла в «Мои отклики» — «назад» на неё не ведёт: Эпсилон теперь первая.
  await expect(page.locator('.card-nav')).toContainText(`1 из ${VACANCIES.length - 1}`);
  await expect(page.locator('.card-nav button[title="Предыдущая"]')).toBeDisabled();
  await page.locator('.card-nav button[title="Следующая"]').click();
  await expect(page.locator('.card h2')).toContainText(ZETA.title);

  // С открытой карточкой заголовков нет — закрываем; третий щелчок — порядок по умолчанию, стрелки — в нём.
  await page.locator('.card-nav button[title="Закрыть карточку"]').click();
  await published.click();
  await expect(published).not.toContainText(/[▲▼]/);
  expect((await titles())[0]).toBe(ZETA.title);
  await open(page, ZETA.title);
  await expect(page.locator('.card-nav')).toContainText(`1 из ${VACANCIES.length - 1}`);
});

test('«Настройки → Профиль»: одна кнопка агента, карта с поиском, истории раскрываются', async ({ page }) => {
  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
  const profile = page.locator('.settings', { has: page.getByRole('heading', { name: 'Профиль', exact: true }) });
  await expect(profile.getByRole('button', { name: 'Поговорить с агентом' })).toHaveCount(1);
  await expect(profile.locator('.profile-tile', { hasText: 'Список историй' })).toContainText(/\d+ истори[йи] · \d+ мест/);

  await profile.getByRole('button', { name: 'Показать карту' }).click();
  const rows = profile.locator('table.requirements tbody tr');
  const total = await rows.count();
  await profile.getByPlaceholder(/Поиск/).fill('kafka');
  await expect(rows.first()).toContainText(/kafka/i);
  expect(await rows.count()).toBeLessThan(total);

  // Открыт один вид за раз: истории сменяют карту.
  await profile.getByRole('button', { name: 'Показать истории' }).click();
  await expect(profile.locator('table.requirements')).toHaveCount(0);
  const first = profile.locator('.story').first();
  await expect(first.locator('.story-code')).toHaveText('PR-01');
  await expect(first.locator('.story-fields')).toHaveCount(0);
  await first.locator('.story-head').click();
  await expect(first.locator('.story-fields')).toContainText('Что делал я');
  await profile.locator('.story.general .story-head').click();
  await expect(profile.locator('.story.general')).toContainText('Открытые вопросы');
});

test('после отклика сообщения на месте, любое можно перегенерировать', async ({ page }) => {
  // Гамма: письмо на ней уже написано в тесте «письмо пишется в фоне»; тест последний — отклик не мешает остальным.
  await open(page, GAMMA.title);
  await applyButton(page).click();
  await expect(draft(page)).not.toHaveValue('');
  const email = await draft(page).inputValue();
  expect(email).not.toBe('');
  await page.getByPlaceholder('@ник, почта или ссылка').first().fill('@recruiter_gamma');
  await page.getByRole('button', { name: 'Я откликнулся' }).click();

  await page.locator('nav.tabs').getByRole('button', { name: /^Мои отклики/ }).click();
  // Щелчок по названию: посередине строки — выбор статуса.
  await row(page, GAMMA.title).locator('td').first().click();
  await expect(page.locator('.card h2')).toContainText(GAMMA.title);
  await expect(applyPanels(page)).toHaveCount(0);
  const sent = page.locator('.panel', { has: page.getByRole('heading', { name: 'Ваш отклик' }) });
  await sent.getByRole('button', { name: /Сообщения/ }).click();
  const sentTab = (name: string) => sent.locator('.segmented button', { hasText: name });
  await expect(sentTab('Письмо')).toHaveClass(/active/);
  await expect(sent.locator('.message-draft textarea')).toHaveValue(email);

  await sentTab('LinkedIn').click();
  await sent.getByRole('button', { name: 'Сгенерировать' }).click();
  await expect(sent.locator('.message-draft .row-gap span').first()).toContainText('/ 300 символов', { timeout: 10_000 });
  await sentTab('Письмо').click();
  await expect(sent.locator('.message-draft textarea')).toHaveValue(email);
  await sent.getByRole('button', { name: 'Перегенерировать' }).click();
  await expect(sent.locator('.message-draft textarea')).not.toHaveValue(email, { timeout: 10_000 });
});

test('профиль с вакансиями экрана настройки не видит — открываются «Входящие»', async ({ page }) => {
  await expect(page.locator('tr', { hasText: ALPHA.title })).toBeVisible();
  await expect(page.locator('.onb')).toHaveCount(0);
  await expect(page.locator('.setup-banner')).toHaveCount(0);
});

test('без источников «Проверить» недоступна; фильтры добавляет агент — формы добавления поиска нет', async ({ page }) => {
  await expect(page.getByRole('button', { name: 'Проверить' })).toBeDisabled();
  await expect(page.locator('.topbar .sources')).toContainText('источники не включены');

  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
  const sources = page.locator('.settings', { has: page.getByRole('heading', { name: 'Источники' }) });
  await expect(sources).toContainText('Фильтров нет — попросите агента');
  await expect(sources.locator('form.add-search')).toHaveCount(0);
  await expect(sources.locator('input[placeholder*="linkedin.com"]')).toHaveCount(0);
  await sources.getByRole('button', { name: 'Добавить или изменить фильтр — через агента' }).click();
  await expect(page.locator('.chat textarea')).toHaveValue('Фильтры источников: ');
});

test('общий разговор — счётчик окна истории и «Очистить разговор»', async ({ page }) => {
  await page.getByRole('button', { name: /Агент/ }).first().click();
  const meter = page.locator('.chat .history-meter');
  // Приветствия в общем разговоре больше нет: первичная настройка идёт на своём экране.
  await expect(meter).toHaveCount(0);
  await page.locator('.chat textarea').fill('Привет');
  await page.locator('.chat').getByRole('button', { name: 'Отправить' }).click();
  await expect(meter).toContainText('Агент видит последние 30 сообщений · в разговоре 2', { timeout: 10_000 });
  page.once('dialog', (d) => d.accept());
  await meter.getByRole('button', { name: 'Очистить разговор' }).click();
  await expect(meter).toHaveCount(0);
  await expect(page.locator('.chat-log')).not.toContainText('Привет');
});

test('резюме файлом — контакты на проверку, агенту уходит текст без них', async ({ page }) => {
  await page.getByRole('button', { name: /Агент/ }).first().click();
  const resume = 'Alex Demin\nYerevan · alex.demo@example.com · +374 55 000 000\n\nEXPERIENCE\nLumen Pay — Business Analyst, 2021–2024\n- Designed payment reconciliation with three partner banks.';
  await page.locator('.chat input[type=file]').setInputFiles({ name: 'cv.txt', mimeType: 'text/plain', buffer: Buffer.from(resume, 'utf8') });
  const form = page.locator('.resume-contacts');
  await expect(form.getByLabel('Почта')).toHaveValue('alex.demo@example.com');
  await expect(form.getByLabel('Имя')).toHaveValue('Alex Demin');
  await form.getByRole('button', { name: 'Отправить агенту' }).click();
  const log = page.locator('.chat-log');
  await expect(log).toContainText('контакты убраны приложением', { timeout: 10_000 });
  await expect(log).toContainText('Designed payment reconciliation');
  await expect(log).not.toContainText('alex.demo@example.com');
  await expect(form).toHaveCount(0);
});

test('«Настройки → Профиль → Оформление резюме» — параметры и образец, своё резюме по банку', async ({ page }) => {
  await page.locator('nav.tabs').getByRole('button', { name: 'Настройки' }).click();
  const profile = page.locator('.settings', { has: page.getByRole('heading', { name: 'Профиль', exact: true }) });
  await expect(profile.locator('.profile-tile', { hasText: 'Оформление резюме' })).toContainText('«Классическое» — по умолчанию');
  await profile.getByRole('button', { name: 'Показать оформление' }).click();
  const view = profile.locator('.style-view');
  await expect(view).toContainText('Georgia — с засечками');
  await expect(view.locator('.resume-doc .r-name')).toHaveText('Alex Demin');
  await view.getByRole('button', { name: 'Моё резюме' }).click();
  await expect(view.locator('.resume-doc .r-place').first()).toBeVisible();
});
