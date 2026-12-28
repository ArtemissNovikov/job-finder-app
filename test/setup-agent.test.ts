// Агент настройки и агент в чате: что записано после его правки и что видно, когда ответ не пришёл. Claude и hirify подставные, данные вымышленные.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractTitlePrompt } from '../src/server/analysis/title-screen.ts';
import * as agent from '../src/server/agent.ts';
import { resetTurns } from '../src/server/agent-setup.ts';
import { migrate, openDb } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import { createFilterCheck } from '../src/server/filter-check.ts';
import * as repo from '../src/server/repo.ts';
import * as setup from '../src/server/setup.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import type { Filter } from '../src/shared/filters.ts';
import { DEFAULT_ROLE, sanitizeRole, withRole, withRoleIds } from '../src/shared/role.ts';
import type { OnbStep } from '../src/shared/setup.ts';
import type { AgentActionType } from '../src/shared/types.ts';
import { editIdOf } from './support.ts';

const act = (type: AgentActionType, params: unknown, op = 'do') => ({ op, type, proposal: null, summary: type, params_json: JSON.stringify(params) });
const filter = (more: Partial<Filter> = {}): Filter => {
  const base = { id: 'f1', source: 'linkedin', roleIds: ['r1'], keywords: 'line cook', place: { kind: 'country', code: 'RS' }, remote: false, level: null, approved: false, enabled: false, reset: null, countryFlagged: false, geoId: '101855366', feed: null } satisfies Filter;
  return Object.assign(base, more);
};
const source: SourceModule = {
  id: 'linkedin', name: 'LinkedIn', fetch: async () => [],
  preview: async (filters, emit) => filters.forEach((f) => emit(f.id, { cards: [{ externalId: '1', title: 'Line Cook', company: 'Acme', url: null }], truncated: false })),
};
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

function world(replies: { reply: string; actions: unknown[] }[] = []) {
  resetTurns();
  const dir = mkdtempSync(join(tmpdir(), 'jf-agent-'));
  const path = join(dir, 'jobfinder.db');
  const db = openDb(path);
  migrate(db);
  const heard: { system: string; prompt: string }[] = [];
  let hang = false;
  const depsOf = (at: Db): agent.AgentDeps => ({
    db: at, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'), hirifyKey: async () => null, wake: () => undefined,
    run: async ({ systemPrompt = '', prompt }) => {
      heard.push({ system: systemPrompt, prompt });
      if (hang) return new Promise(() => undefined);
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() ?? { reply: 'Хорошо.', actions: [] } }) };
    },
  });
  const setupOf = (at: Db): setup.SetupDeps => ({ db: at, agent: depsOf(at), check: createFilterCheck({ db: at, sources: [source] }), startCheck: () => undefined });
  const role = { ...DEFAULT_ROLE, ...sanitizeRole({ name: 'повар', roles: [{ name: 'Line cook', aliases: ['Grill cook'], grades: {} }], foreignProfessions: ['pastry chef'] }) };
  repo.updateSettings(db, { role: { ...role, roles: withRoleIds(role.roles, []) } });
  const at = (openStep: OnbStep, closed: OnbStep[]) => {
    const { onboarding } = repo.getSettings(db);
    const steps = { ...onboarding.steps };
    for (const step of closed) steps[step] = { closed: true, stale: false, greeted: true };
    steps[openStep] = { ...steps[openStep], greeted: true };
    repo.updateSettings(db, { resumeFile: { fileName: 'cv.txt', lang: 'en', pages: null, uploadedAt: 'x' }, profileText: 'Line cook.', onboarding: { ...onboarding, started: true, steps, openStep } });
  };
  /** Приложение закрыли и открыли снова: база та же, память процесса пуста. */
  const restart = () => {
    resetTurns();
    hang = false;
    return openDb(path);
  };
  const edit = async (type: AgentActionType, params: unknown) => {
    const done = await agent.handleActions(depsOf(db), { convId: repo.openConversation(db, null), vacancyId: null }, [act(type, params)], { allowed: [type], immediate: [type] });
    assert.deepEqual(done.errors, []);
    return editIdOf({ undone: false, ...done.applied![0] });
  };
  return { db, deps: setupOf(db), agent: depsOf(db), depsOf, setupOf, heard, at, restart, edit, undo: (id: number) => agent.undoEdit(depsOf(db), id), hang: () => (hang = true) };
}

test('25 FL-05: фильтр сброшен правкой роли — новая проверка снимает «!», числа видны, фильтр можно отметить', async () => {
  const w = world();
  repo.updateSettings(w.db, { linkedinLoggedIn: true, filters: [filter({ reset: { reason: 'grade', note: 'изменён грейд' } })] });
  w.at('sources', ['resume', 'role', 'did', 'didnt', 'conditions']);
  setup.startFilterCheck(w.deps);
  await wait();
  const [row] = setup.viewOf(w.deps).filters;
  assert.deepEqual([row.reset, row.state, row.numbers?.kept], [null, 'checked', 1]);
  setup.approveFilter(w.deps, 'f1', true);
  assert.equal(setup.viewOf(w.deps).filters[0].state, 'approved');
});

test('06 RL-01: своя роль и её «как ещё называют» в чужие профессии не записываются — и когда роль добавили позже', async () => {
  const w = world();
  await w.edit('role_set', { foreignProfessions: ['pastry chef', 'line cook', 'grill cook', 'baker'] });
  assert.deepEqual(repo.getSettings(w.db).role.foreignProfessions, ['pastry chef', 'baker']);
  const [row] = repo.getSettings(w.db).role.roles;
  await w.edit('role_set', { roles: [{ id: row.id, name: row.name, aliases: row.aliases, grades: {} }, { name: 'Baker', aliases: [], grades: {} }] });
  assert.deepEqual(repo.getSettings(w.db).role.foreignProfessions, ['pastry chef']);
  assert.match(agent.listEdits(w.db)[0].summary, /Чужие профессии: pastry chef, baker → pastry chef/, 'что ушло, человек видит');
  const refused = await agent.handleActions(w.agent, { convId: repo.openConversation(w.db, null), vacancyId: null }, [act('role_set', { foreignProfessions: ['pastry chef', 'Line cook'] }, 'propose')]);
  assert.match(refused.errors?.[0] ?? '', /line cook.*ваша роль/i);
});

test('24, состав региона: агент получает страны региона с правками соискателя, а не их число', async () => {
  const w = world();
  await w.edit('region_edit', { region: 'Страны Персидского залива', country: 'Ирак', op: 'add' });
  w.at('conditions', ['resume', 'role', 'did', 'didnt']);
  await setup.say(w.deps, 'conditions', 'почему в Заливе нет Ирана?');
  await agent.sendMessage(w.agent, null, 'что входит в Залив?');
  for (const { system } of w.heard) assert.match(system, /Страны Персидского залива[^\n]*: Бахрейн, Катар, Кувейт, ОАЭ, Оман, Саудовская Аравия, Ирак\n/);
  assert.equal(w.heard.length, 2);
});

test('05 DS-09: поиска нет в аккаунте hirify — агент создаёт его заново, «!» снимается, повтор — тоже поиск', async (t) => {
  const missing = filter({ source: 'hirify', level: null, geoId: null, reset: { reason: 'hirify_missing', note: 'поиска нет в этом аккаунте hirify' }, feed: { id: 7, name: 'Прежний', criteria: { q: 'cook' } } });
  const w = world();
  repo.updateSettings(w.db, { filters: [missing] });
  const account: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_: unknown, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') account.push(JSON.parse(init.body ?? '{}').name);
    return new Response(JSON.stringify({ ok: true, data: account.map((name, i) => ({ id: 70 + i, name, criteria: { q: 'cook' } })) }), { headers: { 'content-type': 'application/json' } });
  });
  w.agent.hirifyKey = async () => 'ключ';
  const convId = repo.openConversation(w.db, null);
  const offered = await agent.handleActions(w.agent, { convId, vacancyId: null }, [act('filters_set', { filters: [{ id: 'f1', keywords: 'line cook', criteria: { q: 'cook' } }] }, 'propose')]);
  assert.match(offered.proposals?.[0]?.detail ?? JSON.stringify(offered.errors), /создать поиск заново/);
  repo.addMessage(w.db, convId, 'agent', 'Создать?', offered);
  await agent.confirmProposals(w.agent, null, offered.proposals ?? []);
  const [f] = repo.getSettings(w.db).filters;
  assert.equal(account.length, 1);
  assert.deepEqual([f.id, f.reset, f.feed?.id, f.feed?.name], ['f1', null, 70, account[0]]);
});

test('25 FL-02: роль поменял агент — строка о сбросе фильтров стоит в разговоре этого шага и «Источников»', async () => {
  const w = world([{ reply: 'Поправил.', actions: [act('role_set', { roles: [{ name: 'Line cook', aliases: ['Grill cook'], grades: { junior: false } }] })] }]);
  repo.updateSettings(w.db, { filters: [filter({ approved: true })] });
  w.at('role', ['resume']);
  await setup.say(w.deps, 'role', 'junior не подходит');
  await wait();
  assert.equal(repo.getSettings(w.db).filters[0].reset?.reason, 'grade');
  const events = (step: OnbStep) => agent.getConversation(w.db, null, repo.stepScope(step)).messages.filter((m) => m.role === 'event').map((m) => m.text);
  for (const step of ['role', 'sources'] as const) assert.deepEqual(events(step), ['Проверка сброшена у фильтров: 1 — изменён грейд Junior у роли «Line cook». На шаге «Источники» у них «!»'], step);
});

test('27: отказ от сферы на шаге «Условия» — правило в роли, фильтры и шаг «Источники» не тронуты: лишнего обращения к Claude нет', async () => {
  const w = world([{ reply: 'Записал.', actions: [act('role_set', { memoRules: { add: [GAMBLING] } })] }]);
  repo.updateSettings(w.db, { filters: [filter({ approved: true })] });
  w.at('conditions', ['resume', 'role', 'did', 'didnt', 'sources']);
  await setup.say(w.deps, 'conditions', 'не хочу гемблинг');
  await wait();
  const { role, filters, onboarding } = repo.getSettings(w.db);
  assert.deepEqual([role.memoRules, filters[0].approved, onboarding.steps.sources.stale], [[GAMBLING], true, false]);
});

test('25 ER-MOD: приложение закрыли, пока агент шага отвечал, — после запуска «Повторить» задаёт тот же вопрос', async () => {
  for (const reason of ['reply', 'confirmed'] as const) {
    const w = world(reason === 'confirmed' ? [{ reply: 'Предлагаю.', actions: [act('role_set', { name: 'шеф' }, 'propose')] }] : []);
    w.at('role', ['resume']);
    if (reason === 'confirmed') {
      await setup.say(w.deps, 'role', 'предложи');
      await wait();
    }
    w.hang();
    if (reason === 'reply') await setup.say(w.deps, 'role', 'ищу работу поваром');
    else await setup.say(w.deps, 'role', 'да');
    await wait();
    assert.deepEqual([setup.viewOf(w.deps).thinking, setup.viewOf(w.deps).agentFailed], [true, false], 'пока отвечает — кнопки нет');

    const deps = w.setupOf(w.restart());
    assert.deepEqual([setup.viewOf(deps).thinking, setup.viewOf(deps).agentFailed], [false, true], reason);
    const asked = w.heard.at(-1)?.prompt;
    setup.kick(deps, 'role');
    setup.retry(deps, 'role');
    await wait();
    assert.equal(w.heard.at(-1)?.prompt, asked, 'то же обращение');
    assert.deepEqual([setup.viewOf(deps).agentFailed, setup.viewOf(deps).conversation?.messages.at(-1)?.text], [false, 'Хорошо.']);
    const calls = w.heard.length;
    setup.retry(deps, 'role');
    await wait();
    assert.equal(w.heard.length, calls, 'повторять нечего — Claude не зовут');
  }
});

test('25 ER-MOD: приложение закрыли, пока агент сам открывал шаг, — после запуска он ждёт «Повторить», а не зовёт Claude на каждый опрос', async () => {
  const w = world();
  w.at('role', ['resume']);
  const { onboarding } = repo.getSettings(w.db);
  repo.updateSettings(w.db, { onboarding: { ...onboarding, steps: { ...onboarding.steps, role: { ...onboarding.steps.role, greeted: false } } } });
  w.hang();
  setup.kick(w.deps, 'role');
  await wait();
  const deps = w.setupOf(w.restart());
  setup.kick(deps, 'role');
  await wait();
  assert.deepEqual([w.heard.length, setup.viewOf(deps).agentFailed], [1, true]);
  setup.retry(deps, 'role');
  await wait();
  assert.deepEqual([w.heard.length, w.heard[1].prompt === w.heard[0].prompt, repo.getSettings(deps.db).onboarding.steps.role.greeted], [2, true, true]);
});

test('25 ER-MOD: агент шага не ответил, приложение перезапустили — «Повторить» остаётся', async () => {
  const w = world();
  w.at('role', ['resume']);
  w.deps.agent.run = async () => ({ kind: 'limit', resetAt: null, message: 'лимит' });
  await setup.say(w.deps, 'role', 'ищу работу поваром');
  await wait();
  const deps = w.setupOf(w.restart());
  assert.match(setup.viewOf(deps).conversation?.messages.at(-1)?.text ?? '', /нажмите «Повторить»/);
  assert.equal(setup.viewOf(deps).agentFailed, true);
});

test('ADR 0012: приложение закрыли, пока отвечал агент в чате, — реплика помечена прерванной, «Повторить» отвечает на неё', async () => {
  const w = world();
  w.hang();
  void agent.sendMessage(w.agent, null, 'моя длинная реплика');
  await wait();
  assert.equal(agent.getConversation(w.db, null).interrupted, false, 'пока отвечает — кнопки нет');
  const db = w.restart();
  assert.equal(agent.getConversation(db, null).interrupted, true);
  const { conversation } = await agent.retryMessage(w.depsOf(db), null);
  assert.deepEqual(conversation.messages.map((m) => [m.role, m.text]), [['user', 'моя длинная реплика'], ['agent', 'Хорошо.']], 'реплика не задвоилась');
  assert.equal(conversation.interrupted, false);
  await assert.rejects(agent.retryMessage(w.depsOf(db), null), /отвечать не на что/);
  assert.equal(w.heard.length, 2);
});

test('27 (только текст, поведение модели не доказывает): оба агента получают правило — отказ от сферы идёт в особые правила роли, не в карту', async () => {
  const w = world();
  w.at('conditions', ['resume', 'role', 'did', 'didnt']);
  await setup.say(w.deps, 'conditions', 'не хочу гемблинг');
  await agent.sendMessage(w.agent, null, 'не хочу гемблинг');
  const [step, general] = w.heard.map((h) => h.system);
  assert.match(step, /отрасли[^\n]*особыми правилами: role_set с memoRules/);
  assert.match(general, /Отказ от сферы \(«не хочу гемблинг»[^\n]*memoRules[^\n]*не карта близости/);
  assert.doesNotMatch(general, /Отказ из-за содержания работы \(домен/);
  for (const text of [step, general]) {
    assert.match(text, /memoRules[^\n]*\{"add": \[[^\n]*"remove": \[/);
    assert.doesNotMatch(text, /весь список целиком: прежние правила/);
  }
});

const RULES = readFileSync(new URL('../rules/vacancy.md', import.meta.url), 'utf8');
const MEMO = RULES.slice(RULES.indexOf('Оцени, подходит ли вакансия'), RULES.indexOf('<!-- конец памятки -->'));
const NIGHTS = 'ночные смены — не подходит';
const GAMBLING = 'гемблинг — не подходит';
const rulesOf = (db: Db) => repo.getSettings(db).role.memoRules;

test('06 RL-01: правило про сферу добавляется к прежним и меняет в памятке анализа одну строку; таблица, фильтры и отбор по названию — прежние', async () => {
  const w = world();
  await w.edit('role_set', { memoRules: { add: [NIGHTS] } });
  repo.updateSettings(w.db, { filters: [filter({ approved: true, enabled: true })] });
  const before = repo.getSettings(w.db);
  const id = await w.edit('role_set', { memoRules: { add: [GAMBLING] } });
  const after = repo.getSettings(w.db);
  assert.deepEqual(after.role, { ...before.role, memoRules: [NIGHTS, GAMBLING] });
  assert.deepEqual(after.filters, before.filters);
  const [was, now] = [before, after].map(({ role }) => withRole(MEMO, role).split('\n'));
  assert.deepEqual(now.filter((line, i) => line !== was[i]).map((line) => line.includes(GAMBLING)), [true]);
  const titles = extractTitlePrompt(RULES);
  assert.ok(titles);
  assert.equal(withRole(titles, after.role), withRole(titles, before.role));
  await w.undo(id);
  assert.deepEqual(repo.getSettings(w.db).role, before.role);
});

test('06 RL-01: особые правила добавляются и убираются по одному, отмена возвращает только своё', async () => {
  const w = world();
  await w.edit('role_set', { memoRules: { add: [NIGHTS] } });
  const gambling = await w.edit('role_set', { memoRules: [GAMBLING] });
  assert.deepEqual(rulesOf(w.db), [NIGHTS, GAMBLING], 'агент прислал только новое — прежние на месте');
  const crypto = await w.edit('role_set', { memoRules: { add: ['крипта — не подходит', NIGHTS.toUpperCase()], remove: [NIGHTS] } });
  assert.deepEqual(rulesOf(w.db), [GAMBLING, 'крипта — не подходит', NIGHTS.toUpperCase()]);
  assert.match(agent.listEdits(w.db)[0].summary, /Особые правила: \+ «крипта — не подходит», \+ «НОЧНЫЕ СМЕНЫ — НЕ ПОДХОДИТ», − «ночные смены — не подходит»/);

  await w.undo(gambling);
  assert.deepEqual(rulesOf(w.db), ['крипта — не подходит', NIGHTS.toUpperCase()], 'позднее правило не мешает и остаётся');
  await w.edit('role_set', { name: 'шеф-повар' });
  await w.undo(crypto);
  assert.deepEqual([rulesOf(w.db), repo.getSettings(w.db).role.name], [[NIGHTS], 'шеф-повар']);

  const refused = await agent.handleActions(w.agent, { convId: repo.openConversation(w.db, null), vacancyId: null }, [act('role_set', { memoRules: { remove: ['такого правила нет'] } }, 'propose')]);
  assert.match(refused.errors?.[0] ?? '', /такого правила нет/);
});
