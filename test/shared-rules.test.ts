import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';
import * as app from '../src/server/applications.ts';
import * as interviews from '../src/server/interviews.ts';
import { buildApp } from '../src/server/app.ts';
import { RECHECK_STATUSES, VERDICTS, contactCompany, isPositiveVerdict, toVerdict, verdictOf, verdictStatus } from '../src/shared/types.ts';
import type { AppState } from '../src/shared/types.ts';
import { googleLink } from '../src/shared/calendar.ts';
import { countOf, plural } from '../src/shared/text.ts';
import { daysSince, ddmm, isoDate } from '../src/shared/time.ts';
import { idleWorker } from './support.ts';

// Правила, которые раньше были переписаны в нескольких местах, — теперь одни на сервер и интерфейс.

test('вердикт: «Подходит» и «Подходит с оговорками» — «К решению», «Не подходит» — «Отсеянные»; перепроверяются только они', () => {
  assert.deepEqual(VERDICTS, ['ok', 'caveats', 'no']);
  assert.deepEqual(VERDICTS.map(isPositiveVerdict), [true, true, false]);
  assert.deepEqual(VERDICTS.map(verdictStatus), ['to_decide', 'to_decide', 'rejected']);
  // Вердикт — по худшему уровню причин, оговорки не суммируются.
  assert.equal(verdictOf([]), 'ok');
  assert.equal(verdictOf([{ level: 'covered' }, { level: 'caveat' }, { level: 'caveat' }]), 'caveats');
  assert.equal(verdictOf([{ level: 'caveat' }, { level: 'refusal' }]), 'no');
  // Прежние четыре значения читаются как три — для слов из старых разговоров.
  assert.deepEqual(['match', 'weak_gap', 'strong_gap', 'stop', 'no', 'иное', null, 'constructor', 'toString'].map(toVerdict), ['ok', 'caveats', 'no', 'no', 'no', null, null, null, null]);
  assert.equal(isPositiveVerdict(null), false);
  assert.deepEqual(RECHECK_STATUSES, ['to_decide', 'rejected']);
});

test('склонение по числу, дни, даты в поясе соискателя, компания для поиска контактов', () => {
  assert.deepEqual([1, 2, 5, 11, 12, 21, 22, 111, 114].map((n) => plural(n, 'вопрос', 'вопроса', 'вопросов')), [
    'вопрос', 'вопроса', 'вопросов', 'вопросов', 'вопросов', 'вопрос', 'вопроса', 'вопросов', 'вопросов',
  ]);
  assert.equal(countOf(3, 'реплика', 'реплики', 'реплик'), '3 реплики');
  const now = Date.parse('2026-11-22T12:00:00Z');
  assert.equal(daysSince('2026-11-20T13:00:00Z', now), 1);
  // 22:30 UTC — в Москве уже следующий день.
  const late = new Date('2026-11-21T22:30:00Z');
  assert.deepEqual([isoDate(late, 'Europe/Moscow'), ddmm(late, 'Europe/Moscow'), isoDate(late, 'Europe/London')], ['2026-11-22', '22.11', '2026-11-21']);
  const db = openDb(':memory:');
  migrate(db);
  const { row } = app.getCard(db, vacancy(db, 1, 'Acme'));
  const facts = { language: null, roleType: null, grade: null, teamLeadRequired: null, workFormat: null, country: null, remoteRestriction: null, relocation: null, salary: null, publisher: null, contact: null };
  const card = (company: string | null, agencyClient: string | null) => ({
    row: { ...row, company },
    details: { summary: null, facts: { ...facts, agencyClient }, mapProposals: [], model: null, effort: null, durationMs: null },
  });
  assert.equal(contactCompany(card('Acme', 'Клиент')), 'Acme');
  assert.equal(contactCompany(card(null, 'Клиент')), 'Клиент');
});

function vacancy(db: ReturnType<typeof openDb>, n: number, company: string) {
  ingest(db, 'demo', { externalId: String(n), url: `https://example.com/${n}`, title: `Аналитик ${n}`, company, description: `Вакансия ${n}: обязанности и условия, текст ${n}.`, publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  return job.vacancyId;
}

test('дата прежнего отклика — в поясе соискателя, а не в UTC', () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { timeZone: 'Europe/Moscow' });
  const first = vacancy(db, 1, 'ООО Acme');
  app.apply(db, first, []);
  db.prepare("UPDATE status_events SET at = '2026-11-21T22:30:00.000Z' WHERE vacancy_id = ? AND status = 'applied'").run(first);
  const second = vacancy(db, 2, 'Acme');
  assert.match(app.applyWarnings(db, second).map((w) => w.text).join(' '), /от 22\.11/);
});

test('число «Календаря» — те же интервью, что «Ближайшие»; идущее сейчас — тоже', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const id = vacancy(db, 1, 'Acme');
  app.apply(db, id, []);
  const base = { vacancyId: id, durationMin: 60, employerTz: 'Europe/Moscow', link: null, inCalendar: false, interviewId: null };
  interviews.saveInterview(db, { ...base, stage: 'screen', startsAt: new Date(Date.now() - 10 * 60_000) }); // идёт сейчас
  interviews.saveInterview(db, { ...base, stage: 'tech', startsAt: new Date(Date.now() + 86_400_000) }); // завтра
  interviews.saveInterview(db, { ...base, stage: 'fit', startsAt: new Date(Date.now() - 3 * 3_600_000) }); // прошло, исхода нет

  const dir = mkdtempSync(join(tmpdir(), 'jf-counts-'));
  const server = buildApp({
    db,
    worker: idleWorker(db),
    sources: [],
    webDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    stylePath: join(dir, 'style.md'),
    resumePath: join(dir, 'resume.md'),
    storiesPath: join(dir, 'stories.md'),
    profileDir: dir,
    sandboxDir: dir,
    dataDir: dir,
    whisper: { exe: '', model: '', dir },
    selfUrl: 'http://127.0.0.1:0',
    onShutdown: () => undefined,
  });
  try {
    const state = (await server.inject({ method: 'GET', url: '/api/state' })).json<AppState>();
    const list = interviews.upcoming(db);
    assert.deepEqual([state.counts.interviews, state.counts.interviewsPending], [list.next.length, list.pending.length]);
    assert.deepEqual([state.counts.interviews, state.counts.interviewsPending], [2, 1]);
  } finally {
    await server.close();
  }
});

test('«В Google»: в ссылке — начало и конец по UTC, в каком бы поясе ни назначили, этап с компанией и ссылка на созвон', () => {
  const link = googleLink({
    id: 1, vacancyId: 1, title: 'Повар & пекарь', company: 'Acme', status: 'tech', stage: 'tech', stageName: null, startsAt: '2027-02-01T23:30:00.000Z', durationMin: 90,
    employerTz: 'Asia/Dubai', link: 'https://meet.example/a?b=1&c=2', inCalendar: false, outcome: null,
  });
  const { searchParams, origin } = new URL(link);
  assert.equal(origin, 'https://calendar.google.com');
  assert.deepEqual(Object.fromEntries(searchParams), { action: 'TEMPLATE', text: 'Техническое интервью · Acme', dates: '20270201T233000Z/20270202T010000Z', details: 'Повар & пекарь\nhttps://meet.example/a?b=1&c=2' });
});
