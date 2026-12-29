import { countryCode, countryName, countryNameEn } from './countries.ts';
import { LIST_LABEL, findRegion, listOf, regionName } from './country-lists.ts';
import type { CountryLists } from './country-lists.ts';
import { GRADES, GRADE_LABEL } from './role.ts';
import type { Grade, Role, RoleRow } from './role.ts';
import { numberOrNull, oneOf, record, records, strings, text } from './read.ts';

export type FilterSource = 'linkedin' | 'hirify';
export const FILTER_SOURCES: FilterSource[] = ['linkedin', 'hirify'];
export const SOURCE_LABEL: Record<FilterSource, string> = { linkedin: 'LinkedIn', hirify: 'hirify' };

export type FilterPlace = { kind: 'country'; code: string } | { kind: 'region'; key: string } | { kind: 'anywhere' } | { kind: 'other'; label: string };

export type FilterLevel = 'entry';
export const LEVEL_LABEL: Record<FilterLevel, string> = { entry: 'Entry-level' };
// Отдельного уровня стажировки у LinkedIn нет — она внутри Entry-level.
export const LEVEL_GRADES: Record<FilterLevel, Grade[]> = { entry: ['intern', 'junior'] };

export function parseLevel(value: unknown): FilterLevel | null | undefined {
  if (value === null || value === undefined || value === false) return null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (!text || text === 'none' || text === 'нет') return null;
  return /^entry([- ]?level)?$/.test(text) ? 'entry' : undefined;
}

const RESET_REASONS = ['role', 'grade', 'role_deleted', 'hirify_missing'] as const;
export type FilterResetReason = (typeof RESET_REASONS)[number];

export interface FilterBase {
  id: string;
  roleIds: string[];
  keywords: string;
  place: FilterPlace;
  remote: boolean;
  approved: boolean;
  enabled: boolean;
  reset: { reason: FilterResetReason; note: string } | null;
  countryFlagged: boolean;
}

export interface FilterFeed {
  id: number | null;
  name: string;
  criteria: Record<string, unknown>;
}

export type FilterSetup =
  | { source: 'linkedin'; level: FilterLevel | null; geoId: string | null; feed: null }
  | { source: 'hirify'; level: null; geoId: null; feed: FilterFeed };

export type Filter = FilterBase & FilterSetup;
export type LinkedinFilter = Extract<Filter, { source: 'linkedin' }>;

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

export function parsePlace(name: unknown): FilterPlace | null {
  if (typeof name !== 'string' && name !== undefined && name !== null) return null;
  const text = name?.trim() ?? '';
  if (!text || /^(worldwide|anywhere|global|весь мир|без привязки( к стране)?|откуда угодно)$/i.test(text)) return { kind: 'anywhere' };
  const region = findRegion(text);
  if (region) return { kind: 'region', key: region.key };
  const code = countryCode(text);
  return code ? { kind: 'country', code } : null;
}

export const rolesOf = (role: Role, filter: Pick<Filter, 'roleIds'>): RoleRow[] => role.roles.filter((r) => filter.roleIds.includes(r.id));

export const filterGrades = (role: Role, filter: Pick<Filter, 'roleIds' | 'level'>): string[] => {
  const rows = rolesOf(role, filter);
  const of = filter.level ? LEVEL_GRADES[filter.level] : GRADES;
  return of.filter((g) => rows.some((row) => row.grades[g].fits)).map((g) => GRADE_LABEL[g].replace(' и выше', ''));
};

const fitsAny = (rows: RoleRow[], grades: Grade[]) => rows.some((row) => grades.some((g) => row.grades[g].fits));
const namesOf = (rows: RoleRow[]) => (rows.length === 1 ? `роли «${rows[0].name}»` : `ролям ${rows.map((r) => `«${r.name}»`).join(', ')}`);

export function levelProblem(rows: RoleRow[], level: FilterLevel | null): string | null {
  if (!level || !rows.length) return null;
  return fitsAny(rows, LEVEL_GRADES[level]) ? null : `уровень ${LEVEL_LABEL[level]} — для ролей, которым подходит Intern или Junior; ${namesOf(rows)} они не подходят`;
}

export function levelHint(role: Role, filter: Filter, all: Filter[]): string | null {
  if (filter.source !== 'linkedin' || filter.level) return null;
  const rows = rolesOf(role, filter);
  if (!fitsAny(rows, LEVEL_GRADES.entry)) return null;
  const older = fitsAny(rows, GRADES.filter((g) => !LEVEL_GRADES.entry.includes(g)));
  if (!older) return `${namesOf(rows)} подходят только младшие грейды — замените фильтр на такой же с level "entry"`;
  return all.some((f) => f.level === 'entry' && sameFilter(f, { ...filter, level: 'entry' })) ? null : `${namesOf(rows)} подходит младший грейд — нужен ещё такой же фильтр с level "entry"`;
}

export function filterTitle(role: Role, filter: Filter): string {
  const grades = filterGrades(role, filter);
  return [filter.keywords, grades.join(', '), placeLabel(filter.place, filter.source === 'linkedin' ? 'en' : 'ru'), filter.remote ? 'удалённо' : '', filter.level ? LEVEL_LABEL[filter.level] : '']
    .filter(Boolean)
    .join(' · ');
}

const placeKey = (p: FilterPlace) => (p.kind === 'country' ? `c:${p.code}` : p.kind === 'region' ? `r:${p.key}` : p.kind === 'anywhere' ? 'any' : `o:${p.label.toLowerCase()}`);

type FilterKey = Pick<Filter, 'source' | 'keywords' | 'place' | 'remote' | 'level'>;

export const sameFilter = (a: FilterKey, b: FilterKey): boolean =>
  a.source === b.source && a.keywords.trim().toLowerCase() === b.keywords.trim().toLowerCase() && placeKey(a.place) === placeKey(b.place) && a.remote === b.remote && a.level === b.level;

export function nextFilterId(filters: Filter[]): string {
  const used = new Set(filters.map((f) => f.id));
  let n = filters.length + 1;
  while (used.has(`f${n}`)) n++;
  return `f${n}`;
}

export function countryMismatch(filter: Filter, lists: CountryLists): string | null {
  if (filter.place.kind !== 'country') return null;
  const where = listOf(lists, filter.place.code);
  const name = countryName(filter.place.code);
  if (!where) return `${name} — нет в ваших странах`;
  if (where === 'remoteOnly' && !filter.remote) return `${name} у вас «${LIST_LABEL.remoteOnly}», а фильтр не удалённый`;
  return null;
}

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

export function roleChange(before: Role, after: Role, roleId: string): { reason: FilterResetReason; note: string } | null {
  const was = before.roles.find((r) => r.id === roleId);
  if (!was) return null;
  const now = after.roles.find((r) => r.id === roleId);
  if (!now) return { reason: 'role_deleted', note: `роль удалена: ${was.name}` };
  if (rowKey(was) !== rowKey(now)) return { reason: 'role', note: `изменена роль «${now.name}»` };
  const grade = GRADES.find((g) => was.grades[g].fits !== now.grades[g].fits || was.grades[g].condition !== now.grades[g].condition);
  return grade ? { reason: 'grade', note: `изменён грейд ${GRADE_LABEL[grade]} у роли «${now.name}»` } : null;
}

export function resetByRoleChange(filters: Filter[], before: Role, after: Role, hasNumbers: (id: string) => boolean): { filters: Filter[]; reset: Filter[] } {
  const reset: Filter[] = [];
  const next = filters.map((f) => {
    const changes = before.roles.filter((r) => f.roleIds.includes(r.id)).map((r) => roleChange(before, after, r.id)).filter((c) => c !== null);
    if (!changes.length) return f;
    const roleIds = f.roleIds.filter((id) => after.roles.some((r) => r.id === id));
    const deleted = roleIds.length < f.roleIds.length;
    const change = changes.find((c) => c.reason !== 'role_deleted') ?? changes[0];
    if (!deleted && !f.approved && !hasNumbers(f.id) && !f.reset) return f;
    const changed = { ...f, roleIds, approved: false, reset: change };
    reset.push(changed);
    return changed;
  });
  return { filters: next, reset };
}

export type FilterState = 'new' | 'checking' | 'checked' | 'approved';

export function filterState(filter: Filter, opts: { checking: boolean; hasNumbers: boolean }): FilterState {
  if (opts.checking) return 'checking';
  if (filter.approved) return 'approved';
  return opts.hasNumbers && !filter.reset ? 'checked' : 'new';
}

export const NO_WORLDWIDE = 'по всему миру LinkedIn не ищет';

export const placeBlocked = ({ geoId, place }: Pick<LinkedinFilter, 'geoId' | 'place'>): string | null =>
  place.kind === 'anywhere' || geoId === '92000000' ? `${NO_WORLDWIDE} — попросите агента заменить место на регион или страну` : geoId ? null : 'номер места ещё не собран';

export function filterBlocked(filter: Filter, connected: Record<FilterSource, boolean>): string | null {
  if (filter.source === 'linkedin') {
    const noPlace = placeBlocked(filter);
    if (noPlace) return noPlace;
    return connected.linkedin ? null : 'нет входа в LinkedIn';
  }
  if (filter.reset?.reason === 'hirify_missing') return 'поиска нет в этом аккаунте hirify';
  return connected.hirify ? null : 'нет рабочего ключа hirify';
}

export const noRoleNote = (filter: Filter): string | null => (filter.roleIds.length === 0 && !filter.reset ? 'не по вашим ролям' : null);

function readStoredPlace(value: unknown): FilterPlace {
  const { kind, code, key, label } = record(value);
  if (kind === 'country' && typeof code === 'string') return { kind, code };
  if (kind === 'region' && typeof key === 'string') return { kind, key };
  if (kind === 'other' && typeof label === 'string') return { kind, label };
  return kind === 'anywhere' ? { kind } : { kind: 'other', label: 'место не распознано' };
}

function readReset(value: unknown): Filter['reset'] {
  const { reason: stored, note } = record(value);
  const reason = oneOf(RESET_REASONS, stored);
  return reason && typeof note === 'string' ? { reason, note } : null;
}

function readSetup(source: FilterSource, { level, geoId, feed }: Record<string, unknown>): FilterSetup {
  if (source === 'linkedin') return { source, level: level === 'entry' ? 'entry' : null, geoId: typeof geoId === 'string' && /^\d+$/.test(geoId) ? geoId : null, feed: null };
  const { id, name, criteria } = record(feed);
  return { source, level: null, geoId: null, feed: { id: numberOrNull(id), name: text(name), criteria: record(criteria) } };
}

export function sanitizeFilters(body: unknown): Filter[] {
  const out: Filter[] = [];
  for (const f of records(body)) {
    const { id, keywords } = f;
    const source = oneOf(FILTER_SOURCES, f.source);
    if (typeof id !== 'string' || !source || typeof keywords !== 'string' || out.some((x) => x.id === id)) continue;
    out.push({
      id,
      ...readSetup(source, f),
      roleIds: Array.isArray(f.roleIds) ? [...new Set(strings(f.roleIds))] : strings([f.roleId]),
      keywords,
      place: readStoredPlace(f.place),
      remote: f.remote === true,
      approved: f.approved === true,
      enabled: f.enabled === true,
      reset: readReset(f.reset),
      countryFlagged: f.countryFlagged === true,
    });
  }
  return out;
}
