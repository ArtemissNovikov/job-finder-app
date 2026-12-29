// Приложение закрыли посреди работы: настоящий сервер отдельным процессом, Claude подставной и молчит. Данные вымышленные.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { apply } from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import * as interviews from '../src/server/interviews.ts';
import * as repo from '../src/server/repo.ts';

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  assert.ok(address && typeof address === 'object');
  return address.port;
}

const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Настройка пройдена, одна подходящая вакансия с прошедшим интервью. */
function world() {
  const root = mkdtempSync(join(tmpdir(), 'jf-closed-'));
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'profile'), { recursive: true });
  for (const name of ['proximity-map.md', 'stories.md']) cpSync(join(import.meta.dirname, '..', 'prototype', 'profile', name), join(dataDir, 'profile', name));
  const db = openDb(join(dataDir, 'jobfinder.db'));
  migrate(db);
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Analyst', company: 'Acme', description: 'Нужны REST и SQL. '.repeat(20), publishedAt: null });
  const [{ vacancyId, ...job }] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, { ...job, vacancyId }, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  apply(db, vacancyId, []);
  const header = { name: 'Alex Demin', city: 'Ереван', email: 'alex.demo@example.com', phone: '', linkedin: '', telegram: '', availability: '', languages: 'English', education: '' };
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: header }, onboarding: { ...repo.getSettings(db).onboarding, started: true, done: true } });
  const interviewId = interviews.addPast(db, { vacancyId, stage: 'screen', stageName: null, startsAt: new Date(Date.now() - 86_400_000), employerTz: 'UTC' });
  db.close();
  const [asked, answers] = [join(root, 'asked.txt'), join(root, 'answers')];
  const fake = join(root, 'claude.mjs');
  writeFileSync(fake, `
    import { appendFileSync, existsSync } from 'node:fs';
    process.stdin.resume().on('end', () => {
      appendFileSync(${JSON.stringify(asked)}, process.pid + '\\n');
      if (existsSync(${JSON.stringify(answers)})) return process.stdout.write('{"is_error":true,"result":"хватит"}');
      setTimeout(() => process.exit(), 60_000);
    });`);
  const pids = () => (existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n').map(Number) : []);
  return { root, dataDir, vacancyId, interviewId, fake, pids, answer: () => writeFileSync(answers, '') };
}

async function start(w: ReturnType<typeof world>) {
  const port = await freePort();
  const env = { ...process.env, APPDATA: w.root, LOCALAPPDATA: w.root, HOME: w.root, USERPROFILE: w.root, JOBFINDER_DATA_DIR: w.dataDir, JOBFINDER_PORT: String(port), JOBFINDER_CLAUDE: w.fake };
  const server: ChildProcess = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'src', 'server', 'main.ts')], { env, stdio: 'ignore' });
  const send = (method: string, path: string, body?: object) =>
    fetch(`http://127.0.0.1:${port}/api${path}`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const get = async (path: string) => (await send('GET', path)).json();
  const until = async (what: string, done: () => Promise<boolean>) => {
    for (let i = 0; i < 150; i++) {
      if (await done().catch(() => false)) return;
      await sleep(100);
    }
    assert.fail(`не дождались: ${what}`);
  };
  await until('сервер запустился', async () => (await send('GET', '/health')).ok);
  return { server, send, get, until };
}

test('приложение запустили — отклик, на который 14 дней не отвечают, сам уходит в «Игнор»', async (t) => {
  const w = world();
  const db = openDb(join(w.dataDir, 'jobfinder.db'));
  ingest(db, 'demo', { externalId: '2', url: 'https://example.com/2', title: 'BA', company: 'Lumen Pay', description: 'Нужен BPMN. '.repeat(20), publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  apply(db, job.vacancyId, []);
  db.exec("UPDATE vacancies SET last_contact_at = '2026-01-01T00:00:00.000Z'; UPDATE status_events SET at = '2026-01-01T00:00:00.000Z'");
  db.close();
  const { server, get, send, until } = await start(w);
  t.after(() => server.kill());
  await until('статус «Игнор»', async () => (await get(`/vacancies/${job.vacancyId}`)).row.status === 'ignored');
  assert.equal((await get(`/vacancies/${w.vacancyId}`)).row.status, 'applied', 'с интервью — остаётся');
  await send('POST', '/shutdown');
  await once(server, 'exit');
});

test('приложение закрыли посреди письма, резюме, поиска контактов, разбора и ответа агента — всё прервано сразу; после запуска это видно и само не повторяется', async (t) => {
  const w = world();
  const first = await start(w);
  t.after(() => first.server.kill());
  const vacancy = `/vacancies/${w.vacancyId}`;
  const dialog = 'HR: Расскажите о себе и о последнем проекте?\nAlex Demin: Описал процесс сверки платежей и согласовал его с банками.\n'.repeat(5);
  for (const [path, body] of [[`${vacancy}/messages`, { format: 'email', wishes: '' }], [`${vacancy}/resume`, {}], [`${vacancy}/people/search`, {}], [`/interviews/${w.interviewId}/transcript`, { fileName: 'talk.txt', text: dialog }], ['/agent/settings', { text: 'привет' }]] as const) {
    first.send('POST', path, body).catch(() => undefined);
  }
  await first.until('Claude спросили пять раз', async () => w.pids().length === 5);
  assert.deepEqual((await first.get('/state')).tasks.now.toSorted(), ['agent', 'contacts', 'message', 'resume', 'review'], 'о чём предупредит «Выключить»');

  const gone = once(first.server, 'exit');
  await first.send('POST', '/shutdown');
  assert.notEqual(await Promise.race([gone, sleep(8000, 'висит')]), 'висит', '«Выключить» не ждёт ответа Claude');

  await first.until('запуски Claude остановлены', async () => !w.pids().some(alive));

  const second = await start(w);
  t.after(() => second.server.kill());
  const interrupted = async () => (await second.get(vacancy)).row.interrupted.toSorted();
  assert.deepEqual(await interrupted(), ['contacts', 'message', 'resume', 'review']);
  assert.deepEqual((await second.get('/applications?filter=active&q='))[0].interrupted.toSorted(), ['contacts', 'message', 'resume', 'review'], 'видно и в списке');
  const resume = await second.get(`${vacancy}/resume`);
  assert.deepEqual([resume.status, resume.error], ['error', 'приложение закрыли, пока оно собиралось'], 'не «none»: иначе карточка собрала бы его сама');
  assert.equal((await second.get('/agent/settings')).interrupted, true);
  assert.deepEqual((await second.get('/state')).tasks.now, []);
  await sleep(500);
  assert.equal(w.pids().length, 5, 'само ничего не повторилось');

  w.answer();
  await second.send('POST', `${vacancy}/messages`, { format: 'email', wishes: '' });
  assert.deepEqual([w.pids().length, await interrupted()], [6, ['contacts', 'resume', 'review']], 'повторённое больше не «прервано»');
  await second.send('DELETE', `${vacancy}/interrupted`);
  assert.deepEqual(await interrupted(), []);
  assert.equal((await second.get(`${vacancy}/resume`)).status, 'none');
  await second.send('POST', '/shutdown');
  await once(second.server, 'exit');
});
