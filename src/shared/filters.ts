import { countryCode, countryName, countryNameEn } from './countries.ts';
import { LIST_LABEL, findRegion, listOf, regionName } from './country-lists.ts';
import type { CountryLists } from './country-lists.ts';
import { GRADES, GRADE_LABEL } from './role.ts';
import type { Grade, Role, RoleRow } from './role.ts';

// Фильтр — один поиск источника (05 DS-09; 22, шаг 6; 25 FL-05, FL-08, раздел 3.3). Одна модель для LinkedIn и hirify:
// фильтр LinkedIn приложение строит само из роли, грейдов и стран соискателя и передаёт парсеру; фильтр hirify — пара
// сохранённому поиску в аккаунте hirify. Чистые функции — общие для сервера, агента и экрана.

export type FilterSource = 'linkedin' | 'hirify';
export const FILTER_SOURCES: FilterSource[] = ['linkedin', 'hirify'];
export const SOURCE_LABEL: Record<FilterSource, string> = { linkedin: 'LinkedIn', hirify: 'hirify' };

/**
 * Место фильтра. `other` — место, которого нет в перечне стран и справочнике регионов: у поисков, переведённых из прежних
 * настроек, и у поисков, уже лежавших в аккаунте hirify. По нему «!» по стране не ставится (22).
 */
export type FilterPlace = { kind: 'country'; code: string } | { kind: 'region'; key: string } | { kind: 'anywhere' } | { kind: 'other'; label: string };

/**
 * Уровень LinkedIn у фильтра (05 DS-09, B-25): «Entry-level» — для ролей, которым подходит Intern или Junior; у остальных
 * фильтров уровня нет. Отдельного уровня стажировки у LinkedIn нет — она внутри Entry-level.
 */
export type FilterLevel = 'entry';
export const LEVEL_LABEL: Record<FilterLevel, string> = { entry: 'Entry-level' };
/** Грейды, которые закрывает уровень. */
export const LEVEL_GRADES: Record<FilterLevel, Grade[]> = { entry: ['intern', 'junior'] };

/** Уровень из слов агента: «entry», «Entry-level»; пусто или null — без уровня; непонятное — undefined. */
export function parseLevel(value: unknown): FilterLevel | null | undefined {
  if (value === null || value === undefined || value === false) return null;
  const text = String(value).trim().toLowerCase();
  if (!text || text === 'none' || text === 'нет') return null;
  return /^entry([- ]?level)?$/.test(text) ? 'entry' : undefined;
}

/** Почему у строки «!» и нет чисел (25 FL-05). */
export type FilterResetReason = 'role' | 'grade' | 'role_deleted' | 'hirify_missing';

export interface Filter {
  id: string;
  source: FilterSource;
  /**
   * Роли таблицы, к которым фильтр относится: один поиск может закрывать несколько ролей (05 DS-09). Пусто — роли удалены
   * или поиск не удалось отнести ни к одной.
   */
  roleIds: string[];
  keywords: string;
  place: FilterPlace;
  /** Только удалённо; иначе — любой формат. */
  remote: boolean;
  /** LinkedIn: уровень в запросе; null — общий фильтр. У hirify всегда null. */
  level: FilterLevel | null;
  /** «✓ Подходит». */
  approved: boolean;
  /** По фильтру идёт обычный сбор. До конца настройки — нет; «Закончить настройку» включает отмеченные. */
  enabled: boolean;
  reset: { reason: FilterResetReason; note: string } | null;
  /** Отметка из-за расхождения со списками стран уже снята — чтобы снять её один раз (FL-05). */
  countryFlagged: boolean;
  /** LinkedIn: номер места; null — ещё не собран, фильтр не проверяется и не собирает. */
  geoId: string | null;
  /** hirify: сохранённый поиск аккаунта — название, номер и условия. */
  feed: { id: number | null; name: string; criteria: Record<string, unknown> } | null;
}

export const placeLabel = (place: FilterPlace, lang: 'ru' | 'en' = 'ru'): string =>
  place.kind === 'country'
    ? (lang === 'en' ? countryNameEn : countryName)(place.code)
    : place.kind === 'region'
      ? lang === 'en'
        ? (findRegion(place.key)?.names.find((n) => /^[A-Za-z]/.test(n) && n.length > 4) ?? regionName(place.key))
        : regionName(place.key)
      : place.kind === 'anywhere'
        ? 'Worldwide'
        : place.label;

/** Место из слов агента: страна, регион, пусто или «worldwide» — без привязки к стране; иначе — null. */
export function parsePlace(name: unknown): FilterPlace | null {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text || /^(worldwide|anywhere|global|весь мир|без привязки( к стране)?|откуда угодно)$/i.test(text)) return { kind: 'anywhere' };
  const region = findRegion(text);
  if (region) return { kind: 'region', key: region.key };
  const code = countryCode(text);
  return code ? { kind: 'country', code } : null;
}

/** Роли фильтра — в порядке таблицы ролей. */
export const rolesOf = (role: Role, filter: Pick<Filter, 'roleIds'>): RoleRow[] => role.roles.filter((r) => filter.roleIds.includes(r.id));

/**
 * Грейды фильтра — подходящие грейды его ролей, всех вместе; у фильтра с уровнем — только те, что уровень закрывает
 * (FL-05, DS-09).
 */
export const filterGrades = (role: Role, filter: Pick<Filter, 'roleIds' | 'level'>): string[] => {
  const rows = rolesOf(role, filter);
  const of = filter.level ? LEVEL_GRADES[filter.level] : GRADES;
  return of.filter((g) => rows.some((row) => row.grades[g].fits)).map((g) => GRADE_LABEL[g].replace(' и выше', ''));
};

const fitsAny = (rows: RoleRow[], grades: Grade[]) => rows.some((row) => grades.some((g) => row.grades[g].fits));
const namesOf = (rows: RoleRow[]) => (rows.length === 1 ? `роли «${rows[0].name}»` : `ролям ${rows.map((r) => `«${r.name}»`).join(', ')}`);

/** Почему фильтру этих ролей нельзя поставить уровень; можно — null (DS-09): грейд уровня должен подходить хотя бы одной. */
export function levelProblem(rows: RoleRow[], level: FilterLevel | null): string | null {
  if (!level || !rows.length) return null;
  return fitsAny(rows, LEVEL_GRADES[level]) ? null : `уровень ${LEVEL_LABEL[level]} — для ролей, которым подходит Intern или Junior; ${namesOf(rows)} они не подходят`;
}

/**
 * Подсказка агенту по общему фильтру LinkedIn (DS-09): роли подходит Intern или Junior, а такого же фильтра с уровнем
 * Entry-level нет; или роли подходят только они — тогда общий фильтр лишний. Всё в порядке — null.
 */
export function levelHint(role: Role, filter: Filter, all: Filter[]): string | null {
  if (filter.source !== 'linkedin' || filter.level) return null;
  const rows = rolesOf(role, filter);
  if (!fitsAny(rows, LEVEL_GRADES.entry)) return null;
  const older = fitsAny(rows, GRADES.filter((g) => !LEVEL_GRADES.entry.includes(g)));
  if (!older) return `${namesOf(rows)} подходят только младшие грейды — замените фильтр на такой же с level "entry"`;
  return all.some((f) => f.level === 'entry' && sameFilter(f, { ...filter, level: 'entry' })) ? null : `${namesOf(rows)} подходит младший грейд — нужен ещё такой же фильтр с level "entry"`;
}

/** Название строки: слова · грейды · место · формат · уровень LinkedIn (FL-08, DS-09). */
export function filterTitle(role: Role, filter: Filter): string {
  const grades = filterGrades(role, filter);
  return [filter.keywords, grades.join(', '), placeLabel(filter.place, filter.source === 'linkedin' ? 'en' : 'ru'), filter.remote ? 'удалённо' : '', filter.level ? LEVEL_LABEL[filter.level] : '']
    .filter(Boolean)
    .join(' · ');
}

const placeKey = (p: FilterPlace) => (p.kind === 'country' ? `c:${p.code}` : p.kind === 'region' ? `r:${p.key}` : p.kind === 'anywhere' ? 'any' : `o:${p.label.toLowerCase()}`);

type FilterKey = Pick<Filter, 'source' | 'keywords' | 'place' | 'remote' | 'level'>;

/** Тот же фильтр — источник, слова, место, формат, уровень — второй раз не создаётся, к каким бы ролям ни относился (05 DS-09). */
export const sameFilter = (a: FilterKey, b: FilterKey): boolean =>
  a.source === b.source && a.keywords.trim().toLowerCase() === b.keywords.trim().toLowerCase() && placeKey(a.place) === placeKey(b.place) && a.remote === b.remote && a.level === b.level;

export function nextFilterId(filters: Filter[]): string {
  const used = new Set(filters.map((f) => f.id));
  let n = filters.length + 1;
  while (used.has(`f${n}`)) n++;
  return `f${n}`;
}

/**
 * «!» по стране — по состоянию, а не по правке (FL-05): место фильтра — одна страна, которой нет ни в одном списке или
 * которая в «Только удалённо», а фильтр не только удалённый. Регион, «без привязки» и непонятное место — без «!».
 */
export function countryMismatch(filter: Filter, lists: CountryLists): string | null {
  if (filter.place.kind !== 'country') return null;
  const where = listOf(lists, filter.place.code);
  const name = countryName(filter.place.code);
  if (!where) return `${name} — нет в ваших странах`;
  if (where === 'remoteOnly' && !filter.remote) return `${name} у вас «${LIST_LABEL.remoteOnly}», а фильтр не удалённый`;
  return null;
}

/**
 * Свести фильтры со списками стран. Отметка «Подходит» снимается один раз — в момент, когда расхождение появилось;
 * поставленная после этого снова, она остаётся. Возвращает фильтры и те, с которых отметка снята сейчас.
 */
export function syncCountryFlags(filters: Filter[], lists: CountryLists): { filters: Filter[]; unapproved: Filter[] } {
  const unapproved: Filter[] = [];
  const next = filters.map((f) => {
    const mismatch = countryMismatch(f, lists) !== null;
    if (!mismatch) return f.countryFlagged ? { ...f, countryFlagged: false } : f;
    if (f.countryFlagged) return f;
    if (f.approved) unapproved.push(f);
    return { ...f, countryFlagged: true, approved: false };
  });
  return { filters: next, unapproved };
}

const rowKey = (r: RoleRow) => JSON.stringify([r.name.trim().toLowerCase(), [...r.aliases].map((a) => a.toLowerCase()).sort()]);

/** Чем правка таблицы ролей задела роль: название или «как ещё называют», грейд, удаление (FL-05). Не задела — null. */
export function roleChange(before: Role, after: Role, roleId: string): { reason: FilterResetReason; note: string } | null {
  const was = before.roles.find((r) => r.id === roleId);
  if (!was) return null;
  const now = after.roles.find((r) => r.id === roleId);
  if (!now) return { reason: 'role_deleted', note: `роль удалена: ${was.name}` };
  if (rowKey(was) !== rowKey(now)) return { reason: 'role', note: `изменена роль «${now.name}»` };
  const grade = GRADES.find((g) => was.grades[g].fits !== now.grades[g].fits || was.grades[g].condition !== now.grades[g].condition);
  return grade ? { reason: 'grade', note: `изменён грейд ${GRADE_LABEL[grade]} у роли «${now.name}»` } : null;
}

/**
 * Правка роли или грейда сбрасывает фильтры, к которым роль относится: «!» с причиной, без отметки «Подходит» (FL-05).
 * У фильтра на несколько ролей причина — первая задетая роль в порядке таблицы. Чужие профессии фильтры не задевают.
 * `hasNumbers` — есть ли у фильтра результат проверки: непроверенный и неотмеченный сбрасывать нечем. Удалённая роль из
 * фильтра убирается; не осталось ни одной — фильтр без роли. Возвращает фильтры и номера сброшенных.
 */
export function resetByRoleChange(filters: Filter[], before: Role, after: Role, hasNumbers: (id: string) => boolean): { filters: Filter[]; reset: Filter[] } {
  const reset: Filter[] = [];
  const next = filters.map((f) => {
    const changes = before.roles.filter((r) => f.roleIds.includes(r.id)).map((r) => roleChange(before, after, r.id)).filter((c) => c !== null);
    if (!changes.length) return f;
    const roleIds = f.roleIds.filter((id) => after.roles.some((r) => r.id === id));
    const deleted = roleIds.length < f.roleIds.length;
    // Причина: остались роли — первая их правка, иначе удаление.
    const change = changes.find((c) => c.reason !== 'role_deleted') ?? changes[0];
    if (!deleted && !f.approved && !hasNumbers(f.id) && !f.reset) return f;
    const changed = { ...f, roleIds, approved: false, reset: change };
    reset.push(changed);
    return changed;
  });
  return { filters: next, reset };
}

/** Что показано в строке (FL-05). */
export type FilterState = 'new' | 'checking' | 'checked' | 'approved';

export function filterState(filter: Filter, opts: { checking: boolean; hasNumbers: boolean }): FilterState {
  if (opts.checking) return 'checking';
  if (filter.approved) return 'approved';
  return opts.hasNumbers && !filter.reset ? 'checked' : 'new';
}

/** Почему фильтр нельзя проверить и собрать сейчас; можно — null (FL-05, ER-LI-03, ER-HIR-03). */
export function filterBlocked(filter: Filter, connected: Record<FilterSource, boolean>): string | null {
  if (filter.source === 'linkedin') {
    if (!filter.geoId) return 'номер места ещё не собран';
    return connected.linkedin ? null : 'нет входа в LinkedIn';
  }
  if (filter.reset?.reason === 'hirify_missing') return 'поиска нет в этом аккаунте hirify';
  return connected.hirify ? null : 'не задан ключ hirify';
}

/** Пометка строки, не связанная с правкой: поиск не отнесён ни к одной роли (UC-15 AF-1). */
export const noRoleNote = (filter: Filter): string | null => (filter.roleIds.length === 0 && !filter.reset ? 'не по вашим ролям' : null);

/** Фильтры из базы: неверные записи отбрасываются. */
export function sanitizeFilters(body: unknown): Filter[] {
  if (!Array.isArray(body)) return [];
  const out: Filter[] = [];
  for (const raw of body as Partial<Filter>[]) {
    const legacy = (raw ?? {}) as { roleId?: unknown };
    if (!raw || typeof raw.id !== 'string' || (raw.source !== 'linkedin' && raw.source !== 'hirify') || typeof raw.keywords !== 'string') continue;
    const p = raw.place as FilterPlace | undefined;
    const place: FilterPlace =
      p?.kind === 'country' && typeof p.code === 'string'
        ? { kind: 'country', code: p.code }
        : p?.kind === 'region' && typeof p.key === 'string'
          ? { kind: 'region', key: p.key }
          : p?.kind === 'other' && typeof p.label === 'string'
            ? { kind: 'other', label: p.label }
            : { kind: 'anywhere' };
    if (out.some((f) => f.id === raw.id)) continue;
    out.push({
      id: raw.id,
      source: raw.source,
      // До 2026-12-08 фильтр относился к одной роли — поле roleId.
      roleIds: Array.isArray(raw.roleIds) ? [...new Set(raw.roleIds.filter((id): id is string => typeof id === 'string'))] : typeof legacy.roleId === 'string' ? [legacy.roleId] : [],
      keywords: raw.keywords,
      place,
      remote: raw.remote === true,
      level: raw.source === 'linkedin' && raw.level === 'entry' ? 'entry' : null,
      approved: raw.approved === true,
      enabled: raw.enabled === true,
      reset: raw.reset && typeof raw.reset.note === 'string' ? { reason: raw.reset.reason, note: raw.reset.note } : null,
      countryFlagged: raw.countryFlagged === true,
      geoId: typeof raw.geoId === 'string' && /^\d+$/.test(raw.geoId) ? raw.geoId : null,
      feed: raw.feed && typeof raw.feed.name === 'string' ? { id: Number.isFinite(raw.feed.id) ? (raw.feed.id as number) : null, name: raw.feed.name, criteria: (raw.feed.criteria ?? {}) as Record<string, unknown> } : null,
    });
  }
  return out;
}
