import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, openDb } from '../src/server/db.ts';
import { createHirifySource, HIRIFY_SECRET, toPublication } from '../src/server/sources/hirify.ts';
import { readSecret, saveSecret } from '../src/server/secrets.ts';
import * as repo from '../src/server/repo.ts';
import { runCheck } from '../src/server/collector.ts';
import { sanitizeFilters } from '../src/shared/filters.ts';

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

test('NFR-10: секрет шифруется DPAPI и читается обратно', { skip: process.platform !== 'win32' }, async () => {
  const db = freshDb();
  await saveSecret(db, 'test', 'ключ-123 ✓');
  const stored = repo.getSetting(db, 'secret:test');
  assert.ok(typeof stored === 'string' && stored && !stored.includes('ключ'));
  assert.equal(await readSecret(db, 'test'), 'ключ-123 ✓');
});

test('hirify: поиски → карточки → полный текст только для новых', { skip: process.platform !== 'win32' }, async (t) => {
  const db = freshDb();
  await saveSecret(db, HIRIFY_SECRET, 'test-key');
  const calls: string[] = [];
  const card = (id: number) => ({ vacancy_id: id, title: `Аналитик ${id}`, slug: `analyst-${id}` });
  repo.updateSettings(db, { filters: [{ id: 'f1', source: 'hirify', roleIds: [], keywords: 'BA', place: { kind: 'anywhere' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: null, feed: { id: 7, name: 'BA', criteria: {} } }] });
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    calls.push(input.pathname);
    const json = (data: unknown, meta = {}) => new Response(JSON.stringify({ ok: true, data, meta }));
    if (input.pathname === '/api/agent/feeds') return json([{ id: 7, name: 'BA remote', is_active: true }, { id: 8, name: 'off', is_active: false }]);
    if (input.pathname === '/api/agent/feeds/7/vacancies') return json([card(1), card(2)], { last_page: 1 });
    const id = Number(input.pathname.split('/').pop());
    return json({ title: `Аналитик ${id}`, company: { name: 'Acme' }, description: 'Текст', published_at: '2026-10-20T00:00:00Z' });
  });

  const source = createHirifySource(db);
  const publications = await source.fetch({ isKnown: (id) => id === '1', isSeen: () => false, markSeen: () => {}, firstRun: false, screenTitles: async (cards) => cards, restoredCards: () => [] });
  assert.deepEqual(
    publications.map((p) => [p.externalId, p.company, p.description]),
    [['2', 'Acme', 'Текст']],
  );
  assert.ok(!calls.includes('/api/agent/feeds/8/vacancies'), 'поиск, чей фильтр не включён, не читается');
  assert.ok(!calls.includes('/api/agent/vacancies/1'), 'известная вакансия не открывается повторно');
});

test('hirify: скрытая компания — «Неизвестно», ссылка по slug', () => {
  const pub = toPublication({ vacancy_id: 5, title: 'BA', slug: 'ba-5' }, { company_masked: true, company: 'X', description: 'd' });
  assert.equal(pub.company, null);
  assert.equal(pub.url, 'https://hirify.me/vacancy/ba-5');
});

/** Поддельный hirify: один поиск с заданными карточками; полная вакансия — с датой, когда её нашёл hirify. */
function fakeHirify(t: { mock: { method: Function } }, ids: () => number[], createdAt: (id: number) => string, reads: number[]) {
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    const json = (data: unknown, meta = {}) => new Response(JSON.stringify({ ok: true, data, meta }));
    if (input.pathname === '/api/agent/feeds') return json([{ id: 7, name: 'BA', is_active: true }]);
    if (input.pathname === '/api/agent/feeds/7/vacancies') {
      return json(ids().map((id) => ({ vacancy_id: id, title: `Аналитик ${id}`, slug: `a-${id}` })), { last_page: 1 });
    }
    const id = Number(input.pathname.split('/').pop());
    reads.push(id);
    return json({ title: `Аналитик ${id}`, company: `Компания ${id}`, description: `Уникальный текст вакансии номер ${id} про анализ.`, created_at: createdAt(id) });
  });
}

test('DS-06, DS-07: первая проверка — самые свежие, хвост запоминается; дальше — только новые', { skip: process.platform !== 'win32' }, async (t) => {
  const db = freshDb();
  await saveSecret(db, HIRIFY_SECRET, 'test-key');
  repo.updateSettings(db, { filters: [{ id: 'f1', source: 'hirify', roleIds: [], keywords: 'BA', place: { kind: 'anywhere' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: null, feed: { id: 7, name: 'BA', criteria: {} } }], hirifyMaxReads: 3, enabledSources: ['hirify'] });
  const today = new Date().toISOString();
  let feed = [101, 105, 103, 110, 102, 108];
  const reads: number[] = [];
  fakeHirify(t, () => feed, () => today, reads);
  const sources = [createHirifySource(db)];

  // Первая проверка: из 6 читаются 3 самых свежих по ID, остальные 3 — базовая линия.
  await runCheck(db, sources);
  assert.deepEqual(reads, [110, 108, 105]);
  assert.equal(repo.countJobs(db).pending, 3);

  // За «день» появились две новые — читаются только они, не старый хвост.
  reads.length = 0;
  feed = [...feed, 111, 112];
  await runCheck(db, sources);
  assert.deepEqual(reads.sort((a, b) => a - b), [111, 112]);

  // Ничего нового — ничего не читается.
  reads.length = 0;
  await runCheck(db, sources);
  assert.deepEqual(reads, []);
});

test('DS-07: новых больше лимита — свежие сейчас, остальные при следующей проверке; старше N дней — не в анализ', { skip: process.platform !== 'win32' }, async (t) => {
  const db = freshDb();
  await saveSecret(db, HIRIFY_SECRET, 'test-key');
  repo.updateSettings(db, { filters: [{ id: 'f1', source: 'hirify', roleIds: [], keywords: 'BA', place: { kind: 'anywhere' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: null, feed: { id: 7, name: 'BA', criteria: {} } }], hirifyMaxReads: 2, maxAgeDays: 14, enabledSources: ['hirify'] });
  repo.markSeen(db, 'hirify', ['1']); // не первая проверка
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const reads: number[] = [];
  fakeHirify(t, () => [201, 202, 203], (id) => (id === 202 ? old : new Date().toISOString()), reads);
  const sources = [createHirifySource(db)];

  await runCheck(db, sources);
  assert.deepEqual(reads.sort((a, b) => a - b), [202, 203]);
  assert.equal(repo.countJobs(db).pending, 1, 'вакансия 30-дневной давности в анализ не идёт');

  reads.length = 0;
  await runCheck(db, sources);
  assert.deepEqual(reads, [201], 'оставшаяся новая — при следующей проверке');
});

test('ADR 0017: карточка hirify без номера пропускается и не роняет сбор', { skip: process.platform !== 'win32' }, async (t) => {
  const db = freshDb();
  await saveSecret(db, HIRIFY_SECRET, 'test-key');
  repo.updateSettings(db, { filters: [{ id: 'f1', source: 'hirify', roleIds: [], keywords: 'BA', place: { kind: 'anywhere' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: null, feed: { id: 7, name: 'BA', criteria: {} } }] });
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    const json = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
    if (input.pathname === '/api/agent/feeds') return json([{ id: 7, name: 'BA' }]);
    if (input.pathname === '/api/agent/feeds/7/vacancies') return json([null, { title: 'без номера' }, { vacancy_id: '2', title: 'Повар', slug: 'cook-2' }]);
    return json({ title: 'Повар', company: { name: 'Кафе' }, description: 'Текст' });
  });
  const found = await createHirifySource(db).fetch({ isKnown: () => false, isSeen: () => false, markSeen: () => {}, firstRun: false, screenTitles: async (cards) => cards, restoredCards: () => [] });
  assert.deepEqual(found.map((p) => [p.externalId, p.title, p.company]), [['2', 'Повар', 'Кафе']]);
});

const hirifyFilters = (...feeds: number[]) =>
  sanitizeFilters(feeds.map((id) => ({ id: `f${id}`, source: 'hirify', roleIds: [], keywords: 'BA', place: { kind: 'anywhere' }, remote: false, approved: true, enabled: true, feed: { id, name: `BA ${id}`, criteria: {} } })));

test('25 ER-HIR-03: hirify отклонил ключ — проверка источника останавливается; другой сбой — только у своего фильтра', { skip: process.platform !== 'win32' }, async (t) => {
  const db = freshDb();
  await saveSecret(db, HIRIFY_SECRET, 'test-key');
  let code = 'not_found';
  t.mock.method(globalThis, 'fetch', async (input: URL) =>
    input.pathname.includes('/feeds/7/')
      ? new Response(JSON.stringify({ ok: false, error: { code, message: 'отказ' } }), { status: 400 })
      : new Response(JSON.stringify({ ok: true, data: [], meta: { last_page: 1 } })),
  );
  const seen: string[] = [];
  const preview = () => createHirifySource(db).preview!(hirifyFilters(7, 8), (id, got) => seen.push(`${id}: ${'error' in got ? got.error : got.cards.length}`));
  await preview();
  assert.deepEqual(seen, ['f7: hirify ответил ошибкой: отказ (not_found)', 'f8: 0']);
  code = 'unauthenticated';
  await assert.rejects(preview(), /ключ hirify не подошёл: отказ/);
  assert.equal(seen.length, 2, 'после отказа ключа остальные фильтры не спрашиваются');
});

test('05 DS-05: проверка доступа к hirify — одна карточка выдачи, вакансии не открываются', { skip: process.platform !== 'win32' }, async (t) => {
  const db = freshDb();
  await saveSecret(db, HIRIFY_SECRET, 'test-key');
  repo.updateSettings(db, { filters: hirifyFilters(7) });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    calls.push(`${input.pathname} ${input.searchParams.get('per_page') ?? ''}`.trim());
    const data = input.pathname === '/api/agent/feeds' ? [{ id: 7, name: 'BA 7', is_active: true }] : [{ vacancy_id: 1, title: 'BA' }];
    return new Response(JSON.stringify({ ok: true, data, meta: { last_page: 1 } }));
  });
  assert.match((await createHirifySource(db).probe?.()) ?? '', /отдаёт вакансии/);
  assert.deepEqual(calls, ['/api/agent/feeds', '/api/agent/feeds/7/vacancies 1']);
});
