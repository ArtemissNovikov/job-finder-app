// Правила экрана настройки и фильтров: каждое держит свой тест. Мир — test/setup-world.ts, данные вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as agent from '../src/server/agent.ts';
import { createFilterCheck } from '../src/server/filter-check.ts';
import { upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import * as resumeUpload from '../src/server/resume-upload.ts';
import * as setup from '../src/server/setup.ts';
import type { FilterFeed } from '../src/shared/filters.ts';
import type { OnbStep } from '../src/shared/setup.ts';
import { act, filter, hirifyAccount, wait, world } from './setup-world.ts';

const BEFORE: OnbStep[] = ['resume', 'role', 'did', 'didnt', 'conditions'];
const feed = (name: string, id = 1): FilterFeed => ({ id, name, criteria: { q: 'cook' } });
const hirify = (id: string, name: string, more: object = {}) => filter({ id, source: 'hirify', geoId: null, feed: feed(name), ...more } as object);
const record = (subject: string) => ({ subject, kind: 'skill', level: 'have', evidence: 'год', aliases: null, source: 'seeker', section: 'Навыки' }) as const;

/** Шаг «Источники» с подключённым hirify; вход в LinkedIn сделан. */
function sources(...replies: Parameters<typeof world>[0] & object) {
  const w = world(replies);
  repo.updateSettings(w.db, { linkedinLoggedIn: true, conditions: { ...repo.getSettings(w.db).conditions, anyFormat: ['RS'], languages: ['en'] } });
  upsertMapEntry(w.db, record('Гриль'));
  w.db.prepare("INSERT INTO settings (key, value) VALUES ('secret:hirify', '\"есть\"')").run();
  w.agent.hirifyKey = async () => 'ключ';
  w.deps.agent.hirifyKey = async () => 'ключ';
  w.at('sources', BEFORE);
  const talk = async (step: OnbStep, text: string) => {
    await setup.say(w.deps, step, text);
    await wait();
    return w.heard.at(-1) ?? { system: '', prompt: '' };
  };
  const events = (step: OnbStep) => agent.getConversation(w.db, null, repo.stepScope(step)).messages.filter((m) => m.role === 'event').map((m) => m.text);
  const row = (id: string) => setup.viewOf(w.deps).filters.find((f) => f.filter.id === id);
  const check = async () => {
    setup.startFilterCheck(w.deps);
    await wait();
  };
  return { ...w, talk, events, row, check };
}

test('лимит подписки исчерпан — сказано прямо, со временем сброса; сделанное цело, есть «Повторить»', async () => {
  const w = sources();
  w.deps.agent.run = async () => ({ kind: 'limit', resetAt: new Date(2027, 0, 1, 21, 30), message: 'usage limit' });
  await w.talk('sources', 'предложи фильтры');
  const { conversation, agentFailed } = setup.viewOf(w.deps);
  assert.match(conversation?.messages.at(-1)?.text ?? '', /^Лимит подписки исчерпан, сбросится в 01\.01\.2027, 21:30\. Всё сделанное сохранено/);
  assert.equal(conversation?.messages.at(-2)?.text, 'предложи фильтры');
  assert.equal(agentFailed, true);
});

test('перед ответом список сверен с аккаунтом hirify; поиска нет — «!», отметка и числа сняты, проверить нельзя; нашёлся — «!» снят', async (t) => {
  const account = hirifyAccount(t, 'Повара', 'Гриль');
  const w = sources();
  repo.updateSettings(w.db, { filters: [hirify('f1', 'Повара'), hirify('f2', 'Гриль', { keywords: 'grill', feed: feed('Гриль', 2) })] });
  await w.check();
  setup.approveFilter(w.deps, 'f1', true);
  assert.deepEqual([w.row('f1')?.state, w.row('f1')?.numbers?.kept], ['approved', 1]);

  // Сменили ключ: в новом аккаунте первого поиска нет.
  const [cooks] = account.feeds.splice(0, 1);
  const { system } = await w.talk('sources', 'что с фильтрами?');
  assert.match(system, /"id":"f1"(?:(?!"id").)*"notes":\["! поиска нет в этом аккаунте hirify"/, 'агент отвечает по сверенному списку');
  const lost = w.row('f1');
  assert.deepEqual([lost?.filter.approved, lost?.state, lost?.numbers, lost?.blocked], [false, 'new', null, 'поиска нет в этом аккаунте hirify']);
  assert.ok(w.row('f2')?.numbers, 'у найденного поиска числа на месте');
  assert.throws(() => setup.startFilterCheck(w.deps), /проверять нечего/);
  assert.throws(() => setup.approveFilter(w.deps, 'f1', true), /ещё не проверен/);

  account.feeds.push(cooks);
  await agent.sendMessage(w.agent, null, 'а теперь?');
  assert.match(w.heard.at(-1)?.system ?? '', /<filters>\n\[\{"id":"f1"/);
  assert.deepEqual([w.row('f1')?.filter.reset, w.row('f1')?.blocked], [null, null], 'общий агент сверяет так же');
});

test('«✕» у фильтра hirify удаляет и поиск в аккаунте; отказ hirify — строка на месте и об этом сказано', async (t) => {
  const account = hirifyAccount(t, 'Повара');
  const w = sources();
  repo.updateSettings(w.db, { filters: [hirify('f1', 'Повара')] });
  account.refuse = true;
  await assert.rejects(setup.removeFilter(w.deps, 'f1'), /удаление не прошло: .*не удалён: hirify ответил ошибкой: аккаунт только для чтения/);
  assert.deepEqual([w.row('f1')?.filter.id, w.events('sources')], ['f1', []]);
  account.refuse = false;
  await setup.removeFilter(w.deps, 'f1');
  assert.deepEqual([account.feeds, setup.viewOf(w.deps).filters], [[], []]);
});

test('удалённый фильтр — строкой в разговоре; агент её видит, и ему сказано снова не предлагать', async (t) => {
  hirifyAccount(t);
  const w = sources();
  repo.updateSettings(w.db, { filters: [filter()] });
  const title = setup.viewOf(w.deps).filters[0].title;
  await setup.removeFilter(w.deps, 'f1');
  assert.deepEqual(w.events('sources'), [`Вы удалили фильтр: «${title}»`]);
  const { system, prompt } = await w.talk('sources', 'что дальше?');
  assert.ok(prompt.includes(`[событие] Вы удалили фильтр: «${title}»`));
  assert.match(system, /Удалённый им фильтр снова не предлагай/);
});

test('сменили слова у фильтра hirify — в аккаунте новый поиск вместо прежнего', async (t) => {
  const account = hirifyAccount(t, 'Повара');
  const w = sources({ reply: 'Меняю.', actions: [act('filters_set', { filters: [{ id: 'f1', keywords: 'grill cook', criteria: { q: 'grill' } }] })] });
  repo.updateSettings(w.db, { filters: [hirify('f1', 'Повара')] });
  await w.talk('sources', 'пусть будет grill cook');
  const saved = w.row('f1')?.filter;
  assert.equal(saved?.keywords, 'grill cook');
  assert.deepEqual(account.feeds.map((f) => [f.name, f.criteria]), [[saved?.feed?.name, { q: 'grill' }]]);
});

test('пока агент шага отвечает, вторая реплика и «Да» не принимаются — и не остаются в разговоре без ответа', async (t) => {
  hirifyAccount(t);
  const w = sources();
  w.hang();
  await w.talk('sources', 'предложи фильтры');
  await assert.rejects(setup.say(w.deps, 'sources', 'и ещё для Сербии'), /агент ещё отвечает/);
  await assert.rejects(setup.confirm(w.deps, 'sources', []), /агент ещё отвечает/);
  const { conversation, thinking } = setup.viewOf(w.deps);
  assert.deepEqual([conversation?.messages.map((m) => m.text), thinking, w.heard.length], [['предложи фильтры'], true, 1]);
});

test('приложение закрыли посреди проверки фильтров — после запуска правки открыты, отмеченный «Подходит» цел, остальные снова «не проверен»', async () => {
  const w = sources();
  repo.updateSettings(w.db, { filters: [filter({ approved: true }), filter({ id: 'f2', keywords: 'chef' })] });
  w.deps.check = createFilterCheck({ db: w.db, sources: [{ id: 'linkedin', name: 'LinkedIn', fetch: async () => [], preview: () => new Promise(() => undefined) }] });
  setup.startFilterCheck(w.deps);
  assert.throws(() => setup.toggleGrade(w.deps, 'r1', 'lead', true), /идёт проверка фильтров/);

  const db = w.restart();
  const deps = w.setupOf(db);
  const { check, filters } = setup.viewOf(deps);
  assert.deepEqual([check, filters.map((f) => f.state)], [{ running: false, pending: 1 }, ['approved', 'new']]);
  setup.countryAct(deps, { op: 'restore', list: 'anyFormat', country: 'AM' });
  assert.deepEqual(repo.getSettings(db).conditions.anyFormat, ['AM', 'RS']);
  setup.startFilterCheck(deps);
  await wait();
  assert.deepEqual(setup.viewOf(deps).filters.map((f) => f.state), ['approved', 'checked'], 'и проверить можно заново');
});

test('настройка открывается на шаге, который был открыт, когда человек остановился', () => {
  const w = sources();
  setup.openStep(w.deps, 'did');
  const deps = w.setupOf(w.restart());
  assert.deepEqual([setup.viewOf(deps).openStep, setup.viewOf(deps).far], ['did', 'sources']);
});

test('обязательное убрал агент по словам человека — шаг снова не закрыт и становится дальним', async () => {
  const w = sources({ reply: 'Убрал.', actions: [act('map_delete', { subject: 'Гриль' })] });
  setup.openStep(w.deps, 'did');
  await w.talk('did', 'гриль убери');
  const { steps, far } = setup.viewOf(w.deps);
  assert.deepEqual([steps[2].closed, far, steps[5].available], [false, 'did', false]);
});

test('резюме заменили — сверку предлагает и агент шага «Опыт: чего не делали»', async () => {
  const w = sources();
  const { id, found } = await resumeUpload.receive(w.agent.dataDir, new Uint8Array(Buffer.from('Alex Demin\nalex.demo@example.com\n\nLine cook with sushi experience in restaurants.\nLumen Bistro — Line Cook, 2019–2024', 'utf8')), 'cv-2.txt', w.db);
  setup.confirmResume(w.deps, id, found, 'en');
  await wait();
  const calls = w.heard.length;
  setup.openStep(w.deps, 'didnt');
  await wait();
  assert.equal(w.heard.length, calls + 1);
  assert.match(w.heard[calls].system, /сейчас шаг «Опыт: чего не делали»/);
  assert.match(w.heard[calls].prompt, /вернулся на этот шаг после правки более раннего шага/);
});

test('«Подходит» и возврат в работу — строками в разговоре, агент их видит', async (t) => {
  hirifyAccount(t);
  const w = sources();
  repo.updateSettings(w.db, { filters: [filter()] });
  await w.check();
  const title = setup.viewOf(w.deps).filters[0].title;
  setup.approveFilter(w.deps, 'f1', true);
  setup.approveFilter(w.deps, 'f1', false);
  const said = [`Вы отметили подходящим: «${title}»`, `Вы вернули в работу: «${title}»`];
  assert.deepEqual(w.events('sources').slice(-2), said);
  const { prompt } = await w.talk('sources', 'что дальше?');
  for (const line of said) assert.ok(prompt.includes(`[событие] ${line}`), line);
});

test('закрыть шаг дальше дальнего нельзя — ни отметки, ни перехода', () => {
  const w = sources();
  w.at('role', []);
  const { onboarding } = repo.getSettings(w.db);
  repo.updateSettings(w.db, { onboarding: { ...onboarding, steps: { ...onboarding.steps, role: { closed: false, stale: false, greeted: true }, didnt: { closed: false, stale: false, greeted: true } } } });
  assert.throws(() => setup.closeStep(w.deps, 'didnt'), /сначала закройте шаг «Роль»/);
  const after = repo.getSettings(w.db).onboarding;
  assert.deepEqual([after.steps.didnt.closed, after.openStep], [false, 'role']);
});

test('отметка снята из-за стран — строка и в «Условиях», и в «Источниках», кто бы страну ни убрал', async (t) => {
  hirifyAccount(t);
  const byAgent = { reply: 'Убрал.', actions: [act('conditions_set', { anyFormat: { add: [], remove: ['Сербия'] } })] };
  for (const who of ['человек', 'агент'] as const) {
    const w = sources(byAgent);
    repo.updateSettings(w.db, { filters: [filter({ approved: true })] });
    const line = `Сербия — нет в ваших странах: с фильтра «${setup.viewOf(w.deps).filters[0].title}» снята отметка «Подходит»`;
    setup.openStep(w.deps, 'conditions');
    if (who === 'человек') setup.countryAct(w.deps, { op: 'remove', country: 'RS' });
    else await w.talk('conditions', 'Сербию убери');
    assert.equal(w.row('f1')?.filter.approved, false);
    for (const step of ['conditions', 'sources'] as const) assert.ok(w.events(step).includes(line), `${who}, ${step}`);
  }
});

test('после проверки в разговоре — сколько не проверено, что и почему', async () => {
  const w = sources();
  repo.updateSettings(w.db, { filters: [filter(), filter({ id: 'f2', keywords: 'сбой' })] });
  const failed = setup.viewOf(w.deps).filters[1].title;
  await w.check();
  assert.deepEqual(w.events('sources'), [`Проверены новые фильтры: 1; не проверено: 1 — «${failed}»: страница не открылась. Отмеченные «Подходит» не трогались`]);
});
