import type { Db } from './db.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';
import { connectedSources } from './filters.ts';
import { TITLE_BATCH } from './analysis/title-screen.ts';
import type { TitleDecision, TitleScreen } from './analysis/title-screen.ts';
import type { FilterPreview, SourceModule } from './sources/types.ts';
import { filterBlocked, filterTitle } from '../shared/filters.ts';
import type { Filter, FilterSource } from '../shared/filters.ts';
import type { Role } from '../shared/role.ts';
import type { FilterNumbers } from '../shared/setup.ts';

// Проверка фильтров (22, шаг 6; 25 UC-16, FL-05, ER-CHK, ER-MOD-07, ER-MOD-08): что и сколько приходит по каждому фильтру.
// Собираются карточки выдачи и отбираются по названию той же дешёвой моделью, что обычная проверка. Страницы вакансий
// не открываются, анализ не запускается. В базу проверка ничего не пишет — ни вакансий, ни «виденных», ни решений отбора:
// иначе карточки, отсеянные при ещё сырой таблице ролей, не вернулись бы после её правки. Всё живёт в памяти до закрытия
// приложения или конца настройки.

interface CheckCard {
  externalId: string;
  title: string;
  decision: TitleDecision;
}

interface Result {
  /** Фильтр в том виде, в каком он проверялся: изменился — результат отбрасывается. */
  version: string;
  cards: CheckCard[];
  truncated: boolean;
  /** Числа посчитаны до правки чужих профессий, повторный отбор не удался (ER-MOD-08). */
  stale: boolean;
}

/** Что проверка показывает о строке фильтра. */
export interface FilterCheckRow extends FilterNumbers {
  /** Выдача больше предела страниц — найдено больше, чем просмотрено (ER-CHK-06). */
  truncated: boolean;
  stale: boolean;
}

export interface FilterCheckState {
  running: boolean;
  /** Какие фильтры сейчас «проверяется…». */
  checking: string[];
  rows: Record<string, FilterCheckRow>;
  /** Почему фильтр не проверился в последний раз (ER-CHK-03). */
  errors: Record<string, string>;
}

export interface CheckSummary {
  checked: Filter[];
  failed: { filter: Filter; reason: string }[];
}

export interface FilterCheck {
  state(): FilterCheckState;
  numbers(id: string): FilterNumbers | null;
  /** Фильтры «не проверен», которые можно проверить сейчас (число N у кнопки). */
  pending(): Filter[];
  /** Запустить проверку непроверенных; идёт в фоне. false — уже идёт или проверять нечего. */
  start(onDone: (summary: CheckSummary) => void): boolean;
  /** Повторный отбор уже собранных карточек после правки чужих профессий; источники не опрашиваются. */
  rescreen(onDone: (ok: boolean) => void): boolean;
  /** Свести результаты с фильтрами: у изменённых, сброшенных и удалённых результат отбрасывается. */
  sync(): void;
  /** Забыть всё — конец настройки. */
  clear(): void;
}

const versionOf = (f: Filter) => JSON.stringify([f.source, f.keywords, f.place, f.remote, f.level, f.geoId, f.feed?.criteria ?? null]);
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

  /** Отбор по названию без записи в базу. Таблица ролей пуста или модели отбора нет — берутся все (06 TR-06). */
  async function screen(titles: string[], role: Role): Promise<TitleDecision[]> {
    const settings = repo.getSettings(db);
    if (!titleScreen || role.roles.length === 0 || titles.length === 0) return titles.map(() => 'keep');
    const out: TitleDecision[] = [];
    for (let from = 0; from < titles.length; from += TITLE_BATCH) {
      const outcome = await titleScreen.screen(titles.slice(from, from + TITLE_BATCH), { ...settings, role });
      if (outcome.kind !== 'ok') throw new Error(`отбор по названию не прошёл: ${outcome.kind === 'limit' ? 'лимит подписки Claude — ' : ''}${outcome.message}`);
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
    // 25 UC-15 AF-1: фильтр, не отнесённый ни к одной роли, не проверяется — сначала его относят к роли или удаляют.
    return repo.getSettings(db).filters.filter((f) => !f.approved && !results.has(f.id) && f.roleIds.length > 0 && filterBlocked(f, connected) === null);
  }

  async function run(todo: Filter[]): Promise<CheckSummary> {
    const role = repo.getSettings(db).role;
    const summary: CheckSummary = { checked: [], failed: [] };
    const fail = (filter: Filter, reason: string) => {
      errors.set(filter.id, reason);
      summary.failed.push({ filter, reason });
    };
    // ER-CHK-01: источники проверяются независимо — сбой одного не мешает другому.
    await Promise.all(
      (['linkedin', 'hirify'] as FilterSource[]).map(async (sourceId) => {
        const own = todo.filter((f) => f.source === sourceId);
        if (!own.length) return;
        const source = sources.find((s) => s.id === sourceId);
        if (!source?.preview) return own.forEach((f) => fail(f, 'источник не умеет показывать выдачу фильтра'));
        const got = new Map<string, FilterPreview>();
        try {
          await source.preview(own, (id, preview) => got.set(id, preview));
        } catch (error) {
          // Источник остановился: фильтры, по которым выдача не собрана, остаются «не проверен».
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
            // ER-CHK-02: фильтр проверен, только когда выдача собрана целиком и отобрана по названию.
            const decisions = await screen(preview.cards.map((c) => c.title), role);
            results.set(f.id, { version: versionOf(f), truncated: preview.truncated, stale: false, cards: preview.cards.map((c, i) => ({ externalId: c.externalId, title: c.title, decision: decisions[i] })) });
            errors.delete(f.id);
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
      const rows: Record<string, FilterCheckRow> = {};
      for (const [id, r] of results) rows[id] = { ...numbersOf(r), truncated: r.truncated, stale: r.stale };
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
          // ER-CHK-04: запрет правок снимается, как только проверка закончилась — успешно или сбоем.
          running = false;
          checking = new Set();
          sync();
          onDone(summary);
        });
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
          if (r) results.set(id, { ...r, cards, stale: false });
        }
        return true;
      })()
        .catch((error) => {
          // ER-MOD-08: повторный отбор не удался — числа прежние, с пометкой «посчитаны до правки».
          log('warn', 'повторный отбор по названию не прошёл', String(error));
          for (const [id, r] of results) results.set(id, { ...r, stale: true });
          return false;
        })
        .then((ok) => {
          running = false;
          checking = new Set();
          onDone(ok);
        });
      return true;
    },
  };
}
