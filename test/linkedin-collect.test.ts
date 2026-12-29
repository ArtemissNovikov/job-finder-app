// Сбор LinkedIn: сколько страниц открыто, в каком порядке, с какими паузами и когда сбор останавливается.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { firefox } from '@playwright/test';
import type { TitleScreen } from '../src/server/analysis/title-screen.ts';
import * as repo from '../src/server/repo.ts';
import { readCardsInPage, readJobInPage } from '../src/server/sources/linkedin-page.ts';
import { DEFAULT_ROLE } from '../src/shared/role.ts';
import type { Role } from '../src/shared/role.ts';
import { linkedinNow } from '../src/shared/types.ts';
import type { AppState } from '../src/shared/types.ts';
import { CHALLENGE, LOGIN, LOGIN_FORM, card, cards, filter, world } from './fake-linkedin.ts';
import { serverOf } from './support.ts';

const onePage = (count: number) => ({ search: ({ page }: { page: number }) => (page ? [] : cards(1, count)) });
const endless = { search: ({ page }: { page: number }) => cards(page * 25 + 1, 25) };
const fits = { fits: true, condition: '' };
const ROLE: Role = { ...DEFAULT_ROLE, roles: [{ id: 'r1', name: 'Business analyst', aliases: [], grades: { intern: fits, junior: fits, middle: fits, senior: fits, lead: fits } }] };
/** Подставная модель отбора: поваров отсекает, названия запоминает. */
function noChefs() {
  const asked: string[] = [];
  const screen: TitleScreen['screen'] = async (titles) => {
    asked.push(...titles);
    return { kind: 'ok', model: 'haiku', verdicts: titles.map((title) => ({ decision: /chef/i.test(title) ? 'drop_role' : 'keep', role: null, grade: null })) };
  };
  return { asked, screen };
}
const fromJobs = (to: string) => ({ search: () => cards(1, 5), redirect: (url: string) => (url.includes('/jobs/') ? to : null) });

test('за проверку открывается не больше вакансий, чем в настройке; по умолчанию — 50', async (t) => {
  for (const [settings, limit] of [[{ linkedinMaxReads: 4 }, 4], [{}, 50]] as const) {
    await t.test(`предел ${limit}`, async (t) => {
      const w = world(t, endless, settings);
      assert.equal((await w.check()).newCount, limit);
      assert.equal(w.jobs().length, limit);
    });
  }
});

test('и сбор, и проверка фильтра листают выдачу не дальше четырёх страниц', async (t) => {
  const w = world(t, endless, { linkedinMaxReads: 1 });
  await w.check();
  assert.equal(w.searches().length, 4);
  await w.preview('analyst');
  assert.equal(w.searches().length, 8);
});

test('две знакомые страницы подряд останавливают листание; известные вакансии заново не открываются', async (t) => {
  const w = world(t, endless, { linkedinMaxReads: 200 });
  await w.check();
  const before = [w.searches().length, w.jobs().length];
  assert.deepEqual(before, [4, 100]);
  w.wait(1);
  await w.check();
  assert.deepEqual([w.searches().length - before[0], w.jobs().length - before[1]], [2, 0]);
});

test('новая вакансия за знакомой страницей находится; знакомые страницы не подряд листание не останавливают', async (t) => {
  let fresh: number[] = [];
  const w = world(t, { search: ({ page }) => [...cards(page * 25 + 1, 24), card(fresh[page] ?? page * 25 + 25)] }, { linkedinMaxReads: 200 });
  await w.check();
  fresh = [25, 901, 75, 902];
  w.wait(1);
  await w.check();
  assert.deepEqual(w.jobs().slice(100), ['901', '902']);
});

test('период поиска — сутки после недавнего сбора, неделя после перерыва', async (t) => {
  const w = world(t, onePage(3));
  await w.check();
  w.wait(2);
  await w.check();
  w.wait(30);
  await w.check();
  assert.deepEqual(w.searches().map((s) => s.get('f_TPR')), ['r604800', 'r86400', 'r604800']);
});

test('выключенный фильтр, фильтр без номера места и фильтр hirify в LinkedIn не ищутся', async (t) => {
  const hirify = { ...filter('hirify'), source: 'hirify' as const, level: null, geoId: null, feed: { id: 1, name: 'hirify', criteria: {} } };
  const w = world(t, onePage(3), { filters: [filter('off', { enabled: false }), filter('no-place', { geoId: null }), hirify, filter('on')] });
  await w.check();
  assert.deepEqual(w.searches().map((s) => s.get('keywords')), ['on']);
});

test('отсеянные по названию не открываются', async (t) => {
  const w = world(t, { search: ({ page }) => (page ? [] : [card(1), card(2, { title: 'Pastry Chef' }), card(3)]) }, { role: ROLE });
  await w.check(noChefs());
  assert.deepEqual(w.jobs(), ['1', '3']);
});

test('возвращённая человеком карточка открывается первой, даже если из выдачи она ушла', async (t) => {
  const w = world(t, onePage(3), { linkedinMaxReads: 2 });
  repo.saveTitleDecisions(w.db, 'linkedin', [{ externalId: '77', title: 'Analyst', company: 'Acme', url: 'https://example.com', decision: 'drop_role', role: null, grade: null }]);
  repo.restoreTitleDecision(w.db, 'linkedin', '77');
  await w.check();
  assert.deepEqual(w.jobs(), ['77', '1']);
});

test('темп человека — даже при самых коротких паузах между страницами не меньше шести секунд', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const w = world(t, onePage(6));
  await w.check();
  const gaps = w.opened.slice(1).map((o, i) => o.at - w.opened[i].at);
  assert.equal(gaps.length, 6);
  assert.ok(Math.min(...gaps) >= 6000, `паузы: ${gaps.join(', ')}`);
});

test('темп человека и тогда, когда тексты вакансий не читаются', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const w = world(t, { ...onePage(6), noText: () => true });
  await w.check();
  const gaps = w.opened.slice(1).map((o, i) => o.at - w.opened[i].at);
  assert.equal(gaps.length, 6);
  assert.ok(Math.min(...gaps) >= 6000, `паузы: ${gaps.join(', ')}`);
});

test('вход или проверка LinkedIn останавливают сбор на первой же странице', async (t) => {
  for (const wall of [LOGIN, LOGIN_FORM, 'https://www.linkedin.com/checkpoint/lg/sign-in-another-account', CHALLENGE]) {
    await t.test(wall, async (t) => {
      const w = world(t, fromJobs(wall), { filters: [filter('one'), filter('two')] });
      const result = await w.check();
      assert.deepEqual([w.opened.length, result.blocked], [1, wall === CHALLENGE ? 'challenge' : 'needs_login']);
    });
  }
});

test('LinkedIn перестал узнавать вход — проверка фильтров останавливается, вход не выполнен', async (t) => {
  const w = world(t, fromJobs(LOGIN));
  const { got, error } = await w.preview('one', 'two');
  assert.match(error, /войти заново/);
  assert.deepEqual([got, w.opened.length], [[], 1]);
  assert.equal(repo.getSettings(w.db).linkedinLoggedIn, false);
});

test('LinkedIn не отдал выдачу — проверка фильтров останавливается, новых обращений нет', async (t) => {
  const w = world(t, { search: () => [], redirect: () => { throw new Error('net::ERR'); } });
  const { got, error } = await w.preview('one', 'two');
  assert.match(error, /не отдал выдачу/);
  assert.deepEqual([got, w.opened.length], [[], 1]);
});

test('проверка фильтра говорит, что найдено больше, чем просмотрено', async (t) => {
  const w = world(t, { search: (query) => (query.keywords === 'big' ? endless.search(query) : onePage(3).search(query)) });
  const { got } = await w.preview('big', 'small');
  assert.deepEqual(got.map(([id, p]) => [id, 'truncated' in p && p.truncated]), [['big', true], ['small', false]]);
});

test('окно входа закрыто без входа — вход не выполнен; человек вошёл — сбор запускается', async (t) => {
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

test('вошли, пока hirify ещё собирает, — сбор LinkedIn идёт сам, «нужен вход» не возвращается', async (t) => {
  let at: string | null = LOGIN;
  const w = world(t, { ...onePage(3), redirect: () => at });
  repo.updateSettings(w.db, { enabledSources: ['hirify', 'linkedin'], onboarding: { ...repo.getSettings(w.db).onboarding, done: true } });
  let finish: () => void = () => assert.fail('hirify не спросили');
  const hirify = { id: 'hirify', name: 'hirify', fetch: () => new Promise<[]>((resolve) => (finish = () => resolve([]))) };
  const dir = mkdtempSync(join(tmpdir(), 'jf-login-'));
  const app = serverOf(w.db, dir, dir, [hirify, w.source]);
  const state = async () => (await app.inject('/api/state')).json<AppState>();
  const until = (what: string, ready: (now: AppState) => boolean) =>
    w.run((async () => {
      for (let i = 0; i < 300; i++) {
        if (ready(await state())) return;
        await new Promise((r) => setImmediate(r));
      }
      assert.fail(`не дождались: ${what}`);
    })());
  try {
    await app.inject({ method: 'POST', url: '/api/check' });
    await until('LinkedIn просит вход', (now) => linkedinNow(now) === 'needs_login');
    at = null;
    await app.inject({ method: 'POST', url: '/api/sources/linkedin/login' });
    await until('LinkedIn собран', (now) => now.linkedin === 'idle' && w.jobs().length === 3);
    assert.equal((await state()).check.running, true, 'hirify ещё собирает');
    assert.equal((await app.inject({ method: 'POST', url: '/api/check' })).statusCode, 409);
    finish();
    await until('проверка кончилась', (now) => !now.check.running);
    const now = await state();
    assert.equal(linkedinNow(now), 'idle');
    assert.deepEqual(now.check.sources.filter((s) => s.sourceId === 'linkedin').map((s) => [s.newCount, s.blocked]), [[3, undefined]]);
  } finally {
    await app.close();
  }
});

test('у вакансий LinkedIn включён дешёвый отсев', (t) => {
  assert.equal(world(t, onePage(0)).source.prefilter, true);
});

test('ни один поиск не прочитан — ошибка источника с причиной, а не «+0»; следующий поиск — за неделю', async (t) => {
  const broken = { 'страница не открылась': { search: () => cards(1, 3), redirect: () => { throw new Error('net::ERR'); } }, 'страница не читается': { search: () => { throw new Error('net::ERR'); } } };
  for (const [what, site] of Object.entries(broken)) {
    await t.test(what, async (t) => {
      const w = world(t, site, { filters: [filter('one'), filter('two')] });
      const result = await w.check();
      assert.match(result.error ?? '', /ни один фильтр не прочитан.*net::ERR/);
      assert.equal(w.searches().length, 2, 'второй фильтр тоже пробовали');
      await w.check();
      assert.equal(w.searches().at(-1)?.get('f_TPR'), 'r604800');
    });
  }
});

test('пусто во всех фильтрах — предупреждение, а не ошибка; следующий поиск — за неделю', async (t) => {
  let found = 3;
  const w = world(t, { search: (query) => onePage(found).search(query) }, { filters: [filter('one'), filter('two')] });
  await w.check();
  found = 0;
  w.wait(20);
  const empty = await w.check();
  assert.deepEqual([empty.newCount, empty.error], [0, null]);
  assert.match(empty.warning ?? '', /пусто во всех фильтрах/);
  found = 3;
  w.wait(20);
  const known = await w.check();
  assert.deepEqual([known.newCount, known.error, known.warning], [0, null, undefined], 'всё известно — обычный «+0»');
  assert.deepEqual(w.searches().map((s) => s.get('f_TPR')), ['r604800', 'r604800', 'r86400', 'r86400', 'r604800', 'r604800']);
});

test('LinkedIn подставил другое место — его вакансии не берутся, а человек видит, что фильтр не прочитан', async (t) => {
  const search = ({ keywords, page }: { keywords: string; page: number }) => (page ? [] : cards(keywords === 'astray' ? 100 : 1, 3));
  const w = world(t, { search, place: (keywords) => (keywords === 'astray' ? 'Singapore' : 'Serbia') }, { filters: [filter('astray'), filter('right')] });
  const result = await w.check();
  assert.equal(result.newCount, 3);
  assert.deepEqual(w.jobs().map(Number).sort((a, b) => a - b), [1, 2, 3], 'карточки чужого места не открываются');
  assert.match(result.warning ?? '', /не прочитано фильтров: 1 из 2/);
  const { error } = await w.preview('astray');
  assert.match(error, /LinkedIn ищет не там: вместо «Сербия» — «Singapore»/, 'и проверка фильтра говорит об этом');
});

test('включён только «весь мир» — сбор не идёт, и в ошибке сказано, что делать', async (t) => {
  const w = world(t, onePage(3), { filters: [filter('world', { place: { kind: 'anywhere' }, geoId: '92000000' })] });
  const result = await w.check();
  assert.match(result.error ?? '', /искать нельзя: по всему миру LinkedIn не ищет — попросите агента заменить место/);
  assert.equal(w.searches().length, 0);
});

test('часть фильтров не прочитана — остальное собрано, а человек видит, сколько не прочитано', async (t) => {
  const w = world(t, { search: (query) => { if (query.keywords === 'two') throw new Error('страница зависла'); return onePage(3).search(query); } }, { filters: [filter('one'), filter('two')] });
  const result = await w.check();
  assert.deepEqual([result.newCount, result.error], [3, null]);
  assert.match(result.warning ?? '', /не прочитано фильтров: 1 из 2/);
});

test('вакансии открыты, а ни один текст не прочитан — ошибка с числами; ничего не теряется, следующий поиск — за неделю', async (t) => {
  let broken = true;
  const w = world(t, { ...onePage(4), noText: () => broken });
  const result = await w.check();
  assert.deepEqual([result.newCount, result.error], [0, 'открыто 4, прочитано 0 — LinkedIn, похоже, изменил страницу вакансии']);
  broken = false;
  w.wait(2);
  const next = await w.check();
  assert.deepEqual([next.newCount, next.error, next.warning], [4, null, undefined]);
  assert.equal(w.searches().at(-1)?.get('f_TPR'), 'r604800');
});

test('страницы вакансий не открываются — в ошибке настоящая причина, а не догадка про вёрстку', async (t) => {
  const w = world(t, { ...onePage(4), redirect: (url) => { if (url.includes('/jobs/view/')) throw new Error('net::ERR'); return null; } });
  assert.equal((await w.check()).error, 'открыто 4, прочитано 0 — net::ERR');
});

test('часть вакансий не прочитана — предупреждение с числами, вместе с непрочитанным фильтром; сбор удачным не считается', async (t) => {
  let broken = true;
  const w = world(t, { search: (query) => { if (broken && query.keywords === 'two') throw new Error('страница зависла'); return onePage(4).search(query); }, noText: (id) => broken && id === '2' }, { filters: [filter('one'), filter('two')] });
  const result = await w.check();
  assert.deepEqual([result.newCount, result.error, result.warning], [3, null, 'не прочитано фильтров: 1 из 2 · прочитано вакансий: 3 из 4']);
  broken = false;
  w.wait(2);
  const next = await w.check();
  assert.deepEqual([next.newCount, next.warning, w.searches().at(-1)?.get('f_TPR')], [1, undefined, 'r604800']);
});

test('ни один текст не прочитан — в следующую проверку пробуются три вакансии, и после перезапуска; прочиталась хоть одна — читаются все', async (t) => {
  let readable: string[] = [];
  const w = world(t, { ...onePage(10), noText: (id) => !readable.includes(id) });
  await w.check();
  assert.equal(w.jobs().length, 10);
  w.restart();
  for (const jobs of [13, 16]) {
    w.wait(2);
    assert.match((await w.check()).error ?? '', /^открыто 3, прочитано 0/);
    assert.equal(w.jobs().length, jobs);
  }
  assert.deepEqual(w.jobs().slice(-6), ['1', '2', '3', '4', '5', '6'], 'каждый раз пробуются другие');
  readable = ['7'];
  w.wait(2);
  const back = await w.check();
  assert.deepEqual([back.newCount, back.error, back.warning, w.jobs().length], [1, null, 'прочитано вакансий: 1 из 10', 26]);
  w.wait(2);
  assert.equal((await w.check()).warning, 'прочитано вакансий: 0 из 9', 'прошлая проверка что-то прочитала — эта обычная');
});

test('вакансия не открывается, а остальные читаются — новым она не мешает, сбор не «сломан», после второй неудачи пробуется раз в сутки и не теряется', async (t) => {
  let found = cards(1, 3);
  let gone = ['1', '901', '902', '903'];
  const w = world(t, { search: ({ page }) => (page ? [] : found), noText: (id) => gone.includes(id) }, { role: ROLE });
  const chefs = ['901', '902', '903'].map((id) => card(Number(id), { title: `Chef ${id}` }));
  found = chefs;
  await w.check(noChefs());
  for (const { id } of chefs) assert.ok(repo.restoreTitleDecision(w.db, 'linkedin', id));
  found = [];
  w.wait(2);
  assert.match((await w.check(noChefs())).error ?? '', /^открыто 3, прочитано 0 — /, 'пока не читалось ничего — это сбой');
  found = cards(1, 3);
  w.wait(2);
  const mixed = await w.check(noChefs());
  assert.deepEqual([mixed.newCount, mixed.error, mixed.warning], [2, null, 'прочитано вакансий: 2 из 6'], 'новые читаются первыми');
  assert.deepEqual(w.jobs().slice(3), ['1', '2', '3', '901', '902', '903']);
  w.wait(2);
  assert.equal((await w.check(noChefs())).warning, 'прочитано вакансий: 0 из 4', 'вторая попытка — сразу: страница могла просто не успеть');
  for (let day = 0; day < 3; day++) {
    const before = w.jobs().length;
    w.wait(2);
    const quiet = await w.check(noChefs());
    assert.deepEqual([quiet.newCount, quiet.error, quiet.warning, w.jobs().length], [0, null, undefined, before], 'обычное «+0»');
    w.wait(20);
    const { error, warning } = await w.check(noChefs());
    assert.deepEqual([error, warning], [null, 'прочитано вакансий: 0 из 4']);
  }
  gone = [];
  w.wait(22);
  assert.equal((await w.check(noChefs())).newCount, 4, 'открылись — прочитаны');
});

test('сеть пропадает посреди сбора — ни одна вакансия не теряется и не ждёт сутки', async (t) => {
  let left = 2;
  const w = world(t, { ...onePage(12), redirect: (url) => {
    if (url.includes('/jobs/view/') && left-- <= 0) throw new Error('NS_ERROR_NET_RESET');
    return null;
  } });
  let read = 0;
  for (const works of [2, 2, 2, 0, 0, 0]) {
    left = works;
    const { newCount, error, warning } = await w.check();
    assert.equal(newCount, works);
    if (works) assert.match(warning ?? '', /^прочитано вакансий: 2 из /);
    else assert.match(error ?? '', /прочитано 0 — .*NET_RESET/, 'нет сети — это сбой, а не беда отдельных вакансий');
    read += newCount;
    w.wait(1);
  }
  left = Infinity;
  assert.equal((await w.check()).newCount, 12 - read);
});

test('проверка почти через сутки берёт неделю — дальние фильтры открываются на минуты позже ближних', async (t) => {
  const w = world(t, onePage(1));
  await w.check();
  w.wait(23.5);
  await w.check();
  assert.equal(w.searches().at(-1)?.get('f_TPR'), 'r604800');
  w.wait(20);
  await w.check();
  assert.equal(w.searches().at(-1)?.get('f_TPR'), 'r86400');
});

test('проверка шла четверть часа — вышедшее за это время не теряется: сутки считаются от её начала', async (t) => {
  const w = world(t, endless, { linkedinMaxReads: 150 });
  await w.check();
  const [run] = w.db.prepare('SELECT started_at, finished_at FROM check_runs').all().map((r) => [Date.parse(String(r.started_at)), Date.parse(String(r.finished_at))]);
  assert.ok(run[1] - run[0] > 10 * 60_000, 'проверка долгая');
  w.wait(23 - 0.05);
  await w.check();
  assert.equal(w.searches().at(-1)?.get('f_TPR'), 'r604800');
});

test('страница выдачи не читается — проверка фильтра это сбой, а не «ничего не найдено»', async (t) => {
  const { got, error } = await world(t, { search: () => { throw new Error('страница зависла'); } }).preview('one');
  assert.match(error, /не отдал выдачу/);
  assert.deepEqual(got, []);
});

test('взятое сверх предела дочитывается в следующие проверки, даже если из выдачи ушло, и один раз', async (t) => {
  let found = cards(1, 10);
  const w = world(t, { search: ({ page }) => (page ? [] : found) }, { linkedinMaxReads: 4, role: ROLE });
  await w.check(noChefs());
  found = [];
  for (const jobs of [8, 10, 10]) {
    w.wait(2);
    await w.check(noChefs());
    assert.equal(w.jobs().length, jobs);
  }
  assert.deepEqual(w.jobs(), found.concat(cards(1, 10)).map((c) => c.id));
});

test('остаток живёт семь дней с первой встречи, даже если попался снова', async (t) => {
  let found = cards(1, 10);
  const w = world(t, { search: ({ page }) => (page ? [] : found) }, { linkedinMaxReads: 4, maxAgeDays: 60 });
  await w.check();
  w.wait(6 * 24);
  await w.check();
  assert.equal(w.jobs().length, 8);
  found = [];
  w.wait(2 * 24);
  await w.check();
  assert.equal(w.jobs().length, 8);
});

test('до кого отбор по названию не дошёл, тот не теряется; сбой отбора ничего не теряет', async (t) => {
  let found = (page: number) => cards(page * 25 + 1, 25);
  const w = world(t, { search: ({ keywords, page }) => (keywords === 'two' ? found(page + 4) : found(page)) }, { linkedinMaxReads: 100, role: ROLE, filters: [filter('one'), filter('two')] });
  const failed = await w.check({ screen: async () => ({ kind: 'limit', resetAt: null, message: 'resets 3:45pm' }) });
  assert.match(failed.error ?? '', /лимит подписки Claude/);
  found = () => [];
  for (const jobs of [100, 200]) {
    w.wait(2);
    await w.check(noChefs());
    assert.equal(w.jobs().length, jobs);
    assert.equal(w.jobs().filter((id) => Number(id) <= 100).length, jobs / 2, 'отбор идёт по фильтрам по очереди');
  }
});

test('остаток выключенного фильтра не читается, пока фильтр не включат снова', async (t) => {
  const w = world(t, { search: ({ keywords, page }) => (page ? [] : keywords === 'one' ? cards(100, 6) : cards(200, 1)) }, { linkedinMaxReads: 3, filters: [filter('one'), filter('two')] });
  const enabled = (on: boolean) => repo.updateSettings(w.db, { filters: [filter('one', { enabled: on }), filter('two')] });
  await w.check();
  assert.deepEqual(w.jobs(), ['100', '200', '101']);
  enabled(false);
  w.wait(2);
  await w.check();
  assert.equal(w.jobs().length, 3);
  enabled(true);
  w.wait(2);
  await w.check();
  assert.deepEqual(w.jobs().slice(3), ['102', '103', '104']);
});

test('предел делится между фильтрами поровну, свободные места достаются остальным', async (t) => {
  const found: Record<string, number> = { one: 20, two: 2, three: 20 };
  const filters = Object.keys(found).map((id) => filter(id));
  const w = world(t, { search: ({ keywords, page }) => (page ? [] : cards((Object.keys(found).indexOf(keywords) + 1) * 100, found[keywords])) }, { linkedinMaxReads: 12, filters });
  await w.check();
  const read = (n: number) => w.jobs().filter((id) => id.startsWith(String(n))).length;
  assert.deepEqual([read(1), read(2), read(3)], [5, 2, 5]);
});

test('внутри фильтра сначала свежие — и среди остатка тоже; без даты — последними', async (t) => {
  let found = [card(1, { posted: null }), card(2, { posted: '6 days ago' }), card(3, { posted: '2 days ago' }), card(4, { posted: '1 hour ago' })];
  const w = world(t, { search: ({ page }) => (page ? [] : found) }, { linkedinMaxReads: 2 });
  await w.check();
  assert.deepEqual(w.jobs(), ['4', '3']);
  found = [card(5, { posted: '5 hours ago' })];
  w.wait(24);
  await w.check();
  assert.deepEqual(w.jobs().slice(2), ['5', '2']);
  w.wait(2);
  await w.check();
  assert.deepEqual(w.jobs().slice(4), ['1']);
});

test('взятый остаток не мешает отобрать по названию свежие', async (t) => {
  let found = cards(1, 10);
  const w = world(t, { search: ({ page }) => (page ? [] : found) }, { linkedinMaxReads: 2, role: ROLE });
  await w.check(noChefs());
  found = [card(50, { posted: '1 hour ago' }), card(51, { posted: '1 hour ago', title: 'Pastry Chef' })];
  w.wait(2);
  const { asked, screen } = noChefs();
  await w.check({ screen });
  assert.deepEqual(asked, ['Business Analyst 50', 'Pastry Chef']);
  assert.deepEqual(w.jobs().slice(2), ['50', '3']);
});

test('возвращённая карточка открывается первой, и когда она снова в выдаче', async (t) => {
  const w = world(t, { search: ({ page }) => (page ? [] : [...cards(1, 3), card(77, { title: 'Pastry Chef' })]) }, { linkedinMaxReads: 1, role: ROLE });
  await w.check(noChefs());
  repo.restoreTitleDecision(w.db, 'linkedin', '77');
  repo.updateSettings(w.db, { linkedinMaxReads: 10 });
  w.wait(2);
  await w.check(noChefs());
  assert.deepEqual(w.jobs(), ['1', '77', '2', '3']);
});

test('LinkedIn просит проверку — это не «войдите заново»: вход остаётся, следующий удачный сбор снимает пометку', async (t) => {
  let wall: string | null = CHALLENGE;
  const w = world(t, { ...onePage(3), redirect: () => wall });
  const result = await w.check();
  assert.deepEqual([result.blocked, w.source.state(), repo.getSettings(w.db).linkedinLoggedIn], ['challenge', 'challenge', true]);
  const { error } = await w.preview('one', 'two');
  assert.match(error, /просит проверку/);
  assert.doesNotMatch(error, /войти/);
  assert.equal(w.opened.length, 2, 'после отказа новых обращений нет');
  wall = null;
  assert.deepEqual([(await w.check()).blocked, w.source.state()], [undefined, 'idle']);
});

test('окно закрыто на проверке LinkedIn — вход не потерян и не засчитан', async (t) => {
  for (const linkedinLoggedIn of [true, false]) {
    await t.test(linkedinLoggedIn ? 'вход был' : 'входа не было', async (t) => {
      const w = world(t, { search: () => [], redirect: () => CHALLENGE }, { linkedinLoggedIn });
      await w.run(w.source.openLoginWindow(() => assert.fail('входа нет')));
      assert.deepEqual([w.source.state(), repo.getSettings(w.db).linkedinLoggedIn], ['challenge', linkedinLoggedIn]);
    });
  }
});

test('«нужен вход» из прежней версии остаётся и за удачный сбор не считается', async (t) => {
  const w = world(t, onePage(3));
  const old = { sourceId: 'linkedin', name: 'LinkedIn', newCount: 0, copies: 0, error: null, needsLogin: true };
  repo.finishCheckRun(w.db, repo.startCheckRun(w.db), [old]);
  assert.equal(repo.latestSourceResults(w.db)?.results[0].blocked, 'needs_login');
  await w.check();
  assert.equal(w.searches()[0].get('f_TPR'), 'r604800');
});

test('вход или проверка LinkedIn посреди чтения вакансий останавливают сбор: новых страниц нет, прочитанное сохранено, остальное дочитывается потом', async (t) => {
  for (const [wall, blocked] of [[CHALLENGE, 'challenge'], [LOGIN, 'needs_login'], [LOGIN_FORM, 'needs_login']] as const) {
    await t.test(blocked, async (t) => {
      let read = 0;
      let closed = true;
      const w = world(t, { ...onePage(6), redirect: (url) => (closed && url.includes('/jobs/view/') && ++read > 2 ? wall : null) });
      const result = await w.check();
      assert.deepEqual([result.newCount, result.blocked, result.error], [2, blocked, null]);
      assert.deepEqual(w.jobs(), ['1', '2', '3'], 'после отказа ни одна вакансия не открывается');
      assert.equal(repo.countJobs(w.db).pending, 2, 'прочитанное ушло в анализ');
      closed = false;
      w.wait(2);
      assert.equal((await w.check()).newCount, 4);
    });
  }
});

/** Подменяет запуск браузера, оставляя страницу подставного LinkedIn: видно, с чем его запустили и что отвечает страница. */
function browserSpy(t: TestContext, evaluate?: (read: unknown, answer: (read: unknown) => Promise<unknown>) => Promise<unknown>) {
  const launched: { dir: string; options: object }[] = [];
  const open: (dir: string, options?: object) => Promise<{ pages: () => object[] }> = firefox.launchPersistentContext.bind(firefox);
  t.mock.method(firefox, 'launchPersistentContext', async (dir: string, options: object) => {
    launched.push({ dir, options });
    const context = await open(dir, options);
    if (!evaluate) return context;
    const pages = context.pages().map((page) => ({ ...page, evaluate: (read: unknown) => evaluate(read, (what) => Promise.resolve(Reflect.apply(Reflect.get(page, 'evaluate'), page, [what]))) }));
    return { ...context, pages: () => pages };
  });
  return launched;
}

test('LinkedIn: сбор и проверка фильтров — без окна, вход — в видимом окне; браузер не маскируется под другой', async (t) => {
  const w = world(t, { ...onePage(1), redirect: (url) => (url.includes('/feed/') ? url : null) });
  const launched = browserSpy(t);
  await w.check();
  await w.preview('one');
  await w.run(w.source.openLoginWindow(() => undefined));
  assert.deepEqual(launched.map(({ options }) => Reflect.get(options, 'headless')), [true, true, false]);
  for (const { dir, options } of launched) {
    assert.match(dir, /linkedin-profile$/);
    assert.deepEqual(Object.keys(options).sort(), ['headless', 'locale', 'viewport'], 'ни подмены браузера, ни чужих ключей запуска');
  }
});

test('LinkedIn: страница, которая не отвечает, держит сбор не дольше минуты на шаг, а не часами', async (t) => {
  const HOUR = 3_600_000;
  for (const [what, stuck, error] of [['выдача', readCardsInPage, /ни один фильтр не прочитан: .*дольше 60 с/], ['страница вакансии', readJobInPage, /открыто 2, прочитано 0 — .*дольше 60 с/]] as const) {
    await t.test(what, async (t) => {
      const w = world(t, onePage(2));
      browserSpy(t, (read, answer) => (read === stuck ? new Promise((resolve) => setTimeout(() => resolve([]), 3 * HOUR)) : answer(read)));
      const started = Date.now();
      assert.match((await w.check()).error ?? '', error);
      assert.ok(Date.now() - started < HOUR / 4, `сбор шёл ${Math.round((Date.now() - started) / 60_000)} мин`);
    });
  }
});

test('карточка выдачи LinkedIn: название, компания, место и дата — и когда название повторено, и когда нет', (t) => {
  const shown: [string, string[]][] = [
    ['101', ['Business Analyst (Verified job)', 'Business Analyst', 'Lumen Pay', 'Belgrade, Serbia (Hybrid)', 'Posted 3 hours ago', '·', 'Easy Apply']],
    ['102', ['Data Analyst', 'Redwood', 'Serbia (Remote)', 'Posted 2 days ago']],
    ['103', ['Product Analyst', 'Product Analyst', 'Selected, Product Analyst', 'Acme', 'Berlin']],
    ['102', ['Data Analyst', 'Повтор той же карточки', 'Serbia']],
    ['promo-block', ['Реклама', 'Не вакансия']],
    ['104', ['System Analyst']],
  ];
  const page = globalThis as { document?: unknown };
  page.document = { querySelectorAll: () => shown.map(([id, lines]) => ({ getAttribute: () => `job-card-component-ref-${id}`, innerText: lines.join('\n') })) };
  t.after(() => delete page.document);
  assert.deepEqual(readCardsInPage(), [
    { id: '101', title: 'Business Analyst', company: 'Lumen Pay', location: 'Belgrade, Serbia (Hybrid)', posted: '3 hours ago' },
    { id: '102', title: 'Data Analyst', company: 'Redwood', location: 'Serbia (Remote)', posted: '2 days ago' },
    { id: '103', title: 'Product Analyst', company: 'Acme', location: 'Berlin', posted: null },
    { id: '104', title: 'System Analyst', company: null, location: null, posted: null },
  ]);
});
