import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';
import * as resume from '../src/server/resume.ts';
import * as agent from '../src/server/agent.ts';
import type { Verdict } from '../src/shared/types.ts';
import { record, strings } from '../src/shared/read.ts';
import { readResumeDoc, summaryWarnings, trimOne } from '../src/shared/resume.ts';
import { setStoriesDoc } from '../src/server/profile.ts';
import { applyBank, experienceBlock, monthsOf, parseBank, titleAllowed } from '../src/server/resume-bank.ts';
import { editIdOf } from './support.ts';

// Резюме под вакансию (08 TP-3b): одно резюме на языке вакансии (RV-03), правка и «Отменить изменения» (RV-08, RV-09),
// «могло устареть» (RV-12); пересборка через «Агента» — resume_build (ADR 0012).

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

function setup(verdict: Verdict = 'ok', title = 'System Analyst') {
  const db = openDb(':memory:');
  migrate(db);
  setStoriesDoc(db, BANK);
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title, company: 'Acme', description: 'REST, SQL, BPMN.', publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict, reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  return { db, id: job.vacancyId };
}

const header = { name: 'A N', city: 'Yerevan', email: 'a@example.com', phone: '', linkedin: '', telegram: '', availability: '', languages: 'English (C1)', education: 'Economics — Demo University' };
const fixed = { resumeHeaders: { en: header, ru: header } };
const body = (summary: string) => ({ summary, places: [{ title: 'System Analyst', company: 'Lumen Pay', domain: 'payment platform', dates: '2025 — Present', bullets: ['Built self-service refund flow.'] }], skills: [], coverage: [] });
const doc = (summary: string) => resume.withFixed(body(summary), 'en', fixed);

test('08 TP-3b: состояния — не к чему собирать, не хватает данных, нет резюме, ошибка, готово, могло устареть', async () => {
  assert.equal(resume.getView(setup('no').db, 1).status, 'not_applicable');

  const { db, id } = setup();
  assert.equal(resume.getView(db, id).status, 'missing', 'без шапки — «Не хватает данных»');
  const out = await resume.buildResume({ db, sandboxDir: mkdtempSync(join(tmpdir(), 'jf-res-')) }, id);
  assert.equal(out.kind, 'error', 'без шапки сборка не стартует (RV-01)');

  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  assert.equal(resume.getView(db, id).status, 'none');

  setStoriesDoc(db, BANK.replace(PLACE, ''));
  assert.deepEqual(resume.getView(db, id).missing, ['описание места работы для резюме: Lumen Pay'], 'RV-01: без описания места — не собирается');
  setStoriesDoc(db, BANK.replace(/- \*\*Пункты резюме:\*\*\n(  .*\n)+/g, ''));
  assert.deepEqual(resume.getView(db, id).missing, ['пункты резюме у историй: Lumen Pay']);
  setStoriesDoc(db, BANK);

  db.prepare("INSERT INTO resumes (vacancy_id, lang, kind, error, created_at, updated_at) VALUES (?, 'en', 'error', 'лимит', 'x', 'x')").run(id);
  assert.equal(resume.getView(db, id).status, 'error');

  resume.saveDraft(db, id, 'en', doc('first'));
  let view = resume.getView(db, id);
  assert.equal(view.status, 'ready');
  assert.equal(view.draft?.stale, false);
  assert.equal(view.draft?.doc.education, 'Economics — Demo University', 'RS-14: строка образования — из шапки в настройках');

  repo.updateSettings(db, { resumeHeaders: { en: { ...header, city: 'Batumi' }, ru: null } });
  view = resume.getView(db, id);
  assert.equal(view.draft?.stale, true, 'RV-12: шапка изменилась — «могло устареть»');
});

test('08 RV-03, RV-09: язык — язык вакансии; пересобрали на другом — правленное руками возвращает стрелка, вместе с языком', async () => {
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

test('08 RV-08, RV-09: история версий — сборки и правки, назад и вперёд, новая правка обрезает «будущее», последние 10', () => {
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

test('08 RV-09: сбой посреди записи не оставляет резюме без текущей версии, а блок — без причины ошибки', async () => {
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

test('08 RV-08: содержимое резюме — только целиком и нужного вида; старое без строк «Языки» и «Образование» годится', () => {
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

test('ADR 0012: «Агент» пересобирает резюме сразу — resume_build с пожеланием; без вакансии — нельзя', async () => {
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

test('08 RV-05: подгонка под страницу убирает последний пункт у места с наибольшим числом пунктов, у каждого места — хотя бы один', () => {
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

test('19 RS-01, RS-08…RS-12, RS-16: выбор модели проверяется по банку пунктов', () => {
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

test('19 RS-08, RS-09: границы названий по местам', () => {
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
  for (const [title, company, ok] of cases) assert.equal(titleAllowed(title, at(company)), ok, `${title} — ${company}`);
});

test('08 RV-13: письмо берёт истории резюме первыми — истории по пунктам текущей версии', () => {
  const { db, id } = setup();
  assert.deepEqual(resume.storiesOfResume(db, id), [], 'резюме нет — письмо выбирает само');
  const place = { title: 'Business Analyst', company: 'Lumen Pay', domain: 'payment platform', dates: '' };
  resume.saveDraft(db, id, 'en', resume.withFixed({ summary: 's', places: [{ ...place, bullets: ['Migrated 3 services.', 'Built self-service refund flow.', 'Edited by hand.'] }], skills: [], coverage: [] }, 'en', fixed));
  assert.deepEqual(resume.storiesOfResume(db, id), ['PR-02', 'PR-01'], 'в порядке резюме; правленный вручную пункт истории не даёт');
});

test('19 RS-09: даты мест — из периода в историях, на языке резюме, что бы ни ответила модель', async () => {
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

test('19 RS-09: период читается, как бы его ни записали; не читается — резюме не собирается', () => {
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

test('19 RS-06: стаж по местам считает приложение — целые годы с «+», вверх не округляется', () => {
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

test('19 RS-06: сводка — длина и штампы дают предупреждение, обычный текст — нет', () => {
  assert.deepEqual(summaryWarnings('Product Owner with 1+ year in a regulated payments product. I start every feature from its "why".'), []);
  assert.deepEqual(summaryWarnings('Results-driven analyst who leverages data.'), ['штампы: «results-driven», «leverag»']);
  assert.deepEqual(summaryWarnings('Ответственный и коммуникабельный аналитик.'), ['штампы: «ответственн», «коммуникабельн»']);
  assert.match(summaryWarnings('x'.repeat(351))[0], /длиннее 350 символов \(351\)/);
  assert.deepEqual(summaryWarnings('Dynamics 365 integration'), ['штампы: «dynamic»'], 'проверка грубая — только предупреждение');
});

test('08 RV-04: сборщик получает стаж по местам, сводка в ответе — последней', async () => {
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

test('08 RV-10: имя файла — имя, компания-работодатель, название вакансии; компании нет — без неё', async () => {
  const { fileNameFor } = await import('../src/server/resume-pdf.ts');
  assert.equal(fileNameFor('Alex Demin', 'Senior Business Analyst (Payments)', 'Nordpay'), 'Alex_Demin_Nordpay_Senior_Business_Analyst_Payments.pdf');
  assert.equal(fileNameFor('Алекс Демин', 'Системный аналитик', 'ООО «Альфа»'), 'Алекс_Демин_ООО_Альфа_Системный_аналитик.pdf');
  assert.equal(fileNameFor('Alex Demin', 'System Analyst', null), 'Alex_Demin_System_Analyst.pdf');
});

test('19 RS-18: правила резюме — через «Агента» по «да», с отменой; сборщик получает их; резюме «могло устареть»; длина сводки — настройка', async () => {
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
  assert.equal(resume.getView(db, id).draft?.stale, true, 'RV-12: правила изменились — «могло устареть»');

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
