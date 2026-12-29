// Сбой виден человеку и назван своим именем: истёк вход Claude, лимит, нет сети, отклонён ключ hirify. Данные вымышленные, сети нет.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendMessage } from '../src/server/agent.ts';
import type { AgentDeps } from '../src/server/agent.ts';
import { resetTurns, stepTurn } from '../src/server/agent-setup.ts';
import { createClaudeAnalyzer, readStructured } from '../src/server/analysis/claude.ts';
import { createPrefilter } from '../src/server/analysis/prefilter.ts';
import type { TitleScreen } from '../src/server/analysis/title-screen.ts';
import { buildApp } from '../src/server/app.ts';
import { ingest, runCheck } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import { createFilterCheck } from '../src/server/filter-check.ts';
import { connectedSources } from '../src/server/filters.ts';
import { initLog } from '../src/server/log.ts';
import { upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import { createHirifySource } from '../src/server/sources/hirify.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import { Worker } from '../src/server/worker.ts';
import { sanitizeFilters } from '../src/shared/filters.ts';
import { DEFAULT_ROLE, sanitizeRole, withRoleIds } from '../src/shared/role.ts';
import type { OnbStep } from '../src/shared/setup.ts';
import { launches } from './fake-claude.ts';
import { context, feedFilters, hirify, refusal, storeKey } from './fake-hirify.ts';
import { idleWorker, serverOf } from './support.ts';

const rulesPath = join(import.meta.dirname, '..', 'rules', 'vacancy.md');
const memory = () => {
  const db = openDb(':memory:');
  migrate(db);
  return db;
};
const noNetwork = () => {
  throw new TypeError('fetch failed');
};
const until = async (done: () => boolean) => {
  for (const end = Date.now() + 60_000; !done() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
};
const agentDeps = (db: Db, dir: string, key: string | null = null): AgentDeps => ({
  db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'), hirifyKey: async () => key, wake: () => undefined,
  run: () => Promise.resolve({ kind: 'ok', stdout: JSON.stringify({ structured_output: { reply: 'Хорошо.', actions: [] } }) }),
});
const refused = (result: string) => ({ is_error: true, result, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 });

// Тексты ответа «claude -p» — из справки Claude Code (code.claude.com/docs/en/errors); живого образца истёкшего входа у нас нет.
const LOGIN = [
  'Not logged in · Please run /login',
  'Failed to authenticate: OAuth session expired and could not be refreshed',
  'Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.',
  'Failed to authenticate. API Error: 401 OAuth access token has expired',
  'Please run /login · API Error: 401 Invalid authentication credentials',
  'Login expired · Please run /login',
];
const LIMIT = ["You've hit your session limit · resets 3:45pm", "You've hit your weekly limit · resets Mon 12:00am", "You've hit your Opus limit · resets 3:45pm", "You've hit your Sonnet limit · resets 3:45pm", 'Request rejected (429)'];
const OFFLINE = [
  'Unable to connect to API. Check your internet connection',
  'Unable to connect to API (ECONNREFUSED)',
  "Can't reach the API server — check your internet or DNS (ENOTFOUND)",
  'No internet route — check your connection or VPN (EHOSTUNREACH)',
  'Connection dropped (ECONNRESET)',
  'Request timed out. Check your internet connection and proxy settings',
];
const BROKEN = ['API Error: 500 Internal server error', 'Prompt is too long', 'Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh'];

test('ответ «claude -p» — вход, лимит, нет сети и поломка различаются', () => {
  const kinds = (results: string[]) => results.map((result) => `${readStructured(JSON.stringify(refused(result))).kind}: ${result}`);
  assert.deepEqual(kinds(LOGIN), LOGIN.map((text) => `login: ${text}`));
  assert.deepEqual(kinds(LIMIT), LIMIT.map((text) => `limit: ${text}`));
  assert.deepEqual(kinds(OFFLINE), OFFLINE.map((text) => `offline: ${text}`));
  assert.deepEqual(kinds(BROKEN), BROKEN.map((text) => `error: ${text}`));
});

/** Очередь из трёх вакансий с настоящими анализом и отсевом; отвечает подставной Claude. */
function queue({ prefilter = false } = {}) {
  const db = memory();
  upsertMapEntry(db, { subject: 'SQL', kind: 'tool', level: 'have', evidence: null, aliases: null, source: 'seeker', section: null });
  for (const id of ['1', '2', '3']) ingest(db, 'demo', { externalId: id, url: `https://example.com/${id}`, title: `BA ${id}`, company: `Acme ${id}`, description: `Нужен SQL, вакансия ${id}. `.repeat(20), publishedAt: null });
  const work = (answer: unknown, done: (worker: Worker) => boolean, start: (worker: Worker) => void = (worker) => worker.start()) =>
    launches(async (sandboxDir) => {
      const worker = new Worker(db, {
        analyzer: createClaudeAnalyzer({ db, sandboxDir, rulesPath }), tickMs: 5, retryDelayMs: () => 0,
        prefilter: createPrefilter({ sandboxDir, rulesPath }), sourceFlags: { demo: { prefilter } },
      });
      start(worker);
      await until(() => done(worker));
      worker.stop();
      await until(() => worker.inFlight === 0);
    }, answer);
  const attempts = () => db.prepare('SELECT state, attempts FROM jobs ORDER BY id').all().map((row) => `${String(row.state)} ${String(row.attempts)}`);
  const failed = () => repo.listVacancies(db, 'to_decide').filter((v) => v.analysisError);
  return { db, work, attempts, failed };
}
const VERDICT = { is_error: false, result: '', usage: {}, structured_output: { summary: 'Подходит', vacancy: { publisher: 'employer', agency_client: null, contact: null }, requirements: [], map_proposals: [] } };

for (const prefilter of [false, true]) {
  test(`вход в Claude истёк (${prefilter ? 'на отсеве' : 'на анализе'}) — разбор на паузе, задания и попытки целы; «Продолжить» после входа разбирает всё`, async () => {
    const q = queue({ prefilter });
    const { calls } = await q.work(refused(LOGIN[1]), () => repo.getWorkerState(q.db).pause !== null || q.failed().length === 3);
    assert.deepEqual(q.failed().map((v) => v.analysisError), [], 'ни у одной вакансии нет «ошибки анализа»');
    assert.deepEqual(repo.getWorkerState(q.db).pause, { reason: 'login', resetAt: null });
    assert.deepEqual(q.attempts(), ['pending 0', 'pending 0', 'pending 0']);
    assert.equal(calls.length, 1, 'остальные вакансии не отправлялись');
    assert.equal(repo.getWorkerState(q.db).windowCount, 0, 'лимит не потрачен');

    // Пауза держится и после перезапуска; снимает её только «Продолжить».
    let waitedEnough = false;
    const waited = await q.work(VERDICT, () => waitedEnough, (worker) => (worker.start(), setTimeout(() => (waitedEnough = true), 100)));
    assert.equal(waited.calls.length, 0);
    await q.work({ ...VERDICT, structured_output: { ...VERDICT.structured_output, stop: false, factor: null, quote: null, reason: '' } }, () => repo.countJobs(q.db).pending + repo.countJobs(q.db).running === 0, (worker) => (worker.start(), worker.resume()));
    assert.deepEqual(repo.listVacancies(q.db, 'to_decide').map((v) => [v.verdict, v.analysisError]), Array(3).fill(['ok', null]));
  });
}

test('лимит — пауза до сброса, нет сети — пауза на пять минут, поломка — повторы, затем «ошибка анализа»', async () => {
  const limited = queue();
  await limited.work(refused(LIMIT[3]), () => repo.getWorkerState(limited.db).pause !== null || limited.failed().length === 3);
  assert.deepEqual([repo.getWorkerState(limited.db).pause?.reason, repo.getWorkerState(limited.db).pause?.resetAt !== null, limited.attempts()], ['limit', true, ['pending 0', 'pending 0', 'pending 0']]);
  const offline = queue();
  await offline.work(refused(OFFLINE[0]), () => repo.getWorkerState(offline.db).pause !== null || offline.failed().length === 3);
  const { pause, windowCount } = repo.getWorkerState(offline.db);
  assert.deepEqual([pause?.reason, windowCount, offline.attempts()], ['offline', 0, ['pending 0', 'pending 0', 'pending 0']]);
  assert.ok(Math.abs(Date.parse(pause?.resetAt ?? '') - Date.now() - 5 * 60_000) < 10_000);
  const broken = queue();
  await broken.work(refused(BROKEN[0]), () => broken.failed().length === 3);
  assert.equal(repo.getWorkerState(broken.db).pause, null);
  assert.deepEqual(broken.attempts(), ['failed 3', 'failed 3', 'failed 3']);
  for (const v of broken.failed()) assert.match(v.analysisError ?? '', /500 Internal server error/);
});

test('Claude не установлен — разбор на паузе, вакансии без «ошибки анализа»; чат говорит, что поставить', async (t) => {
  t.mock.property(process, 'env', { ...process.env, JOBFINDER_CLAUDE: '' });
  const q = queue();
  const dir = mkdtempSync(join(tmpdir(), 'jf-none-'));
  const command = join(dir, 'нет-такой-программы');
  const worker = new Worker(q.db, { analyzer: createClaudeAnalyzer({ db: q.db, sandboxDir: dir, rulesPath, command }), tickMs: 5, retryDelayMs: () => 0 });
  worker.start();
  await until(() => repo.getWorkerState(q.db).pause !== null || q.failed().length === 3);
  worker.stop();
  await until(() => worker.inFlight === 0);
  assert.deepEqual([repo.getWorkerState(q.db).pause, repo.getWorkerState(q.db).windowCount, q.attempts()], [{ reason: 'missing', resetAt: null }, 0, ['pending 0', 'pending 0', 'pending 0']]);
  const { run: _run, ...deps } = agentDeps(q.db, dir);
  const { conversation } = await sendMessage({ ...deps, command }, null, 'привет');
  assert.match(conversation.messages.at(-1)?.text ?? '', /Claude Code не найден.*установите.*claude auth login/);
});

test('платный показ контакта hirify не удался — причина рядом с результатом поиска, и когда поиск удался, и когда нет', async (t) => {
  const db = memory();
  storeKey(t, db);
  repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, done: true } });
  ingest(db, 'hirify', { externalId: '77', url: 'https://example.com/77', title: 'BA', company: 'Acme', description: `Резюме присылайте в Telegram. ${'Нужен SQL. '.repeat(20)}`, publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  hirify(t, () => refusal('quota_exhausted', 429));
  const search = async (answer: unknown) => {
    const seen: { error?: string; notes?: string } = {};
    await launches(async (sandboxDir) => {
      const app = serverOf(db, mkdtempSync(join(tmpdir(), 'jf-reveal-')), sandboxDir);
      const headers = { host: '127.0.0.1:47821' };
      seen.error = (await app.inject({ method: 'POST', url: `/api/vacancies/${job.vacancyId}/people/search`, headers })).json().error;
      seen.notes = (await app.inject({ method: 'GET', url: `/api/vacancies/${job.vacancyId}/people`, headers })).json()?.notes;
      await app.close();
    }, answer);
    return seen;
  };
  const shown = /контакт из hirify не показан: лимит hirify исчерпан: отказ/;
  const lost = await search(refused(LOGIN[0]));
  assert.match(lost.error ?? '', /войдите в Claude/);
  assert.match(lost.error ?? '', shown);
  const found = await search({ is_error: false, result: '', usage: {}, structured_output: { company_linkedin_url: null, people: [], notes: 'смотрел сайт' } });
  assert.match(found.notes ?? '', shown);
  assert.match(found.notes ?? '', /смотрел сайт/);
});

test('вход в Claude истёк — чат говорит, что сделать, а не пересказывает ошибку программы', async () => {
  const db = memory();
  const { run: _run, ...deps } = agentDeps(db, tmpdir());
  await launches(async (sandboxDir) => {
    const { conversation } = await sendMessage({ ...deps, sandboxDir }, null, 'привет');
    assert.match(conversation.messages.at(-1)?.text ?? '', /[Вв]ойдите в Claude/);
  }, refused(LOGIN[0]));
});

test('сбой агента, агента шага и проверки фильтров остаётся в журнале приложения — с местом и причиной', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-log-'));
  t.after(() => initLog(join(dir, 'other.log')));
  resetTurns();
  const db = memory();
  repo.updateSettings(db, { role, linkedinLoggedIn: true, filters: sanitizeFilters([{ id: 'a', source: 'linkedin', roleIds: ['r1'], keywords: 'cook', place: { kind: 'country', code: 'RS' }, geoId: '1' }]) });
  const answering = (run: AgentDeps['run']): AgentDeps => ({ ...agentDeps(db, dir), run });
  const lost: AgentDeps['run'] = async () => ({ kind: 'error', message: 'ответ оборвался' });
  const broken: AgentDeps['run'] = () => Promise.reject(new Error('диск занят'));
  const source: SourceModule = { id: 'linkedin', name: 'LinkedIn', fetch: async () => [], preview: () => Promise.reject(new Error('страница не открылась')) };
  const cases: [string, () => Promise<unknown>, RegExp][] = [
    ['чат', () => sendMessage(answering(lost), null, 'привет'), / WARN .*агент.*ответ оборвался/],
    ['агент шага не ответил', () => stepTurn(answering(lost), 'role', 'open'), / WARN .*«Роль».*ответ оборвался/],
    ['агент шага: лимит', () => stepTurn(answering(async () => ({ kind: 'limit', resetAt: null, message: '' })), 'did', 'open'), / WARN .*«Опыт: что делали».*лимит/],
    ['агент шага: сбой', () => stepTurn(answering(broken), 'conditions', 'open'), / ERROR .*«Условия».*диск занят/],
    ['проверка фильтров', () => new Promise((resolve) => assert.ok(createFilterCheck({ db, sources: [source] }).start(resolve))), / WARN .*фильтров.*linkedin.*страница не открылась/],
  ];
  for (const [what, fail, line] of cases) {
    const file = join(dir, `${what.replace(':', '')}.log`);
    initLog(file);
    await fail();
    assert.match(readFileSync(file, 'utf8'), line, what);
  }
});

test('дешёвый отсев назвал причину не из списка — вакансия идёт в полный разбор', async () => {
  const q = queue({ prefilter: true });
  const { calls } = await q.work(
    { ...VERDICT, structured_output: { ...VERDICT.structured_output, stop: true, factor: 'company_culture', quote: 'Нужен SQL', reason: 'не нравится' } },
    () => repo.countJobs(q.db).pending + repo.countJobs(q.db).running === 0,
  );
  assert.equal(calls.length, 6, 'три отсева и три полных разбора');
  assert.deepEqual(repo.listVacancies(q.db, 'to_decide').map((v) => v.verdict), ['ok', 'ok', 'ok']);
});

const role = (() => {
  const r = { ...DEFAULT_ROLE, ...sanitizeRole({ name: 'повар', roles: [{ name: 'Line cook', grades: {} }], foreignProfessions: ['pastry chef'] }) };
  return { ...r, roles: withRoleIds(r.roles, []) };
})();
/** Приложение с открытым шагом «Источники» и сохранённым ключом hirify. */
function sources(t: TestContext) {
  resetTurns();
  const db = memory();
  storeKey(t, db);
  const o = repo.getSettings(db).onboarding;
  const steps = { ...o.steps };
  for (const step of ['resume', 'role', 'did', 'didnt', 'conditions', 'sources'] satisfies OnbStep[]) steps[step] = { closed: step !== 'sources', stale: false, greeted: true };
  repo.updateSettings(db, { role, onboarding: { ...o, started: true, steps, openStep: 'sources' }, filters: feedFilters(7).map((f) => ({ ...f, roleIds: ['r1'], approved: false })) });
  const dir = mkdtempSync(join(tmpdir(), 'jf-fail-'));
  const app = buildApp({
    db, worker: idleWorker(db), sources: [createHirifySource(db)], webDir: dir, proximityMapPath: join(dir, 'map.md'), stylePath: join(dir, 'style.md'), resumePath: join(dir, 'resume.md'), storiesPath: join(dir, 'stories.md'),
    profileDir: dir, sandboxDir: dir, dataDir: dir, whisper: { exe: '', model: '', dir }, selfUrl: 'http://127.0.0.1:0', onShutdown: () => undefined, runClaude: agentDeps(db, dir).run,
  });
  t.after(() => app.close());
  const ask = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
    const response = await app.inject({ method, url, headers: { host: '127.0.0.1:47821' }, ...(payload ? { payload } : {}) });
    return { code: response.statusCode, body: response.json() };
  };
  const view = async () => (await ask('GET', '/api/onboarding')).body;
  return { db, app, ask, view };
}
const ACCOUNT = (path: string) => (path === '/api/agent/feeds' ? [{ id: 7, name: 'BA 7' }] : path.endsWith('/guide') ? { guide: 'справочник' } : path.endsWith('/me') ? { plan: 'plus' } : []);

test('ключ hirify не проверить — нет сети или сбой hirify: ключ неверным не объявляется', async (t) => {
  const s = sources(t);
  for (const [answer, shown] of [[noNetwork, /^hirify не отвечает/], [() => refusal('server_error', 500), /^hirify ответил ошибкой: отказ/]] as const) {
    hirify(t, answer);
    const { code, body } = await s.ask('PUT', '/api/sources/hirify/key', { key: 'demo-new-key' });
    assert.equal(code, 400);
    assert.match(body.error, shown);
    assert.doesNotMatch(body.error, /не принял|не подошёл/);
  }
  for (const key of ['demo\nsecret', 'ключ', 'demo secret']) {
    const { code, body } = await s.ask('PUT', '/api/sources/hirify/key', { key });
    assert.equal(code, 400);
    assert.match(body.error, /^в ключе лишние знаки/, 'в hirify такой ключ не уходит, связь ни при чём');
  }
  hirify(t, () => refusal('unauthorized', 401));
  assert.match((await s.ask('PUT', '/api/sources/hirify/key', { key: 'demo-new-key' })).body.error, /^ключ hirify не подошёл: отказ/);
  assert.equal(connectedSources(s.db).hirify, true, 'прежний ключ действует');
});

for (const [code, status] of [['unauthenticated', 401], ['access_restricted', 403], ['action_required', 400], ['unauthorized', 401]] as const) {
  test(`hirify отклонил сохранённый ключ (${code}) — ключ хранится, но рабочим не считается`, async (t) => {
    const s = sources(t);
    hirify(t, ACCOUNT);
    await s.ask('GET', '/api/sources/hirify');
    assert.deepEqual([(await s.view()).check.pending, connectedSources(s.db).hirify], [1, true]);

    hirify(t, () => refusal(code, status));
    const seen = (await s.ask('GET', '/api/sources/hirify')).body;
    assert.equal(seen.hasKey, true);
    assert.match(seen.error, /ключ hirify не подошёл: отказ/);
    const view = await s.view();
    assert.deepEqual([view.sources.hirify, view.check.pending], [false, 0]);
    assert.match(view.filters[0].blocked, /ключ/);
    assert.match(JSON.stringify(view.hirifyTrouble), /ключ hirify не подошёл: отказ/);
    assert.equal(repo.getSetting(s.db, 'secret:hirify') !== undefined, true, 'ключ хранится');

    // Сеть пропала — ключ от этого не стал рабочим; hirify снова принял его — стал.
    hirify(t, noNetwork);
    await s.ask('GET', '/api/sources/hirify');
    assert.equal(connectedSources(s.db).hirify, false);
    hirify(t, ACCOUNT);
    await s.ask('GET', '/api/sources/hirify');
    const again = await s.view();
    assert.deepEqual([again.sources.hirify, again.check.pending, again.hirifyTrouble], [true, 1, null]);
  });
}

test('новый ключ принят или ключ удалён — отказ прежнего забыт', async (t) => {
  const s = sources(t);
  const reject = async () => {
    hirify(t, () => refusal('unauthorized', 401));
    await s.ask('GET', '/api/sources/hirify');
    assert.equal(connectedSources(s.db).hirify, false);
  };
  await reject();
  hirify(t, (path) => (path.endsWith('/me') ? {} : noNetwork()));
  assert.equal((await s.ask('PUT', '/api/sources/hirify/key', { key: 'demo-new-key' })).code, 200);
  assert.deepEqual([connectedSources(s.db).hirify, (await s.view()).hirifyTrouble?.kind], [true, 'offline'], 'сверка не прошла, но новый ключ подошёл');
  await reject();
  await s.app.inject({ method: 'DELETE', url: '/api/sources/hirify/key', headers: { host: '127.0.0.1:47821' } });
  assert.equal((await s.view()).hirifyTrouble, null);
});

for (const [answer, shown] of [[noNetwork, /hirify не отвечает/], [() => refusal('server_error', 500), /hirify ответил ошибкой: отказ/]] as const) {
  test(`ER-GEN: сверка с hirify не удалась (${shown.source}) — на шаге «Источники» видна строка, пока сверка не пройдёт`, async (t) => {
    const s = sources(t);
    hirify(t, answer);
    await s.ask('POST', '/api/onboarding/say', { step: 'sources', text: 'что с hirify?' });
    await until(() => repo.storedMessages(s.db, repo.findConversation(s.db, null, repo.stepScope('sources'))).at(-1)?.role === 'agent');
    const view = await s.view();
    assert.match(JSON.stringify(view.hirifyTrouble), shown);
    assert.equal(view.sources.hirify, true, 'ключ от этого не перестал подходить');
    hirify(t, ACCOUNT);
    await s.ask('GET', '/api/sources/hirify');
    assert.equal((await s.view()).hirifyTrouble, null);
  });
}

test('связь с hirify пропала посреди чтения — ошибка источника, а не «+0»', async (t) => {
  const db = memory();
  storeKey(t, db);
  repo.updateSettings(db, { filters: feedFilters(7) });
  repo.markSeen(db, 'hirify', ['0']);
  const asked = hirify(t, (path) => (path === '/api/agent/feeds' ? [{ id: 7, name: 'BA 7' }] : path.endsWith('/vacancies') ? Array.from({ length: 20 }, (_, i) => ({ vacancy_id: i + 1, title: 'BA', slug: 'ba' })) : noNetwork()));
  const [result] = await runCheck(db, [createHirifySource(db)]);
  assert.match(result.error ?? '', /hirify не отвечает/);
  assert.ok(asked.length <= 2 + 4, 'остальные вакансии не спрашиваются');
  assert.equal(repo.isSeen(db, 'hirify', '1'), false, 'в следующую проверку прочитается');
  // Одна сломанная вакансия остальным не мешает.
  hirify(t, (path) => (path === '/api/agent/feeds' ? [{ id: 7, name: 'BA 7' }] : path.endsWith('/vacancies') ? [{ vacancy_id: 1, title: 'BA', slug: 'ba' }, { vacancy_id: 2, title: 'BA', slug: 'ba' }] : path.endsWith('/2') ? refusal('server_error', 500) : { title: 'BA', description: 'Текст' }));
  assert.deepEqual((await createHirifySource(db).fetch(context())).map((p) => p.externalId), ['1']);
});

test('hirify отвечает 500 на вакансии — не прочитано ничего — ошибка источника, прочитана часть — предупреждение с числами; непрочитанное читается в следующую проверку', async (t) => {
  const db = memory();
  storeKey(t, db);
  repo.updateSettings(db, { filters: feedFilters(7) });
  repo.markSeen(db, 'hirify', ['0']);
  const source = createHirifySource(db);
  const check = async (broken: (id: number) => boolean) => {
    const asked = hirify(t, (path) => {
      if (path === '/api/agent/feeds') return [{ id: 7, name: 'BA 7' }];
      if (path.endsWith('/vacancies')) return [1, 2, 3, 4, 5].map((id) => ({ vacancy_id: id, title: `BA ${id}`, slug: 'ba' }));
      const id = Number(path.split('/').at(-1));
      return broken(id) ? refusal('server_error', 500) : { title: `BA ${id}`, company: `Acme ${id}`, description: `Текст ${id}` };
    });
    const [{ newCount, error, warning = null }] = await runCheck(db, [source]);
    return { newCount, error, warning, read: asked.filter((line) => /vacancies\/\d+$/.test(line)).length };
  };
  assert.deepEqual(await check(() => true), { newCount: 0, error: 'hirify ответил ошибкой: отказ (server_error)', warning: null, read: 5 });
  assert.deepEqual(await check((id) => id > 3), { newCount: 3, error: null, warning: 'прочитано вакансий: 3 из 5 — hirify ответил ошибкой: отказ (server_error)', read: 5 });
  assert.deepEqual(await check(() => false), { newCount: 2, error: null, warning: null, read: 2 });
  assert.deepEqual(await check(() => false), { newCount: 0, error: null, warning: null, read: 0 });
});

const page404 = () => new Response('<html>Not found</html>', { status: 404 });
for (const [what, { ids, answer, broken, fixed }] of Object.entries<{ ids: number[]; answer: (id: number) => unknown; broken: unknown[]; fixed: unknown[] }>({
  'убрали (404) — не сбой, второй раз её не открывают': { ids: [1], answer: () => refusal('not_found', 404), broken: [0, null, 1], fixed: [0, null, 0] },
  'убрали (410) — не сбой, второй раз её не открывают': { ids: [1], answer: () => refusal('gone', 410), broken: [0, null, 1], fixed: [0, null, 0] },
  'убрали одну из четырёх — остальные прочитаны': { ids: [1, 2, 3, 4], answer: (id) => (id === 2 ? refusal('not_found', 404) : null), broken: [3, null, 4], fixed: [0, null, 0] },
  'hirify «не знает» ни одной — сбой, и ни одна не потеряна': { ids: [1, 2, 3, 4], answer: () => refusal('not_found', 404), broken: [0, 'hirify отвечает, что вакансий нет, на все открытые: 4', 4], fixed: [4, null, 4] },
  '404 ответил не hirify — вакансия не потеряна': { ids: [1, 2], answer: page404, broken: [0, null, 2], fixed: [2, null, 2] },
})) {
  test(`вакансия hirify не открылась: ${what}`, async (t) => {
    const db = memory();
    storeKey(t, db);
    repo.updateSettings(db, { filters: feedFilters(7) });
    repo.markSeen(db, 'hirify', ['0']);
    const source = createHirifySource(db);
    const check = async (fails: boolean) => {
      const asked = hirify(t, (path) => {
        if (path === '/api/agent/feeds') return [{ id: 7, name: 'BA 7' }];
        if (path.endsWith('/vacancies')) return ids.map((id) => ({ vacancy_id: id, title: `BA ${id}`, slug: 'ba' }));
        const id = Number(path.split('/').at(-1));
        return (fails && answer(id)) || { title: `BA ${id}`, company: `Acme ${id}`, description: `Текст ${id}` };
      });
      const [{ newCount, error }] = await runCheck(db, [source]);
      return [newCount, error, asked.filter((line) => /vacancies\/\d+$/.test(line)).length];
    };
    assert.deepEqual(await check(true), broken);
    assert.deepEqual(await check(false), fixed);
  });
}

test('повторный отбор не удался — числа прежние, с пометкой, и фильтр проверяется ещё раз', async () => {
  const db = memory();
  repo.updateSettings(db, { role, linkedinLoggedIn: true, filters: sanitizeFilters([{ id: 'a', source: 'linkedin', roleIds: ['r1'], keywords: 'cook', place: { kind: 'country', code: 'RS' }, geoId: '1' }]) });
  const titles = ['Line cook', 'Baker'];
  const source: SourceModule = { id: 'linkedin', name: 'LinkedIn', fetch: async () => [], preview: async (filters, emit) => filters.forEach((f) => emit(f.id, { cards: titles.map((title) => ({ externalId: title, title, company: null, url: null })), truncated: false })) };
  let fail = false;
  const titleScreen: TitleScreen = {
    screen: async (all, settings) =>
      fail ? { kind: 'limit', resetAt: null, message: 'лимит' } : { kind: 'ok', model: 'fake', verdicts: all.map((title) => ({ decision: settings.role.foreignProfessions.includes(title.toLowerCase()) ? 'drop_role' : 'keep', role: null, grade: null })) },
  };
  const check = createFilterCheck({ db, sources: [source], titleScreen });
  const run = () => new Promise((resolve) => assert.ok(check.start(resolve), 'проверка запустилась'));
  await run();
  assert.deepEqual(check.pending(), []);
  repo.updateSettings(db, { role: { ...role, foreignProfessions: ['baker'] } });
  fail = true;
  assert.equal(await new Promise((resolve) => check.rescreen(resolve)), false);
  assert.deepEqual([check.state().rows.a.kept, check.state().rows.a.stale], [2, true]);
  assert.deepEqual(check.pending().map((f) => f.id), ['a']);
  // Снова сбой — прежние числа на месте, повторить всё ещё можно.
  await run();
  assert.deepEqual([check.state().rows.a.kept, check.state().rows.a.stale, check.pending().length], [2, true, 1]);
  fail = false;
  await run();
  assert.deepEqual(check.state().rows.a, { found: 2, kept: 1, notRole: 1, notGrade: 0, truncated: false, stale: false });
  assert.deepEqual(check.pending(), []);
});
