import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';
import * as resume from '../src/server/resume.ts';
import { buildApp, isLocalHost, isLocalOrigin } from '../src/server/app.ts';
import { idleWorker } from './support.ts';

// 11 NFR-02: сервер отвечает только запросам к своему адресу и со своих страниц (CSRF, DNS rebinding).

test('NFR-02: Host и Origin — только этот компьютер', () => {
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

function localApp(onShutdown: () => void = () => undefined) {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-access-'));
  // Настройка пройдена — иначе остальное приложение недоступно (22, раздел 5).
  repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, done: true } });
  const app = buildApp({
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
    onShutdown,
  });
  return { app, db };
}

test('NFR-02: запрос с чужого сайта или чужого имени хоста — 403, своё — как обычно', async () => {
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

test('CN-02, RL-02: форма настроек меняет только свои поля — роль, условия и фильтры через неё не проходят', async () => {
  const { app, db } = localApp();
  try {
    const before = repo.getSettings(db);
    const reply = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { host: '127.0.0.1:47821' },
      payload: { perWindowCap: 7, role: { name: 'чужая роль' }, conditions: { languages: ['xx'] }, filters: [{ id: 1 }], messageRules: 'чужие правила', onboarding: { done: false } },
    });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(repo.getSettings(db), { ...before, perWindowCap: 7 });
  } finally {
    await app.close();
  }
});

test('08 RV-08: строка вместо содержимого резюме не принимается, прежнее резюме остаётся', async () => {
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

test('ADR 0017: запрос не того вида — понятный отказ, а не сбой', async () => {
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
