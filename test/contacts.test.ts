import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as applications from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import {
  buildContactPrompt,
  personKeys,
  getCompanyPeople,
  needsTelegramReveal,
  saveCompanyPeople,
  searchForVacancy,
  telegramFrom,
  validatePeople,
} from '../src/server/contacts.ts';
import { buildArgs } from '../src/server/analysis/claude.ts';
import { companyBase, linkedinSearchLinks } from '../src/web/linkedin.ts';
import { launches } from './fake-claude.ts';
import { byText } from './support.ts';

type RawPerson = Parameters<typeof validatePeople>[0][number];

const person = (overrides: RawPerson = {}): RawPerson => ({
  name: 'Анна Смирнова',
  role: 'IT Recruiter',
  priority: 2,
  why: 'IT-рекрутер компании',
  linkedin_url: 'https://www.linkedin.com/in/anna',
  email: null,
  email_kind: null,
  email_evidence_url: null,
  email_pattern: null,
  source_url: 'https://www.google.com/search?q=acme+recruiter',
  confidence: 'medium',
  ...overrides,
});

test('без ссылки на источник человек отбрасывается, список — сначала рекрутер вакансии', () => {
  const { people, dropped } = validatePeople([
    person({ name: 'Без источника', source_url: '' }),
    person({ name: 'Выдуманная ссылка', source_url: 'linkedin anna' }),
    person({ name: 'HRBP', priority: 4 }),
    person({ name: 'Рекрутер вакансии', priority: 1 }),
  ]);
  assert.equal(dropped, 2);
  assert.deepEqual(
    people.map((p) => p.name),
    ['Рекрутер вакансии', 'HRBP'],
  );
});

test('почта — опубликованная со ссылкой, угаданная — только с образцом и шаблоном', () => {
  const { people } = validatePeople([
    person({ name: 'Опубликованная', email: 'hr@acme.example', email_kind: 'published', email_evidence_url: 'https://acme.example/careers' }),
    person({ name: 'Угаданная', email: 'anna.s@acme.example', email_kind: 'guessed', email_evidence_url: 'https://acme.example/team', email_pattern: 'имя.ф@acme.example' }),
    person({ name: 'Угаданная без шаблона', email: 'anna.s@acme.example', email_kind: 'guessed', email_evidence_url: 'https://acme.example/team' }),
    person({ name: 'Без ссылки', email: 'hr@acme.example', email_kind: 'published', email_evidence_url: null }),
    person({ name: 'Не почта', email: 'не знаю', email_kind: 'published', email_evidence_url: 'https://acme.example' }),
  ]);
  assert.deepEqual(
    people.map((p) => [p.name, p.email, p.emailKind]),
    [
      ['Опубликованная', 'hr@acme.example', 'published'],
      ['Угаданная', 'anna.s@acme.example', 'guessed'],
      ['Угаданная без шаблона', null, null],
      ['Без ссылки', null, null],
      ['Не почта', null, null],
    ],
  );
  assert.equal(people[1].emailPattern, 'имя.ф@acme.example');
});

test('кандидаты хранятся по компании — «ООО Acme» и «Acme» одна компания', () => {
  const db = openDb(':memory:');
  migrate(db);
  const { people } = validatePeople([person()]);
  saveCompanyPeople(db, 'ООО Acme', { people, notes: 'нашёл одного', durationMs: 1000 }, 'sonnet');
  const cached = getCompanyPeople(db, 'Acme');
  assert.equal(cached?.people.length, 1);
  assert.equal(cached?.notes, 'нашёл одного');
  assert.equal(getCompanyPeople(db, null), null);
});

test('«Искать ещё» дополняет список — прежние остаются, найденный снова обновляется', () => {
  const db = openDb(':memory:');
  migrate(db);
  const first = validatePeople([
    person({ name: 'Анна Смирнова', email: 'anna@acme.example', email_kind: 'published', email_evidence_url: 'https://acme.example/office' }),
    person({ name: 'Олег', linkedin_url: 'https://pl.linkedin.com/in/oleg-k', role: 'Recruiter' }),
  ]).people;
  saveCompanyPeople(db, 'Acme', { people: first, notes: 'первый', durationMs: 1, companyLinkedinUrl: 'https://www.linkedin.com/company/acme' }, 'sonnet');

  // Второй поиск: Олег найден снова по другой ссылке того же профиля, без почты Анны; плюс новый человек.
  const second = validatePeople([
    person({ name: 'Oleg K.', linkedin_url: 'https://www.linkedin.com/in/oleg-k/', role: 'Senior IT Recruiter', confidence: 'high' }),
    person({ name: 'Анна Смирнова', email: null, why: 'нашлась снова' }),
    person({ name: 'Мария', linkedin_url: 'https://www.linkedin.com/in/maria', priority: 1 }),
  ]).people;
  saveCompanyPeople(db, 'Acme', { people: second, notes: 'второй', durationMs: 1, companyLinkedinUrl: null }, 'sonnet');

  const cached = getCompanyPeople(db, 'Acme')!;
  assert.equal(cached.notes, 'второй');
  assert.equal(cached.companyLinkedinUrl, 'https://www.linkedin.com/company/acme', 'страница компании не теряется');
  assert.deepEqual(
    cached.people.map((p) => [p.name, p.role, p.email]).sort(byText),
    [
      ['Oleg K.', 'Senior IT Recruiter', null],
      ['Мария', 'IT Recruiter', null],
      ['Анна Смирнова', 'IT Recruiter', 'anna@acme.example'],
    ].sort(byText),
  );
  const anna = cached.people.find((p) => p.name === 'Анна Смирнова');
  assert.deepEqual([anna?.emailKind, anna?.emailEvidenceUrl], ['published', 'https://acme.example/office'], 'почта остаётся вместе со своим видом и источником');
});

test('показ hirify — только когда зовут в Telegram, а ника нет; ник берётся из ответа любого вида', () => {
  assert.equal(needsTelegramReveal('Резюме присылайте в Telegram', null), true);
  assert.equal(needsTelegramReveal('Пишите в тг', null), true);
  assert.equal(needsTelegramReveal('Пишите в Telegram @hr_anna', '@hr_anna'), false);
  assert.equal(needsTelegramReveal('Откликайтесь на сайте', null), false);
  assert.equal(telegramFrom({ apply_url: 'https://t.me/hr_anna' }), '@hr_anna');
  assert.equal(telegramFrom({ contact: 'Telegram: @Recruiter_42' }), '@Recruiter_42');
  assert.equal(telegramFrom({ form: 'https://acme.example/apply' }), null);
});

test('у поиска — только веб-инструменты, заранее разрешённые; у анализа — никаких', () => {
  const settings = { claudeModel: 'sonnet', claudeEffort: 'medium' };
  const search = buildArgs(settings, 'prompt.txt', {}, ['WebSearch', 'WebFetch']);
  assert.equal(search[search.indexOf('--tools') + 1], 'WebSearch,WebFetch');
  assert.equal(search[search.indexOf('--allowedTools') + 1], 'WebSearch,WebFetch');
  const analysis = buildArgs(settings, 'prompt.txt');
  assert.equal(analysis[analysis.indexOf('--tools') + 1], '');
  assert.equal(analysis.includes('--allowedTools'), false);
});

test('в промпте поиска нет данных соискателя — только вакансия', () => {
  const prompt = buildContactPrompt({
    company: 'Acme',
    title: 'Системный аналитик',
    country: 'Армения',
    publisher: 'agency',
    agencyClient: 'Bank',
    sourceUrl: 'https://hirify.me/jobs/1',
    excerpt: 'Текст вакансии',
  });
  assert.match(prompt, /Компания: Acme \(агентство\)/);
  assert.match(prompt, /Клиент агентства: Bank/);
  assert.doesNotMatch(prompt, /карта|резюме|proximity/i);
});

test('один человек в разных поисках: ключи по профилю LinkedIn, почте и имени', () => {
  const a = personKeys({ name: 'Анна  Смирнова', linkedinUrl: 'https://pl.linkedin.com/in/anna-s?trk=x', email: 'A@acme.example' });
  assert.deepEqual(a, ['in:anna-s', 'email:a@acme.example', 'name:анна смирнова']);
});

test('ссылки поиска LinkedIn — внутри компании, если страница известна, иначе общий поиск по роли и компании', () => {
  assert.equal(companyBase('https://pl.linkedin.com/company/andersen-lab/people/?x=1'), 'https://pl.linkedin.com/company/andersen-lab');
  assert.equal(companyBase('https://example.com/acme'), null);

  const inside = linkedinSearchLinks('Andersen', 'https://www.linkedin.com/company/andersen-lab/about', ['head of analysis']);
  assert.deepEqual(
    inside.map((l) => l.label),
    ['Рекрутеры', 'Talent Acquisition', 'HR Business Partner', 'Нанимающий менеджер: head of analysis'],
  );
  assert.equal(inside[0].url, 'https://www.linkedin.com/company/andersen-lab/people/?keywords=recruiter');

  const global = linkedinSearchLinks('ООО «Ромашка»', null);
  assert.equal(
    global[1].url,
    `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent('talent acquisition ООО «Ромашка»')}`,
  );
});

test('поиск людей: компания неизвестна — Claude не запускается; найденные люди в «Кому написали» сами не попадают', async () => {
  const ANSWER = { is_error: false, result: '', usage: {}, structured_output: { company_linkedin_url: null, people: [person()], notes: '' } };
  for (const [company, agencyClient, runs] of [[null, null, 0], [null, 'Redwood', 1], ['Acme', null, 1]] as const) {
    const db = openDb(':memory:');
    migrate(db);
    ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'BA', company, description: 'Нужен SQL. '.repeat(20), publishedAt: null });
    const [{ vacancyId, ...job }] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, { vacancyId, ...job }, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1, details: { facts: { agencyClient } } });
    applications.apply(db, vacancyId, []);
    let refused = '';
    const { calls } = await launches((sandboxDir) => searchForVacancy({ db, sandboxDir }, vacancyId, repo.getSettings(db)).catch((error) => (refused = String(error))), ANSWER);
    assert.equal(calls.length, runs, `компания ${company}, клиент ${agencyClient}`);
    if (!runs) assert.match(refused, /компания неизвестна/);
    else assert.equal(getCompanyPeople(db, company ?? agencyClient)?.people.length, 1);
    assert.deepEqual(repo.contactsOf(db, vacancyId), [], 'кому писать, решает человек');
  }
});
