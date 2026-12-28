// Данные не теряются: сбой посреди обновления, копии, перезапуск, отметки настройки, ключ hirify. База — настоящая, в файле.
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { TestContext } from 'node:test';
import * as agent from '../src/server/agent.ts';
import { resetTurns, stepTurn } from '../src/server/agent-setup.ts';
import { buildApp } from '../src/server/app.ts';
import * as applications from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { MIGRATIONS, backupOnStart, backupStamp, migrate, openDb, openReadOnly } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import { initLog } from '../src/server/log.ts';
import { createFilterCheck } from '../src/server/filter-check.ts';
import { listProximityMap, upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import { listBackups } from '../src/server/restore.ts';
import * as setup from '../src/server/setup.ts';
import { Worker } from '../src/server/worker.ts';
import { DEFAULT_ROLE } from '../src/shared/role.ts';
import { launches } from './fake-claude.ts';
import { idleWorker } from './support.ts';

const folder = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-safe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
};
const memory = () => {
  const db = openDb(':memory:');
  migrate(db);
  return db;
};
const vacancy = (id: string) => ({ externalId: id, url: `https://example.com/${id}`, title: 'BA', company: 'Acme', description: 'Business analyst with SQL. '.repeat(20), publishedAt: null });

test('ADR 0002: обновление базы сорвалось посередине — версия, таблицы и данные прежние, повтор проходит', (t) => {
  const db = openDb(':memory:');
  const last = MIGRATIONS.length;
  migrate(db, last - 1);
  repo.setSetting(db, 'note', 'своё');
  const state = () => [db.prepare('PRAGMA user_version').get()?.user_version, db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(), db.prepare('SELECT * FROM settings').all()];
  const before = state();
  const exec = db.exec.bind(db);
  const steps: string[] = [];
  // Срывается последний шаг: само обновление уже выполнено, версия ещё нет.
  t.mock.method(db, 'exec', (sql: string) => {
    if (/user_version/.test(sql)) throw new Error('диск полон');
    steps.push(sql.slice(0, 20));
    exec(sql);
  });
  assert.throws(() => migrate(db), /диск полон/);
  t.mock.restoreAll();
  assert.ok(steps.length >= 2, 'обновление выполнялось');
  assert.deepEqual(state(), before);
  assert.equal(before[0], last - 1);

  migrate(db);
  assert.equal(state()[0], last);
  assert.equal(repo.getSetting(db, 'note'), 'своё');
});

test('NFR-05: база пишет с журналом и дожидается диска', (t) => {
  const db = openDb(join(folder(t), 'jobfinder.db'));
  const mode = [db.prepare('PRAGMA journal_mode').get()?.journal_mode, Number(db.prepare('PRAGMA synchronous').get()?.synchronous) >= 1];
  db.close();
  assert.deepEqual(mode, ['wal', true], 'synchronous — не OFF');
});

test('NFR-09: копия до обновления остаётся, сколько ни запускай новую версию, и старая версия её найдёт; недописанной в списке нет', async (t) => {
  const dir = folder(t);
  const path = join(dir, 'jobfinder.db');
  const backups = join(dir, 'backups');
  mkdirSync(backups);
  const former = openDb(path);
  migrate(former, 20);
  former.close();
  const day = (n: number) => backupStamp(new Date(Date.UTC(2026, 0, n)));
  const copyOf = (version: number, at: string) => writeFileSync(join(backups, `jobfinder-${at}.db`), Buffer.concat([Buffer.alloc(60), Buffer.from([0, 0, 0, version])]));
  for (let n = 1; n <= 12; n++) copyOf(20, day(n));
  for (const tail of ['.part', '.part-journal']) writeFileSync(join(backups, `jobfinder-${day(20)}.db${tail}`), '');
  const copy = await backupOnStart(path, backups);
  assert.match(copy ?? '', /[\\/]jobfinder-\d{8}-\d{6}\.db$/, 'имя, которое знает прежняя версия');
  const copied = openReadOnly(copy ?? '');
  assert.equal(copied.prepare('PRAGMA user_version').get()?.user_version, 20);
  copied.close();
  assert.deepEqual([readdirSync(backups).length, readdirSync(backups).includes(basename(copy ?? ''))], [10, true], 'десять последних, недописанной нет');

  const db = openDb(path);
  migrate(db);
  db.close();
  for (let n = 1; n <= 12; n++) copyOf(MIGRATIONS.length, backupStamp(new Date(Date.UTC(2030, 0, n))));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 5000 });
  await backupOnStart(path, backups);
  assert.ok(existsSync(copy ?? ''), 'двенадцать новых копий её не вытеснили');
  assert.deepEqual(listBackups(backups).map((c) => c.kind), [...Array(10).fill('start'), ...Array(3).fill('before-update')], 'десять новых и три последние прежней версии');
  assert.equal(listBackups(backups)[10].name, basename(copy ?? ''));
});

test('NFR-09: при запуске остаются десять последних копий, чужие файлы целы', async (t) => {
  const dir = folder(t);
  const path = join(dir, 'jobfinder.db');
  const backups = join(dir, 'backups');
  mkdirSync(backups);
  const db = openDb(path);
  migrate(db);
  db.close();
  const old = Array.from({ length: 12 }, (_, i) => `jobfinder-${backupStamp(new Date(Date.UTC(2026, 0, i + 1)))}.db`);
  for (const name of [...old, 'моя-копия.db', 'before-restore-20200101-000000.db']) writeFileSync(join(backups, name), '');
  const fresh = await backupOnStart(path, backups);
  assert.ok(fresh);
  const kept = readdirSync(backups).filter((name) => name.startsWith('jobfinder-')).sort();
  assert.deepEqual(kept.map((name) => join(backups, name)), [...old.slice(-9).map((name) => join(backups, name)), fresh]);
  assert.ok(readdirSync(backups).includes('моя-копия.db') && readdirSync(backups).includes('before-restore-20200101-000000.db'));
});

test('NFR-06: приложение закрыли посреди разбора — после запуска вакансия разбирается', async (t) => {
  const db = memory();
  ingest(db, 'demo', vacancy('1'));
  // Первая попытка не удалась, закрыли посреди второй.
  repo.failJob(db, repo.claimJobs(db, 1)[0], 'обрыв', -1000);
  assert.equal(repo.claimJobs(db, 1)[0]?.attempts, 1);
  const titles: string[] = [];
  const worker = new Worker(db, { analyzer: { name: 'test', analyze: async (input) => (titles.push(input.title), { kind: 'error', message: 'хватит' }) }, tickMs: 5, retryDelayMs: () => 60_000 });
  t.after(() => worker.stop());
  worker.start();
  for (let i = 0; i < 100 && !titles.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(titles, ['BA']);
});

const action = (type: string, params: unknown) => ({ is_error: false, result: '', usage: {}, structured_output: { reply: 'Готово.', actions: [{ op: 'do', type, proposal: null, summary: type, params_json: JSON.stringify(params) }] } });
const agentDeps = (db: Db, sandboxDir: string): agent.AgentDeps => ({ db, sandboxDir, dataDir: sandboxDir, proximityMapPath: join(sandboxDir, '..', 'map.md'), storiesPath: join(sandboxDir, '..', 'stories.md'), hirifyKey: async () => null, wake: () => undefined });
const levels = (db: Db) => Object.fromEntries(listProximityMap(db).map((e) => [e.subject, `${e.level} · ${e.evidence}`]));
const marks = (db: Db) => repo.getSettings(db).onboarding.requirements.map((r) => [r.text, r.mark]);
const ask = (db: Db, type: string, params: unknown) => launches((dir) => stepTurn(agentDeps(db, dir), 'didnt', 'reply'), action(type, params));

test('25 UC-10: частые требования — список один раз; неотмеченное в карту не попадает; «остальное не делал» не меняет отмеченного; снятая отметка убирает только запись из этого списка', async () => {
  resetTurns();
  const db = memory();
  const own = (subject: string) => upsertMapEntry(db, { subject, kind: 'tool', level: 'have', evidence: 'пять лет', aliases: null, source: 'seeker', section: 'Навыки' });
  own('Jira');
  const items = ['SQL', 'Kafka', 'BPMN', 'Scrum', 'Figma'];
  await ask(db, 'requirements_set', { items: ['jira', ...items] });
  assert.deepEqual(marks(db), items.map((text) => [text, null]), 'то, что уже «есть» в карте, в список не попадает');
  assert.deepEqual(levels(db), { Jira: 'have · пять лет' });
  own('SQL');

  await ask(db, 'requirements_mark', { did: [2], similar: [3] });
  assert.deepEqual(marks(db), [['SQL', null], ['Kafka', 'did'], ['BPMN', 'similar'], ['Scrum', null], ['Figma', null]]);
  assert.deepEqual(Object.keys(levels(db)).sort(), ['BPMN', 'Jira', 'Kafka', 'SQL']);

  await ask(db, 'requirements_set', { items: ['Другое', 'Совсем', 'Новый', 'Длинный', 'Список'] });
  assert.equal(marks(db)[1][1], 'did', 'второй список не стирает первый и отметки в нём');

  await ask(db, 'requirements_mark', { rest: 'didnt', clear: [1] });
  assert.deepEqual(marks(db).map(([, mark]) => mark), [null, 'did', 'similar', 'didnt', 'didnt']);

  await ask(db, 'requirements_mark', { didnt: [1] });
  assert.equal(levels(db).SQL, 'have · пять лет', 'отметка не меняет запись человека');
  await ask(db, 'requirements_mark', { clear: [1, 2] });
  assert.deepEqual(levels(db), { Jira: 'have · пять лет', SQL: 'have · пять лет', BPMN: 'near · отмечено при настройке', Figma: 'far · отмечено при настройке', Scrum: 'far · отмечено при настройке' });
});

test('25 UC-08: галочка грейда не стирает его условие', () => {
  const db = memory();
  const grade = (fits: boolean, condition = '') => ({ fits, condition });
  repo.updateSettings(db, { role: { ...DEFAULT_ROLE, roles: [{ id: 'r1', name: 'Line cook', aliases: [], grades: { intern: grade(false), junior: grade(false), middle: grade(true), senior: grade(true, 'кроме управления людьми'), lead: grade(false) } }] } });
  const deps: setup.SetupDeps = { db, agent: agentDeps(db, tmpdir()), check: createFilterCheck({ db, sources: [] }), startCheck: () => undefined };
  const senior = () => repo.getSettings(db).role.roles[0].grades.senior;
  setup.toggleGrade(deps, 'r1', 'senior', false);
  assert.deepEqual(senior(), grade(false, 'кроме управления людьми'));
  setup.toggleGrade(deps, 'r1', 'senior', true);
  assert.deepEqual(senior(), grade(true, 'кроме управления людьми'));
});

for (const [why, reply] of [
  ['ключ hirify не подошёл', () => new Response('{"ok":false,"error":{"code":"unauthorized","message":"нет такого ключа"}}', { status: 401 })],
  ['hirify не отвечает', () => { throw new TypeError('fetch failed'); }],
] as const) test(`25 UC-15, ER-HIR-01: ${why} — ключ не сохранён и не в журнале, прежний и источники на месте`, async (t) => {
  // Сломанная проверка записала бы ключ в настоящую Связку ключей: чужие программы здесь не запускаются, а попытка видна.
  const started: string[] = [];
  t.mock.method(child, 'spawn', (command: string) => {
    started.push(command);
    throw new Error('в этом тесте программы не запускаются');
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const db = memory();
  repo.setSetting(db, 'secret:hirify', 'demo-old-key');
  const dir = folder(t);
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    asked.push(url instanceof Request ? url.url : String(url));
    return reply();
  });
  const log = join(dir, 'app.log');
  writeFileSync(log, '');
  initLog(log);
  const app = buildApp({
    db, worker: idleWorker(db), sources: [], webDir: dir, proximityMapPath: join(dir, 'map.md'), stylePath: join(dir, 'style.md'), resumePath: join(dir, 'resume.md'), storiesPath: join(dir, 'stories.md'),
    profileDir: dir, sandboxDir: dir, dataDir: dir, whisper: { exe: '', model: '', dir }, selfUrl: 'http://127.0.0.1:0', onShutdown: () => undefined,
    runClaude: () => Promise.resolve({ kind: 'error', message: 'модели в этом тесте нет' }),
  });
  t.after(() => app.close());
  const stored = () => db.prepare('SELECT key, value FROM settings ORDER BY key').all();
  const before = stored();
  const response = await app.inject({ method: 'PUT', url: '/api/sources/hirify/key', headers: { host: '127.0.0.1:47821' }, payload: { key: 'demo-wrong-key' } });
  assert.equal(response.statusCode, 400);
  assert.ok(response.body.includes(why), response.body);
  assert.equal(asked.length, 1);
  assert.deepEqual(started, [], 'хранилище ключей не тронуто');
  assert.deepEqual(stored(), before);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /demo-wrong-key/);
});

test('LM-01: лимит подписки попытку не тратит — вакансия ждёт сброса, а не уходит в ошибку', async (t) => {
  const db = memory();
  ingest(db, 'demo', vacancy('1'));
  const worker = new Worker(db, { analyzer: { name: 'test', analyze: async () => ({ kind: 'limit', resetAt: new Date(Date.now() + 3_600_000), message: 'лимит' }) }, tickMs: 5 });
  t.after(() => worker.stop());
  worker.start();
  for (let i = 0; i < 100 && !repo.getWorkerState(db).pause; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(repo.getWorkerState(db).pause?.reason, 'limit');
  assert.equal(repo.claimJobs(db, 1)[0]?.attempts, 0);
});

test('CR-07, BR-06: само приложение меняет только «Отклик» без ответа и отмечает только отсеянные', () => {
  const db = memory();
  const [silent, answered, undecided, rejected, mine] = ['1', '2', '3', '4', '5'].map((externalId) => {
    ingest(db, 'demo', { ...vacancy(externalId), title: `BA ${externalId}`, company: `Acme ${externalId}`, description: `${externalId} `.repeat(300) });
    const [job] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, job, { verdict: externalId === '4' ? 'no' : 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    return job.vacancyId;
  });
  for (const id of [silent, answered]) applications.apply(db, id, []);
  applications.setStatus(db, answered, 'reply');
  applications.disagree(db, mine, 'no', null);
  const status = (id: number) => repo.vacancyState(db, id)?.status;
  assert.equal(applications.sweepIgnored(db, new Date(Date.now() + 20 * 86_400_000)), 1);
  assert.deepEqual([silent, answered, undecided].map(status), ['ignored', 'reply', 'to_decide']);

  repo.markRejectedSeen(db, [answered, undecided, rejected, mine], true);
  const seen = db.prepare('SELECT id FROM vacancies WHERE seen_at IS NOT NULL').all().map((row) => row.id);
  assert.deepEqual(seen, [rejected]);
});
