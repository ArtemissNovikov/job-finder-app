// Что агент записал, показал и вернул отменой; что видно, пока он отвечает. Claude и hirify подставные, данные вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as agent from '../src/server/agent.ts';
import { isThinking } from '../src/server/agent-setup.ts';
import { ingest } from '../src/server/collector.ts';
import { syncHirify } from '../src/server/filters.ts';
import { findMapEntry, listProximityMap, upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import type { AgentActionType } from '../src/shared/types.ts';
import { editIdOf, serverOf } from './support.ts';
import { act, filter, hirifyAccount, wait, world } from './setup-world.ts';

type World = ReturnType<typeof world>;
const entry = (subject: string, aliases: string | null = null) => ({ subject, kind: 'tool', level: 'have', evidence: 'год', aliases, source: 'seeker', section: 'Навыки' }) as const;
const sql = (more: object = {}) => ({ subject: 'SQL', kind: 'tool', level: 'near', evidence: 'год', ...more });

/** Агент предложил, человек прочитал `detail` и нажал «Да». */
async function offer(w: World, type: AgentActionType, params: unknown) {
  const convId = repo.openConversation(w.db, null);
  const { proposals = [], errors = [] } = await agent.handleActions(w.agent, { convId, vacancyId: null }, [act(type, params, 'propose')]);
  repo.addMessage(w.db, convId, 'agent', 'Записать?', { proposals });
  const yes = async () => {
    const said = (await agent.confirmProposals(w.agent, null, proposals)).messages.at(-1);
    return { errors: said?.errors ?? [], undo: () => agent.undoEdit(w.agent, editIdOf(said!.applied[0])), summary: said?.applied[0]?.summary ?? '' };
  };
  return { detail: proposals[0]?.detail ?? '', errors, yes };
}

test('map_set не назвал синонимы — прежние на месте; пустые — удаление, видно до «Да»', async () => {
  for (const [aliases, left, shown] of [
    [undefined, 'Postgres, PG', null],
    [null, 'Postgres, PG', null],
    ['', null, 'Синонимы: Postgres, PG → —'],
    [[], null, 'Синонимы: Postgres, PG → —'],
    [['Postgres', 'MySQL'], 'Postgres, MySQL', 'Синонимы: Postgres, PG → Postgres, MySQL'],
  ] as const) {
    const w = world();
    upsertMapEntry(w.db, entry('SQL', 'Postgres, PG'));
    const { detail, yes } = await offer(w, 'map_set', sql({ aliases }));
    assert.equal(detail.split('\n').find((line) => line.startsWith('Синонимы')) ?? null, shown, JSON.stringify(aliases));
    const { undo } = await yes();
    assert.deepEqual([findMapEntry(w.db, 'SQL')?.level, findMapEntry(w.db, 'SQL')?.aliases], ['near', left], JSON.stringify(aliases));
    await undo();
    assert.deepEqual([findMapEntry(w.db, 'SQL')?.level, findMapEntry(w.db, 'SQL')?.aliases], ['have', 'Postgres, PG'], 'отмена');
  }
});

test('map_fill поверх прежней записи синонимов не стирает', async () => {
  const w = world();
  upsertMapEntry(w.db, entry('SQL', 'Postgres, PG'));
  const convId = repo.openConversation(w.db, null);
  const { proposals = [], applied } = await agent.handleActions(w.agent, { convId, vacancyId: null }, [act('map_fill', { entries: [{ subject: 'sql', section: 'Инструменты', evidence: 'три года' }, { subject: 'Kafka' }] })], { allowed: ['map_fill'], immediate: ['map_fill'] });
  assert.deepEqual([applied, listProximityMap(w.db).map((e) => e.evidence)], [[], ['год']], 'велено сделать, но запись уже есть — сначала «Да»');
  repo.addMessage(w.db, convId, 'agent', 'Записать?', { proposals });
  await agent.confirmProposals(w.agent, null, proposals);
  assert.deepEqual(listProximityMap(w.db).map((e) => [e.subject, e.evidence, e.aliases]), [['sql', 'три года', 'Postgres, PG'], ['Kafka', null, null]]);
});

test('map_set на существующую запись — правка её же, занятое название — понятный отказ, а не ошибка базы', async () => {
  const start = () => {
    const w = world();
    upsertMapEntry(w.db, entry('SQL', 'Postgres'));
    upsertMapEntry(w.db, entry('Kafka'));
    return w;
  };
  for (const [what, params] of [['регистр', { subject: 'sql' }], ['пробелы', { subject: ' SQL ' }], ['раздел', { section: 'Инструменты' }], ['новое название', { subject: 'PostgreSQL', replaces: 'sql' }]] as const) {
    const w = start();
    assert.deepEqual((await (await offer(w, 'map_set', sql(params))).yes()).errors, [], what);
    assert.deepEqual(listProximityMap(w.db).map((e) => e.level), ['near', 'have'], what);
  }
  for (const subject of ['SQL', 'sql']) {
    const w = start();
    const before = listProximityMap(w.db);
    const { detail, errors } = await offer(w, 'map_set', sql({ subject, replaces: 'Kafka' }));
    assert.equal(detail, '');
    assert.match(errors[0], /«SQL» в карте уже есть/);
    assert.deepEqual(listProximityMap(w.db), before);
  }
  const twice = start();
  repo.addMapEntry(twice.db, entry('sql'));
  assert.deepEqual((await (await offer(twice, 'map_set', sql({ subject: 'sql' }))).yes()).errors, [], 'в старой базе — две записи, отличаются регистром');
  assert.deepEqual(listProximityMap(twice.db).map((e) => `${e.subject} ${e.level}`).toSorted(), ['Kafka have', 'SQL have', 'sql near']);

  const w = start();
  const { yes } = await offer(w, 'map_set', sql({ subject: 'Redis', replaces: 'Kafka' }));
  upsertMapEntry(w.db, entry('Redis'));
  assert.match((await yes()).errors.join(), /«Redis» в карте уже есть/, 'название заняли, пока человек читал предложение');
});

test('filter_approve на несколько фильтров — названы только отмеченные, про остальные — почему нет', async () => {
  const w = world();
  const words = ['line cook', 'grill cook', 'sous chef', 'sushi cook'];
  repo.updateSettings(w.db, {
    conditions: { ...repo.getSettings(w.db).conditions, anyFormat: ['RS'] },
    filters: words.map((keywords, i) => filter({ id: `f${i + 1}`, keywords, approved: i === 3, enabled: i === 3, reset: i === 2 ? { reason: 'grade', note: 'изменён грейд' } : null })),
  });
  w.agent.filterNumbers = (id) => (id === 'f2' ? null : { found: 5, kept: 3, notRole: 1, notGrade: 1 });
  const { detail, yes } = await offer(w, 'filter_approve', { ids: ['f1', 'f2', 'f3', 'f4', 'f9'], approved: true });
  const { summary, errors, undo } = await yes();
  assert.deepEqual([errors, summary], [[], detail]);
  assert.deepEqual(repo.getSettings(w.db).filters.map((f) => f.approved), [true, false, false, true]);
  const [head, ...rest] = detail.split('. ');
  assert.match(head, /^Фильтры · подходят: line cook[^;]*$/);
  assert.deepEqual(rest.map((line) => line.replace(/ · [^;]*/g, '')), [
    'Не меняется, ещё не проверены — сначала «Проверить фильтры»: grill cook; sous chef', 'Не меняется, отметка уже стоит: sushi cook', 'Не меняется, таких фильтров нет: f9',
  ]);
  await undo();
  assert.deepEqual(repo.getSettings(w.db).filters.map((f) => f.approved), [false, false, false, true]);

  const off = await offer(w, 'filter_approve', { ids: ['f1', 'f4'], approved: false });
  assert.match(off.detail, /^Фильтры · снять отметку: sushi cook[^;.]*\. Не меняется, отметка уже снята: line cook[^;.]*$/);
  const none = await offer(w, 'filter_approve', { ids: ['f2', 'f4'], approved: true });
  assert.equal(none.detail, '');
  assert.match(none.errors[0], /ещё не проверены — [^:]*: grill cook[^;]* · отметка уже стоит: sushi cook/);
});

test('отмена поиска, созданного заново, — строка, аккаунт hirify и «!» как до правки, и после сверки тоже', async (t) => {
  for (const name of ['Прежний', null]) {
    const w = world();
    const account = hirifyAccount(t, 'Чужой');
    w.agent.hirifyKey = async () => 'ключ';
    const edit = { filters: [{ id: 'f1', criteria: { q: 'cook' }, keywords: 'line cook' }] };
    const missing = (was: string) => filter({ source: 'hirify', level: null, geoId: null, reset: { reason: 'hirify_missing', note: 'поиска нет в этом аккаунте hirify' }, feed: { id: 7, name: was, criteria: { q: 'cook' } } });
    repo.updateSettings(w.db, { filters: [missing(name ?? 'x')], conditions: { ...repo.getSettings(w.db).conditions, anyFormat: ['RS'] } });
    if (!name) {
      const { yes } = await offer(w, 'filters_set', edit);
      await yes();
      const made = repo.getSettings(w.db).filters.map((f) => f.feed?.name ?? '')[0];
      account.feeds = account.feeds.filter((f) => f.name === 'Чужой');
      repo.updateSettings(w.db, { filters: [missing(made)] });
    }
    await syncHirify(w.db, 'ключ');
    const [row, feeds] = [repo.getSettings(w.db).filters, structuredClone(account.feeds)];
    const { undo } = await (await offer(w, 'filters_set', edit)).yes();
    assert.equal(account.feeds.length, 2, 'поиск создан заново');
    await undo();
    assert.deepEqual([repo.getSettings(w.db).filters, account.feeds], [row, feeds], `прежнее название: ${name ?? 'то же, что у нового'}`);
    await syncHirify(w.db, 'ключ');
    assert.deepEqual(repo.getSettings(w.db).filters, row);
  }
});

test('порядок правил и удаление видны в предложении — было и станет', async () => {
  for (const [type, field] of [['resume_rules_set', 'resumeRules'], ['message_rules_set', 'messageRules']] as const) {
    const w = world();
    const rules = ['Коротко', 'Без воды', 'На «вы»'];
    const set = async (next: string[]) => {
      repo.updateSettings(w.db, { [field]: rules });
      return offer(w, type, { rules: next });
    };
    const moved = await set(['Без воды', 'Коротко', 'На «вы»']);
    assert.match(moved.detail, /новый порядок\nСписок: 1\. Коротко; 2\. Без воды; 3\. На «вы» → 1\. Без воды; 2\. Коротко; 3\. На «вы»$/, moved.errors.join());
    const { undo } = await moved.yes();
    assert.deepEqual(repo.getSettings(w.db)[field], ['Без воды', 'Коротко', 'На «вы»']);
    await undo();
    assert.deepEqual(repo.getSettings(w.db)[field], rules);
    assert.match((await set(['Коротко', 'На «вы»'])).detail, / · − «Без воды»\nСписок: 1\. Коротко; 2\. Без воды; 3\. На «вы» → 1\. Коротко; 2\. На «вы»$/);
    assert.match((await set(['Без жаргона', ...rules])).detail, / · \+ «Без жаргона»\nСписок: 1\. Коротко;.* → 1\. Без жаргона; 2\. Коротко;/);
    assert.match((await set([...rules, 'Без жаргона'])).detail, / · \+ «Без жаргона»$/, 'добавили в конец — порядок прежний');
    assert.match((await set(rules)).errors[0], /ничего не меняется/);
  }
});

test('правило длиннее предела или тридцать первое — отказ с причиной, а не молчаливая потеря', async () => {
  for (const [type, max] of [['resume_rules_set', 300], ['message_rules_set', 600]] as const) {
    const w = world();
    const errors = async (rules: string[]) => (await offer(w, type, { rules })).errors;
    assert.deepEqual(await errors(['а'.repeat(max)]), []);
    assert.match((await errors(['Коротко', 'а'.repeat(max + 1)]))[0], new RegExp(`длиннее ${max} символов \\(${max + 1}\\): «а{60}…»`));
    assert.match((await errors(Array.from({ length: 31 }, (_, i) => `Правило ${i}`)))[0], /не больше 30, а в списке 31/);
  }
});

test('страницу обновили, пока агент отвечает, — разговор знает, что реплика в работе', async () => {
  const w = world();
  ingest(w.db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Повар', company: 'Acme', description: 'Line cook. '.repeat(20), publishedAt: null });
  const [{ id }] = repo.listVacancies(w.db, ['new']);
  for (const target of [null, id]) {
    let done: (reply: string) => void = () => undefined;
    const reply = new Promise<string>((resolve) => (done = resolve));
    const run: agent.AgentDeps['run'] = async () => ({ kind: 'ok', stdout: JSON.stringify({ structured_output: { reply: await reply, actions: [] } }) });
    const answer = agent.sendMessage({ ...w.agent, run }, target, 'привет');
    await wait();
    const now = () => agent.getConversation(w.db, target);
    assert.deepEqual([now().answering, now().interrupted, now().messages.length], [true, false, 1]);
    assert.equal(agent.getConversation(w.db, target === null ? id : null).answering, false, 'другой разговор свободен');
    done('Здравствуйте.');
    const { conversation } = await answer;
    assert.deepEqual([conversation.answering, conversation.messages.at(-1)?.text], [false, 'Здравствуйте.'], 'ответ пришёл — ждать нечего');
    assert.deepEqual([now().answering, now().interrupted], [false, false]);

    const broken: agent.AgentDeps['run'] = () => Promise.reject(new Error('диск занят'));
    await assert.rejects(agent.sendMessage({ ...w.agent, run: broken }, target, 'ещё вопрос'), /диск занят/);
    assert.deepEqual([now().answering, now().interrupted, now().messages.at(-1)?.text], [false, true, 'ещё вопрос'], 'реплика записана, ответ упал — «Повторить»');
  }
});

test('две реплики в одном разговоре — короткий ответ не снимает «агент отвечает» с долгого', async () => {
  const w = world();
  const answers: ((reply: string) => void)[] = [];
  const run: agent.AgentDeps['run'] = async () => {
    const reply = await new Promise<string>((resolve) => answers.push(resolve));
    return { kind: 'ok', stdout: JSON.stringify({ structured_output: { reply, actions: [] } }) };
  };
  const long = agent.sendMessage({ ...w.agent, run }, null, 'долгий вопрос');
  const short = agent.sendMessage({ ...w.agent, run }, null, 'короткий вопрос');
  await wait();
  const now = () => [agent.getConversation(w.db, null).answering, agent.isBusy(w.db)];
  answers[1]('Короткий ответ.');
  await short;
  assert.deepEqual(now(), [true, true], 'долгий ещё в работе — это видно и в чате, и перед выключением');
  answers[0]('Долгий ответ.');
  await long;
  assert.deepEqual(now(), [false, false]);
});

test('отмена удаления записи карты возвращает её и рядом с двойником в другом регистре; двойник не тронут', async () => {
  const w = world();
  upsertMapEntry(w.db, entry('SQL', 'Postgres'));
  repo.addMapEntry(w.db, entry('sql'));
  const id = await w.edit('map_delete', { subject: 'SQL' });
  const rows = () => listProximityMap(w.db).map((e) => [e.subject, e.aliases]);
  assert.deepEqual(rows(), [['sql', null]]);
  await w.undo(id);
  assert.deepEqual(rows(), [['sql', null], ['SQL', 'Postgres']]);

  const again = await w.edit('map_delete', { subject: 'SQL' });
  repo.addMapEntry(w.db, entry('SQL', 'моя'));
  await assert.rejects(w.undo(again), /«SQL» с тех пор меняли/, 'запись с тем же названием завели заново — она остаётся');
  assert.deepEqual(rows(), [['sql', null], ['SQL', 'моя']]);
});

test('отмена переименования записи карты проходит и рядом с двойником прежнего названия', async () => {
  const w = world();
  upsertMapEntry(w.db, entry('SQL', 'Postgres'));
  repo.addMapEntry(w.db, entry('sql'));
  const names = () => listProximityMap(w.db).map((e) => e.subject).sort();
  const id = await w.edit('map_set', { subject: 'Базы', kind: 'tool', level: 'have', replaces: 'SQL' });
  assert.deepEqual(names(), ['sql', 'Базы']);
  await w.undo(id);
  assert.deepEqual(names(), ['SQL', 'sql']);
});

for (const scope of [null, repo.stepScope('role')]) {
  test(`«да» словами — о том, что на экране: предложение новее него не записывается (${scope ?? 'общий чат'})`, async () => {
    const [url, body] = scope ? ['/api/onboarding/say', { step: 'role' }] : ['/api/agent/settings', {}];
    const start = async () => {
      const w = world();
      if (scope) w.at('role', ['resume']);
      else repo.updateSettings(w.db, { onboarding: { ...repo.getSettings(w.db).onboarding, done: true } });
      const convId = repo.openConversation(w.db, null, scope);
      /** Агент сказал и, может быть, предложил (`proposal` — что заменяет); ответ — номер его сообщения. */
      const says = async (...offers: { params: object; proposal?: number }[]) => {
        const data = await agent.handleActions(w.agent, { convId, vacancyId: null }, offers.map(({ params, proposal = null }) => ({ ...act('role_set', params, 'propose'), proposal })));
        assert.deepEqual(data.errors, []);
        repo.addMessage(w.db, convId, 'agent', 'Показать подробнее?', data);
        return repo.storedMessages(w.db, convId).at(-1)!.id;
      };
      const app = serverOf(w.db, w.agent.dataDir, w.agent.sandboxDir, [], w.agent.run);
      const yes = async (seen?: number) => {
        const { statusCode, payload } = await app.inject({ method: 'POST', url, headers: { host: '127.0.0.1' }, payload: { ...body, text: 'да', seen } });
        assert.equal(statusCode, 200, payload);
        while (isThinking('role')) await wait(5);
        const { name, memoRules } = repo.getSettings(w.db).role;
        return [name, ...memoRules];
      };
      return { says, yes };
    };
    const name = { params: { name: 'новое' } };
    const rule = (add: string) => ({ params: { memoRules: { add: [add], remove: [] } } });
    for (const told of [true, false]) {
      const w = await start();
      const question = await w.says();
      await w.says(name);
      assert.deepEqual(await w.yes(told ? question : undefined), ['повар'], 'на экране — только вопрос агента');
    }
    const w = await start();
    const shown = await w.says(name, rule('прежнее'));
    await w.says({ ...rule('исправленное'), proposal: 2 });
    await w.says();
    assert.deepEqual(await w.yes(shown), ['новое'], 'в другой вкладке второе предложение исправили и спросили о другом: на экране осталось первое');
    const all = await start();
    assert.deepEqual(await all.yes(await all.says(name, rule('прежнее'))), ['новое', 'прежнее']);
  });
}
