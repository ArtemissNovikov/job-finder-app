import { test } from 'node:test';
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TestContext } from 'node:test';
import { chromium } from '@playwright/test';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';
import * as resume from '../src/server/resume.ts';
import * as agent from '../src/server/agent.ts';
import type { Verdict } from '../src/shared/types.ts';
import { record, strings } from '../src/shared/read.ts';
import { numbersIn, readResumeDoc, summaryWarnings, trimOne, unknownNumbers } from '../src/shared/resume.ts';
import { getStoriesDoc, replaceStoryBlock, setStoriesDoc, upsertMapEntry } from '../src/server/profile.ts';
import { closeBrowser, savePdf } from '../src/server/resume-pdf.ts';
import { applyBank, checkBullets, experienceBlock, monthsOf, parseBank, summaryFacts, titleAllowed } from '../src/server/resume-bank.ts';
import { launches } from './fake-claude.ts';
import { editIdOf, serverOf } from './support.ts';

// Резюме под вакансию: одно резюме на языке вакансии, правка и «Отменить изменения»,
// «могло устареть»; пересборка через «Агента» — resume_build.

const PLACE = `- **Для резюме — официально:** Business Analyst · **грейд:** — · **домен (EN / RU):** payment platform / платёжная платформа
- **Для резюме — функции:** Продукт, бизнес-анализ · **не ставится:** Project Manager, Lead и выше`;

const BANK = `# Истории

## Lumen Pay · Business Analyst · март 2024 — сейчас

${PLACE}

### PR-01. Возврат платежа

- **Коротко:** Клиент возвращает платёж сам.
- **Пункты резюме:**
  1. EN: Built self-service refund flow.
     RU: Спроектировал возврат без поддержки.
  2. EN: Cut checks to 5 min.
     RU: Проверка раз в 5 минут.
     Только с: 1

### PR-02. Миграция

- **Коротко:** Перенёс данные.
- **Пункты резюме:**
  1. EN: Migrated 3 services.
     RU: Перенёс 3 сервиса.

---

## Общее

- English C1.
`;

function setup(verdict: Verdict = 'ok', title = 'System Analyst', { language = null, hint }: { language?: string | null; hint?: unknown } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  setStoriesDoc(db, BANK);
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title, company: 'Acme', description: 'REST, SQL, BPMN.', publishedAt: null, hints: { vacancy_language: hint } });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict, reasons: [], analyzer: 'test', model: null, durationMs: 1, details: { facts: { language } } });
  return { db, id: job.vacancyId };
}

const header = { name: 'A N', city: 'Yerevan', email: 'a@example.com', phone: '', linkedin: '', telegram: '', availability: '', languages: 'English (C1)', education: 'Economics — Demo University' };
const fixed = { resumeHeaders: { en: header, ru: header } };
const body = (summary: string) => ({ summary, places: [{ title: 'System Analyst', company: 'Lumen Pay', domain: 'payment platform', dates: '2025 — Present', bullets: ['Built self-service refund flow.'] }], skills: [], coverage: [] });
const doc = (summary: string) => resume.withFixed(body(summary), 'en', fixed);

test('состояния — не к чему собирать, не хватает данных, нет резюме, ошибка, готово, могло устареть', async () => {
  assert.equal(resume.getView(setup('no').db, 1).status, 'not_applicable');

  const { db, id } = setup();
  assert.equal(resume.getView(db, id).status, 'missing', 'без шапки — «Не хватает данных»');
  const out = await resume.buildResume({ db, sandboxDir: mkdtempSync(join(tmpdir(), 'jf-res-')) }, id);
  assert.equal(out.kind, 'error', 'без шапки сборка не стартует');

  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  assert.equal(resume.getView(db, id).status, 'none');

  setStoriesDoc(db, BANK.replace(PLACE, ''));
  assert.deepEqual(resume.getView(db, id).missing, ['описание места работы для резюме: Lumen Pay'], 'без описания места — не собирается');
  setStoriesDoc(db, BANK.replace(/- \*\*Пункты резюме:\*\*\n(  .*\n)+/g, ''));
  assert.deepEqual(resume.getView(db, id).missing, ['пункты резюме у историй: Lumen Pay']);
  setStoriesDoc(db, BANK);

  db.prepare("INSERT INTO resumes (vacancy_id, lang, kind, error, created_at, updated_at) VALUES (?, 'en', 'error', 'лимит', 'x', 'x')").run(id);
  assert.equal(resume.getView(db, id).status, 'error');

  resume.saveDraft(db, id, 'en', doc('first'));
  let view = resume.getView(db, id);
  assert.equal(view.status, 'ready');
  assert.equal(view.draft?.stale, false);
  assert.equal(view.draft?.doc.education, 'Economics — Demo University', 'строка образования — из шапки в настройках');

  repo.updateSettings(db, { resumeHeaders: { en: { ...header, city: 'Batumi' }, ru: null } });
  view = resume.getView(db, id);
  assert.equal(view.draft?.stale, true, 'шапка изменилась — «могло устареть»');
});

test('язык — язык вакансии; пересобрали на другом — правленное руками возвращает стрелка, вместе с языком', async () => {
  const { db, id } = setup('ok', 'Системный аналитик');
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: { ...header, name: 'А Н' } } });
  assert.equal(resume.getView(db, id).lang, 'ru', 'русское название — русская вакансия');
  resume.saveDraft(db, id, 'en', doc('english'));
  resume.editDraft(db, id, doc('правка руками'));
  assert.equal(resume.getView(db, id).lang, 'en', 'язык — язык текущего резюме');
  resume.saveDraft(db, id, 'ru', resume.withFixed(body('русское'), 'ru', fixed));
  const now = () => {
    const { lang, draft, history } = resume.getView(db, id);
    return [lang, draft?.doc.summary, draft?.edited, history.index, history.total];
  };
  assert.deepEqual(now(), ['ru', 'русское', false, 3, 3]);

  resume.step(db, id, -1);
  assert.deepEqual(now(), ['en', 'правка руками', true, 2, 3]);
  assert.equal(resume.getView(db, id).header?.name, 'A N', 'шапка — на языке версии');
  resume.step(db, id, 1);
  assert.deepEqual(now(), ['ru', 'русское', false, 3, 3], 'случайный шаг назад — вернуть вперёд');

  resume.step(db, id, -1);
  resume.editDraft(db, id, doc('ещё правка'));
  assert.deepEqual(now(), ['en', 'ещё правка', true, 3, 3], 'правка после шага назад — на языке той версии, русская «будущая» удалена');

  for (let i = 0; i < 12; i++) resume.saveDraft(db, id, i % 2 ? 'ru' : 'en', doc(`сборка ${i}`));
  assert.deepEqual(now(), ['ru', 'сборка 11', false, resume.MAX_VERSIONS, resume.MAX_VERSIONS], 'десять последних — на оба языка вместе');
});

test('язык резюме: из анализа, потом из подсказки источника, потом из названия; на нём и сборка', async () => {
  const cases: [string, { language?: string; hint?: unknown }, 'en' | 'ru'][] = [
    ['System Analyst', { language: 'ru', hint: 'en' }, 'ru'],
    ['Системный аналитик', { language: 'en', hint: 'ru' }, 'en'],
    ['System Analyst', { language: 'Русский' }, 'ru'],
    ['System Analyst', { hint: 'ru' }, 'ru'],
    ['System Analyst', { hint: ['ru'] }, 'ru'],
    ['Системный аналитик', { hint: ['en'] }, 'en'],
    ['Системный аналитик', {}, 'ru'],
    ['System Analyst', { hint: [] }, 'en'],
  ];
  for (const [title, from, lang] of cases) {
    const { db, id } = setup('ok', title, from);
    repo.updateSettings(db, fixed);
    assert.equal(resume.getView(db, id).lang, lang, `${title}: ${JSON.stringify(from)}`);
    let asked = '';
    await resume.buildResume({ db, sandboxDir: '', run: async ({ prompt }) => ((asked = prompt), { kind: 'ok', stdout: JSON.stringify({ structured_output: body('s') }) }) }, id);
    assert.match(asked, lang === 'ru' ? /^Язык резюме: русский\.$/m : /^Язык резюме: английский\.$/m);
    assert.equal(resume.getView(db, id).draft?.doc.places[0].domain, lang === 'ru' ? 'платёжная платформа' : 'payment platform');
  }
});

test('«Агент» знает, что резюме правили руками: пересборка заменит правку; о собранном без правок — ничего', () => {
  const { db, id } = setup();
  resume.saveDraft(db, id, 'en', doc('v1'));
  assert.doesNotMatch(resume.describeForAgent(db, id), /правил/);
  resume.editDraft(db, id, doc('v2'));
  assert.match(resume.describeForAgent(db, id), /^Язык: en; соискатель правил вручную — пересборка заменит эти правки, вернуть можно стрелкой ↶$/m);
});

/** Подставной браузер: настоящий не запускается. Возвращает, какие запускали; `installed` — есть ли Google Chrome. */
function fakeChrome(t: TestContext, page: object, installed = true) {
  const started: string[] = [];
  t.mock.method(chromium, 'launch', async ({ channel = 'chromium' }: { channel?: string } = {}) => {
    started.push(channel);
    if (channel === 'chrome' && !installed) throw new Error('Chrome не установлен');
    return { isConnected: () => true, close: async () => undefined, newContext: async () => ({ newPage: async () => page, close: async () => undefined }) };
  });
  t.after(async () => {
    await closeBrowser();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return started;
}
const PRINTED = { goto: async () => null, waitForSelector: async () => null, evaluate: async () => ({ overflow: false, doc: null }), pdf: async () => Buffer.from('%PDF') };

/** Подставной буфер обмена: чем кончилась команда, которая кладёт в него файл. */
function fakeClipboard(t: TestContext, outcome: () => readonly [string, unknown]) {
  t.mock.method(child, 'spawn', () => ({ on: (event: string, done: (value: unknown) => void) => event === outcome()[0] && done(outcome()[1]) }));
  syncBuiltinESMExports();
}

test('собранное резюме подгоняется под страницу — и по кнопке, и через «Агента»; сборка не удалась — прежнее не трогается', async (t) => {
  const opened: string[] = [];
  fakeChrome(t, { goto: async (url: string) => void opened.push(url), waitForSelector: async () => null, evaluate: async () => ({ overflow: false, doc: doc('подогнано') }) });
  const { db, id } = setup();
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  const run: agent.AgentDeps['run'] = async ({ schema }) => ({
    kind: 'ok',
    stdout: JSON.stringify({ structured_output: 'places' in record(record(schema).properties) ? body('от агента') : { reply: 'Пересобираю.', actions: [{ op: 'do', type: 'resume_build', proposal: null, summary: 'Резюме', params_json: '{}' }] } }),
  });
  const summary = () => resume.getView(db, id).draft?.doc.summary;
  const ask = async (url: string, payload: object, answer?: object) => {
    let status = 0;
    await launches(async (sandboxDir) => {
      const app = serverOf(db, mkdtempSync(join(tmpdir(), 'jf-fit-')), sandboxDir, [], run);
      try {
        status = (await app.inject({ method: 'POST', url, headers: { host: '127.0.0.1:47821' }, payload })).statusCode;
        for (let i = 0; i < 300 && resume.isBuilding(id); i++) await new Promise((r) => setTimeout(r, 10));
      } finally {
        await app.close();
      }
    }, answer);
    return status;
  };
  assert.equal(await ask(`/api/vacancies/${id}/resume`, {}, { structured_output: body('по кнопке') }), 200);
  assert.deepEqual([summary(), opened.length], ['подогнано', 1]);
  assert.match(opened[0], new RegExp(`print=resume&vacancy=${id}&fit=1$`));

  resume.saveDraft(db, id, 'en', doc('v2'));
  assert.equal(await ask(`/api/agent/${id}`, { text: 'Пересобери' }), 200);
  assert.deepEqual([summary(), opened.length], ['подогнано', 2]);

  resume.saveDraft(db, id, 'en', doc('v3'));
  assert.equal(await ask(`/api/vacancies/${id}/resume`, {}), 400);
  assert.deepEqual([summary(), opened.length], ['v3', 2]);
});

test('«файл в буфере обмена» — только когда он там: команда не удалась или не запустилась — PDF сохранён, но не скопирован', async (t) => {
  let outcome: [string, unknown] = ['exit', 0];
  fakeChrome(t, PRINTED);
  fakeClipboard(t, () => outcome);
  const { db, id } = setup();
  repo.updateSettings(db, { resumeDir: mkdtempSync(join(tmpdir(), 'jf-copy-')), resumeHeaders: { en: header, ru: null } });
  resume.saveDraft(db, id, 'en', doc('v1'));
  const canCopy = ['win32', 'darwin'].includes(process.platform);
  for (const [event, value, copied] of [['exit', 0, canCopy], ['exit', 1, false], ['error', new Error('нет команды'), false]] as const) {
    outcome = [event, value];
    const pdf = await savePdf(db, 'http://127.0.0.1:0', id);
    assert.deepEqual([pdf.copied, existsSync(pdf.path)], [copied, true], `${event} ${value}`);
  }
});

test('нет Google Chrome — PDF печатает Chromium из Playwright; есть — второй браузер не запускается', async (t) => {
  for (const [installed, expected] of [[false, ['chrome', 'chromium']], [true, ['chrome']]] as const) {
    await t.test(installed ? 'Chrome есть' : 'Chrome нет', async (part) => {
      const started = fakeChrome(part, PRINTED, installed);
      fakeClipboard(part, () => ['exit', 0]);
      const { db, id } = setup();
      repo.updateSettings(db, { resumeDir: mkdtempSync(join(tmpdir(), 'jf-print-')), resumeHeaders: { en: header, ru: null } });
      resume.saveDraft(db, id, 'en', doc('v1'));
      assert.ok(existsSync((await savePdf(db, 'http://127.0.0.1:0', id)).path));
      assert.deepEqual(started, expected);
    });
  }
});

test('история версий — сборки и правки, назад и вперёд, новая правка обрезает «будущее», последние 10', () => {
  const { db, id } = setup();
  resume.saveDraft(db, id, 'en', doc('v1'));
  resume.editDraft(db, id, doc('v2 edited'));
  resume.editDraft(db, id, doc('v3 edited'));
  let view = resume.getView(db, id);
  assert.deepEqual(view.history, { index: 3, total: 3, canUndo: true, canRedo: false });
  assert.equal(view.draft?.edited, true, 'правка — отдельная версия с пометкой');

  resume.step(db, id, -1);
  resume.step(db, id, -1);
  view = resume.getView(db, id);
  assert.equal(view.draft?.doc.summary, 'v1');
  assert.deepEqual(view.history, { index: 1, total: 3, canUndo: false, canRedo: true });
  assert.throws(() => resume.step(db, id, -1), /раньше версий нет/);

  resume.step(db, id, 1);
  assert.equal(resume.getView(db, id).draft?.doc.summary, 'v2 edited', 'случайный шаг назад — вернуть вперёд');

  resume.editDraft(db, id, doc('v2 → другая правка'));
  view = resume.getView(db, id);
  assert.deepEqual(view.history, { index: 3, total: 3, canUndo: true, canRedo: false }, 'v3 удалена: новая правка после отката');

  for (let i = 0; i < 12; i++) resume.saveDraft(db, id, 'en', doc(`build ${i}`));
  view = resume.getView(db, id);
  assert.equal(view.history.total, resume.MAX_VERSIONS);
  assert.equal(view.draft?.doc.summary, 'build 11');
});

test('сбой посреди записи не оставляет резюме без текущей версии, а блок — без причины ошибки', async () => {
  const { db, id } = setup();
  resume.saveDraft(db, id, 'en', doc('v1'));
  resume.editDraft(db, id, doc('v2'));
  resume.step(db, id, -1);
  const before = resume.getView(db, id);
  db.exec("CREATE TEMP TRIGGER disk_full_insert BEFORE INSERT ON resumes BEGIN SELECT RAISE(ABORT, 'диск полон'); END");
  assert.throws(() => resume.editDraft(db, id, doc('v3')), /диск полон/);
  assert.deepEqual(resume.getView(db, id), before, '«будущая» версия и текущая на месте');
  db.exec("CREATE TEMP TRIGGER disk_full_update BEFORE UPDATE ON resumes WHEN NEW.current = 1 BEGIN SELECT RAISE(ABORT, 'диск полон'); END");
  assert.throws(() => resume.step(db, id, 1), /диск полон/);
  assert.deepEqual(resume.getView(db, id), before);

  const empty = setup();
  repo.updateSettings(empty.db, { resumeHeaders: { en: header, ru: null } });
  const build = (message: string) => resume.buildResume({ db: empty.db, sandboxDir: '', run: async () => ({ kind: 'error', message }) }, empty.id);
  await build('первая причина');
  empty.db.exec("CREATE TEMP TRIGGER disk_full BEFORE INSERT ON resumes BEGIN SELECT RAISE(ABORT, 'диск полон'); END");
  await assert.rejects(build('вторая причина'), /диск полон/);
  assert.equal(resume.getView(empty.db, empty.id).error, 'первая причина');
});

test('содержимое резюме — только целиком и нужного вида; старое без строк «Языки» и «Образование» годится', () => {
  const full = { ...doc('сводка'), skills: [{ group: 'Tools', items: ['SQL'] }], coverage: [{ requirement: 'SQL', covered: null }, { requirement: 'BPMN', covered: 'Built' }] };
  assert.deepEqual(readResumeDoc(full), full);
  assert.deepEqual(readResumeDoc({ ...full, лишнее: 1 }), full);
  assert.deepEqual(readResumeDoc({ ...full, languages: undefined, education: undefined }), { ...full, languages: '', education: '' });
  const [place] = full.places;
  const broken: unknown[] = [
    'строка', null, [], {}, { ...full, summary: 1 }, { ...full, places: 'Lumen Pay' }, { ...full, places: [null] }, { ...full, places: [{ ...place, dates: undefined }] },
    { ...full, places: [{ ...place, bullets: [1] }] }, { ...full, skills: [{ group: 'Tools' }] }, { ...full, coverage: undefined }, { ...full, coverage: [{ requirement: 'SQL', covered: 1 }] },
    { ...full, languages: 5 }, { ...full, education: [] },
  ];
  for (const value of broken) assert.equal(readResumeDoc(value), null, JSON.stringify(value));
});

test('«Агент» пересобирает резюме сразу — resume_build с пожеланием; без вакансии — нельзя', async () => {
  const { db, id } = setup();
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  resume.saveDraft(db, id, 'en', doc('first'));
  const dir = mkdtempSync(join(tmpdir(), 'jf-res-agent-'));
  const prompts: string[] = [];
  const deps: agent.AgentDeps = {
    db,
    sandboxDir: dir,
    dataDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null,
    wake: () => undefined,
    run: async (options) => {
      prompts.push(`${options.systemPrompt!}\n${options.prompt}`);
      if ('places' in record(record(options.schema).properties)) {
        return { kind: 'ok', stdout: JSON.stringify({ structured_output: body('rebuilt with Kafka first') }) };
      }
      return {
        kind: 'ok',
        stdout: JSON.stringify({
          structured_output: { reply: 'Пересобираю.', actions: [{ op: 'do', type: 'resume_build', proposal: null, summary: 'Резюме', params_json: JSON.stringify({ wish: 'подними Kafka выше', lang: null }) }] },
        }),
      };
    },
  };
  writeFileSync(deps.storiesPath, '', 'utf8');
  const out = await agent.sendMessage(deps, id, 'Подними Kafka выше');
  const last = out.conversation.messages.at(-1)!;
  assert.match(last.applied[0].summary, /пересобрать: «подними Kafka выше» — собирается/);
  assert.ok(prompts[0].includes('<resume>') && prompts[0].includes('Сводка: first'), 'агент видит текущее резюме');
  for (let i = 0; i < 50 && resume.isBuilding(id); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(resume.getView(db, id).draft?.doc.summary, 'rebuilt with Kafka first');
  assert.ok(prompts.some((p) => p.includes('<wish>\nподними Kafka выше')), 'пожелание дошло до сборщика');

  const global = await agent.sendMessage(deps, null, 'Подними Kafka выше');
  assert.match(global.conversation.messages.at(-1)!.errors[0], /только в разговоре о вакансии/);
});

test('подгонка под страницу убирает последний пункт у места с наибольшим числом пунктов, у каждого места — хотя бы один', () => {
  const place = (company: string, n: number) => ({ title: 'BA', company, domain: '', dates: '', bullets: Array.from({ length: n }, (_, i) => `${company} bullet ${i + 1}`) });
  let d: ReturnType<typeof trimOne> = resume.withFixed(
    { summary: 's', places: [place('Lumen Pay', 3), place('Shopline', 3), place('Brightsoft', 2)], skills: [], coverage: [{ requirement: 'X', covered: 'Shopline bullet 3' }] },
    'en',
    fixed,
  );
  d = trimOne(d)!;
  assert.deepEqual(d.places.map((p) => p.bullets.length), [3, 2, 2], 'при равенстве — у более раннего места');
  assert.equal(d.coverage[0].covered, null, 'убранный пункт больше не закрывает требование');
  for (let i = 0; i < 4; i++) d = trimOne(d) ?? d;
  assert.deepEqual(d.places.map((p) => p.bullets.length), [1, 1, 1]);
  assert.equal(trimOne(d), null, 'дальше убирать нечего');
});

test('выбор модели проверяется по банку пунктов', () => {
  const bank = parseBank(BANK);
  const place = { title: 'Lead Business Analyst', company: 'lumen pay', domain: 'bank', dates: 'March 2024 — Present' };
  const out = applyBank(
    {
      places: [
        { ...place, bullets: ['Migrated 3 services.', 'Cut checks to 5 min.', 'Invented a bullet.'] },
        { ...place, company: 'Unknown Co', bullets: ['Built self-service refund flow.'] },
      ],
      coverage: [
        { requirement: 'R1', covered: 'Invented a bullet' },
        { requirement: 'R2', covered: 'Migrated 3 services…' },
      ],
    },
    bank,
    'en',
  );
  assert.equal(out.places.length, 1, 'места не из банка в резюме нет');
  const [p] = out.places;
  assert.deepEqual([p.company, p.domain, p.title], ['Lumen Pay', 'payment platform', 'Business Analyst'], 'компания и домен — из банка; Lead вне границ — официальное название');
  assert.deepEqual(p.bullets, ['Migrated 3 services.', 'Built self-service refund flow.', 'Cut checks to 5 min.'], 'выдуманного нет; «Только с: 1» — пункт 1 добавлен перед пунктом 2');
  assert.deepEqual(out.coverage.map((c) => c.covered), [null, 'Migrated 3 services…'], 'требование, закрытое выдуманным пунктом, — «Нет пункта под»');

  const ru = applyBank({ places: [{ ...place, title: 'Product Owner', bullets: ['Проверка раз в 5 минут.', 'Спроектировал возврат без поддержки.'] }], coverage: [] }, bank, 'ru');
  assert.deepEqual(ru.places[0].bullets, ['Спроектировал возврат без поддержки.', 'Проверка раз в 5 минут.'], 'пункты одной истории — в порядке номеров');
  assert.deepEqual([ru.places[0].title, ru.places[0].domain], ['Product Owner', 'платёжная платформа']);

  const none = applyBank({ places: [{ ...place, bullets: ['Invented.'] }], coverage: [] }, bank, 'en');
  assert.deepEqual(none.places[0].bullets, ['Built self-service refund flow.'], 'у места остаётся хотя бы один пункт');
});

test('пункт резюме — на двух языках: без английского или русского текста не записывается, иначе в резюме была бы пустая строка', () => {
  assert.deepEqual(checkBullets([{ en: ' Built refund flow. ', ru: 'Сделал возврат.' }]), [{ en: 'Built refund flow.', ru: 'Сделал возврат.', only: null }]);
  for (const half of [{ en: 'Built refund flow.' }, { en: 'Built refund flow.', ru: ' ' }, { ru: 'Сделал возврат.' }, { en: '', ru: 'Сделал возврат.' }]) {
    assert.throws(() => checkBullets([{ en: 'Migrated.', ru: 'Перенёс.' }, half]), /у пункта 2 нет английского или русского текста/, JSON.stringify(half));
  }
});

const TWO = BANK.replace('---\n\n## Общее', `---

## Shopline · System Analyst · январь 2022 — февраль 2024

- **Для резюме — официально:** System Analyst · **грейд:** — · **домен (EN / RU):** marketplace / маркетплейс
- **Для резюме — функции:** Системный анализ · **не ставится:** Lead и выше

### PR-03. Каталог

- **Коротко:** Описал каталог.
- **Пункты резюме:**
  1. EN: Described the catalogue API.
     RU: Описал API каталога.

---

## Общее`);

test('модель забыла место работы — оно в резюме: официальная должность, даты и первый пункт; чужой пункт под ним не встаёт', () => {
  const bank = parseBank(TWO);
  assert.deepEqual(bank.map((p) => p.company), ['Lumen Pay', 'Shopline']);
  const lumen = { title: 'Product Owner', company: 'Lumen Pay', domain: 'x', bullets: ['Migrated 3 services.'] };
  const forgot = applyBank({ places: [lumen], coverage: [] }, bank, 'en');
  assert.deepEqual(forgot.places[1], { company: 'Shopline', dates: 'January 2022 — February 2024', title: 'System Analyst', domain: 'marketplace', bullets: ['Described the catalogue API.'] });
  const mixed = applyBank({ places: [{ ...lumen, company: 'Shopline', title: 'System Analyst' }, { ...lumen, bullets: ['Described the catalogue API.'] }], coverage: [] }, bank, 'en');
  assert.deepEqual(mixed.places.map((p) => [p.company, p.bullets]), [['Lumen Pay', ['Built self-service refund flow.']], ['Shopline', ['Described the catalogue API.']]], 'порядок мест и пункты — свои');
  assert.deepEqual(applyBank({ places: [{ ...lumen, company: 'Unknown Co' }], coverage: [] }, bank, 'en').places, [], 'ни одного своего места — ответ негодный');
});

test('пустой ответ модели или ответ без своих мест — ошибка, прежнее резюме на месте, причина видна до следующей удачной сборки', async () => {
  const { db, id } = setup();
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  resume.saveDraft(db, id, 'en', doc('прежнее'));
  const build = (answer: unknown) =>
    resume.buildResume({ db, sandboxDir: '', run: async () => ({ kind: 'ok', stdout: JSON.stringify({ structured_output: answer }) }) }, id);
  for (const answer of [{ ...body(''), summary: ' ' }, { ...body('s'), places: [{ ...body('s').places[0], company: 'Unknown Co' }] }, { ...body('s'), places: [] }]) {
    assert.equal((await build(answer)).kind, 'error', JSON.stringify(answer));
    const { status, draft, error } = resume.getView(db, id);
    assert.deepEqual([status, draft?.doc.summary, error], ['ready', 'прежнее', 'пустой ответ сборки резюме']);
  }
  assert.equal((await build(body('новое'))).kind, 'ok');
  assert.deepEqual([resume.getView(db, id).draft?.doc.summary, resume.getView(db, id).error], ['новое', null]);
});

test('сводка: стаж больше, чем в историях, и чисел, которых в них нет, — предупреждение; свои числа — нет', () => {
  const facts = summaryFacts(TWO, new Date('2026-12-15'));
  assert.equal(facts.years, 4, 'январь 2022 — декабрь 2026');
  const warn = (summary: string) => unknownNumbers(summary, facts);
  assert.match(warn('Business Analyst with 20+ years in fintech.')[0], /стаж больше.*полных лет: 4.*20\+ years/);
  assert.match(warn('Аналитик, более 7 лет в платежах.')[0], /7 лет/);
  assert.match(warn('Cut refund time by 40%.')[0], /чисел нет в ваших историях: 40/);
  for (const invented of ['Saved $2M a year.', 'Сэкономил 2 млн ₽.', 'Processed 40k orders.', 'Запустил 2 продукта.', 'Handled 1,200 requests.']) assert.match(warn(invented)[0] ?? '', /чисел нет в ваших историях: (2M|2 млн|40k|2|1,200)$/, invented);
  for (const fine of ['Business Analyst with 4+ years, 2+ years in payments.', 'Migrated 3 services, checks every 5 min.', 'B2B, C4 и ISO27001, поддержка 24/7.', 'Аналитик без цифр.']) assert.deepEqual(warn(fine), [], fine);
  for (const [story, said] of [['3 тыс. запросов', '~3k RPS'], ['1200 заявок', '1,200 requests'], ['1 200 заявок', '1.2k requests'], ['2 млн строк', '2M rows'], ['выросла на 1,5%', 'grew 1.5%']]) assert.deepEqual(unknownNumbers(said, { years: null, numbers: numbersIn(story) }), [], `${said} — то же, что «${story}»`);
  assert.deepEqual(unknownNumbers('20+ years', summaryFacts(BANK.replace('март 2024 — сейчас', 'когда-то'))), [], 'срок неизвестен — сравнивать не с чем');
});

test('история без компании не мешает собрать резюме', () => {
  const { db, id } = setup();
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  setStoriesDoc(db, replaceStoryBlock(BANK, 'PR-91', '### PR-91. Без компании\n\n- **Коротко:** Хакатон.'));
  assert.match(getStoriesDoc(db), /## Без компании/);
  assert.deepEqual(parseBank(getStoriesDoc(db)).map((p) => p.company), ['Lumen Pay']);
  assert.deepEqual(resume.getView(db, id).missing, []);
});

test('«могло устареть»: изменились истории или уровень записи карты; обоснование — нет; резюме прежней версии приложения карта не задевает', () => {
  const { db, id } = setup();
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  const entry = (level: 'have' | 'far', evidence: string) => upsertMapEntry(db, { subject: 'Kafka', kind: 'tool', level, evidence, aliases: null, source: 'seeker', section: 'Инструменты' });
  const stale = () => resume.getView(db, id).draft?.stale;
  entry('have', 'год');
  resume.saveDraft(db, id, 'en', doc('v1'));
  entry('have', 'два года');
  assert.equal(stale(), false, 'обоснование в резюме не попадает');
  entry('far', 'не работал');
  assert.equal(stale(), true, 'навык больше не «есть»');
  db.exec("UPDATE resumes SET data_hash = substr(data_hash, 1, instr(data_hash, '.') - 1)");
  assert.equal(stale(), false, 'собрано до того, как карту стали учитывать');
  setStoriesDoc(db, TWO);
  assert.equal(stale(), true);
});

test('границы названий по местам', () => {
  const real = parseBank(readFileSync(join(import.meta.dirname, '..', 'prototype', 'profile', 'stories.md'), 'utf8'));
  const at = (company: string) => real.find((p) => p.company === company)!;
  assert.deepEqual(real.map((p) => p.company), ['Lumen Pay', 'Shopline', 'Brightsoft', 'Webcraft']);
  assert.ok(real.every((p) => p.official && p.domain && p.bullets.length), 'у каждого места — описание и пункты');
  const cases: [string, string, boolean][] = [
    ['Product Owner', 'Lumen Pay', true],
    ['Senior Business Analyst', 'Lumen Pay', false],
    ['Senior System Analyst', 'Shopline', true],
    ['Lead Business Analyst', 'Shopline', false],
    ['Product Owner', 'Shopline', false],
    ['Business Analyst', 'Brightsoft', true],
    ['Senior Business Analyst', 'Brightsoft', false],
    ['Project Manager', 'Webcraft', false],
    ['Junior System Analyst', 'Webcraft', false],
    ['Junior Analyst', 'Webcraft', true],
  ];
  const junior = { ...at('Lumen Pay'), functions: 'Аналитика', banned: 'Без «Junior» не ставится' };
  assert.deepEqual([titleAllowed('Business Analyst', junior), titleAllowed('Junior Business Analyst', junior)], [false, true]);
  for (const [title, company, ok] of cases) assert.equal(titleAllowed(title, at(company)), ok, `${title} — ${company}`);
});

test('письмо берёт истории резюме первыми — истории по пунктам текущей версии', () => {
  const { db, id } = setup();
  assert.deepEqual(resume.storiesOfResume(db, id), [], 'резюме нет — письмо выбирает само');
  const place = { title: 'Business Analyst', company: 'Lumen Pay', domain: 'payment platform', dates: '' };
  resume.saveDraft(db, id, 'en', resume.withFixed({ summary: 's', places: [{ ...place, bullets: ['Migrated 3 services.', 'Built self-service refund flow.', 'Edited by hand.'] }], skills: [], coverage: [] }, 'en', fixed));
  assert.deepEqual(resume.storiesOfResume(db, id), ['PR-02', 'PR-01'], 'в порядке резюме; правленный вручную пункт истории не даёт');
});

test('даты мест — из периода в историях, на языке резюме, что бы ни ответила модель', async () => {
  for (const [lang, dates] of [['en', 'March 2024 — Present'], ['ru', 'март 2024 — по настоящее время']] as const) {
    const { db, id } = setup();
    repo.updateSettings(db, { resumeHeaders: fixed.resumeHeaders });
    let asked = '';
    const built = await resume.buildResume(
      {
        db, sandboxDir: mkdtempSync(join(tmpdir(), 'jf-res-')),
        run: async (options) => {
          asked = `${options.systemPrompt}\n${JSON.stringify(options.schema)}`;
          return { kind: 'ok', stdout: JSON.stringify({ structured_output: { ...body('s'), places: [{ ...body('s').places[0], dates: 'January 2010 — Present' }] } }) };
        },
      },
      id,
      { lang },
    );
    assert.equal(built.kind, 'ok');
    assert.equal(resume.getView(db, id).draft?.doc.places[0].dates, dates);
    assert.doesNotMatch(asked, /"dates"/, 'дат в ответе модели не просим');
  }
});

test('период читается, как бы его ни записали; не читается — резюме не собирается', () => {
  const withPeriod = (period: string) => parseBank(BANK.replace('март 2024 — сейчас', period))[0];
  const datesOf = (period: string, lang: 'en' | 'ru') => applyBank({ places: body('s').places, coverage: [] }, [withPeriod(period)], lang).places[0].dates;
  const cases: [string, string, string][] = [
    ['октябрь 2025 — по настоящее время', 'October 2025 — Present', 'октябрь 2025 — по настоящее время'],
    ['сентябрь 2023 – июнь 2025', 'September 2023 — June 2025', 'сентябрь 2023 — июнь 2025'],
    ['May 2020 - Mar 2021', 'May 2020 — March 2021', 'май 2020 — март 2021'],
    ['с мая 2020 — сейчас', 'May 2020 — Present', 'май 2020 — по настоящее время'],
    ['2018 — 2019', '2018 — 2019', '2018 — 2019'],
    ['2018-2019', '2018 — 2019', '2018 — 2019'],
    ['2024', '2024', '2024'],
    ['03.2018 — 11.2019', 'March 2018 — November 2019', 'март 2018 — ноябрь 2019'],
  ];
  for (const [period, en, ru] of cases) {
    assert.deepEqual([datesOf(period, 'en'), datesOf(period, 'ru')], [en, ru], period);
  }

  const { db, id } = setup();
  repo.updateSettings(db, { resumeHeaders: fixed.resumeHeaders });
  for (const heading of ['## Lumen Pay', '## Lumen Pay · Business Analyst', '## Lumen Pay · Business Analyst · когда-то']) {
    setStoriesDoc(db, BANK.replace(/^## Lumen Pay.*$/m, heading));
    assert.deepEqual(resume.getView(db, id).missing, ['период работы: Lumen Pay'], `${heading} — раньше даты сочиняла модель`);
  }
  setStoriesDoc(db, BANK.replace(/^## Lumen Pay.*$/m, '## Lumen Pay\n\n- **Для резюме — период:** март 2024 — сейчас'));
  assert.deepEqual(resume.getView(db, id).missing, []);
  assert.equal(resume.bankPreview(db).doc.places[0].dates, 'March 2024 — Present', 'образец в настройках — теми же датами');
});

test('стаж по местам считает приложение — целые годы с «+», вверх не округляется', () => {
  const now = new Date(2026, 10, 10);
  assert.equal(monthsOf('сентябрь 2023 — июнь 2025', now), 21);
  assert.equal(monthsOf('март 2024 — сейчас', now), 32);
  assert.equal(monthsOf('май 2020 — март 2021', now), 10);
  assert.equal(monthsOf('когда-то', now), null);
  const real = parseBank(readFileSync(join(import.meta.dirname, '..', 'prototype', 'profile', 'stories.md'), 'utf8'));
  const block = experienceBlock(real, now);
  assert.match(block, /^- Lumen Pay · март 2024 — сейчас · 32 мес \(2\+ года\) · функции: Бизнес-анализ/m);
  assert.match(block, /^- Brightsoft · январь 2020 — май 2022 · 28 мес \(2\+ года\)/m);
  assert.match(block, /^Всего: 95 мес \(7\+ лет\)$/m);
});

test('сводка — длина и штампы дают предупреждение, обычный текст — нет', () => {
  assert.deepEqual(summaryWarnings('Product Owner with 1+ year in a regulated payments product. I start every feature from its "why".'), []);
  assert.deepEqual(summaryWarnings('Results-driven analyst who leverages data.'), ['штампы: «results-driven», «leverag»']);
  assert.deepEqual(summaryWarnings('Ответственный и коммуникабельный аналитик.'), ['штампы: «ответственн», «коммуникабельн»']);
  assert.match(summaryWarnings('x'.repeat(351))[0], /длиннее 350 символов \(351\)/);
  assert.deepEqual(summaryWarnings('Dynamics 365 integration'), ['штампы: «dynamic»'], 'проверка грубая — только предупреждение');
});

test('сборщик получает стаж по местам, сводка в ответе — последней', async () => {
  const { db, id } = setup();
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  let seen: { prompt: string; required: string[] } | null = null;
  const out = await resume.buildResume(
    {
      db,
      sandboxDir: mkdtempSync(join(tmpdir(), 'jf-res-exp-')),
      run: async (options) => {
        seen = { prompt: options.prompt, required: strings(record(options.schema).required) };
        return { kind: 'ok', stdout: JSON.stringify({ structured_output: body('Business Analyst with 1+ year …') }) };
      },
    },
    id,
  );
  assert.equal(out.kind, 'ok');
  assert.match(seen!.prompt, /<experience>\n- Lumen Pay · март 2024 — сейчас · \d+ мес/);
  assert.equal(seen!.required.at(-1), 'summary');
});

test('имя файла — имя, компания-работодатель, название вакансии; компании нет — без неё', async () => {
  const { fileNameFor } = await import('../src/server/resume-pdf.ts');
  assert.equal(fileNameFor('Alex Demin', 'Senior Business Analyst (Payments)', 'Nordpay'), 'Alex_Demin_Nordpay_Senior_Business_Analyst_Payments.pdf');
  assert.equal(fileNameFor('Алекс Демин', 'Системный аналитик', 'ООО «Альфа»'), 'Алекс_Демин_ООО_Альфа_Системный_аналитик.pdf');
  assert.equal(fileNameFor('Alex Demin', 'System Analyst', null), 'Alex_Demin_System_Analyst.pdf');
});

test('правила резюме — через «Агента» по «да», с отменой; сборщик получает их; резюме «могло устареть»; длина сводки — настройка', async () => {
  const { db, id } = setup();
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  resume.saveDraft(db, id, 'en', doc('first'));
  const dir = mkdtempSync(join(tmpdir(), 'jf-res-rules-'));
  const systems: string[] = [];
  const replies: unknown[] = [
    { reply: 'Предлагаю.', actions: [{ op: 'propose', type: 'resume_rules_set', proposal: null, summary: 'Правила', params_json: JSON.stringify({ rules: ['Сводку начинай с роли и стажа в ней', ' '] }) }] },
    { reply: 'Ничего.', actions: [{ op: 'propose', type: 'resume_rules_set', proposal: null, summary: 'Правила', params_json: JSON.stringify({ rules: ['Сводку начинай с роли и стажа в ней'] }) }] },
  ];
  const deps: agent.AgentDeps = {
    db,
    sandboxDir: dir,
    dataDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null,
    wake: () => undefined,
    run: async (options) => {
      const system = options.systemPrompt!;
      systems.push(system);
      if ('places' in record(record(options.schema).properties)) return { kind: 'ok', stdout: JSON.stringify({ structured_output: body('rebuilt') }) };
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  let out = await agent.sendMessage(deps, null, 'Правила резюме: сводку начинай с роли');
  assert.match(out.conversation.messages.at(-1)!.proposals[0].detail, /Правила резюме · \+ «Сводку начинай с роли и стажа в ней»/);
  assert.ok(systems[0].includes('<resume_rules>\n[]'), 'агент видит текущие правила');
  assert.deepEqual(repo.getSettings(db).resumeRules, [], 'предложение ничего не меняет');
  out = await agent.sendMessage(deps, null, 'Да.');
  const editId = editIdOf(out.conversation.messages.at(-1)!.applied[0]);
  assert.deepEqual(repo.getSettings(db).resumeRules, ['Сводку начинай с роли и стажа в ней'], 'пустые строки отброшены');
  assert.equal(resume.getView(db, id).draft?.stale, true, 'правила изменились — «могло устареть»');

  out = await agent.sendMessage(deps, null, 'Ещё раз то же');
  assert.match(out.conversation.messages.at(-1)!.errors[0], /ничего не меняется/);

  const built = await resume.buildResume({ db, sandboxDir: dir, run: deps.run }, id);
  assert.equal(built.kind, 'ok');
  assert.ok(systems.at(-1)!.includes('<seeker_rules>\n- Сводку начинай с роли и стажа в ней\n</seeker_rules>'), 'сборщик получает правила');

  repo.updateSettings(db, { resumeSummaryMaxChars: 500 });
  assert.equal(resume.getView(db, id).summaryMaxChars, 500);
  await resume.buildResume({ db, sandboxDir: dir, run: deps.run }, id);
  assert.ok(systems.at(-1)!.includes('до 500 символов'), 'длина сводки в инструкции — из настройки');
  assert.deepEqual(summaryWarnings('x'.repeat(400), 500), []);

  await agent.undoEdit(deps, editId);
  assert.deepEqual(repo.getSettings(db).resumeRules, [], 'отмена возвращает прежние правила');
});
