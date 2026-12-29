import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as applications from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { databaseReport } from '../src/server/db-check.ts';
import { MIGRATIONS, migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import { startErrorPage } from '../src/server/start-error.ts';

const versionOf = (path: string): unknown => {
  const db = openDb(path);
  try {
    return db.prepare('PRAGMA user_version').get()?.user_version;
  } finally {
    db.close();
  }
};

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  assert.ok(address && typeof address === 'object');
  return address.port;
}

const answers = (host: string, port: number): Promise<boolean> =>
  new Promise((done) => {
    const socket = connect({ host, port, timeout: 1000 });
    const finish = (open: boolean) => {
      socket.destroy();
      done(open);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });

function startServer(root: string, dataDir: string, port: number, more: NodeJS.ProcessEnv = {}, preload: string[] = []): ChildProcess {
  const env = { ...process.env, APPDATA: root, LOCALAPPDATA: root, HOME: root, USERPROFILE: root, XDG_DATA_HOME: root, JOBFINDER_DATA_DIR: dataDir, JOBFINDER_PORT: String(port), ...more };
  return spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...preload, join(import.meta.dirname, '..', 'src', 'server', 'main.ts')], { env, stdio: 'ignore' });
}

async function stop(server: ChildProcess, port: number): Promise<void> {
  if (server.exitCode !== null) return;
  const gone = once(server, 'exit');
  await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: 'POST' }).catch(() => server.kill());
  const timer = setTimeout(() => server.kill(), 5000);
  await gone;
  clearTimeout(timer);
}

async function until(server: ChildProcess, ready: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 150 && server.exitCode === null; i++) {
    if (await ready()) return;
    await sleep(100);
  }
  assert.fail('сервер не запустился или не дошёл до нужного места');
}

test('сервер отвечает только на 127.0.0.1, а копия базы снята до миграций', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jf-start-'));
  const dataDir = join(root, 'data');
  const old = MIGRATIONS.length - 1;
  const port = await freePort();

  mkdirSync(dataDir, { recursive: true });
  const before = openDb(join(dataDir, 'jobfinder.db'));
  migrate(before, old);
  before.close();

  const server = startServer(root, dataDir, port);
  try {
    await until(server, () => answers('127.0.0.1', port));
    const others = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address));
    const seen = await Promise.all(['127.0.0.2', ...others].map((host) => answers(host, port)));
    assert.ok(!seen.includes(true), 'сервер виден не только на 127.0.0.1');
  } finally {
    await stop(server, port);
  }
  const copies = existsSync(join(dataDir, 'backups')) ? readdirSync(join(dataDir, 'backups')).filter((f) => f.endsWith('.db')) : [];
  assert.equal(copies.length, 1, 'копия при запуске');
  assert.equal(versionOf(join(dataDir, 'backups', copies[0])), old, 'в копии — база до миграций');
  assert.equal(versionOf(join(dataDir, 'jobfinder.db')), MIGRATIONS.length);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('база новее приложения — не запускается, базу не меняет, копию не делает, причину показывает', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jf-newer-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const newer = openDb(join(dataDir, 'jobfinder.db'));
  migrate(newer);
  newer.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
  assert.throws(() => migrate(newer), /база новее приложения/);
  newer.close();
  const before = readFileSync(join(dataDir, 'jobfinder.db'));

  const server = startServer(root, dataDir, await freePort());
  const timer = setTimeout(() => server.kill(), 60_000);
  await once(server, 'exit');
  clearTimeout(timer);
  assert.equal(server.exitCode, 1);
  assert.deepEqual(readdirSync(join(dataDir, 'backups')), []);
  assert.ok(before.equals(readFileSync(join(dataDir, 'jobfinder.db'))));
  assert.match(startErrorPage(join(dataDir, 'jobfinder.log')), /<p>[^<]*база новее приложения[^<]*npm run restore/);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('настройки в базе испорчены — приложение не запускается, базу не меняет и называет, как вернуть копию', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jf-broken-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const db = openDb(join(dataDir, 'jobfinder.db'));
  migrate(db);
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'settings'").all()) db.exec(`DROP TRIGGER "${String(name)}"`);
  const broken = '{"concurrency": 7, "messageModel": "son';
  db.prepare("INSERT INTO settings (key, value) VALUES ('settings', ?)").run(broken);
  db.close();

  const server = startServer(root, dataDir, await freePort());
  const timer = setTimeout(() => server.kill(), 60_000);
  await once(server, 'exit');
  clearTimeout(timer);
  assert.equal(server.exitCode, 1);
  const page = startErrorPage(join(dataDir, 'jobfinder.log'));
  assert.match(page, /<p>[^<]*испорчены настройки \(settings\)[^<]*npm run restore/);
  assert.doesNotMatch(page, /messageModel/, 'содержимое в журнал не пишем');
  const doctor = databaseReport(join(dataDir, 'jobfinder.db'));
  assert.equal(doctor.level, 'fail', 'doctor не говорит «исправлять не нужно»');
  assert.match(doctor.detail, /испорчены настройки \(settings\).*npm run restore/);
  assert.deepEqual(readdirSync(join(dataDir, 'backups')), [], 'копия испорченной базы не вытесняет хорошие');
  const after = openDb(join(dataDir, 'jobfinder.db'));
  assert.equal(after.prepare("SELECT value FROM settings WHERE key = 'settings'").get()?.value, broken, 'не затёрто');
  after.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('страница о сбое запуска: причина — только из последнего запуска, без разметки из журнала', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-page-'));
  const path = join(dir, 'jobfinder.log');
  assert.match(startErrorPage(path), /причина не записана/, 'журнала нет');
  writeFileSync(path, '2026-01-01T00:00:00.000Z INFO запуск, данные: x\n2026-01-01T00:00:01.000Z ERROR прошлая беда\n2026-01-02T00:00:00.000Z INFO запуск, данные: x\n');
  assert.match(startErrorPage(path), /причина не записана/);
  appendFileSync(path, '2026-01-02T00:00:01.000Z ERROR порт <занят> & всё\n');
  assert.match(startErrorPage(path), /порт &lt;занят&gt; &amp; всё/);
  rmSync(dir, { recursive: true, force: true });
});

test('внешние ключи включены — запись без вакансии база не примет', () => {
  const db = openDb(':memory:');
  migrate(db);
  assert.throws(() => db.prepare("INSERT INTO status_events (vacancy_id, status, actor, at) VALUES (999, 'new', 'system', '2026-01-01T00:00:00.000Z')").run(), /FOREIGN KEY/);
});

test('запуск сам вакансии не собирает — ни сразу, ни по часам: только проверяет доступ; «Игнор» после долгой тишины ставит', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jf-quiet-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, 'jobfinder.db');
  const db = openDb(path);
  migrate(db);
  repo.updateSettings(db, { enabledSources: ['demo'], onboarding: { ...repo.getSettings(db).onboarding, done: true } });
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'BA', company: 'Acme', description: 'Нужен SQL. '.repeat(20), publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  applications.apply(db, job.vacancyId, []);
  const month = new Date(Date.now() - 30 * 86_400_000).toISOString();
  repo.setLastContact(db, job.vacancyId, month, month);
  db.close();

  const asked = join(root, 'asked.txt');
  const note = `import { appendFileSync } from 'node:fs'; const note = (what) => appendFileSync(${JSON.stringify(asked)}, what + ' ');`;
  writeFileSync(join(root, 'sources.mjs'), `${note} export const createSources = () => [{ id: 'demo', name: 'demo', fetch: async () => (note('сбор'), []), probe: async () => (note('доступ'), 'есть') }];`);
  // Час на этих часах — двадцать миллисекунд: расписание сработало бы много раз.
  writeFileSync(join(root, 'hurry.mjs'), `${note} const { setInterval: every, setTimeout: later } = globalThis;
    globalThis.setInterval = (run, ms, ...rest) => every((...args) => (note('час'), run(...args)), Math.min(ms, 20), ...rest);
    globalThis.setTimeout = (run, ms, ...rest) => later(run, ms > 60_000 ? 20 : ms, ...rest);`);
  const seen = () => (existsSync(asked) ? readFileSync(asked, 'utf8').split(' ') : []);
  const port = await freePort();
  const server = startServer(root, dataDir, port, { JOBFINDER_SOURCES: join(root, 'sources.mjs') }, ['--import', pathToFileURL(join(root, 'hurry.mjs')).href]);
  try {
    await until(server, () => seen().includes('доступ') && seen().filter((what) => what === 'час').length >= 30);
  } finally {
    await stop(server, port);
  }
  assert.ok(!seen().includes('сбор'), 'источник спросили без просьбы человека');
  const after = openDb(path);
  assert.equal(repo.findVacancy(after, job.vacancyId)?.status, 'ignored');
  after.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
