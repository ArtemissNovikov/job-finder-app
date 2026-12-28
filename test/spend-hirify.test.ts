// Расход hirify: сколько запросов уходит за проверку и когда тратится платный показ контакта. Ответы подставные, данные вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ingest, runCheck } from '../src/server/collector.ts';
import { searchForVacancy } from '../src/server/contacts.ts';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import { createHirifySource, hirifyReveal } from '../src/server/sources/hirify.ts';
import { DEFAULT_ROLE, sanitizeRole } from '../src/shared/role.ts';
import { launches } from './fake-claude.ts';
import { context, feedFilters, hirify, refusal, storeKey } from './fake-hirify.ts';

const memory = () => {
  const db = openDb(':memory:');
  migrate(db);
  return db;
};
const card = (id: number, title = `Аналитик ${id}`) => ({ vacancy_id: id, title, slug: `v-${id}` });
const numbers = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const READ = /^GET \/api\/agent\/vacancies\/(\d+)$/;
const readIds = (asked: string[]) => asked.flatMap((line) => READ.exec(line)?.[1] ?? []).map(Number).sort((a, b) => a - b);

const PEOPLE = { is_error: false, result: '', usage: {}, structured_output: { company_linkedin_url: null, people: [], notes: 'никого' } };
for (const [why, { source = 'hirify', text, contact = null, shows }] of Object.entries<{ source?: string; text: string; contact?: string | null; shows: number }>({
  'зовут в Telegram, ника нет': { text: 'Резюме присылайте в Telegram.', shows: 1 },
  'ник уже в тексте': { text: 'Резюме присылайте в Telegram @demo_hr.', contact: '@demo_hr', shows: 0 },
  'в Telegram зовут, а почта уже известна': { text: 'Пишите на hr@example.com или в Telegram.', contact: 'hr@example.com', shows: 0 },
  'в Telegram не зовут': { text: 'Откликайтесь на сайте.', shows: 0 },
  'вакансия не из hirify': { source: 'linkedin', text: 'Резюме присылайте в Telegram.', shows: 0 },
})) {
  test(`CR-12: платный показ контакта hirify — ${why}: показов ${shows}`, async (t) => {
    const db = memory();
    const asked = hirify(t, () => ({ contact: 'https://t.me/demo_recruiter' }));
    ingest(db, source, { externalId: '77', url: 'https://example.com/77', title: 'BA', company: 'Acme', description: `${text} ${'Нужен SQL. '.repeat(20)}`, publishedAt: null });
    const [job] = repo.claimJobs(db, 1);
    repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1, details: { facts: { contact } } });
    const { calls } = await launches((sandboxDir) => searchForVacancy({ db, sandboxDir, reveal: () => hirifyReveal({ db, key: 'demo-key' }, '77') }, job.vacancyId, repo.getSettings(db)), PEOPLE);
    assert.equal(calls.length, 1);
    assert.deepEqual(asked, Array(shows).fill('POST /api/agent/vacancies/77/reveal'));
    assert.deepEqual(repo.companyPeople(db, 'acme')?.people.map((p) => p.telegram), Array(shows).fill('@demo_recruiter'));
  });
}

test('CR-12: показ контакта hirify потрачен один раз — ник сохранён, даже если поиск людей сорвался; у двух вакансий компании — два ника', async (t) => {
  const db = memory();
  const asked = hirify(t, (path) => ({ contact: `https://t.me/demo_${path.split('/').at(-2)}` }));
  for (const id of ['77', '78']) ingest(db, 'hirify', { externalId: id, url: `https://example.com/${id}`, title: `BA ${id}`, company: 'Acme', description: `Вакансия ${id}. Резюме присылайте в Telegram. ${'Нужен SQL. '.repeat(20)}`, publishedAt: null });
  const found = () => repo.companyPeople(db, 'acme')?.people.map((p) => p.telegram);
  for (const job of repo.claimJobs(db, 2)) {
    repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
    const externalId = repo.externalIdOf(db, job.vacancyId, 'hirify') ?? '';
    const search = (answer: object) => launches((sandboxDir) => searchForVacancy({ db, sandboxDir, reveal: () => hirifyReveal({ db, key: 'demo-key' }, externalId) }, job.vacancyId, repo.getSettings(db)), answer);
    await search({ is_error: true, result: "You've hit your session limit · resets 3:45pm", usage: {} });
    assert.ok(found()?.includes(`@demo_${externalId}`), 'сорвалось, а ник на месте');
    await search(PEOPLE);
    await search(PEOPLE);
  }
  assert.deepEqual(found(), ['@demo_77', '@demo_78']);
  assert.deepEqual(asked, ['77', '78'].map((id) => `POST /api/agent/vacancies/${id}/reveal`));
});

test('CR-12: показали контакт, а ника в нём нет — второй раз показ не тратится', async (t) => {
  const db = memory();
  const asked = hirify(t, () => ({ contact: 'https://example.com/form' }));
  ingest(db, 'hirify', { externalId: '77', url: 'https://example.com/77', title: 'BA', company: 'Acme', description: `Резюме присылайте в Telegram. ${'Нужен SQL. '.repeat(20)}`, publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  for (let i = 0; i < 3; i++) await launches((sandboxDir) => searchForVacancy({ db, sandboxDir, reveal: () => hirifyReveal({ db, key: 'demo-key' }, '77') }, job.vacancyId, repo.getSettings(db)), PEOPLE);
  assert.equal(asked.length, 1);
});

test('06 TR-03: у hirify читаются только вакансии, прошедшие отбор по названию', async (t) => {
  const db = memory();
  storeKey(t, db);
  repo.updateSettings(db, { filters: feedFilters(7), role: { ...DEFAULT_ROLE, ...sanitizeRole({ roles: [{ name: 'Аналитик', grades: {} }] }) } });
  const asked = hirify(t, (path) => {
    if (path === '/api/agent/feeds') return [{ id: 7, name: 'BA 7' }];
    if (path === '/api/agent/feeds/7/vacancies') return [card(1), card(2, 'Повар'), card(3), card(4, 'Повар')];
    return { title: 'Аналитик', description: 'Текст' };
  });
  await runCheck(db, [createHirifySource(db)], {
    screen: async (titles) => ({ kind: 'ok', model: 'fake', verdicts: titles.map((title) => ({ decision: title === 'Повар' ? 'drop_role' : 'keep', role: null, grade: null })) }),
  });
  assert.deepEqual(readIds(asked), [1, 3]);
});

test('25 ER-CHK-06: у hirify — не больше десяти страниц на фильтр, и в проверке фильтров, и в обычной', async (t) => {
  const db = memory();
  storeKey(t, db);
  repo.updateSettings(db, { filters: feedFilters(7, 8) });
  let next = 1;
  const asked = hirify(t, (path) => (path === '/api/agent/feeds' ? [{ id: 7, name: 'BA 7' }, { id: 8, name: 'BA 8' }] : numbers((next += 50), 50).map((id) => card(id))));
  const pages = () => [7, 8].map((feed) => asked.filter((line) => line === `GET /api/agent/feeds/${feed}/vacancies`).length);
  const source = createHirifySource(db);
  const shown: string[] = [];
  await source.preview?.(feedFilters(7, 8), (id, got) => shown.push(`${id}: ${'error' in got ? got.error : `${got.cards.length}, дальше есть ещё: ${got.truncated}`}`));
  assert.deepEqual(pages(), [10, 10]);
  assert.deepEqual(shown, ['f7: 500, дальше есть ещё: true', 'f8: 500, дальше есть ещё: true']);

  asked.length = 0;
  await source.fetch(context({ isKnown: () => true }));
  assert.deepEqual(pages(), [10, 10]);
});

const REFUSALS = ['quota_exhausted', 'rate_limited', 'reasonable_rate_limit_exceeded', 'unauthenticated', 'access_restricted', 'action_required'];
test('04 C-10, 07 П-3: hirify отказал по лимиту или доступу — новых запросов нет, прочитанное сохранено', async (t) => {
  const db = memory();
  storeKey(t, db);
  repo.updateSettings(db, { filters: feedFilters(7) });
  repo.markSeen(db, 'hirify', ['0']);
  let code = '';
  let ids: number[] = [];
  const asked = hirify(t, (path) => {
    if (path === '/api/agent/feeds') return [{ id: 7, name: 'BA 7' }];
    if (path === '/api/agent/feeds/7/vacancies') return ids.map((id) => card(id));
    const id = Number(path.split('/').at(-1));
    return id > ids[ids.length - 1] - 10 ? { title: 'BA', company: `Acme ${id}`, description: `Текст ${id}` } : refusal(code);
  });
  for (const [i, refused] of REFUSALS.entries()) {
    [code, ids] = [refused, numbers(100 * (i + 1), 40)];
    asked.length = 0;
    const [result] = await runCheck(db, [createHirifySource(db)]);
    assert.deepEqual([result.newCount, result.error], [10, null], refused);
    const reads = readIds(asked).length;
    assert.ok(reads > 10 && reads <= 14, `${refused}: отказ получен, дальше — только уже отправленные; запросов ${reads}`);
  }
  // Отказ на первой же вакансии — ошибка источника, а не «+0».
  [code, ids] = ['quota_exhausted', []];
  hirify(t, (path) => (path === '/api/agent/feeds' ? [{ id: 7, name: 'BA 7' }] : path.endsWith('/vacancies') ? [card(9000)] : refusal(code)));
  const [failed] = await runCheck(db, [createHirifySource(db)]);
  assert.deepEqual([failed.newCount, failed.error], [0, 'лимит hirify исчерпан: отказ (quota_exhausted)']);
});
