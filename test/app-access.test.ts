import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import { apply } from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { initLog, log } from '../src/server/log.ts';
import * as repo from '../src/server/repo.ts';
import * as resume from '../src/server/resume.ts';
import { buildApp, isLocalHost, isLocalOrigin } from '../src/server/app.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import type { Settings } from '../src/shared/types.ts';
import { DEFAULT_ROLE, sanitizeRole, withRoleIds } from '../src/shared/role.ts';
import { feedFilters } from './fake-hirify.ts';
import { launches } from './fake-claude.ts';
import { heard, idleWorker } from './support.ts';

// Сервер отвечает только запросам к своему адресу и со своих страниц (CSRF, DNS rebinding).

test('Host и Origin — только этот компьютер', () => {
  assert.equal(isLocalHost('127.0.0.1:47821'), true);
  assert.equal(isLocalHost('localhost:5173'), true);
  assert.equal(isLocalHost('[::1]:47821'), true);
  assert.equal(isLocalHost('evil.example:47821'), false);
  assert.equal(isLocalHost('127.0.0.1.evil.example'), false);
  assert.equal(isLocalHost(undefined), false);
  assert.equal(isLocalOrigin('http://127.0.0.1:47821'), true);
  assert.equal(isLocalOrigin('http://localhost:5173'), true);
  assert.equal(isLocalOrigin('https://evil.example'), false);
  assert.equal(isLocalOrigin('null'), false);
});

function localApp(onShutdown: () => void = () => undefined, sources: SourceModule[] = []) {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-access-'));
  // Настройка пройдена — иначе остальное приложение недоступно.
  repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, done: true } });
  const app = buildApp({
    db,
    worker: idleWorker(db),
    sources,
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
    onShutdown,
    runClaude: () => Promise.resolve({ kind: 'error', message: 'модели в этом тесте нет' }),
  });
  return { app, db, dir };
}

test('запрос с чужого сайта или чужого имени хоста — 403, своё — как обычно', async () => {
  let shutdowns = 0;
  const { app } = localApp(() => {
    shutdowns++;
  });
  try {
    const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/api/worker/resume', headers });
    assert.equal((await post({ host: '127.0.0.1:47821' })).statusCode, 200, 'без Origin — свой запрос');
    assert.equal((await post({ host: '127.0.0.1:47821', origin: 'http://127.0.0.1:47821' })).statusCode, 200);
    assert.equal((await post({ host: '127.0.0.1:47821', origin: 'https://evil.example' })).statusCode, 403, 'CSRF');
    assert.equal((await post({ host: '127.0.0.1:47821', origin: 'null' })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/api/state', headers: { host: 'evil.example:47821' } })).statusCode, 403, 'DNS rebinding');
    assert.equal((await app.inject({ method: 'POST', url: '/api/shutdown', headers: { host: '127.0.0.1:47821', origin: 'https://evil.example' } })).statusCode, 403);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(shutdowns, 0, 'чужой сайт приложение не закрыл');
  } finally {
    await app.close();
  }
});

test('форма настроек меняет только свои поля — роль, условия и фильтры через неё не проходят', async () => {
  const { app, db } = localApp();
  try {
    const before = repo.getSettings(db);
    // Значения годные: негодные база отбросила бы при чтении, и лишнее поле формы осталось бы незамеченным.
    const role = { ...DEFAULT_ROLE, ...sanitizeRole({ name: 'чужая роль', roles: [{ name: 'Line cook', grades: {} }] }) };
    const foreign: Partial<Settings> = {
      role: { ...role, roles: withRoleIds(role.roles, []) }, conditions: { ...before.conditions, languages: ['en'], anyFormat: ['RS'] }, filters: feedFilters(7), messageRules: ['чужое правило'], resumeRules: ['чужое правило'],
      linkedinLoggedIn: true, resumeFile: { fileName: 'cv.txt', lang: 'en', pages: null, uploadedAt: 'x' }, onboarding: { ...before.onboarding, done: false },
    };
    const other = localApp();
    repo.updateSettings(other.db, foreign);
    const stored = Object.entries(repo.getSettings(other.db)).filter(([key]) => key in foreign);
    const own = new Map(Object.entries(before));
    for (const [key, value] of stored) assert.notDeepEqual(value, own.get(key), `${key}: значение годное и отличается`);
    await other.app.close();

    const reply = await app.inject({ method: 'PUT', url: '/api/settings', headers: { host: '127.0.0.1:47821' }, payload: { perWindowCap: 7, ...foreign } });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(repo.getSettings(db), { ...before, perWindowCap: 7 });
  } finally {
    await app.close();
  }
});

test('строка вместо содержимого резюме не принимается, прежнее резюме остаётся', async () => {
  const { app, db } = localApp();
  try {
    ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'System Analyst', company: 'Acme', description: 'REST, SQL, BPMN.', publishedAt: null });
    const [job] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    const doc = { summary: 'v1', places: [], skills: [], languages: '', education: '', coverage: [] };
    resume.saveDraft(db, job.vacancyId, 'en', doc);
    const before = resume.getView(db, job.vacancyId);
    const put = (payload: object) => app.inject({ method: 'PUT', url: `/api/vacancies/${job.vacancyId}/resume`, headers: { host: '127.0.0.1:47821' }, payload });
    for (const payload of [{ doc: 'строка' }, { doc: { summary: 'v2' } }, {}]) {
      const reply = await put(payload);
      assert.equal(reply.statusCode, 400, JSON.stringify(payload));
      assert.match(reply.body, /не содержимое резюме/);
    }
    assert.deepEqual(resume.getView(db, job.vacancyId), before);
    assert.equal((await put({ doc: { ...doc, summary: 'v2' } })).statusCode, 200);
    assert.equal(resume.getView(db, job.vacancyId).draft?.doc.summary, 'v2');
  } finally {
    await app.close();
  }
});

test('вакансия с незнакомым статусом — отказ с текстом, а не сбой; остальные на месте', async () => {
  const { app, db } = localApp();
  try {
    for (const n of [1, 2]) ingest(db, 'demo', { externalId: String(n), url: `https://example.com/${n}`, title: `Повар ${n}`, company: `Кафе ${n}`, description: `Кухня и смены номер ${n}.`, publishedAt: null });
    db.exec("DROP TRIGGER vacancies_update; UPDATE vacancies SET status = 'из будущего' WHERE id = 1");
    const get = (id: number) => app.inject({ method: 'GET', url: `/api/vacancies/${id}`, headers: { host: '127.0.0.1:47821' } });
    const broken = await get(1);
    assert.deepEqual([broken.statusCode, broken.json().error], [400, 'вакансия не найдена']);
    assert.equal((await get(2)).statusCode, 200);
  } finally {
    await app.close();
  }
});

test('открыли «Мои отклики» — отклик, на который 14 дней не отвечают, уже в «Игноре»', async () => {
  const { app, db } = localApp();
  try {
    ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Повар', company: 'Кафе', description: 'Кухня и смены.', publishedAt: null });
    const [job] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    apply(db, job.vacancyId, []);
    const shown = async () => (await app.inject({ method: 'GET', url: '/api/applications', headers: { host: '127.0.0.1:47821' } })).json().map((row: { status: string }) => row.status);
    assert.deepEqual(await shown(), ['applied']);
    db.exec("UPDATE vacancies SET last_contact_at = '2026-01-01T00:00:00.000Z'; UPDATE status_events SET at = '2026-01-01T00:00:00.000Z'");
    assert.deepEqual(await shown(), ['ignored']);
  } finally {
    await app.close();
  }
});

test('запрос не того вида — понятный отказ, а не сбой', async () => {
  const { app, db } = localApp();
  try {
    ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Повар', company: 'Кафе', description: 'Кухня и смены.', publishedAt: null });
    const [job] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    const send = (method: 'POST' | 'PUT', url: string, payload: object) => app.inject({ method, url, headers: { host: '127.0.0.1:47821' }, payload });
    assert.equal((await send('POST', '/api/vacancies/1/apply', { contacts: [{ type: 'pager', value: '123', name: 5 }] })).statusCode, 200);
    assert.deepEqual(repo.contactsOf(db, 1).map((c) => [c.type, c.value, c.name]), [['other', '123', null]]);
    const refused: ['POST' | 'PUT', string, object, RegExp][] = [
      ['POST', '/api/vacancies/1/apply', { contacts: 'строка' }, /contacts — не список/],
      ['POST', '/api/vacancies/1/messages', { format: 'constructor' }, /неизвестный формат сообщения/],
      ['PUT', '/api/vacancies/1/status', { status: 'готово' }, /такой статус вручную не ставится/],
      ['POST', '/api/vacancies/1/interviews/past', { stage: 'other', stageName: 7, date: '2026-12-01', time: '10:00' }, /назовите этап/],
      ['POST', '/api/vacancies/1/interviews/past', { stage: 'screen', date: '2026-02-31', time: null }, /такой даты или времени нет: 2026-02-31/],
      ['POST', '/api/vacancies/1/interviews/past', { stage: 'screen', date: '', time: null }, /укажите дату интервью/],
      ['POST', '/api/agent/settings', { text: 5 }, /пустая реплика/],
      ['POST', '/api/onboarding/countries', { op: 'restore', list: 'нигде', country: 'RS' }, /неизвестное действие со страной/],
      ['PUT', '/api/sources/hirify/key', { key: ['ключ'] }, /пустой ключ/],
    ];
    for (const [method, url, payload, reason] of refused) {
      const reply = await send(method, url, payload);
      assert.equal(reply.statusCode, 400, `${url}: ${reply.body}`);
      assert.match(reply.body, reason);
    }
    assert.deepEqual((await send('POST', '/api/recheck', { vacancyIds: 'все' })).json(), { queued: 0 });
  } finally {
    await app.close();
  }
});

test('максимум знаков из запроса — только у поля на сайте; у письма — из настроек', async () => {
  const { app, db, dir } = localApp();
  try {
    writeFileSync(join(dir, 'style.md'), 'Коротко.');
    ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Повар', company: 'Кафе', description: 'Гриль, смены.', publishedAt: null });
    const [job] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    const asked = (format: string) => heard(() => Promise.resolve(app.inject({ method: 'POST', url: `/api/vacancies/${job.vacancyId}/messages`, headers: { host: '127.0.0.1:47821' }, payload: { format, maxChars: 200 } })));
    assert.match(await asked('site'), /Не больше 194 символов/);
    assert.match(await asked('email'), new RegExp(`Не больше ${Math.floor(repo.getSettings(db).emailMaxChars * 0.97)} символов`));
  } finally {
    await app.close();
  }
});

test('поле на сайте без максимума знаков — отказ с причиной, Claude не запускается', async () => {
  const { app, db, dir } = localApp();
  try {
    writeFileSync(join(dir, 'style.md'), 'Коротко.');
    ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Повар', company: 'Кафе', description: 'Гриль, смены.', publishedAt: null });
    const [job] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    const { calls } = await launches(async () => {
      for (const maxChars of [undefined, null, 0]) {
        const reply = await app.inject({ method: 'POST', url: `/api/vacancies/${job.vacancyId}/messages`, headers: { host: '127.0.0.1:47821' }, payload: { format: 'site', maxChars } });
        assert.deepEqual([reply.statusCode, reply.json().error], [400, 'для поля на сайте укажите максимум символов'], String(maxChars));
      }
    });
    assert.equal(calls.length, 0);
  } finally {
    await app.close();
  }
});

test('вход в LinkedIn во время настройки обычный сбор не запускает, после неё — запускает', async () => {
  let collected = 0;
  const linkedin: SourceModule = {
    id: 'linkedin',
    name: 'LinkedIn',
    fetch: () => {
      collected++;
      return Promise.resolve([]);
    },
    openLoginWindow: (onLoggedIn) => Promise.resolve(onLoggedIn()),
  };
  const { app, db } = localApp(undefined, [linkedin]);
  const login = async (done: boolean) => {
    repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, done } });
    assert.equal((await app.inject({ method: 'POST', url: '/api/sources/linkedin/login', headers: { host: '127.0.0.1:47821' } })).statusCode, 202);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return collected;
  };
  try {
    assert.equal(await login(false), 0);
    assert.equal(await login(true), 1);
  } finally {
    await app.close();
  }
});

test('PDF резюме не записался — в журнале нет ни имени из названия файла, ни папки пользователя', (t) => {
  const { dir } = localApp();
  const file = join(dir, 'app.log');
  initLog(file);
  t.after(() => initLog(join(dir, 'other.log')));
  const path = join(homedir(), 'нет такой папки', 'Alex_Demin_Acme.pdf');
  try {
    writeFileSync(path, '');
  } catch (error) {
    log('warn', 'резюме: PDF не сохранён', error);
  }
  const at = join(homedir(), 'JobFinder');
  const loud = Object.assign(new Error(`rename ${at}`), { dest: join(homedir(), 'CV', 'Alex_Demin.pdf'), stack: `Error: ${join(homedir(), 'CV', 'Alex_Demin.pdf')}\n  at ${pathToFileURL(at).href}/main.ts:1:1` });
  for (const extra of [undefined, `cannot read ${at}`, { path: at }, at.replaceAll('\\', '/'), loud, at.toUpperCase(), tmpdir()]) log('info', `запуск, данные: ${at}`, extra);
  const written = readFileSync(file, 'utf8');
  assert.match(written, /PDF не сохранён .*ENOENT/);
  const folder = basename(homedir()).toLowerCase();
  const parts = written.toLowerCase().split(/[\\/\s'"]+/);
  assert.ok(folder.length > 2 && !written.includes('Demin') && !parts.includes(folder), written);
});

test('имя файла резюме не попадает в журнал — ни при отказе, ни при сбое', async (t) => {
  const { app, db, dir } = localApp();
  t.after(() => app.close());
  const log = join(dir, 'app.log');
  initLog(log);
  const send = async (payload: Buffer, host = '127.0.0.1:47821') =>
    (await app.inject({ method: 'POST', url: '/api/resume-upload?name=Alex_Demin_CV.txt', headers: { host, 'content-type': 'application/octet-stream' }, payload })).statusCode;
  assert.equal(await send(Buffer.alloc(16 * 1024 * 1024)), 413);
  assert.equal(await send(Buffer.from('x'), 'evil.example'), 403);
  db.close();
  assert.equal(await send(Buffer.from('Business analyst with SQL. '.repeat(20))), 500);
  const written = readFileSync(log, 'utf8');
  assert.equal(written.match(/POST \/api\/resume-upload/g)?.length, 3, written);
  assert.doesNotMatch(written, /Demin/);
});
