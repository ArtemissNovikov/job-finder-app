import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrate, openDb } from '../src/server/db.ts';
import { runCheck } from '../src/server/collector.ts';
import type { TitleScreen } from '../src/server/analysis/title-screen.ts';
import { Worker } from '../src/server/worker.ts';
import * as repo from '../src/server/repo.ts';
import { DEFAULT_ROLE, sanitizeRole } from '../src/shared/role.ts';
import type { Role } from '../src/shared/role.ts';
import { hintsFromHeader, parseAgo, readJobInPage } from '../src/server/sources/linkedin-page.ts';
import { PREFILTER_SCHEMA, extractPrefilterPrompt } from '../src/server/analysis/prefilter.ts';
import type { Prefilter, PrefilterOutcome } from '../src/server/analysis/prefilter.ts';
import type { Analyzer, AnalysisInput } from '../src/server/analysis/types.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import { refusalKind } from '../src/shared/types.ts';

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

const TEXT = 'We are looking for a Business Analyst. Requirements: 3+ years of BA experience, BPMN, SQL, fluent English. Office in Belgrade.';

async function drain(worker: Worker, steps = 6) {
  for (let i = 0; i < steps; i++) {
    worker.step();
    while (worker.inFlight > 0) await new Promise((r) => setTimeout(r, 1));
  }
}

// Роль — данные профиля; в тестах — демо-роль макета.
const ROLE: Role = { ...DEFAULT_ROLE, ...sanitizeRole(JSON.parse(readFileSync('prototype/profile/role.json', 'utf8'))) };

test('знакомые человека на странице вакансии LinkedIn в описание не попадают', (t) => {
  const lines = ['Business Analyst', 'Belgrade · 3 hours ago · 10 applicants', 'People you can reach out to', 'Anna Petrova worked at Lumen Pay with you', 'Show all', 'About the job', 'We need SQL and BPMN.', 'Meet the hiring team', 'Ivan Orlov'];
  const page = globalThis as { document?: unknown };
  page.document = { querySelector: () => ({ innerText: lines.join('\n') }) };
  t.after(() => delete page.document);
  assert.deepEqual(readJobInPage(), { description: 'We need SQL and BPMN.', header: lines.slice(0, 2) });
  const russian = ['Бизнес-аналитик', 'Белград', 'Люди, к которым можно обратиться', 'Анна Петрова', 'Об этой вакансии', 'Нужен SQL.', 'Познакомьтесь с командой: нас пятеро.', 'Познакомьтесь с командой по найму', 'Иван Орлов'];
  lines.splice(0, lines.length, ...russian);
  assert.deepEqual(readJobInPage(), { description: 'Нужен SQL.\nПознакомьтесь с командой: нас пятеро.', header: russian.slice(0, 2) });
});

test('LinkedIn: дата из «N days ago» и подсказки из верха страницы', () => {
  const now = Date.parse('2026-11-06T12:00:00Z');
  assert.equal(parseAgo('Belgrade Metropolitan Area · 2 days ago · 61 people clicked apply', now), '2026-11-04T12:00:00.000Z');
  assert.equal(parseAgo('5 hours ago', now), '2026-11-06T07:00:00.000Z');
  assert.equal(parseAgo('Reposted', now), null);
  const hints = hintsFromHeader(['Chip Card', 'Business Analyst', 'Belgrade Metropolitan Area · 2 days ago · 61 people clicked apply', 'On-site', 'Full-time'], { location: null });
  assert.deepEqual(hints, { location: 'Belgrade Metropolitan Area', workplace: 'On-site', employment: 'Full-time' });
});

test('инструкция отсева читается из 06 и содержит закрытый список', () => {
  const prompt = extractPrefilterPrompt(readFileSync('rules/vacancy.md', 'utf8'));
  assert.ok(prompt);
  // Три основания блока условий — и в инструкции, и в схеме ответа.
  for (const factor of ['banned_country', 'language', 'text_language']) assert.match(prompt, new RegExp(`${factor} — `));
  assert.deepEqual(PREFILTER_SCHEMA.properties.factor.enum, ['banned_country', 'language', 'text_language', null]);
  // Гражданство, удалёнка из чужой страны, грейд и прочее — не дело отсева.
  for (const factor of ['citizenship', 'remote_country', 'office_country', 'grade', 'other']) assert.doesNotMatch(prompt, new RegExp(`${factor} —`)); // прежние основания отсева
});

test('отсеянная по названию — не вакансия, а строка списка «по названию»; источник не ждёт другой', async () => {
  const db = freshDb();
  repo.updateSettings(db, { role: ROLE });
  // Подставная модель отбора: стажировку отсекает по грейду.
  const titleScreen: TitleScreen = {
    async screen(titles) {
      return { kind: 'ok', model: 'haiku', verdicts: titles.map((t) => (/intern/i.test(t) ? { decision: 'drop_grade', role: 'Бизнес- и системный аналитик', grade: 'Intern' } : { decision: 'keep', role: null, grade: null })) };
    },
  };
  let release: () => void = () => undefined;
  const slow: SourceModule = {
    id: 'linkedin',
    name: 'LinkedIn',
    prefilter: true,
    async fetch(context) {
      await new Promise<void>((r) => (release = r));
      // Как настоящий источник: карточки → отбор по названию → тексты только взятых.
      const cards = [
        { externalId: '1', title: 'Business Analyst', company: 'A', url: 'u1' },
        { externalId: '2', title: 'BA Intern', company: 'B', url: 'u2' },
      ];
      const kept = await context.screenTitles(cards, 50);
      return kept.map((c) => ({ externalId: c.externalId, url: c.url!, title: c.title, company: c.company, description: TEXT, publishedAt: null }));
    },
  };
  const fast: SourceModule = { id: 'hirify', name: 'hirify', async fetch() { return [{ externalId: 'h1', url: 'h', title: 'Системный аналитик', company: 'C', description: TEXT + ' hirify', publishedAt: null }]; } };
  const done = runCheck(db, [slow, fast], titleScreen);
  // hirify сохранён, пока LinkedIn ещё собирает.
  for (let i = 0; i < 50 && repo.findPublication(db, 'hirify', 'h1') === undefined; i++) await new Promise((r) => setTimeout(r, 2));
  assert.ok(repo.findPublication(db, 'hirify', 'h1'));
  release();
  const results = await done;
  const li = results.find((r) => r.sourceId === 'linkedin')!;
  assert.equal(li.newCount, 1);
  assert.equal(li.titleDropped, 1);
  assert.equal(repo.listVacancies(db, 'rejected').length, 0, 'отсеянная по названию в реестр не попадает');
  assert.deepEqual(repo.listTitleDropped(db).map((r) => [r.sourceId, r.title, r.decision, r.grade]), [['linkedin', 'BA Intern', 'drop_grade', 'Intern']]);
  assert.ok(repo.isSeen(db, 'linkedin', '2'), 'отсеянная запомнена как виденная');
  assert.equal(repo.countJobs(db).pending, 2);
});

test('отсев дешёвой моделью — только у источника с флагом; пометки грейда нет ни у кого', async () => {
  const db = freshDb();
  const sources: SourceModule[] = [
    { id: 'linkedin', name: 'LinkedIn', prefilter: true, async fetch() { return [
      { externalId: '1', url: 'u1', title: 'Business Analyst', company: 'A', description: TEXT + ' Fluent Serbian required.', publishedAt: null },
      { externalId: '2', url: 'u2', title: 'Systems Analyst', company: 'B', description: TEXT + ' Payments domain.', publishedAt: null },
    ]; } },
    { id: 'hirify', name: 'hirify', async fetch() { return [{ externalId: 'h1', url: 'h', title: 'Бизнес-аналитик', company: 'C', description: TEXT + ' Банк.', publishedAt: null }]; } },
  ];
  await runCheck(db, sources);

  const prefiltered: string[] = [];
  const prefilter: Prefilter = {
    async check(input): Promise<PrefilterOutcome> {
      prefiltered.push(input.title);
      return input.description.includes('Serbian')
        ? { kind: 'ok', stop: true, factor: 'language', quote: 'Fluent Serbian required.', reason: 'нужен сербский', model: 'haiku', durationMs: 1 }
        : { kind: 'ok', stop: false, factor: null, quote: null, reason: 'нет стоп-факторов', model: 'haiku', durationMs: 1 };
    },
  };
  const analyzed: AnalysisInput[] = [];
  const analyzer: Analyzer = { name: 'test', async analyze(input) { analyzed.push(input); return { kind: 'ok', verdict: 'ok', reasons: [], model: null }; } };
  const worker = new Worker(db, {
    analyzer,
    prefilter,
    sourceFlags: { linkedin: { prefilter: true } },
    retryDelayMs: () => 0,
  });
  worker.stop();
  await drain(worker);

  assert.deepEqual(prefiltered.sort(), ['Business Analyst', 'Systems Analyst']);
  assert.equal(analyzed.length, 2);
  const li = analyzed.find((a) => a.title === 'Systems Analyst')!;
  const hi = analyzed.find((a) => a.title === 'Бизнес-аналитик')!;
  // Роль и грейд анализ оценивает у всех источников по таблице ролей — текст вакансии уходит как есть.
  assert.ok(li.description.startsWith(TEXT));
  assert.ok(hi.description.startsWith(TEXT));
  const rejected = repo.listVacancies(db, 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].title, 'Business Analyst');
  assert.equal(rejected[0].verdict, 'no');
  const [reason] = rejected[0].reasons;
  assert.deepEqual([rejected[0].reasons.length, reason.level, refusalKind(reason), reason.quote, reason.requirement], [1, 'refusal', 'condition', 'Fluent Serbian required.', 'обязательный язык: нужен сербский'], 'на карточке — отказ по условию с причиной и цитатой, а не «по опыту»');
});
