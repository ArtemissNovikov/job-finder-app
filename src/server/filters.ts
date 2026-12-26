import type { Db } from './db.ts';
import * as repo from './repo.ts';
import { hasSecret } from './secrets.ts';
import { HIRIFY_SECRET, HirifyError, listFeedsFull, removeFeed, saveFeed } from './sources/hirify.ts';
import { log } from './log.ts';
import { LEVEL_LABEL, filterTitle, levelProblem, nextFilterId, parseLevel, parsePlace, placeLabel, resetByRoleChange, rolesOf, sameFilter, syncCountryFlags } from '../shared/filters.ts';
import type { Filter, FilterPlace, FilterSource } from '../shared/filters.ts';
import { linkedinGeoId } from '../shared/linkedin-places.ts';
import type { Role, RoleRow } from '../shared/role.ts';
import type { Settings } from '../shared/types.ts';

export function connectedSources(db: Db): Record<FilterSource, boolean> {
  return { linkedin: repo.getSettings(db).linkedinLoggedIn, hirify: hasSecret(db, HIRIFY_SECRET) };
}

/** Записать фильтры, сведя их со списками стран: отметка у разошедшегося снимается один раз (FL-05). */
export function saveFilters(db: Db, filters: Filter[]): { filters: Filter[]; unapproved: Filter[] } {
  const synced = syncCountryFlags(filters, repo.getSettings(db).conditions);
  repo.updateSettings(db, { filters: synced.filters });
  return synced;
}

const geoOf = (place: FilterPlace, current: string | null): string | null => (place.kind === 'other' ? current : linkedinGeoId(place));

export async function syncHirify(db: Db, apiKey: string): Promise<Filter[]> {
  const feeds = await listFeedsFull(apiKey);
  const settings = repo.getSettings(db);
  const legacy = settings.hirifyLegacyFeeds;
  const taken = new Set<number>();
  let filters = settings.filters.map((f): Filter => {
    if (f.source !== 'hirify') return f;
    const feed = feeds.find((x) => x.id === f.feed?.id && !taken.has(x.id)) ?? feeds.find((x) => x.name === f.feed?.name && !taken.has(x.id));
    if (!feed) {
      return f.reset?.reason === 'hirify_missing' ? f : { ...f, approved: false, reset: { reason: 'hirify_missing', note: 'поиска нет в этом аккаунте hirify' } };
    }
    taken.add(feed.id);
    return { ...f, feed: { id: feed.id, name: feed.name, criteria: feed.criteria }, reset: f.reset?.reason === 'hirify_missing' ? null : f.reset };
  });
  for (const feed of feeds) {
    if (taken.has(feed.id)) continue;
    const on = legacy !== null && (legacy === 'all' || legacy.includes(feed.id));
    filters = [...filters, {
      id: nextFilterId(filters), source: 'hirify', roleIds: [], keywords: feed.name, place: { kind: 'other', label: '' }, remote: false, level: null,
      approved: on, enabled: on, reset: null, countryFlagged: false, geoId: null, feed: { id: feed.id, name: feed.name, criteria: feed.criteria },
    }];
  }
  if (JSON.stringify(filters) !== JSON.stringify(settings.filters) || legacy !== null) repo.updateSettings(db, { filters, hirifyLegacyFeeds: null });
  return filters;
}

export interface FilterInput {
  id?: unknown;
  source?: unknown;
  roles?: unknown;
  role?: unknown;
  keywords?: unknown;
  place?: unknown;
  remote?: unknown;
  level?: unknown;
  criteria?: unknown;
  delete?: unknown;
}

export type FilterOp =
  | { kind: 'create'; filter: Filter }
  | { kind: 'change'; before: Filter; after: Filter }
  | { kind: 'delete'; filter: Filter }
  | { kind: 'skip'; note: string };

const findRole = (role: Role, name: unknown): RoleRow | null => {
  const text = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!text) return null;
  return role.roles.find((r) => r.id.toLowerCase() === text || r.name.toLowerCase() === text) ?? role.roles.find((r) => r.aliases.some((a) => a.toLowerCase() === text)) ?? null;
};

/**
 * Разобрать правку фильтров, ничего не меняя: что создать, изменить, удалить и что пропустить — с причиной (25 UC-14 AF-5,
 * AF-6, EF-2). Новый фильтр до конца настройки выключен и не отмечен; в работающем приложении — сразу включён.
 */
export function planFilters(settings: Settings, inputs: FilterInput[], working: boolean): FilterOp[] {
  const ops: FilterOp[] = [];
  let filters = settings.filters;
  for (const input of inputs) {
    const existing = typeof input.id === 'string' ? filters.find((f) => f.id === input.id) : undefined;
    if (typeof input.id === 'string' && !existing) {
      ops.push({ kind: 'skip', note: `нет фильтра с номером ${input.id}` });
      continue;
    }
    if (existing && input.delete === true) {
      ops.push({ kind: 'delete', filter: existing });
      filters = filters.filter((f) => f.id !== existing.id);
      continue;
    }
    const source = existing?.source ?? (input.source === 'linkedin' || input.source === 'hirify' ? input.source : null);
    if (!source) {
      ops.push({ kind: 'skip', note: 'у фильтра не назван источник: linkedin или hirify' });
      continue;
    }
    const keywords = typeof input.keywords === 'string' && input.keywords.trim() ? input.keywords.trim() : (existing?.keywords ?? '');
    if (!keywords) {
      ops.push({ kind: 'skip', note: 'у фильтра нет слов поиска' });
      continue;
    }
    // 05 DS-09: фильтр относится к одной или нескольким ролям таблицы; все названные должны в ней быть.
    let roleIds = existing?.roleIds ?? [];
    const named = input.roles !== undefined ? (Array.isArray(input.roles) ? input.roles : [input.roles]) : input.role !== undefined ? [input.role] : null;
    if (named || !existing) {
      const rows = (named ?? []).map((name) => findRole(settings.role, name));
      const unknown = (named ?? []).filter((_, i) => !rows[i]);
      if (!rows.length || unknown.length) {
        ops.push({ kind: 'skip', note: `«${keywords}»: ${unknown.length > 1 ? 'ролей' : 'роли'} ${unknown.length ? unknown.map((n) => `«${String(n ?? '')}»`).join(', ') : '«»'} нет в таблице ролей — сначала добавьте её или впишите эти слова в «как ещё называют»` });
        continue;
      }
      roleIds = settings.role.roles.filter((r) => rows.includes(r)).map((r) => r.id);
    }
    let place = existing?.place ?? ({ kind: 'anywhere' } as FilterPlace);
    if (input.place !== undefined || !existing) {
      const parsed = parsePlace(input.place);
      if (!parsed) {
        ops.push({ kind: 'skip', note: `«${keywords}»: не знаю места «${String(input.place)}» — назовите страну или регион из справочника` });
        continue;
      }
      place = parsed;
    }
    const remote = typeof input.remote === 'boolean' ? input.remote : (existing?.remote ?? false);
    const criteria = input.criteria && typeof input.criteria === 'object' ? (input.criteria as Record<string, unknown>) : (existing?.feed?.criteria ?? null);
    if (source === 'hirify' && !criteria) {
      ops.push({ kind: 'skip', note: `«${keywords}»: у поиска hirify нет условий (criteria)` });
      continue;
    }
    // 05 DS-09: уровень — только у LinkedIn и только у роли, которой подходит грейд этого уровня.
    const level = source !== 'linkedin' ? null : input.level !== undefined ? parseLevel(input.level) : (existing?.level ?? null);
    if (level === undefined) {
      ops.push({ kind: 'skip', note: `«${keywords}»: не знаю уровня «${String(input.level)}» — level: "entry" или пусто` });
      continue;
    }
    const problem = levelProblem(rolesOf(settings.role, { roleIds }), level);
    if (problem) {
      ops.push({ kind: 'skip', note: `«${keywords}»: ${problem}` });
      continue;
    }
    const draft = { source, roleIds, keywords, place, remote, level };
    if (filters.some((f) => f.id !== existing?.id && sameFilter(f, draft))) {
      ops.push({ kind: 'skip', note: `«${[keywords, placeLabel(place), level ? LEVEL_LABEL[level] : ''].filter(Boolean).join(' · ')}»: такой фильтр уже есть` });
      continue;
    }
    if (existing) {
      const sameSearch = sameFilter(existing, draft) && JSON.stringify(criteria ?? {}) === JSON.stringify(existing.feed?.criteria ?? {});
      if (sameSearch && JSON.stringify(roleIds) === JSON.stringify(rolesOf(settings.role, existing).map((r) => r.id))) {
        ops.push({ kind: 'skip', note: `«${keywords}»: в фильтре ничего не меняется` });
        continue;
      }
      // Изменённый фильтр — та же строка, снова «не проверен» (UC-18); только отнесли к роли — состояние прежнее.
      const after: Filter = sameSearch
        ? { ...existing, roleIds }
        : { ...existing, ...draft, approved: false, reset: null, countryFlagged: false, geoId: source === 'linkedin' ? geoOf(place, existing.geoId) : null, feed: existing.feed ? { ...existing.feed, criteria: criteria ?? {} } : null };
      ops.push({ kind: 'change', before: existing, after });
      filters = filters.map((f) => (f.id === existing.id ? after : f));
    } else {
      const filter: Filter = {
        id: nextFilterId(filters), ...draft, approved: working, enabled: working, reset: null, countryFlagged: false,
        geoId: source === 'linkedin' ? geoOf(place, null) : null,
        feed: source === 'hirify' ? { id: null, name: '', criteria: criteria ?? {} } : null,
      };
      ops.push({ kind: 'create', filter });
      filters = [...filters, filter];
    }
  }
  return ops;
}

export function describeOps(role: Role, ops: FilterOp[]): string[] {
  const src = (f: Filter) => (f.source === 'linkedin' ? 'LinkedIn' : 'hirify');
  return ops.map((op) => {
    if (op.kind === 'skip') return `не будет сделано — ${op.note}`;
    if (op.kind === 'delete') return `− ${src(op.filter)}: ${filterTitle(role, op.filter)}`;
    if (op.kind === 'change') return `${src(op.after)}: ${filterTitle(role, op.before)} → ${filterTitle(role, op.after)}`;
    const noGeo = op.filter.source === 'linkedin' && !op.filter.geoId ? ' (номер места LinkedIn ещё не собран — проверить и собирать по нему пока нельзя)' : '';
    return `+ ${src(op.filter)}: ${filterTitle(role, op.filter)}${noGeo}`;
  });
}

const hirifyMessage = (error: unknown) => (error instanceof HirifyError ? `${error.message} (${error.code})` : error instanceof Error ? error.message : String(error));

/**
 * Правка поисков аккаунта hirify — до записи в базу. Поиск не создался — строки нет (ER-HIR-05); не изменился — фильтр
 * прежний (ER-HIR-06); не удалился — строка остаётся (ER-HIR-07). `done` — что можно записать (`saveOps`).
 */
export async function sendOps(db: Db, ops: FilterOp[], hirifyKey: () => Promise<string | null>): Promise<{ done: FilterOp[]; failed: string[] }> {
  const settings = repo.getSettings(db);
  const done: FilterOp[] = [];
  const failed: string[] = [];
  const key = ops.some((op) => op.kind !== 'skip' && (op.kind === 'change' ? op.after : op.filter).source === 'hirify') ? await hirifyKey() : null;
  for (const op of ops) {
    if (op.kind === 'skip') continue;
    const target = op.kind === 'change' ? op.after : op.filter;
    try {
      if (target.source === 'hirify') {
        if (!key) throw new Error('ключ hirify не задан');
        if (op.kind === 'delete') {
          if (op.filter.feed?.name && op.filter.reset?.reason !== 'hirify_missing') await removeFeed(key, op.filter.feed.name);
        } else {
          const name = filterTitle(settings.role, target);
          await saveFeed(key, name, target.feed?.criteria ?? {});
          const old = op.kind === 'change' ? op.before.feed?.name : null;
          if (old && old !== name && op.kind === 'change' && op.before.reset?.reason !== 'hirify_missing') await removeFeed(key, old).catch((error) => log('warn', `hirify: прежний поиск «${old}» не удалён`, String(error)));
          const created = (await listFeedsFull(key)).find((f) => f.name === name);
          target.feed = { id: created?.id ?? null, name, criteria: target.feed?.criteria ?? {} };
        }
      }
      done.push(op);
    } catch (error) {
      const what = op.kind === 'delete' ? 'не удалён' : op.kind === 'change' ? 'не изменён' : 'не создан';
      failed.push(`${filterTitle(settings.role, target)} — ${what}: ${hirifyMessage(error)}`);
    }
  }
  return { done, failed };
}

/** Пока шёл запрос к hirify, фильтры могли поменять щелчком: правка ложится на то, что в базе сейчас. */
export function saveOps(db: Db, ops: FilterOp[]): { before: Filter[]; after: Filter[] } {
  const before = repo.getSettings(db).filters;
  let filters = before;
  for (const op of ops) {
    if (op.kind === 'delete') filters = filters.filter((f) => f.id !== op.filter.id);
    else if (op.kind === 'change') filters = filters.map((f) => (f.id === op.after.id ? { ...op.after, enabled: f.enabled } : f));
    else if (op.kind === 'create') filters = [...filters, withFreeId(op.filter, filters)];
  }
  return { before, after: saveFilters(db, filters).filters };
}

const withFreeId = (filter: Filter, taken: Filter[]): Filter => (taken.some((f) => f.id === filter.id) ? { ...filter, id: nextFilterId(taken) } : filter);

type Undone = { before: Filter[]; after: Filter[] };

/**
 * Фильтры без одной правки: `before` — что она застала, `after` — что оставила. Созданное ею уходит, удалённое
 * возвращается, у изменённого возвращаются её поля — кроме тех, что с тех пор поменяли щелчком.
 */
export function withoutEdit(filters: Filter[], { before, after }: Undone): Filter[] {
  const kept = filters.flatMap((f): Filter[] => {
    const was = before.find((b) => b.id === f.id);
    const left = after.find((a) => a.id === f.id);
    if (!left) return [f];
    if (!was) return sameFilter(f, left) ? [] : [f];
    const back = { ...f, ...ownFields(f, was, left) };
    return [{ ...back, approved: back.approved && !back.reset }];
  });
  const deleted = before.filter((b) => !after.some((a) => a.id === b.id) && !kept.some((f) => sameFilter(f, b)));
  return deleted.reduce((all, f) => [...all, withFreeId(f, all)], kept);
}

function ownFields(now: Filter, was: Filter, left: Filter): Partial<Filter> {
  const own: Partial<Filter> = {};
  const take = <K extends keyof Filter>(key: K) => {
    if (JSON.stringify(now[key]) === JSON.stringify(left[key])) own[key] = was[key];
  };
  for (const key in was) if (isFilterKey(was, key)) take(key);
  return own;
}

const isFilterKey = (filter: Filter, key: string): key is keyof Filter => Object.hasOwn(filter, key);

/** Фильтры после возврата прежней роли: нетронутый с тех пор — как был до правки, остальные — по обычной правке роли (FL-05). */
export function withoutRoleEdit(filters: Filter[], edit: Undone, roles: { now: Role; back: Role }, hasNumbers: (id: string) => boolean): Filter[] {
  return filters.flatMap((f) => {
    const was = edit.before.find((b) => b.id === f.id);
    const left = edit.after.find((a) => a.id === f.id);
    if (was && left && JSON.stringify({ ...f, enabled: left.enabled }) === JSON.stringify(left)) return [{ ...was, enabled: f.enabled }];
    return resetByRoleChange([f], roles.now, roles.back, hasNumbers).filters;
  });
}

/** Вернуть поиски аккаунта hirify к тому, что останется после отмены; чужие поиски не трогаются. */
export async function returnFeeds(db: Db, edit: Undone, hirifyKey: () => Promise<string | null>): Promise<void> {
  const current = repo.getSettings(db).filters;
  const target = withoutEdit(current, edit);
  const key = [...target, ...current].some((f) => f.source === 'hirify') ? await hirifyKey().catch(() => null) : null;
  if (!key) return;
  for (const f of current) {
    if (f.source !== 'hirify' || !f.feed?.name) continue;
    const { name } = f.feed;
    if (target.find((t) => t.id === f.id)?.feed?.name !== name) await removeFeed(key, name).catch((error) => log('warn', 'hirify: отмена — поиск не удалён', String(error)));
  }
  for (const t of target) {
    if (t.source !== 'hirify' || !t.feed?.name || t.reset?.reason === 'hirify_missing') continue;
    const now = current.find((f) => f.id === t.id);
    if (JSON.stringify(now?.feed) !== JSON.stringify(t.feed)) await saveFeed(key, t.feed.name, t.feed.criteria).catch((error) => log('warn', 'hirify: отмена — поиск не возвращён', String(error)));
  }
}

/** Удалить фильтр щелчком (UC-17 AF-2): у фильтра hirify сначала удаляется поиск в hirify — не удалился, строка остаётся. */
export async function deleteFilter(db: Db, id: string, hirifyKey: () => Promise<string | null>): Promise<Filter> {
  const filter = repo.getSettings(db).filters.find((f) => f.id === id);
  if (!filter) throw new Error('такого фильтра нет');
  const { done, failed } = await sendOps(db, [{ kind: 'delete', filter }], hirifyKey);
  if (failed.length) throw new Error(`удаление не прошло: ${failed[0]}`);
  saveOps(db, done);
  return filter;
}

export function toggleFilter(db: Db, id: string, enabled: boolean): void {
  const filters = repo.getSettings(db).filters;
  if (!filters.some((f) => f.id === id)) throw new Error('такого фильтра нет');
  repo.updateSettings(db, { filters: filters.map((f) => (f.id === id ? { ...f, enabled } : f)) });
}
