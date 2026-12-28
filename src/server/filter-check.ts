import type { Db } from './db.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';
import { connectedSources } from './filters.ts';
import { TITLE_BATCH } from './analysis/title-screen.ts';
import type { TitleDecision, TitleScreen } from './analysis/title-screen.ts';
import { failureText } from './analysis/types.ts';
import type { FilterPreview, SourceModule } from './sources/types.ts';
import { filterBlocked, filterTitle, roleChange } from '../shared/filters.ts';
import type { Filter, FilterSource } from '../shared/filters.ts';
import type { Role } from '../shared/role.ts';
import type { FilterNumbers } from '../shared/setup.ts';

interface CheckCard {
  externalId: string;
  title: string;
  decision: TitleDecision;
}

interface Result {
  version: string;
  role: Role;
  cards: CheckCard[];
  truncated: boolean;
}

export interface FilterCheckRow extends FilterNumbers {
  truncated: boolean;
  stale: boolean;
}

export interface FilterCheckState {
  running: boolean;
  checking: string[];
  rows: Record<string, FilterCheckRow>;
  errors: Record<string, string>;
}

export interface CheckSummary {
  checked: Filter[];
  failed: { filter: Filter; reason: string }[];
}

export interface FilterCheck {
  state(): FilterCheckState;
  numbers(id: string): FilterNumbers | null;
  pending(): Filter[];
  start(onDone: (summary: CheckSummary) => void): boolean;
  rescreen(onDone: (ok: boolean) => void): boolean;
  sync(): void;
  clear(): void;
}

const SOURCES: FilterSource[] = ['linkedin', 'hirify'];
const versionOf = (f: Filter) => JSON.stringify([f.source, f.keywords, f.place, f.remote, f.level, f.geoId, f.feed?.criteria ?? null]);
const isStale = (r: Result, now: Role): boolean => JSON.stringify(r.role.foreignProfessions) !== JSON.stringify(now.foreignProfessions);
const numbersOf = (r: Result): FilterNumbers => ({
  found: r.cards.length,
  kept: r.cards.filter((c) => c.decision === 'keep').length,
  notRole: r.cards.filter((c) => c.decision === 'drop_role').length,
  notGrade: r.cards.filter((c) => c.decision === 'drop_grade').length,
});

export function createFilterCheck(options: { db: Db; sources: SourceModule[]; titleScreen?: TitleScreen }): FilterCheck {
  const { db, sources, titleScreen } = options;
  const results = new Map<string, Result>();
  const errors = new Map<string, string>();
  let checking = new Set<string>();
  let running = false;

  async function screen(titles: string[], role: Role): Promise<TitleDecision[]> {
    const settings = repo.getSettings(db);
    if (!titleScreen || role.roles.length === 0 || titles.length === 0) return titles.map(() => 'keep');
    const out: TitleDecision[] = [];
    for (let from = 0; from < titles.length; from += TITLE_BATCH) {
      const outcome = await titleScreen.screen(titles.slice(from, from + TITLE_BATCH), { ...settings, role });
      if (outcome.kind !== 'ok') throw new Error(`отбор по названию не прошёл: ${failureText(outcome)}`);
      out.push(...outcome.verdicts.map((v) => v.decision));
    }
    return out;
  }

  function sync(): void {
    const filters = new Map(repo.getSettings(db).filters.map((f) => [f.id, f]));
    for (const [id, result] of results) {
      const f = filters.get(id);
      if (!f || f.reset || versionOf(f) !== result.version) results.delete(id);
    }
    for (const id of errors.keys()) if (!filters.has(id)) errors.delete(id);
  }

  function pending(): Filter[] {
    sync();
    const connected = connectedSources(db);
    const { filters, role } = repo.getSettings(db);
    const checked = (f: Filter) => {
      const result = results.get(f.id);
      return result !== undefined && !isStale(result, role);
    };
    return filters.filter((f) => !f.approved && !checked(f) && f.roleIds.length > 0 && filterBlocked(f, connected) === null);
  }

  async function run(todo: Filter[]): Promise<CheckSummary> {
    const role = repo.getSettings(db).role;
    const summary: CheckSummary = { checked: [], failed: [] };
    const fail = (filter: Filter, reason: string) => {
      errors.set(filter.id, reason);
      summary.failed.push({ filter, reason });
    };
    await Promise.all(
      SOURCES.map(async (sourceId) => {
        const own = todo.filter((f) => f.source === sourceId);
        if (!own.length) return;
        const source = sources.find((s) => s.id === sourceId);
        if (!source?.preview) return own.forEach((f) => fail(f, 'источник не умеет показывать выдачу фильтра'));
        const got = new Map<string, FilterPreview>();
        try {
          await source.preview(own, (id, preview) => got.set(id, preview));
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          log('warn', `проверка фильтров: ${sourceId} остановлен`, reason);
          for (const f of own) if (!got.has(f.id)) fail(f, reason);
        }
        for (const f of own) {
          const preview = got.get(f.id);
          if (!preview) continue;
          if ('error' in preview) {
            fail(f, preview.error);
            continue;
          }
          try {
            const decisions = await screen(preview.cards.map((c) => c.title), role);
            const now = repo.getSettings(db).role;
            if (f.roleIds.some((id) => roleChange(role, now, id))) throw new Error('роль изменилась, пока шла проверка, — проверьте фильтр ещё раз');
            results.set(f.id, { version: versionOf(f), role, truncated: preview.truncated, cards: preview.cards.map((c, i) => ({ externalId: c.externalId, title: c.title, decision: decisions[i] })) });
            errors.delete(f.id);
            if (f.reset) repo.updateSettings(db, { filters: repo.getSettings(db).filters.map((x) => (x.id === f.id && x.reset?.reason !== 'hirify_missing' ? { ...x, reset: null } : x)) });
            summary.checked.push(f);
          } catch (error) {
            fail(f, error instanceof Error ? error.message : String(error));
          }
          checking.delete(f.id);
        }
      }),
    );
    return summary;
  }

  return {
    state() {
      sync();
      const { role } = repo.getSettings(db);
      const rows: Record<string, FilterCheckRow> = {};
      for (const [id, r] of results) rows[id] = { ...numbersOf(r), truncated: r.truncated, stale: isStale(r, role) };
      return { running, checking: [...checking], rows, errors: Object.fromEntries(errors) };
    },
    numbers(id) {
      sync();
      const r = results.get(id);
      return r ? numbersOf(r) : null;
    },
    pending,
    sync,
    clear() {
      results.clear();
      errors.clear();
    },
    start(onDone) {
      if (running) return false;
      const todo = pending();
      if (!todo.length) return false;
      running = true;
      checking = new Set(todo.map((f) => f.id));
      const role = repo.getSettings(db).role;
      log('info', `проверка фильтров: ${todo.map((f) => filterTitle(role, f)).join('; ')}`);
      run(todo)
        .catch((error): CheckSummary => {
          log('error', 'проверка фильтров: сбой', error);
          return { checked: [], failed: todo.map((filter) => ({ filter, reason: error instanceof Error ? error.message : String(error) })) };
        })
        .then((summary) => {
          running = false;
          checking = new Set();
          sync();
          onDone(summary);
        })
        .catch((error) => log('error', 'проверка фильтров: сбой после проверки', error));
      return true;
    },
    rescreen(onDone) {
      sync();
      if (running || results.size === 0) return false;
      running = true;
      checking = new Set(results.keys());
      const role = repo.getSettings(db).role;
      (async () => {
        const next = new Map<string, CheckCard[]>();
        for (const [id, r] of results) {
          const decisions = await screen(r.cards.map((c) => c.title), role);
          next.set(id, r.cards.map((c, i) => ({ ...c, decision: decisions[i] })));
        }
        for (const [id, cards] of next) {
          const r = results.get(id);
          if (r) results.set(id, { ...r, cards, role });
        }
        return true;
      })()
        .catch((error) => {
          log('warn', 'повторный отбор по названию не прошёл', String(error));
          return false;
        })
        .then((ok) => {
          running = false;
          checking = new Set();
          onDone(ok);
        })
        .catch((error) => log('error', 'повторный отбор по названию: сбой после отбора', error));
      return true;
    },
  };
}
