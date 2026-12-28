// Проверка фильтров (22, шаг 6; 25 UC-16, FL-05, ER-CHK, ER-MOD-07, ER-MOD-08): в базу ничего не пишет, числа — в памяти.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import { createFilterCheck } from '../src/server/filter-check.ts';
import type { CheckSummary } from '../src/server/filter-check.ts';
import type { TitleScreen } from '../src/server/analysis/title-screen.ts';
import type { FilterPreview, SourceModule } from '../src/server/sources/types.ts';
import { DEFAULT_ROLE, sanitizeRole, withRoleIds } from '../src/shared/role.ts';
import type { Role } from '../src/shared/role.ts';
import { resetByRoleChange } from '../src/shared/filters.ts';
import type { Filter, FilterBase, FilterSource } from '../src/shared/filters.ts';
import { byText } from './support.ts';

const role = (() => {
  const r = { ...DEFAULT_ROLE, ...sanitizeRole({ roles: [{ name: 'Line cook', grades: { intern: false, junior: false, middle: true, senior: true, lead: true } }], foreignProfessions: ['pastry chef'] }) };
  return { ...r, roles: withRoleIds(r.roles, []) };
})();
const filter = (id: string, source: FilterSource, more: Partial<FilterBase> = {}, feedId = 7): Filter => ({
  id, roleIds: ['r1'], keywords: `cook ${id}`, place: { kind: 'country', code: 'RS' }, remote: false, approved: false, enabled: false, reset: null, countryFlagged: false,
  ...(source === 'linkedin' ? { source, level: null, geoId: '1', feed: null } : { source, level: null, geoId: null, feed: { id: feedId, name: id, criteria: {} } }), ...more,
});

function setup(previews: Record<string, FilterPreview | 'throw'>, during: () => void = () => undefined) {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { role, linkedinLoggedIn: true, conditions: { ...repo.getSettings(db).conditions, anyFormat: ['RS'] } });
  repo.setSetting(db, 'secret:hirify', 'x');
  const asked: string[] = [];
  const source = (id: string): SourceModule => ({
    id, name: id,
    fetch: async () => [],
    async preview(filters, emit) {
      for (const f of filters) {
        asked.push(f.id);
        const p = previews[f.id];
        if (p === 'throw') throw new Error(`${id} просит войти заново`);
        emit(f.id, p);
      }
      during();
    },
  });
  const screened: string[][] = [];
  let fail = false;
  // Подставной отбор: «pastry» и всё из списка чужих профессий — не роль; «junior» — не грейд.
  const titleScreen: TitleScreen = {
    async screen(titles, settings) {
      screened.push(titles);
      if (fail) return { kind: 'limit', resetAt: null, message: 'лимит' };
      const foreign = settings.role.foreignProfessions;
      return { kind: 'ok', model: 'fake', verdicts: titles.map((t) => ({ decision: foreign.some((p) => t.toLowerCase().includes(p)) ? 'drop_role' : /junior/i.test(t) ? 'drop_grade' : 'keep', role: null, grade: null })) };
    },
  };
  const check = createFilterCheck({ db, sources: [source('linkedin'), source('hirify')], titleScreen });
  const run = () => new Promise<CheckSummary>((resolve) => assert.ok(check.start(resolve)));
  return { db, check, run, asked, screened, failScreen: (v: boolean) => (fail = v) };
}
const cards = (...titles: string[]) => ({ cards: titles.map((title, i) => ({ externalId: `${title}-${i}`, title, company: 'Acme', url: null })), truncated: false });

test('25 UC-16: проверка — числа по каждому фильтру; в базе ничего нового; отмеченные «Подходит» не проверяются', async () => {
  const { db, check, run, asked } = setup({
    a: cards('Line Cook', 'Junior Line Cook', 'Pastry Chef', 'Cook'),
    b: { cards: [], truncated: false },
    h: { ...cards('Повар'), truncated: true },
  });
  repo.updateSettings(db, { filters: [filter('a', 'linkedin'), filter('b', 'linkedin'), filter('ok', 'linkedin', { approved: true }), filter('h', 'hirify'), { ...filter('nogeo', 'linkedin'), source: 'linkedin', level: null, geoId: null, feed: null }, filter('norole', 'hirify', { roleIds: [] })] });
  assert.deepEqual(check.pending().map((f) => f.id), ['a', 'b', 'h'], 'N — только то, что можно проверить сейчас: без номера места, без роли и отмеченные не входят');
  const summary = await run();
  assert.deepEqual(summary.checked.map((f) => f.id).sort(), ['a', 'b', 'h']);
  assert.deepEqual(asked.sort(), ['a', 'b', 'h']);
  const state = check.state();
  assert.equal(state.running, false);
  assert.deepEqual(state.rows.a, { found: 4, kept: 2, notRole: 1, notGrade: 1, truncated: false, stale: false });
  assert.deepEqual(state.rows.b, { found: 0, kept: 0, notRole: 0, notGrade: 0, truncated: false, stale: false }, 'ничего не найдено — проверен с нулями, а не сбой (ER-CHK-05)');
  assert.equal(state.rows.h.truncated, true);
  assert.equal(check.numbers('ok'), null);
  // В базу проверка ничего не пишет.
  for (const table of ['vacancies', 'publications', 'source_seen', 'title_decisions', 'jobs']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0, table);
  }
  assert.deepEqual(check.pending(), [], 'проверенные заново не проверяются');
  assert.equal(check.start(() => undefined), false);
});

test('25 ER-CHK-01, ER-CHK-02, ER-MOD-07: сбой одного источника не мешает другому; фильтр проверен только целиком', async () => {
  const { db, check, run, failScreen } = setup({ a: cards('Line Cook'), b: 'throw', c: cards('Cook'), h: cards('Повар'), e: { error: 'hirify не ответил' } });
  repo.updateSettings(db, { filters: [filter('a', 'linkedin'), filter('b', 'linkedin'), filter('c', 'linkedin'), filter('h', 'hirify'), filter('e', 'hirify')] });
  let summary = await run();
  assert.deepEqual(summary.checked.map((f) => f.id).sort(), ['a', 'h']);
  assert.deepEqual(summary.failed.map((x) => [x.filter.id, x.reason]).sort(byText), [['b', 'linkedin просит войти заново'], ['c', 'linkedin просит войти заново'], ['e', 'hirify не ответил']]);
  assert.deepEqual(Object.keys(check.state().rows).sort(), ['a', 'h']);
  assert.equal(check.state().errors.b, 'linkedin просит войти заново');
  assert.equal(check.state().running, false, 'запрет правок снят после сбоя (ER-CHK-04)');

  // Отбор по названию не прошёл — чисел нет, фильтр остаётся «не проверен».
  failScreen(true);
  repo.updateSettings(db, { filters: [...repo.getSettings(db).filters, filter('z', 'hirify', {}, 9)] });
  summary = await new Promise<CheckSummary>((resolve) => check.start(resolve));
  assert.ok(summary.failed.some((x) => x.filter.id === 'z' || x.filter.id === 'c'));
  assert.equal(check.numbers('c'), null);
});

test('25 FL-05: роль сменилась посреди проверки — новый «!» на месте, чисел по старой роли нет, фильтр ждёт повторной проверки', async () => {
  let change: Partial<Role> | null = null;
  const { db, check, run } = setup({ a: cards('Line Cook'), b: cards('Line Cook', 'Senior Line Cook') }, () => {
    if (!change) return;
    const s = repo.getSettings(db);
    const next = { ...s.role, ...change };
    repo.updateSettings(db, { role: next, filters: resetByRoleChange(s.filters, s.role, next, (id) => check.numbers(id) !== null).filters });
  });
  repo.updateSettings(db, { filters: [filter('a', 'linkedin', { reset: { reason: 'role', note: 'изменена роль' } }), filter('b', 'linkedin')] });
  const [row] = role.roles;
  change = { roles: [{ ...row, grades: { ...row.grades, senior: { fits: false, condition: '' } } }] };
  let summary = await run();
  assert.deepEqual(summary.checked, []);
  assert.deepEqual(summary.failed.map((x) => [x.filter.id, x.reason]), ['a', 'b'].map((id) => [id, 'роль изменилась, пока шла проверка, — проверьте фильтр ещё раз']));
  assert.deepEqual(repo.getSettings(db).filters.map((f) => f.reset?.note ?? null), ['изменён грейд Senior у роли «Line cook»', null]);
  assert.deepEqual([check.numbers('a'), check.numbers('b'), check.pending().map((f) => f.id)], [null, null, ['a', 'b']]);

  change = null;
  summary = await run();
  assert.deepEqual([summary.checked.length, summary.failed.length, repo.getSettings(db).filters.map((f) => f.reset), check.numbers('b')?.found], [2, 0, [null, null], 2]);
});

test('25 FL-05: чужие профессии сменились посреди проверки — числа помечены устаревшими у всех проверенных, проверить можно ещё раз', async () => {
  let foreign: string[] | null = null;
  const { db, check, run } = setup({ a: cards('Baker'), b: cards('Baker', 'Cook') }, () => {
    if (foreign) repo.updateSettings(db, { role: { ...repo.getSettings(db).role, foreignProfessions: foreign } });
  });
  repo.updateSettings(db, { filters: [filter('a', 'linkedin')] });
  await run();
  repo.updateSettings(db, { filters: [filter('a', 'linkedin'), filter('b', 'linkedin')] });
  foreign = ['baker'];
  await run();
  assert.deepEqual(['a', 'b'].map((id) => [check.state().rows[id].kept, check.state().rows[id].stale]), [[1, true], [2, true]]);
  assert.deepEqual(check.pending().map((f) => f.id), ['a', 'b']);
  await run();
  assert.deepEqual(['a', 'b'].map((id) => [check.state().rows[id].kept, check.state().rows[id].stale]), [[0, false], [1, false]]);
});

test('25 FL-05: изменённый или сброшенный фильтр теряет числа; чужие профессии — повторный отбор без источников', async () => {
  const { db, check, run, asked, screened, failScreen } = setup({ a: cards('Line Cook', 'Baker', 'Pastry Chef'), b: cards('Cook') });
  repo.updateSettings(db, { filters: [filter('a', 'linkedin'), filter('b', 'linkedin')] });
  await run();
  assert.deepEqual(check.numbers('a'), { found: 3, kept: 2, notRole: 1, notGrade: 0 });

  // Чужие профессии изменились: карточки те же, решения и числа — заново; источники не опрашиваются.
  const before = asked.length;
  repo.updateSettings(db, { role: { ...role, foreignProfessions: ['pastry chef', 'baker'] } });
  assert.equal(await new Promise<boolean>((resolve) => check.rescreen(resolve)), true);
  assert.equal(asked.length, before);
  assert.deepEqual(check.numbers('a'), { found: 3, kept: 1, notRole: 2, notGrade: 0 });
  assert.deepEqual(screened.at(-2), ['Line Cook', 'Baker', 'Pastry Chef']);

  // Повторный отбор не удался — числа прежние, с пометкой.
  repo.updateSettings(db, { role });
  failScreen(true);
  assert.equal(await new Promise<boolean>((resolve) => check.rescreen(resolve)), false);
  assert.deepEqual([check.state().rows.a.kept, check.state().rows.a.stale], [1, true]);
  failScreen(false);

  // Фильтр изменён агентом — результат отбрасывается; сброшенный правкой роли — тоже.
  const filters = repo.getSettings(db).filters;
  repo.updateSettings(db, { filters: [{ ...filters[0], keywords: 'chef' }, { ...filters[1], reset: { reason: 'grade', note: 'изменён грейд' } }] });
  assert.equal(check.numbers('a'), null);
  assert.equal(check.numbers('b'), null);
  assert.deepEqual(check.pending().map((f) => f.id), ['a', 'b']);
  check.clear();
  assert.deepEqual(check.state().rows, {});
});
