// Расход Claude: очередь разбора на виртуальных часах и счётчик запусков подставного Claude. Данные вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sendMessage } from '../src/server/agent.ts';
import type { AgentDeps } from '../src/server/agent.ts';
import { isThinking, resetTurns } from '../src/server/agent-setup.ts';
import type { AnalysisOutcome } from '../src/server/analysis/types.ts';
import { buildApp } from '../src/server/app.ts';
import { ingest } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import { createFilterCheck } from '../src/server/filter-check.ts';
import { setStoriesDoc } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import { buildResume } from '../src/server/resume.ts';
import * as setup from '../src/server/setup.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import { Worker } from '../src/server/worker.ts';
import { sanitizeFilters } from '../src/shared/filters.ts';
import { DEFAULT_ROLE, sanitizeRole, withRoleIds } from '../src/shared/role.ts';
import type { OnbStep } from '../src/shared/setup.ts';
import type { Settings, Verdict } from '../src/shared/types.ts';
import { launches } from './fake-claude.ts';
import { hirify } from './fake-hirify.ts';
import { idleWorker } from './support.ts';

const memory = () => {
  const db = openDb(':memory:');
  migrate(db);
  return db;
};
const add = (db: Db, id: number) =>
  ingest(db, 'demo', { externalId: String(id), url: `https://example.com/${id}`, title: `BA ${id}`, company: `Acme ${id}`, description: `${id} нужен SQL. `.repeat(20), publishedAt: null });

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-01T10:00:00.000Z');

/** Очередь на виртуальных часах: `calls` — через сколько после запуска вакансии уходили на анализ. */
function queue(t: TestContext, { vacancies = 1, settings = {}, tickMs, answers }: { vacancies?: number; settings?: Partial<Settings>; tickMs?: number; answers: (call: number) => AnalysisOutcome | Promise<AnalysisOutcome> }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const db = memory();
  for (let i = 1; i <= vacancies; i++) add(db, i);
  repo.updateSettings(db, settings);
  const calls: number[] = [];
  const worker = new Worker(db, { analyzer: { name: 'test', analyze: async () => (calls.push(Date.now() - START), answers(calls.length)) }, tickMs });
  t.after(() => worker.stop());
  worker.start();
  const pass = async (ms: number) => {
    const step = tickMs ?? SECOND;
    for (let gone = 0; gone < ms; gone += step) {
      t.mock.timers.tick(step);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { db, worker, calls, pass, hours: () => calls.map((at) => Math.round(at / HOUR)) };
}
const OK: AnalysisOutcome = { kind: 'ok', verdict: 'ok', reasons: [], model: null };
const limit = (resetAt: Date | null): AnalysisOutcome => ({ kind: 'limit', resetAt, message: 'лимит' });

test('повтор после сбоя анализа — через 30 секунд, затем через минуту, третьего нет', async (t) => {
  const q = queue(t, { answers: () => ({ kind: 'error', message: 'модель ответила не по схеме' }) });
  await q.pass(10 * MINUTE);
  assert.equal(q.calls.length, 3);
  const [first, second, third] = q.calls;
  assert.ok(second - first >= 30 * SECOND && second - first <= 32 * SECOND, `повтор через ${second - first} мс`);
  assert.ok(third - second >= 60 * SECOND && third - second <= 62 * SECOND, `второй повтор через ${third - second} мс`);
});

test('три анализа параллельно — первый после перерыва идёт один: он оплачивает общую часть промпта, остальные берут её из кеша', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const db = memory();
  repo.updateSettings(db, { concurrency: 3 });
  let [going, most] = [0, 0];
  const together: number[] = [];
  const analyze = async (): Promise<AnalysisOutcome> => {
    together.push(++going);
    most = Math.max(most, going);
    await new Promise((resolve) => setTimeout(resolve, 20 * SECOND));
    going--;
    return OK;
  };
  const worker = new Worker(db, { analyzer: { name: 'test', analyze } });
  t.after(() => worker.stop());
  const pass = async (ms: number) => {
    for (let gone = 0; gone < ms; gone += SECOND) {
      t.mock.timers.tick(SECOND);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  for (let i = 1; i <= 4; i++) add(db, i);
  worker.start();
  await pass(2 * MINUTE);
  assert.deepEqual([together, most], [[1, 1, 2, 3], 3], 'первый — один, потом три сразу');
  for (const [wait, first] of [[2 * MINUTE, [1, 2, 3]], [30 * MINUTE, [1, 1, 2]]] as const) {
    await pass(wait);
    together.length = 0;
    for (let i = 0; i < 3; i++) add(db, 100 + wait + i);
    worker.wake();
    await pass(MINUTE);
    assert.deepEqual(together, first, `перерыв ${wait / MINUTE} мин`);
  }
});

test('дообработка включена — после сброса лимита очередь продолжает сама, до сброса молчит', async (t) => {
  const q = queue(t, { vacancies: 3, tickMs: MINUTE, answers: (call) => (call === 1 ? limit(new Date(START + 2 * HOUR)) : OK) });
  await q.pass(2 * HOUR - 2 * MINUTE);
  assert.equal(q.calls.length, 1);
  await q.pass(10 * MINUTE);
  assert.deepEqual(q.hours(), [0, 2, 2, 2]);
  assert.deepEqual(repo.countJobs(q.db), { pending: 0, running: 0 });
});

test('время сброса неизвестно — Claude не спрашивают снова, пока не нажата «Продолжить»', async (t) => {
  const q = queue(t, { vacancies: 2, tickMs: 10 * MINUTE, answers: (call) => (call === 1 ? limit(null) : OK) });
  await q.pass(48 * HOUR);
  assert.equal(q.calls.length, 1);
  assert.equal(repo.countJobs(q.db).pending, 2);
  q.worker.resume();
  await q.pass(HOUR);
  assert.equal(q.calls.length, 3);
});

const OFFLINE: AnalysisOutcome = { kind: 'offline', message: 'Unable to connect to API', unspent: true };
const minutes = (calls: number[]) => calls.map((at) => Math.round(at / MINUTE));
const attempts = (db: ReturnType<typeof memory>) => db.prepare('SELECT SUM(attempts) AS n FROM jobs').get()?.n;

test('Claude не отвечает — попытки целы, каждые пять минут пробует одна вакансия; ответил — дальше как обычно, «дорабатывать очередь» ни при чём', async (t) => {
  const q = queue(t, {
    vacancies: 7, settings: { autoContinue: false, concurrency: 3, perWindowCap: 50 },
    // Связь пропала на второй вакансии; одна из трёх ждёт ответа почти до конца паузы.
    answers: (call) => (call === 1 || call > 5 ? OK : call === 4 ? new Promise((resolve) => setTimeout(() => resolve(OFFLINE), 4 * MINUTE)) : OFFLINE),
  });
  await q.pass(MINUTE);
  const { pause } = repo.getWorkerState(q.db);
  assert.equal(pause?.reason, 'offline');
  assert.equal(Math.round((Date.parse(pause?.resetAt ?? '') - START) / MINUTE), 5);
  await q.pass(8 * MINUTE);
  assert.deepEqual(minutes(q.calls), [0, 0, 0, 0, 5], 'через пять минут — одна вакансия, снова молчит — пауза');
  await q.pass(5 * MINUTE);
  assert.deepEqual(minutes(q.calls).slice(5), Array(6).fill(10), 'ответил — очередь идёт дальше');
  assert.deepEqual([repo.countJobs(q.db), attempts(q.db), repo.getWorkerState(q.db).pause], [{ pending: 0, running: 0 }, 0, null]);
  assert.equal(repo.getWorkerState(q.db).windowCount, 7, 'считаются только ответы, счёт за окно не сброшен');
});

test('ответ обрывается — следующей пробует другая вакансия; за оборванный ответ заплачено — это попытка, их не больше трёх', async (t) => {
  for (const [what, { answer, order, left }] of Object.entries<{ answer: AnalysisOutcome; order: string[]; left: string[] }>({
    'обрыв бесплатный': { answer: OFFLINE, order: ['BA 1', 'BA 2', 'BA 1', 'BA 2'], left: ['pending 0', 'pending 0'] },
    'обрыв оплачен': { answer: { kind: 'offline', message: 'Connection dropped' }, order: ['BA 1', 'BA 2', 'BA 1', 'BA 2', 'BA 1', 'BA 2'], left: ['failed 3', 'failed 3'] },
  })) {
    const titles: string[] = [];
    const db = memory();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
    for (const id of [1, 2]) add(db, id);
    const worker = new Worker(db, { analyzer: { name: 'test', analyze: async ({ title }) => (titles.push(title), answer) }, tickMs: 10 * SECOND });
    worker.start();
    for (let at = 0; at < (order.length - 1) * 5.5 * MINUTE; at += 10 * SECOND) {
      t.mock.timers.tick(10 * SECOND);
      await new Promise((resolve) => setImmediate(resolve));
    }
    worker.stop();
    t.mock.timers.reset();
    assert.deepEqual(titles, order, what);
    assert.deepEqual(db.prepare('SELECT state, attempts FROM jobs ORDER BY id').all().map((row) => `${String(row.state)} ${String(row.attempts)}`), left, what);
  }
});

test('Claude не отвечает — «Продолжить» пробует сразу', async (t) => {
  const q = queue(t, { vacancies: 2, tickMs: 10 * SECOND, answers: (call) => (call === 1 ? OFFLINE : OK) });
  await q.pass(MINUTE);
  q.worker.resume();
  await q.pass(MINUTE);
  assert.deepEqual(minutes(q.calls), [0, 1, 1]);
});

test('окно потолка — пять часов от первого анализа', async (t) => {
  const q = queue(t, { vacancies: 3, tickMs: MINUTE, settings: { perWindowCap: 1 }, answers: () => OK });
  await q.pass(5 * HOUR - 2 * MINUTE);
  assert.equal(q.calls.length, 1);
  await q.pass(11 * HOUR);
  assert.deepEqual(q.hours(), [0, 5, 10]);
});

const REPLY = { is_error: false, result: '', usage: {}, structured_output: { reply: 'Хорошо.', actions: [] } };
const agentDeps = (db: Db, sandboxDir: string, key: string | null = null): AgentDeps => ({
  db, sandboxDir, dataDir: join(sandboxDir, '..'), proximityMapPath: join(sandboxDir, '..', 'map.md'), storiesPath: join(sandboxDir, '..', 'stories.md'), hirifyKey: async () => key, wake: () => undefined,
});

test('справочник фильтров hirify уходит Claude, только когда речь о поисках', async (t) => {
  const db = memory();
  const asked = hirify(t, (path) => (path.endsWith('/guide') ? { guide: 'СПРАВОЧНИК ФИЛЬТРОВ' } : []));
  const guide = () => asked.filter((line) => line.endsWith('/guide')).length;
  const { calls } = await launches(async (dir) => {
    await sendMessage(agentDeps(db, dir, 'demo-key'), null, 'Сделай письма короче');
    await sendMessage(agentDeps(db, dir, 'demo-key'), null, 'Эта вакансия мне не подходит: компания далеко');
    assert.equal(guide(), 0, 'за справочником не ходили');
    await sendMessage(agentDeps(db, dir, 'demo-key'), null, 'Добавь фильтр на Сербию');
  }, REPLY);
  assert.deepEqual(calls.map((c) => c.system.includes('СПРАВОЧНИК ФИЛЬТРОВ')), [false, false, true]);
  assert.equal(guide(), 1);
});

test('лимит подписки исчерпан — чат Claude не зовёт и называет время сброса', async () => {
  const db = memory();
  const resetAt = new Date(Date.now() + HOUR);
  const at = (pause: { reason: 'limit' | 'cap'; resetAt: string | null }) => repo.setWorkerState(db, { ...repo.getWorkerState(db), pause });
  const heard: (string | undefined)[] = [];
  const { calls } = await launches(async (dir) => {
    const say = async () => {
      const { kind, conversation } = await sendMessage(agentDeps(db, dir), null, 'привет');
      heard.push(`${kind}: ${conversation.messages.at(-1)?.text}`);
    };
    at({ reason: 'limit', resetAt: resetAt.toISOString() });
    await say();
    at({ reason: 'limit', resetAt: null });
    await say();
    assert.match(heard[0] ?? '', new RegExp(`^limit: Лимит подписки исчерпан, сбросится в ([\\d.]{10}, )?${resetAt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`));
    assert.match(heard[1] ?? '', /^limit: Лимит подписки исчерпан, время сброса неизвестно/);
    // Время сброса прошло или стоит только потолок очереди — чат работает.
    at({ reason: 'limit', resetAt: new Date(Date.now() - MINUTE).toISOString() });
    await say();
    at({ reason: 'cap', resetAt: resetAt.toISOString() });
    await say();
  }, REPLY);
  assert.deepEqual(heard.slice(2), ['ok: Хорошо.', 'ok: Хорошо.']);
  assert.equal(calls.length, 2);
});

test('сообщение для отклика — только по кнопке и только для подходящих: иначе Claude не запускается', async () => {
  const LETTER = { ...REPLY, structured_output: { plan: [], gaps: [], subject: 'Отклик', text: 'Здравствуйте' } };
  for (const [verdict, code, runs] of [['no', 400, 0], [null, 400, 0], ['ok', 200, 1], ['caveats', 200, 1]] satisfies [Verdict | null, number, number][]) {
    const db = memory();
    repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, done: true } });
    add(db, 1);
    const [job] = repo.claimJobs(db, 1);
    if (verdict) repo.saveAnalysis(db, job, { verdict, reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    else for (const attempts of [0, 1, 2]) repo.failJob(db, { ...job, attempts }, 'сбой', 0);
    const statuses: number[] = [];
    const { calls } = await launches(async (sandboxDir) => {
      const dir = join(sandboxDir, '..');
      writeFileSync(join(dir, 'style.md'), 'стиль');
      const app = buildApp({
        db, worker: idleWorker(db), sources: [], webDir: dir, proximityMapPath: join(dir, 'map.md'), stylePath: join(dir, 'style.md'), resumePath: join(dir, 'resume.md'), storiesPath: join(dir, 'stories.md'),
        profileDir: dir, sandboxDir, dataDir: dir, whisper: { exe: '', model: '', dir }, selfUrl: 'http://127.0.0.1:0', onShutdown: () => undefined,
      });
      const ask = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, headers: { host: '127.0.0.1:47821' }, ...(payload ? { payload } : {}) });
      assert.equal((await ask('GET', `/api/vacancies/${job.vacancyId}`)).statusCode, 200);
      await ask('POST', `/api/vacancies/${job.vacancyId}/seen`);
      statuses.push((await ask('POST', `/api/vacancies/${job.vacancyId}/messages`, { format: 'email' })).statusCode);
      await app.close();
    }, LETTER);
    assert.deepEqual([statuses, calls.length], [[code], runs], `вердикт ${verdict}`);
  }
});

/** Настройка открыта на шаге `openStep`; выдачу фильтров отвечает `previews`. */
function onboarding(openStep: OnbStep, previews: Record<string, 'сбой' | string[]> = {}) {
  resetTurns();
  const db = memory();
  const role = { ...DEFAULT_ROLE, ...sanitizeRole({ name: 'повар', roles: [{ name: 'Line cook', grades: {} }] }) };
  const o = repo.getSettings(db).onboarding;
  const steps = { ...o.steps };
  for (const step of ['resume', 'role', 'did', 'didnt', 'conditions', 'sources'] satisfies OnbStep[]) steps[step] = { closed: step !== 'sources', stale: false, greeted: true };
  repo.updateSettings(db, {
    role: { ...role, roles: withRoleIds(role.roles, []) }, linkedinLoggedIn: true, onboarding: { ...o, started: true, steps, openStep },
    filters: sanitizeFilters(Object.keys(previews).map((id) => ({ id, source: 'linkedin', roleIds: ['r1'], keywords: id, place: { kind: 'country', code: 'RS' }, geoId: '1' }))),
  });
  const source: SourceModule = {
    id: 'linkedin', name: 'LinkedIn', fetch: async () => [],
    async preview(filters, emit) {
      for (const f of filters) {
        const got = previews[f.id];
        emit(f.id, got === 'сбой' ? { error: 'не прочитано' } : { cards: got.map((title) => ({ externalId: title, title, company: null, url: null })), truncated: false });
      }
    },
  };
  const check = createFilterCheck({ db, sources: [source] });
  const use = (act: (deps: setup.SetupDeps) => unknown) =>
    launches(async (dir) => {
      act({ db, agent: agentDeps(db, dir), check, startCheck: () => undefined });
      do await new Promise((resolve) => setTimeout(resolve, 20));
      while (check.state().running || isThinking('sources'));
    }, REPLY);
  return { db, use };
}

test('источник подключён — агент говорит сам, только если открыт шаг «Источники»', async () => {
  for (const [step, runs] of [['conditions', 0], ['role', 0], ['sources', 1]] satisfies [OnbStep, number][]) {
    const { calls } = await onboarding(step).use((deps) => setup.sourceConnected(deps, 'linkedin'));
    assert.equal(calls.length, runs, `открыт шаг «${step}»`);
  }
});

test('числа проверки агент разбирает, только если проверен хоть один фильтр', async () => {
  for (const [previews, runs] of [[{ a: 'сбой', b: 'сбой' }, 0], [{ a: 'сбой', b: ['Line cook'] }, 1]] satisfies [Record<string, 'сбой' | string[]>, number][]) {
    const { calls } = await onboarding('sources', previews).use((deps) => assert.equal(setup.startFilterCheck(deps), 2));
    assert.equal(calls.length, runs);
  }
});

test('резюме: Claude запускается один раз и только когда есть из чего собирать и вакансия подходит', async () => {
  const header = { name: 'Alex Demin', city: 'Yerevan', email: 'alex.demo@example.com', phone: '', linkedin: '', telegram: '', availability: '', languages: 'English', education: '' };
  const place = '## Lumen Pay · Business Analyst · март 2024 — сейчас\n\n- **Для резюме — официально:** Business Analyst · **грейд:** — · **домен (EN / RU):** payments / платежи\n- **Для резюме — функции:** Бизнес-анализ · **не ставится:** Lead\n\n### PR-01. Возвраты\n\n- **Пункты резюме:**\n  1. EN: Designed a refund flow.\n     RU: Спроектировал возвраты.\n';
  for (const [what, { verdict = 'ok', filled = true, times = 1, runs, said }] of Object.entries<{ verdict?: Verdict; filled?: boolean; times?: number; runs: number; said?: RegExp }>({
    'всё есть': { runs: 1 },
    'вторая сборка, пока идёт первая': { times: 2, runs: 1, said: /уже собирается/ },
    '«Не подходит»': { verdict: 'no', runs: 0, said: /только для подходящих/ },
    'нет ни шапки, ни мест работы': { filled: false, runs: 0, said: /не хватает данных: .*шапка.*места работы/ },
  })) {
    const db = memory();
    if (filled) {
      repo.updateSettings(db, { resumeHeaders: { en: header, ru: header } });
      setStoriesDoc(db, `# Истории\n\n${place}`);
    }
    add(db, 1);
    const [job] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, job, { verdict, reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    let answers: string[] = [];
    const { calls } = await launches(async (sandboxDir) => {
      answers = (await Promise.all(Array.from({ length: times }, () => buildResume({ db, sandboxDir }, job.vacancyId)))).map((o) => ('message' in o ? o.message : o.kind));
    });
    assert.equal(calls.length, runs, what);
    if (said) assert.ok(answers.some((text) => said.test(text)), `${what}: ${answers.join()}`);
  }
});
