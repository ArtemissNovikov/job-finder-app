// Фильтры источников: фильтр LinkedIn строит приложение из роли, грейдов
// и стран; добавляет и меняет его агент. Данные — вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import * as agent from '../src/server/agent.ts';
import { describeOps, planFilters, saveOps, sendOps, withoutEdit } from '../src/server/filters.ts';
import type { FilterInput, FilterOp } from '../src/server/filters.ts';
import { ingest } from '../src/server/collector.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';
import type { Settings } from '../src/shared/types.ts';
import { DEFAULT_ROLE, sanitizeRole, withRoleIds } from '../src/shared/role.ts';
import type { Role } from '../src/shared/role.ts';
import { DEFAULT_CONDITIONS } from '../src/shared/conditions.ts';
import { changeLists } from '../src/shared/country-lists.ts';
import { countryMismatch, filterBlocked, filterState, filterTitle, levelHint, resetByRoleChange, sanitizeFilters, syncCountryFlags } from '../src/shared/filters.ts';
import type { Filter } from '../src/shared/filters.ts';
import { linkedinGeoId } from '../src/shared/linkedin-places.ts';
import { isRecord } from '../src/shared/read.ts';
import { filtersKept, otherPlace, searchUrl } from '../src/server/sources/linkedin-page.ts';

const roleOf = (rows: unknown[]): Role => {
  const role = { ...DEFAULT_ROLE, ...sanitizeRole({ name: 'повар', roles: rows, foreignProfessions: ['pastry chef'] }) };
  return { ...role, roles: withRoleIds(role.roles, []) };
};
const ROLE = roleOf([
  { name: 'Line cook', aliases: ['cook'], grades: { intern: false, junior: false, middle: true, senior: true, lead: false } },
  { name: 'Sous chef', grades: { intern: false, junior: true, middle: true, senior: false, lead: false } },
]);
const LISTS = changeLists(DEFAULT_CONDITIONS, { anyFormat: { add: ['Сербия', 'ЕС'] }, remoteOnly: { add: ['Португалия'] } }).lists;
const settingsOf = (filters: Filter[] = []): Settings => ({ ...DEFAULT_SETTINGS, role: ROLE, conditions: { ...DEFAULT_CONDITIONS, ...LISTS }, filters });
const created = (s: Settings, inputs: FilterInput[], working = false) => planFilters(s, inputs, working);
const createdFilter = (op: FilterOp): Filter => {
  assert.ok(op.kind === 'create', 'фильтр создан');
  return op.filter;
};

test('фильтр LinkedIn строит приложение — роль, слова, место и формат; грейды — из роли; название строки', () => {
  const ops = created(settingsOf(), [
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия', remote: false },
    { source: 'linkedin', role: 'cook', keywords: 'cook', place: 'ЕС', remote: false },
    { source: 'linkedin', role: 'Sous chef', keywords: 'sous chef', place: 'EMEA', remote: true },
  ]);
  assert.deepEqual(ops.map((o) => o.kind), ['create', 'create', 'create']);
  const [serbia, eu, emea] = ops.map((o) => (o.kind === 'create' ? o.filter : null)!);
  assert.equal(filterTitle(ROLE, serbia), 'line cook · Middle, Senior · Serbia');
  assert.equal(filterTitle(ROLE, eu), 'cook · Middle, Senior · European Union', 'роль найдена по «как ещё называют»; регион — одним фильтром');
  assert.equal(filterTitle(ROLE, emea), 'sous chef · Junior, Middle · EMEA · удалённо');
  assert.equal(serbia.geoId, linkedinGeoId({ kind: 'country', code: 'RS' }));
  assert.ok(serbia.geoId && eu.geoId && emea.geoId, 'номера мест — из таблицы известных');
  assert.deepEqual([serbia.approved, serbia.enabled], [false, false], 'до конца настройки фильтр не отмечен и выключен');
  assert.deepEqual(created(settingsOf(), [{ source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия' }], true).map((o) => o.kind === 'create' && [o.filter.approved, o.filter.enabled]), [[true, true]], 'в работающем приложении — сразу включён');
  // Запрос к LinkedIn — из фильтра: слова, номер места, «удалённо». f_WT страница молча отбрасывает (проба 2026-12-29).
  const url = searchUrl({ keywords: emea.keywords, geoId: emea.geoId, remote: emea.remote }, 'r86400', 0);
  assert.match(url, /keywords=sous%20chef&geoId=91000007&f_TPR=r86400&sortBy=DD&f_SAL=f_SA_id_225001%3A272001$/);
  // «Удалённо» и уровень вместе — через «$», как их пишет сам LinkedIn: через запятую второе условие пропадает.
  const both = searchUrl({ keywords: 'cook', geoId: '1', remote: true, level: 'entry' }, 'r86400', 0);
  assert.equal(new URL(both).searchParams.get('f_SAL'), 'f_SA_id_225001:272001$f_SA_id_227001:276001');
  assert.deepEqual([filtersKept(both, { remote: true, level: 'entry' }), filtersKept(url, { remote: true, level: 'entry' }), filtersKept(both, { remote: true })], [true, false, false]);
});

test('«весь мир» в LinkedIn: искать по нему нельзя — новый фильтр не создаётся, сохранённый не запускается, и сказано, чем заменить', () => {
  const ask = { source: 'linkedin', role: 'Line cook', keywords: 'line cook', remote: true };
  for (const place of ['', null, 'Worldwide', 'весь мир']) {
    const [op] = created(settingsOf(), [{ ...ask, place }]);
    assert.equal(op.kind === 'skip' && op.note, '«line cook»: по всему миру LinkedIn не ищет — назовите страну или регион: ЕС, EMEA', String(place));
  }
  const stored = { id: 'f1', source: 'linkedin', roleIds: ['r1'], keywords: 'line cook', remote: true, approved: true, enabled: true };
  // Второй — из версий, где место хранилось подписью и номером.
  const saved = sanitizeFilters([{ ...stored, place: { kind: 'anywhere' }, geoId: '92000000' }, { ...stored, id: 'f2', place: { kind: 'other', label: 'мир' }, geoId: '92000000' }]);
  assert.equal(saved.length, 2);
  for (const f of saved) assert.equal(filterBlocked(f, { linkedin: true, hirify: true }), 'по всему миру LinkedIn не ищет — попросите агента заменить место на регион или страну');
  const [op] = created({ ...settingsOf(), filters: saved }, [{ id: 'f1', place: 'EMEA' }]);
  assert.ok(op.kind === 'change' && op.after.source === 'linkedin');
  assert.equal(filterBlocked(op.after, { linkedin: true, hirify: true }), null, 'место заменили — фильтр снова рабочий');
});

test('LinkedIn ищет не в том месте — видно по надписи на странице; незнакомая надпись — не ошибка', () => {
  const serbia = { kind: 'country', code: 'RS' } as const;
  const eu = { kind: 'region', key: 'eu' } as const;
  assert.deepEqual([otherPlace(serbia, 'Singapore'), otherPlace(eu, 'Serbia'), otherPlace(serbia, 'EMEA')], [true, true, true]);
  assert.deepEqual([otherPlace(serbia, 'Serbia'), otherPlace(serbia, 'Србија'), otherPlace(eu, 'European Union'), otherPlace(serbia, null), otherPlace({ kind: 'other', label: 'Балканы' }, 'Serbia')], [false, false, false, false, false]);
});

test('место фильтра не понято — это не «весь мир»: новый фильтр не создаётся и сказано почему, у сохранённого это видно', () => {
  const role = roleOf([{ name: 'Line cook', grades: { middle: true } }]);
  const s: Settings = { ...settingsOf(), role };
  const ask = { source: 'linkedin', role: 'Line cook', keywords: 'line cook' };
  for (const place of [{ kind: 'country' }, { kind: 'country', code: 'RS' }, ['Сербия'], 688, 'Нарния']) {
    const [op] = created(s, [{ ...ask, place }]);
    assert.equal(op.kind, 'skip', JSON.stringify(place));
    assert.match(op.kind === 'skip' ? op.note : '', /«line cook»: не знаю места «.+» — назовите страну или регион/);
    assert.doesNotMatch(op.kind === 'skip' ? op.note : '', /\[object/);
  }
  const hirify = { ...ask, source: 'hirify', criteria: { remote: true } };
  for (const place of ['', null, 'весь мир']) assert.equal(created(s, [{ ...hirify, place }])[0].kind, 'create', String(place));
  const stored = { id: 'f1', source: 'linkedin', roleIds: [], keywords: 'line cook', remote: false, approved: true, enabled: true };
  for (const place of [{ kind: 'country' }, { kind: 'region', key: 5 }, 'RS', undefined]) {
    const [f] = sanitizeFilters([{ ...stored, place }]);
    assert.deepEqual(f.place, { kind: 'other', label: 'место не распознано' });
    assert.match(filterTitle(role, f), /место не распознано/);
    assert.ok(filterBlocked(f, { linkedin: true, hirify: true }), 'LinkedIn по нему не ищет');
  }
  assert.deepEqual(sanitizeFilters([{ ...stored, place: { kind: 'anywhere' } }])[0].place, { kind: 'anywhere' });
});

test('уровень LinkedIn — Entry-level только роли с Intern или Junior; общий фильтр без уровня', () => {
  const role = roleOf([
    { name: 'Line cook', grades: { intern: false, junior: false, middle: true, senior: true, lead: false } },
    { name: 'Sous chef', grades: { intern: false, junior: true, middle: true, senior: false, lead: false } },
    { name: 'Kitchen helper', grades: { intern: true, junior: true, middle: false, senior: false, lead: false } },
  ]);
  const s: Settings = { ...settingsOf(), role };
  const ops = created(s, [
    { source: 'linkedin', role: 'Sous chef', keywords: 'sous chef', place: 'Сербия' },
    { source: 'linkedin', role: 'Sous chef', keywords: 'sous chef', place: 'Сербия', level: 'entry' },
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия', level: 'entry' },
    { source: 'linkedin', role: 'Sous chef', keywords: 'sous chef', place: 'Сербия', level: 'Entry-level' },
    { source: 'linkedin', role: 'Sous chef', keywords: 'sous chef', place: 'Сербия', level: 'senior' },
    { source: 'linkedin', role: 'Kitchen helper', keywords: 'kitchen helper', place: 'Сербия' },
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия' },
  ]);
  assert.deepEqual(ops.map((o) => o.kind), ['create', 'create', 'skip', 'skip', 'skip', 'create', 'create']);
  const notes = describeOps(role, ops);
  assert.equal(notes[0], '+ LinkedIn: sous chef · Junior, Middle · Serbia');
  assert.equal(notes[1], '+ LinkedIn: sous chef · Junior · Serbia · Entry-level', 'у фильтра с уровнем — только младшие грейды роли');
  assert.match(notes[2], /уровень Entry-level — для ролей, которым подходит Intern или Junior; роли «Line cook» они не подходят/);
  assert.match(notes[3], /sous chef · Сербия · Entry-level»: такой фильтр уже есть/, 'уровень словами агента — тот же фильтр');
  assert.match(notes[4], /не знаю уровня «senior»/);
  const [general, entry, , , , helper, cook] = ops.map((o) => (o.kind === 'create' ? o.filter : null)!);
  assert.equal(general.level, null);
  assert.equal(entry.level, 'entry');
  // Адрес выдачи: уровень — параметром f_SAL; LinkedIn убрал его из адреса — уровень не принят.
  const url = searchUrl({ keywords: entry.keywords, geoId: entry.geoId!, remote: false, level: entry.level }, 'r86400', 25);
  assert.match(url, /&sortBy=DD&f_SAL=f_SA_id_227001%3A276001&start=25$/);
  assert.doesNotMatch(searchUrl({ keywords: general.keywords, geoId: general.geoId!, level: general.level }, 'r86400', 0), /f_SAL/);
  assert.equal(filtersKept(`${url}&currentJobId=1`, { level: 'entry' }), true);
  assert.equal(filtersKept('https://www.linkedin.com/jobs/search-results/?keywords=sous%20chef&geoId=1', { level: 'entry' }), false);
  assert.equal(filtersKept('https://www.linkedin.com/jobs/search-results/?keywords=sous%20chef&geoId=1', { level: null }), true);
  // Подсказка агенту: чего не хватает общему фильтру.
  assert.match(levelHint(role, general, [general])!, /роли «Sous chef» подходит младший грейд — нужен ещё такой же фильтр с level "entry"/);
  assert.equal(levelHint(role, general, [general, entry]), null, 'пара уже есть');
  assert.match(levelHint(role, helper, [helper])!, /роли «Kitchen helper» подходят только младшие грейды — замените фильтр/);
  assert.equal(levelHint(role, cook, [cook]), null, 'Middle и Senior — один общий фильтр');
  assert.equal(levelHint(role, entry, [entry]), null);
  // Правка уровня у существующего фильтра — строка снова «не проверен»; из базы уровень читается только у LinkedIn.
  const withFilters: Settings = { ...s, filters: [{ ...general, approved: true }] };
  const change = created(withFilters, [{ id: general.id, level: 'entry' }]);
  assert.equal(change[0].kind, 'change');
  assert.deepEqual(change[0].kind === 'change' && [change[0].after.level, change[0].after.approved], ['entry', false]);
  assert.deepEqual(sanitizeFilters([{ ...entry }, { ...general, id: 'h', source: 'hirify', level: 'entry' }, { ...general, id: 'old', level: undefined }]).map((f) => f.level), ['entry', null, null]);
  const text = agent.filtersContext({ ...s, filters: [general] }, { linkedin: true, hirify: true });
  assert.match(text, /нужен ещё такой же фильтр с level \\"entry\\"/);
  assert.match(agent.FILTER_RULES, /level "entry"/);
});

test('фильтр относится к нескольким ролям — грейды вместе, сброс по любой роли, тот же поиск один', () => {
  const s = settingsOf();
  const [cook, chef] = ROLE.roles;
  const ops = created(s, [
    { source: 'linkedin', roles: ['Line cook', 'Sous chef'], keywords: 'cook', place: 'Сербия' },
    { source: 'linkedin', role: 'Sous chef', keywords: 'cook', place: 'Сербия' },
    { source: 'linkedin', roles: ['Line cook', 'Барista'], keywords: 'chef', place: 'Сербия' },
    { source: 'linkedin', roles: [], keywords: 'chef', place: 'Сербия' },
    { source: 'linkedin', roles: ['Sous chef', 'cook'], keywords: 'cook', place: 'Сербия', level: 'entry' },
  ]);
  assert.deepEqual(ops.map((o) => o.kind), ['create', 'skip', 'skip', 'skip', 'create']);
  const notes = describeOps(ROLE, ops);
  assert.equal(notes[0], '+ LinkedIn: cook · Junior, Middle, Senior · Serbia', 'грейды — всех ролей вместе');
  assert.match(notes[1], /такой фильтр уже есть/, 'тот же поиск с другой ролью — тот же фильтр');
  assert.match(notes[2], /роли «Барista» нет в таблице ролей/);
  assert.match(notes[3], /нет в таблице ролей/);
  assert.equal(notes[4], '+ LinkedIn: cook · Junior · Serbia · Entry-level', 'Junior подходит одной из ролей — уровень можно');
  const both = createdFilter(ops[0]);
  assert.deepEqual(both.roleIds, [cook.id, chef.id], 'роли — в порядке таблицы, найдены по названию и «как ещё называют»');
  assert.equal(levelHint(ROLE, both, [both, createdFilter(ops[4])]), null);
  assert.match(levelHint(ROLE, both, [both])!, /ролям «Line cook», «Sous chef» подходит младший грейд/);
  // Правка любой из ролей сбрасывает фильтр; удалённая роль из него убирается, фильтр остаётся за второй.
  const checked = () => true;
  const junior = { ...ROLE, roles: ROLE.roles.map((r) => (r.id === chef.id ? { ...r, grades: { ...r.grades, junior: { ...r.grades.junior, fits: false } } } : r)) };
  const afterGrade = resetByRoleChange([{ ...both, approved: true }], ROLE, junior, checked).filters[0];
  assert.deepEqual([afterGrade.reset?.reason, afterGrade.approved, afterGrade.roleIds], ['grade', false, [cook.id, chef.id]]);
  const afterDelete = resetByRoleChange([{ ...both, approved: true }], ROLE, { ...ROLE, roles: [cook] }, checked).filters[0];
  assert.deepEqual([afterDelete.reset?.reason, afterDelete.roleIds], ['role_deleted', [cook.id]]);
  assert.equal(filterTitle({ ...ROLE, roles: [cook] }, afterDelete), 'cook · Middle, Senior · Serbia');
  // Роли существующего фильтра меняет агент — списком; состояние строки прежнее. Прежнее поле roleId читается из базы.
  const withBoth: Settings = { ...s, filters: [{ ...both, approved: true }] };
  const relate = created(withBoth, [{ id: both.id, roles: ['Line cook'] }, { id: both.id, roles: ['Line cook', 'Sous chef'] }]);
  assert.deepEqual(relate.map((o) => o.kind), ['change', 'change']);
  assert.deepEqual(relate[0].kind === 'change' && [relate[0].after.roleIds, relate[0].after.approved], [[cook.id], true]);
  assert.deepEqual(sanitizeFilters([{ ...both, roleIds: undefined, roleId: chef.id }, { ...both, id: 'x', roleIds: [cook.id, cook.id, 7] }]).map((f) => f.roleIds), [[chef.id], [cook.id]]);
  assert.match(agent.filtersContext(withBoth, { linkedin: true, hirify: true }), /"roles":\["Line cook","Sous chef"\]/);
});

test('слова не из таблицы ролей, повтор, незнакомое место, место без номера', () => {
  const first = created(settingsOf(), [{ source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия' }]);
  const s = settingsOf([createdFilter(first[0])]);
  const ops = created(s, [
    { source: 'linkedin', role: 'Барista', keywords: 'barista', place: 'Сербия' },
    { source: 'linkedin', role: 'Line cook', keywords: 'Line Cook', place: 'Serbia' },
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Атлантида' },
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Северная Корея' },
    { source: 'hirify', role: 'Line cook', keywords: 'line cook', place: '' },
  ]);
  const notes = describeOps(ROLE, ops);
  assert.match(notes[0], /роли «Барista» нет в таблице ролей — сначала добавьте её/);
  assert.match(notes[1], /такой фильтр уже есть/);
  assert.match(notes[2], /не знаю места «Атлантида»/);
  assert.match(notes[3], /^\+ LinkedIn: line cook · Middle, Senior · North Korea \(номер места LinkedIn ещё не собран/);
  assert.match(notes[4], /у поиска hirify нет условий/);
  const northKorea = createdFilter(ops[3]);
  assert.ok(northKorea.source === 'linkedin');
  assert.equal(northKorea.geoId, null);
  assert.equal(filterBlocked(northKorea, { linkedin: true, hirify: true }), 'номер места ещё не собран');
  assert.equal(filterBlocked({ ...northKorea, geoId: '1' }, { linkedin: false, hirify: true }), 'нет входа в LinkedIn');
});

test('«!» по стране — по состоянию; отметка снимается один раз, поставленная заново остаётся', () => {
  const base = created(settingsOf(), [
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия', remote: false },
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Португалия', remote: false },
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Португалия', remote: true },
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Грузия', remote: false },
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'ЕС', remote: false },
  ]).map((o) => ({ ...createdFilter(o), approved: true }));
  assert.deepEqual(base.map((f) => countryMismatch(f, LISTS)), [null, 'Португалия у вас «Только удалённо», а фильтр не удалённый', null, 'Грузия — нет в ваших странах', null]);
  let { filters, unapproved } = syncCountryFlags(base, LISTS);
  assert.deepEqual(unapproved.map((f) => f.id), [base[1].id, base[3].id]);
  assert.deepEqual(filters.map((f) => f.approved), [true, false, true, false, true]);
  // Соискатель всё равно отметил фильтр — отметка остаётся, «!» тоже.
  filters = filters.map((f) => (f.id === base[3].id ? { ...f, approved: true } : f));
  ({ filters, unapproved } = syncCountryFlags(filters, LISTS));
  assert.deepEqual(unapproved, []);
  assert.equal(filters[3].approved, true);
  assert.ok(countryMismatch(filters[3], LISTS));
  // Страну добавили в список — «!» исчез; убрали снова — отметка снимается заново.
  const withGeorgia = changeLists(LISTS, { anyFormat: { add: ['Грузия'] } }).lists;
  ({ filters } = syncCountryFlags(filters, withGeorgia));
  assert.equal(filters[3].countryFlagged, false);
  ({ unapproved } = syncCountryFlags(filters, LISTS));
  assert.deepEqual(unapproved.map((f) => f.id), [base[3].id]);
});

test('правка роли или грейда сбрасывает фильтры этой роли; чужие профессии и другая роль — нет; удалённая роль', () => {
  const made = created(settingsOf(), [
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия' },
    { source: 'linkedin', role: 'Sous chef', keywords: 'sous chef', place: 'Сербия' },
    { source: 'linkedin', role: 'Line cook', keywords: 'cook', place: 'ЕС' },
  ]).map(createdFilter);
  const filters = [{ ...made[0], approved: true }, { ...made[1], approved: true }, made[2]];
  const checked = (id: string) => id === made[2].id;
  const grade: Role = { ...ROLE, roles: ROLE.roles.map((r) => (r.name === 'Line cook' ? { ...r, grades: { ...r.grades, junior: { fits: true, condition: '' } } } : r)) };
  let out = resetByRoleChange(filters, ROLE, grade, checked);
  assert.deepEqual(out.reset.map((f) => f.id), [made[0].id, made[2].id]);
  assert.equal(out.filters[0].reset!.note, 'изменён грейд Junior у роли «Line cook»');
  assert.deepEqual(out.filters.map((f) => f.approved), [false, true, false]);
  assert.equal(filterState(out.filters[0], { checking: false, hasNumbers: true }), 'new', 'сброшенный фильтр — снова «не проверен», даже если числа ещё в памяти');
  assert.equal(filterTitle(grade, out.filters[0]), 'line cook · Junior, Middle, Senior · Serbia', 'грейды фильтра — всегда грейды роли');

  const alias: Role = { ...ROLE, roles: ROLE.roles.map((r) => (r.name === 'Sous chef' ? { ...r, aliases: ['second chef'] } : r)) };
  out = resetByRoleChange(filters, ROLE, alias, checked);
  assert.deepEqual(out.reset.map((f) => f.id), [made[1].id]);
  assert.equal(out.filters[1].reset!.note, 'изменена роль «Sous chef»');

  const foreign: Role = { ...ROLE, foreignProfessions: [...ROLE.foreignProfessions, 'baker'] };
  assert.deepEqual(resetByRoleChange(filters, ROLE, foreign, checked).reset, [], 'чужие профессии фильтры не задевают');

  const deleted: Role = { ...ROLE, roles: ROLE.roles.filter((r) => r.name !== 'Sous chef') };
  out = resetByRoleChange(filters, ROLE, deleted, checked);
  assert.deepEqual([out.filters[1].roleIds, out.filters[1].reset!.reason, out.filters[1].approved], [[], 'role_deleted', false]);

  // Непроверенный и неотмеченный фильтр сбрасывать нечем.
  assert.deepEqual(resetByRoleChange([made[2]], ROLE, grade, () => false).reset, []);
  // Роль переименована с тем же номером — фильтр остаётся при ней.
  const renamed: Role = { ...ROLE, roles: withRoleIds([{ ...ROLE.roles[0], name: 'Cook' }, ROLE.roles[1]], ROLE.roles) };
  assert.equal(renamed.roles[0].id, ROLE.roles[0].id);
  assert.equal(resetByRoleChange(filters, ROLE, renamed, checked).filters[0].roleIds[0], ROLE.roles[0].id);
});

function agentSetup(replies: unknown[]) {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { role: ROLE, conditions: { ...DEFAULT_CONDITIONS, ...LISTS, languages: ['en'] } });
  const dir = mkdtempSync(join(tmpdir(), 'jf-filters-'));
  const prompts: string[] = [];
  const deps: agent.AgentDeps = {
    db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null,
    wake: () => undefined,
    run: async (options) => {
      prompts.push(options.systemPrompt!);
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  return { db, deps, prompts };
}
const action = (op: string, type: string, params: unknown, proposal: number | null = null) => ({ op, type, proposal, summary: type, params_json: JSON.stringify(params) });

test('фильтры создаёт и меняет агент после «да»; правка роли агентом сбрасывает её фильтры; всё отменяется', async () => {
  const { db, deps, prompts } = agentSetup([
    { reply: 'Предлагаю.', actions: [action('propose', 'filters_set', { filters: [
      { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия', remote: false },
      { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Грузия', remote: false },
    ] })] },
    { reply: 'Меняю.', actions: [action('propose', 'filters_set', { filters: [{ id: 'f1', keywords: 'cook' }, { id: 'f2', delete: true }] })] },
    { reply: 'Отмечаю.', actions: [action('do', 'filter_approve', { ids: ['f1'], approved: true })] },
    { reply: 'Добавляю грейд.', actions: [action('propose', 'role_set', { roles: [{ id: ROLE.roles[0].id, name: 'Line cook', aliases: ['cook'], grades: { intern: false, junior: true, middle: true, senior: true, lead: false } }, { ...ROLE.roles[1] }] })] },
  ]);
  let conv = await agent.sendMessage(deps, null, 'какие фильтры LinkedIn нужны?');
  assert.match(prompts[0], /<filters>\nфильтров нет\n<\/filters>/);
  assert.match(prompts[0], /никогда не проси у него ссылку или адрес поиска/);
  assert.match(prompts[0], /LinkedIn — регионы одним фильтром: ЕС, EMEA/);
  assert.match(conv.conversation.messages.at(-1)!.proposals[0].detail, /Фильтры · \+ LinkedIn: line cook · Middle, Senior · Serbia \| \+ LinkedIn: line cook · Middle, Senior · Georgia/);
  assert.deepEqual(repo.getSettings(db).filters, [], 'предложение ничего не создаёт');
  conv = await agent.sendMessage(deps, null, 'да');
  let filters = repo.getSettings(db).filters;
  assert.deepEqual(filters.map((f) => [f.id, f.roleIds[0], f.approved, f.enabled, f.countryFlagged]), [['f1', ROLE.roles[0].id, false, false, false], ['f2', ROLE.roles[0].id, false, false, true]], 'Грузии нет в списках — у фильтра сразу «!»');

  await agent.sendMessage(deps, null, 'первый — просто cook, второй убери');
  assert.match(prompts[1], /"id":"f2".*"notes":\["! Грузия — нет в ваших странах"/);
  conv = await agent.sendMessage(deps, null, 'да');
  const changed = conv.conversation.messages.at(-1)!.applied[0].editId!;
  filters = repo.getSettings(db).filters;
  assert.deepEqual(filters.map((f) => [f.id, f.keywords]), [['f1', 'cook']], 'изменённый фильтр — та же строка; удалённого нет');

  // Отметить можно только проверенный фильтр: чисел нет — отказ; есть — отметка ставится сразу, без «да».
  conv = await agent.sendMessage(deps, null, 'первый подходит');
  assert.match(conv.conversation.messages.at(-1)!.errors[0], /ещё не проверены/);
  repo.updateSettings(db, { filters: filters.map((f) => ({ ...f, approved: true })) });

  await agent.sendMessage(deps, null, 'рассмотрю и junior');
  await agent.sendMessage(deps, null, 'да');
  const f1 = repo.getSettings(db).filters[0];
  assert.deepEqual([f1.approved, f1.reset?.note], [false, 'изменён грейд Junior у роли «Line cook»']);
  assert.equal(repo.getSettings(db).role.roles[0].id, ROLE.roles[0].id, 'номер роли при правке сохраняется');

  await agent.undoEdit(deps, changed);
  assert.deepEqual(repo.getSettings(db).filters.map((f) => [f.id, f.keywords]), [['f1', 'line cook'], ['f2', 'line cook']], 'отмена правки возвращает прежние фильтры');
});

test('прежние поиски LinkedIn и выбор поисков hirify переводятся в фильтры только у профиля с вакансиями', () => {
  const legacy = {
    linkedinSearches: [{ id: 'serbia', label: 'Сербия', keywords: 'cook', geoId: '101855366', remote: true, enabled: true }, { id: 'x', label: 'Кипр', keywords: 'chef', geoId: '106774002', enabled: false }],
    hirifyFeedIds: [7],
  };
  const fresh = openDb(':memory:');
  migrate(fresh);
  repo.setSetting(fresh, 'settings', legacy);
  assert.deepEqual(repo.getSettings(fresh).filters, [], 'вакансий нет — прежние поиски в настройку не попадают');
  assert.equal(repo.getSettings(fresh).hirifyLegacyFeeds, null);

  const old = openDb(':memory:');
  migrate(old);
  repo.setSetting(old, 'settings', legacy);
  ingest(old, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Cook', company: 'Acme', description: 'Текст вакансии про кухню.', publishedAt: null });
  const s = repo.getSettings(old);
  assert.deepEqual(
    s.filters.map((f) => [f.source, f.keywords, f.place, f.remote, f.geoId, f.enabled, f.approved, f.roleIds.length]),
    [['linkedin', 'cook', { kind: 'other', label: 'Сербия' }, true, '101855366', true, true, 0], ['linkedin', 'chef', { kind: 'other', label: 'Кипр' }, false, '106774002', false, false, 0]],
  );
  assert.deepEqual(s.hirifyLegacyFeeds, [7], 'выбор поисков hirify переводится при первой сверке с аккаунтом');
  assert.equal(countryMismatch(s.filters[0], LISTS), null, 'место из прежних настроек — без «!» по стране');
  repo.updateSettings(old, { timeZone: 'Europe/Belgrade' });
  const stored = repo.getSetting(old, 'settings');
  assert.ok(isRecord(stored));
  assert.ok(!('linkedinSearches' in stored) && !('hirifyFeedIds' in stored), 'после записи прежних полей в базе нет');
  assert.equal(repo.getSettings(old).filters.length, 2);
});

test('поиск hirify не создался — строки нет, остальное создано', async () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { role: ROLE });
  const ops = planFilters(repo.getSettings(db), [
    { source: 'linkedin', role: 'Line cook', keywords: 'line cook', place: 'Сербия' },
    { source: 'hirify', role: 'Line cook', keywords: 'повар', place: '', remote: true, criteria: { remote: true } },
  ], false);
  const { done, failed } = await sendOps(db, ops, async () => null);
  const { after } = saveOps(db, done);
  assert.deepEqual(after.map((f) => f.source), ['linkedin']);
  assert.match(failed[0], /повар · Middle, Senior · Worldwide · удалённо — не создан: ключ hirify не задан/);
});

test('«Отмена»: номер удалённого фильтра достался фильтру другого источника — отмена его не трогает', () => {
  const base = { id: 'f2', roleIds: [], keywords: 'line cook', place: { kind: 'anywhere' }, remote: false, approved: true, enabled: true, reset: null, countryFlagged: false } as const;
  const wasLinkedin = sanitizeFilters([{ ...base, source: 'linkedin', level: 'entry', geoId: '1' }]);
  const leftLinkedin = sanitizeFilters([{ ...base, source: 'linkedin', level: null, geoId: '1' }]);
  const nowHirify = sanitizeFilters([{ ...base, source: 'hirify', feed: { id: 7, name: 'Кухня', criteria: { city: 'Осло' } } }]);
  assert.deepEqual(withoutEdit(nowHirify, { before: wasLinkedin, after: leftLinkedin }), nowHirify);
  assert.deepEqual(withoutEdit(leftLinkedin, { before: wasLinkedin, after: leftLinkedin }), wasLinkedin);
});

test('фильтр из базы — поля только своего источника', () => {
  const base = { id: 'f1', roleIds: ['r1'], keywords: 'line cook', place: { kind: 'anywhere' }, remote: true, level: 'entry', geoId: '92000000', feed: { id: 7, name: 'Кухня', criteria: { city: 'Осло' } } };
  const [linkedin, hirify] = [sanitizeFilters([{ ...base, source: 'linkedin' }])[0], sanitizeFilters([{ ...base, source: 'hirify' }])[0]];
  assert.deepEqual([linkedin.level, linkedin.geoId, linkedin.feed], ['entry', '92000000', null]);
  assert.deepEqual([hirify.level, hirify.geoId, hirify.feed], [null, null, base.feed]);
});

test('поиск hirify не изменился или не удалился — фильтр остаётся прежним', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const own = { source: 'hirify', roleIds: ['r1'], keywords: 'повар', place: { kind: 'anywhere' }, approved: true, enabled: true };
  repo.updateSettings(db, { role: ROLE, filters: sanitizeFilters([{ ...own, id: 'f1', remote: true, feed: { id: 7, name: 'Кухня', criteria: {} } }, { ...own, id: 'f2', remote: false, feed: { id: 8, name: 'Бар', criteria: {} } }]) });
  const [first, second] = repo.getSettings(db).filters;
  const { done, failed } = await sendOps(db, [{ kind: 'change', before: first, after: { ...first, keywords: 'пекарь' } }, { kind: 'delete', filter: second }], async () => null);
  assert.deepEqual(saveOps(db, done).after, [first, second]);
  assert.deepEqual(failed.map((note) => /не изменён|не удалён/.exec(note)?.[0]), ['не изменён', 'не удалён']);
});
