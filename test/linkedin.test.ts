import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrate, openDb } from '../src/server/db.ts';
import { runCheck } from '../src/server/collector.ts';
import { Worker } from '../src/server/worker.ts';
import * as repo from '../src/server/repo.ts';
import { checkTitle } from '../src/server/titles.ts';
import { DEFAULT_ROLE, sanitizeRole } from '../src/shared/role.ts';
import type { Role } from '../src/shared/role.ts';
import { hintsFromHeader, parseAgo } from '../src/server/sources/linkedin-page.ts';
import { extractPrefilterPrompt } from '../src/server/analysis/prefilter.ts';
import type { Prefilter, PrefilterOutcome } from '../src/server/analysis/prefilter.ts';
import type { Analyzer, AnalysisInput } from '../src/server/analysis/types.ts';
import type { SourceModule } from '../src/server/sources/types.ts';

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

// Роль — данные профиля (06 раздел 6b); в тестах — демо-роль макета.
const ROLE: Role = { ...DEFAULT_ROLE, ...sanitizeRole(JSON.parse(readFileSync('prototype/profile/role.json', 'utf8'))) };

test('06 раздел 1: целевые названия, стоп-слова TR-01, стоп-слова грейда TR-02 — только по флагу', () => {
  assert.equal(checkTitle('Senior Business Systems Analyst', ROLE, { gradeStop: true }).kind, 'target');
  assert.equal(checkTitle('Supply Chain Analyst', ROLE, { gradeStop: true }).kind, 'none');
  assert.deepEqual(checkTitle('Бизнес-аналитик 1С', ROLE, { gradeStop: false }), { kind: 'stop', word: 'аналитик 1с', grade: false });
  assert.deepEqual(checkTitle('Business/System Analyst Intern', ROLE, { gradeStop: true }), { kind: 'stop', word: 'intern', grade: true });
  // Без целевого названия — шум выдачи, стоп-слова не применяются (живой прогон 2026-11-06).
  assert.equal(checkTitle('Junior Sales Operations Officer', ROLE, { gradeStop: true }).kind, 'none');
  assert.equal(checkTitle('Revenue Management Trainee / Intern', ROLE, { gradeStop: true }).kind, 'none');
  // hirify: грейд отбирают фильтры, TR-02 не применяется.
  assert.equal(checkTitle('Junior Business Analyst', ROLE, { gradeStop: false }).kind, 'target');
  // «intern» — по слову: International и Internal не задеваются.
  assert.equal(checkTitle('Business Analyst, International Payments', ROLE, { gradeStop: true }).kind, 'target');
  assert.equal(checkTitle('Internal Systems Analyst', ROLE, { gradeStop: true }).kind, 'target');
  // RL-04: соискатель берёт Junior — слова грейда не отсеивают; целевых названий нет — отбора по названию нет.
  assert.equal(checkTitle('Junior Business Analyst', { ...ROLE, juniorStop: false }, { gradeStop: true }).kind, 'target');
  assert.deepEqual(checkTitle('Line Cook', DEFAULT_ROLE, { gradeStop: true }), { kind: 'target', match: '' });
});

test('LinkedIn: дата из «N days ago» и подсказки из верха страницы', () => {
  const now = Date.parse('2026-11-06T12:00:00Z');
  assert.equal(parseAgo('Belgrade Metropolitan Area · 2 days ago · 61 people clicked apply', now), '2026-11-04T12:00:00.000Z');
  assert.equal(parseAgo('5 hours ago', now), '2026-11-06T07:00:00.000Z');
  assert.equal(parseAgo('Reposted', now), null);
  const hints = hintsFromHeader(['Chip Card', 'Business Analyst', 'Belgrade Metropolitan Area · 2 days ago · 61 people clicked apply', 'On-site', 'Full-time'], {
    id: '1', title: 'Business Analyst', company: 'Chip Card', location: null, posted: null,
  });
  assert.deepEqual(hints, { location: 'Belgrade Metropolitan Area', workplace: 'On-site', employment: 'Full-time' });
});

test('06 PF-06: инструкция отсева читается из 06 и содержит закрытый список', () => {
  const prompt = extractPrefilterPrompt(readFileSync('rules/vacancy.md', 'utf8'));
  assert.ok(prompt);
  for (const factor of ['citizenship', 'remote_country', 'office_country', 'language', 'grade']) assert.match(prompt!, new RegExp(factor));
});

test('ADR 0014: отсеянная по названию — сразу в «Отсеянные · по правилу», без анализа; источник не ждёт другой', async () => {
  const db = freshDb();
  let release: () => void = () => undefined;
  const slow: SourceModule = {
    id: 'linkedin',
    name: 'LinkedIn',
    prefilter: true,
    gradeUnfiltered: true,
    async fetch() {
      await new Promise<void>((r) => (release = r));
      return [
        { externalId: '1', url: 'u1', title: 'Business Analyst', company: 'A', description: TEXT, publishedAt: null },
        { externalId: '2', url: 'u2', title: 'BA Intern', company: 'B', description: 'BA Intern\nB', publishedAt: null, ruleRejection: { requirement: 'название: intern', quote: 'BA Intern' } },
      ];
    },
  };
  const fast: SourceModule = { id: 'hirify', name: 'hirify', async fetch() { return [{ externalId: 'h1', url: 'h', title: 'Системный аналитик', company: 'C', description: TEXT + ' hirify', publishedAt: null }]; } };
  const done = runCheck(db, [slow, fast]);
  // hirify сохранён, пока LinkedIn ещё собирает (05 DS-08).
  for (let i = 0; i < 50 && repo.findPublication(db, 'hirify', 'h1') === undefined; i++) await new Promise((r) => setTimeout(r, 2));
  assert.ok(repo.findPublication(db, 'hirify', 'h1'));
  release();
  const results = await done;
  const li = results.find((r) => r.sourceId === 'linkedin')!;
  assert.equal(li.newCount, 1);
  assert.equal(li.ruleRejected, 1);
  const rejected = repo.listVacancies(db, 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].verdict, 'stop');
  assert.equal(repo.countJobs(db).pending, 2);
});

test('06 раздел 9 и GR-01: отсев дешёвой моделью и пометка грейда — только у источника с флагами', async () => {
  const db = freshDb();
  const sources: SourceModule[] = [
    { id: 'linkedin', name: 'LinkedIn', prefilter: true, gradeUnfiltered: true, async fetch() { return [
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
  const analyzer: Analyzer = { name: 'test', async analyze(input) { analyzed.push(input); return { kind: 'ok', verdict: 'match', reasons: [], model: null }; } };
  const worker = new Worker(db, {
    analyzer,
    prefilter,
    sourceFlags: { linkedin: { prefilter: true, gradeUnfiltered: true } },
    retryDelayMs: () => 0,
  });
  worker.stop();
  await drain(worker);

  assert.deepEqual(prefiltered.sort(), ['Business Analyst', 'Systems Analyst']);
  assert.equal(analyzed.length, 2);
  const li = analyzed.find((a) => a.title === 'Systems Analyst')!;
  const hi = analyzed.find((a) => a.title === 'Бизнес-аналитик')!;
  assert.match(li.description, /^Грейд источником не отобран\./);
  assert.doesNotMatch(hi.description, /Грейд источником/);
  const rejected = repo.listVacancies(db, 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].title, 'Business Analyst');
  assert.equal(rejected[0].verdict, 'stop');
});
