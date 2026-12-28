// Сбор LinkedIn: сколько страниц открыто, в каком порядке, с какими паузами и когда сбор останавливается.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TitleScreen } from '../src/server/analysis/title-screen.ts';
import * as repo from '../src/server/repo.ts';
import { DEFAULT_ROLE } from '../src/shared/role.ts';
import { CHALLENGE, LOGIN, LOGIN_FORM, card, cards, filter, world } from './fake-linkedin.ts';

const onePage = (count: number) => ({ search: ({ page }: { page: number }) => (page ? [] : cards(1, count)) });
const endless = { search: ({ page }: { page: number }) => cards(page * 25 + 1, 25) };
const fromJobs = (to: string) => ({ search: () => cards(1, 5), redirect: (url: string) => (url.includes('/jobs/') ? to : null) });

test('DS-08: за проверку открывается не больше вакансий, чем в настройке; по умолчанию — 50', async (t) => {
  for (const [settings, limit] of [[{ linkedinMaxReads: 4 }, 4], [{}, 50]] as const) {
    await t.test(`предел ${limit}`, async (t) => {
      const w = world(t, endless, settings);
      assert.equal((await w.check()).newCount, limit);
      assert.equal(w.jobs().length, limit);
    });
  }
});

test('ER-CHK-06: и сбор, и проверка фильтра листают выдачу не дальше четырёх страниц', async (t) => {
  const w = world(t, endless, { linkedinMaxReads: 1 });
  await w.check();
  assert.equal(w.searches().length, 4);
  await w.preview('analyst');
  assert.equal(w.searches().length, 8);
});

test('DS-06: страница, где всё известно, останавливает листание; известные вакансии заново не открываются', async (t) => {
  const w = world(t, { search: ({ page }) => (page < 3 ? cards(page * 25 + 1, 25) : []) }, { linkedinMaxReads: 200 });
  await w.check();
  const before = [w.searches().length, w.jobs().length];
  assert.deepEqual(before, [4, 75]);
  w.wait(1);
  await w.check();
  assert.deepEqual([w.searches().length - before[0], w.jobs().length - before[1]], [1, 0]);
});

test('DS-06: период поиска — сутки после недавнего сбора, неделя после перерыва', async (t) => {
  const w = world(t, onePage(3));
  await w.check();
  w.wait(2);
  await w.check();
  w.wait(30);
  await w.check();
  assert.deepEqual(w.searches().map((s) => s.get('f_TPR')), ['r604800', 'r86400', 'r604800']);
});

test('DS-09: выключенный фильтр, фильтр без номера места и фильтр hirify в LinkedIn не ищутся', async (t) => {
  const hirify = { ...filter('hirify'), source: 'hirify' as const, level: null, geoId: null, feed: { id: 1, name: 'hirify', criteria: {} } };
  const w = world(t, onePage(3), { filters: [filter('off', { enabled: false }), filter('no-place', { geoId: null }), hirify, filter('on')] });
  await w.check();
  assert.deepEqual(w.searches().map((s) => s.get('keywords')), ['on']);
});

test('TR-03: отсеянные по названию не открываются', async (t) => {
  const w = world(t, { search: ({ page }) => (page ? [] : [card(1), card(2, { title: 'Pastry Chef' }), card(3)]) });
  const fits = { fits: true, condition: '' };
  repo.updateSettings(w.db, { role: { ...DEFAULT_ROLE, roles: [{ id: 'r1', name: 'Business analyst', aliases: [], grades: { intern: fits, junior: fits, middle: fits, senior: fits, lead: fits } }] } });
  const noChefs: TitleScreen = {
    screen: async (titles) => ({ kind: 'ok', model: 'haiku', verdicts: titles.map((title) => ({ decision: /chef/i.test(title) ? 'drop_role' : 'keep', role: null, grade: null })) }),
  };
  await w.check(noChefs);
  assert.deepEqual(w.jobs(), ['1', '3']);
});

test('TR-10: возвращённая человеком карточка открывается первой, даже если из выдачи она ушла', async (t) => {
  const w = world(t, onePage(3), { linkedinMaxReads: 2 });
  repo.saveTitleDecisions(w.db, 'linkedin', [{ externalId: '77', title: 'Analyst', company: 'Acme', url: 'https://example.com', decision: 'drop_role', role: null, grade: null }]);
  repo.restoreTitleDecision(w.db, 'linkedin', '77');
  await w.check();
  assert.deepEqual(w.jobs(), ['77', '1']);
});

test('ADR 0013: темп человека — даже при самых коротких паузах между страницами не меньше шести секунд', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const w = world(t, onePage(6));
  await w.check();
  const gaps = w.opened.slice(1).map((o, i) => o.at - w.opened[i].at);
  assert.equal(gaps.length, 6);
  assert.ok(Math.min(...gaps) >= 6000, `паузы: ${gaps.join(', ')}`);
});

test('C-11: вход или проверка LinkedIn останавливают сбор на первой же странице', async (t) => {
  for (const wall of [LOGIN, LOGIN_FORM, CHALLENGE]) {
    await t.test(wall, async (t) => {
      const w = world(t, fromJobs(wall), { filters: [filter('one'), filter('two')] });
      const result = await w.check();
      assert.equal(w.opened.length, 1);
      assert.equal(result.needsLogin, true);
    });
  }
});

test('ER-LI-03: LinkedIn перестал узнавать вход — проверка фильтров останавливается, вход не выполнен', async (t) => {
  const w = world(t, fromJobs(LOGIN));
  const { got, error } = await w.preview('one', 'two');
  assert.match(error, /войти заново/);
  assert.deepEqual([got, w.opened.length], [[], 1]);
  assert.equal(repo.getSettings(w.db).linkedinLoggedIn, false);
});

test('ER-LI-06: LinkedIn не отдал выдачу — проверка фильтров останавливается, новых обращений нет', async (t) => {
  const w = world(t, { search: () => [], redirect: () => { throw new Error('net::ERR'); } });
  const { got, error } = await w.preview('one', 'two');
  assert.match(error, /не отдал выдачу/);
  assert.deepEqual([got, w.opened.length], [[], 1]);
});

test('ER-CHK-06: проверка фильтра говорит, что найдено больше, чем просмотрено', async (t) => {
  const w = world(t, { search: (query) => (query.keywords === 'big' ? endless.search(query) : onePage(3).search(query)) });
  const { got } = await w.preview('big', 'small');
  assert.deepEqual(got.map(([id, p]) => [id, 'truncated' in p && p.truncated]), [['big', true], ['small', false]]);
});

test('ER-LI-01: окно входа закрыто без входа — вход не выполнен; человек вошёл — сбор запускается', async (t) => {
  let at = LOGIN;
  const w = world(t, { search: () => [], redirect: () => at });
  let started = 0;
  const open = () => w.run(w.source.openLoginWindow(() => started++));
  await open();
  assert.deepEqual([repo.getSettings(w.db).linkedinLoggedIn, started, w.source.state()], [false, 0, 'needs_login']);
  at = 'https://www.linkedin.com/feed/';
  await open();
  assert.deepEqual([repo.getSettings(w.db).linkedinLoggedIn, started, w.source.state()], [true, 1, 'idle']);
});

test('PF-01: у вакансий LinkedIn включён дешёвый отсев', (t) => {
  assert.equal(world(t, onePage(0)).source.prefilter, true);
});
