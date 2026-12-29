// Какие запросы закрыты: пока настройка не пройдена, пока идёт проверка фильтров и когда настройка пройдена. Список сверяется с сервером: новый запрос экрана настройки без строки здесь — красный тест.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/server/app.ts';
import { migrate, openDb } from '../src/server/db.ts';
import { upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import type { Filter } from '../src/shared/filters.ts';
import { oneOf } from '../src/shared/read.ts';
import { idleWorker } from './support.ts';

const ACTS: Record<string, object | null> = {
  'POST /api/onboarding/step': { step: 'role' },
  'POST /api/onboarding/close': { step: 'conditions' },
  'POST /api/onboarding/say': { step: 'sources', text: 'поправь' },
  'POST /api/onboarding/confirm': { step: 'sources', proposals: [] },
  'POST /api/onboarding/retry': { step: 'sources' },
  'POST /api/onboarding/resume/:id/confirm': { contacts: {}, lang: 'en' },
  'POST /api/onboarding/grade': { roleId: 'r1', grade: 'lead', fits: false },
  'POST /api/onboarding/countries': { op: 'remove', country: 'RS' },
  'POST /api/onboarding/filters/:id/approve': { approved: true },
  'DELETE /api/onboarding/filters/:id': {},
  // Не меняют базу: вторая проверка и отказ от загруженного файла.
  'POST /api/onboarding/check': {},
  'DELETE /api/onboarding/resume/:id': null,
};

/** Все запросы, которые принимает сервер: «POST /api/check». */
const routesOf = (app: ReturnType<typeof buildApp>): string[] =>
  app.printRoutes({ commonPrefix: false }).split('\n').reduce<{ path: string[]; found: string[] }>(({ path, found }, line) => {
    const m = /^(.*?[├└]── )(\S+)(?: \(([^)]+)\))?/.exec(line);
    if (!m) return { path, found };
    const at = [...path.slice(0, m[1].length / 4 - 1), m[2]];
    return { path: at, found: [...found, ...(m[3] ?? '').split(', ').map((method) => `${method} ${at.join('')}`)] };
  }, { path: [], found: [] }).found;

/** Приложение на шаге «Источники»: предыдущие шаги закрыты, проверка фильтра отвечает только после `release`. */
async function world() {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-lock-'));
  const fits = { fits: true, condition: '' };
  const filter: Filter = { id: 'f1', source: 'linkedin', roleIds: ['r1'], keywords: 'cook', place: { kind: 'country', code: 'RS' }, remote: false, level: null, approved: false, enabled: false, reset: null, countryFlagged: false, geoId: '101855366', feed: null };
  const s = repo.getSettings(db);
  const steps = { ...s.onboarding.steps };
  for (const step of ['resume', 'role', 'did', 'didnt', 'conditions'] as const) steps[step] = { closed: true, stale: false, greeted: true };
  upsertMapEntry(db, { subject: 'Гриль', kind: 'skill', level: 'have', evidence: null, aliases: null, source: 'seeker', section: 'Навыки' });
  repo.updateSettings(db, {
    resumeFile: { fileName: 'cv.txt', lang: 'en', pages: null, uploadedAt: 'x' }, profileText: 'Cook', linkedinLoggedIn: true, filters: [filter], conditions: { ...s.conditions, anyFormat: ['RS'], languages: ['ru'] },
    role: { ...s.role, roles: [{ id: 'r1', name: 'Cook', aliases: [], grades: { intern: fits, junior: fits, middle: fits, senior: fits, lead: fits } }] }, onboarding: { ...s.onboarding, started: true, steps: { ...steps, sources: { closed: false, stale: false, greeted: true } }, openStep: 'sources' },
  });
  const calls = { claude: 0, collected: 0 };
  let release = () => undefined as void;
  const source: SourceModule = { id: 'linkedin', name: 'LinkedIn', fetch: async () => (calls.collected++, []), preview: () => new Promise((resolve) => (release = resolve)) };
  const app = buildApp({
    db, worker: idleWorker(db), sources: [source], webDir: dir, proximityMapPath: join(dir, 'map.md'), stylePath: join(dir, 's.md'), resumePath: join(dir, 'r.md'), storiesPath: join(dir, 'st.md'), profileDir: dir, sandboxDir: dir, dataDir: dir,
    whisper: { exe: '', model: '', dir }, selfUrl: 'http://127.0.0.1:0', onShutdown: () => undefined, runClaude: async () => (calls.claude++, { kind: 'error', message: 'нет' }),
  });
  const send = (act: string, payload?: object) => {
    const [method, url] = act.split(' ');
    return app.inject({ method: oneOf(['GET', 'POST', 'DELETE'], method) ?? 'PUT', url: url.replace(/:\w+/g, 'f1'), headers: { host: '127.0.0.1:47821' }, ...(payload ? { payload } : {}) });
  };
  const snapshot = () => JSON.stringify(['settings', 'conversation_messages', 'proximity_map'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
  await app.ready();
  const close = () => {
    release();
    return app.close();
  };
  return { db, app, send, snapshot, calls, close };
}

test('пока идёт проверка фильтров, каждый запрос экрана настройки отклонён и база не меняется', async () => {
  const { app, send, snapshot, calls, close } = await world();
  try {
    const mounted = routesOf(app).filter((r) => /^(POST|PUT|PATCH|DELETE) \/api\/onboarding\//.test(r));
    assert.deepEqual(mounted.sort(), Object.keys(ACTS).sort(), 'новый запрос экрана настройки — впишите его в список');
    assert.equal((await send('POST /api/onboarding/check', {})).statusCode, 200);
    const before = snapshot();
    for (const [act, payload] of Object.entries(ACTS)) {
      if (!payload) continue;
      const answer = await send(act, payload);
      assert.equal(answer.statusCode, 400, act);
      assert.match(answer.body, /идёт проверка фильтров|проверка уже идёт/, act);
    }
    assert.equal(snapshot(), before);
    assert.equal(calls.claude, 0, 'агента не звали');
  } finally {
    await close();
  }
});

test('настройка пройдена — ни один запрос её экрана роль, условия и фильтры больше не меняет: дальше только через агента, с журналом и отменой', async () => {
  const { db, send, snapshot, calls, close } = await world();
  try {
    repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, done: true } });
    const before = snapshot();
    for (const [act, payload] of Object.entries(ACTS)) {
      if (!payload) continue;
      const answer = await send(act, payload);
      assert.deepEqual([answer.statusCode, answer.json().error], [400, 'настройка уже пройдена'], act);
    }
    assert.equal(snapshot(), before);
    assert.equal(calls.claude, 0, 'агента не звали');
  } finally {
    await close();
  }
});

test('пока настройка не пройдена, закрыто всё, кроме её экрана, источников, загрузки резюме, голоса, состояния и выключения', async () => {
  const OPEN = /^\/api\/(health|state|onboarding|resume-upload|stt|sources|shutdown)(\/|$)/;
  const { app, send, snapshot, calls, close } = await world();
  try {
    const all = routesOf(app).filter((r) => / \/api\//.test(r) && !r.startsWith('HEAD '));
    const closed = all.filter((r) => !OPEN.test(r.split(' ')[1]));
    assert.ok(closed.includes('POST /api/check') && closed.includes('POST /api/agent/:target') && closed.length > 40, closed.join('\n'));
    const before = snapshot();
    for (const route of closed) {
      const answer = await send(route, route.startsWith('GET ') ? undefined : {});
      assert.deepEqual([answer.statusCode, answer.json().error], [409, 'сначала закончите настройку'], route);
    }
    assert.equal(snapshot(), before);
    assert.deepEqual(calls, { claude: 0, collected: 0 }, 'ни модель, ни сбор не запускались');
    for (const url of ['health', 'state', 'onboarding', 'sources']) assert.equal((await send(`GET /api/${url}`)).statusCode, 200, url);
  } finally {
    await close();
  }
});
