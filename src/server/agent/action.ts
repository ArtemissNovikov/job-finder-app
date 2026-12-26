import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import type { runClaude } from '../analysis/claude.ts';
import type { Approved } from '../approval.ts';
import { log } from '../log.ts';
import { exportProximityMap, exportStories } from '../profile.ts';
import * as repo from '../repo.ts';
import type { Edit } from '../repo.ts';
import { text } from '../../shared/read.ts';
import type { Filter } from '../../shared/filters.ts';
import type { Role } from '../../shared/role.ts';
import type { FilterNumbers } from '../../shared/setup.ts';

export interface EditDeps {
  db: Db;
  proximityMapPath: string;
  storiesPath: string;
  hirifyKey: () => Promise<string | null>;
  filterNumbers?: (id: string) => FilterNumbers | null;
  onFilters?: () => void;
  onCountries?: (unapproved: Filter[]) => void;
  wake: () => void;
}

export interface AgentDeps extends EditDeps {
  sandboxDir: string;
  dataDir: string;
  working?: () => boolean;
  onRole?: (before: Role, after: Role, reset: Filter[]) => void;
  command?: string;
  resumeFit?: (vacancyId: number) => Promise<void>;
  run?: typeof runClaude;
}

export interface Talk {
  convId: number;
  vacancyId: number | null;
}

export type Context = AgentDeps & Talk;
export type Params = Record<string, unknown>;

/** Отказ, который видят человек и модель. */
export class ActionFailure extends Error {}

export type ExportFile = 'map' | 'stories';

export interface Outcome {
  /** Что сказать в разговоре и что записать в журнал; без них — текст, на который согласился человек. */
  summary?: string;
  logged?: string;
  /** Отклик, к которому относится правка, если это не вакансия разговора. */
  vacancyId?: number;
  /** Записи карты, которые изменились: вакансии с ними можно перепроверить. */
  mapSubjects?: string[];
  file?: ExportFile;
  followUp?: () => void;
}

/** Что лежит в журнале: каким было место до правки и каким стало. */
export interface Change {
  before: unknown;
  after: unknown;
}

export interface Undo<C extends Change> {
  /** Журнал пишется годами: здесь же — чтение его прежних видов. */
  read(edit: Edit): C;
  /** Места, которые изменила правка: пока их не отменили в более поздней, эту отменить нельзя. */
  places(change: C): string[];
  /** Обращение к сети — до транзакции. */
  send?(deps: EditDeps, change: C): Promise<void>;
  /** Вернуть то, что изменила правка. Возвращает, что сделать после записи. */
  revert(deps: EditDeps, change: C, edit: Edit): (() => void)[];
}

/**
 * Действие агента целиком. `immediate` — по слову соискателя сразу; `confirm` — только после «Да»; `setup` — есть
 * только на шагах настройки, и когда применять, решает шаг.
 */
export type ActionSpec<P, C extends Change> = {
  /** Строка о действии в промпте. */
  help: string;
  mode: 'immediate' | 'confirm' | 'setup';
  parse(ctx: Context, params: Params): P;
  /** Что изменится — строкой от приложения: соискатель подтверждает её, а не пересказ агента. */
  describe(ctx: Context, input: P): string;
  /** Обращение к сети — до транзакции. */
  send?(ctx: Context, input: P): Promise<P>;
} & (
  | { apply(ctx: Context, input: P, detail: string): Outcome & { change: C }; undo: Undo<C> }
  | { apply(ctx: Context, input: P, detail: string): Outcome & { change?: never }; undo: { none: string } }
);

export interface Done {
  editId: number | null;
  summary: string;
  mapSubjects: string[];
  warning: string | null;
}

/** Действие для разговора и журнала: вид его параметров и записи журнала остаётся внутри. */
export interface Action {
  readonly help: string;
  readonly mode: 'immediate' | 'confirm' | 'setup';
  describe(ctx: Context, params: Params): string;
  perform(ctx: Context, approved: Approved): Promise<Done>;
  readonly undo: {
    places(edit: Edit): string[];
    send: ((deps: EditDeps, edit: Edit) => Promise<void>) | null;
    revert(deps: EditDeps, edit: Edit): (() => void)[];
  } | null;
}

export function defineAction<P, C extends Change = Change>(spec: ActionSpec<P, C>): Action {
  const { help, mode, undo } = spec;
  return {
    help,
    mode,
    describe: (ctx, params) => spec.describe(ctx, spec.parse(ctx, params)),
    /** Правка и запись в журнале — одной транзакцией; сеть — до неё, файл — после (ADR 0012, «Отмена»). */
    async perform(ctx, { type, params, detail }) {
      const parsed = spec.parse(ctx, params);
      const input = spec.send ? await spec.send(ctx, parsed) : parsed;
      const { editId, outcome } = transaction(ctx.db, () => {
        const { change, ...outcome } = spec.apply(ctx, input, detail);
        const { logged = detail, vacancyId = ctx.vacancyId } = outcome;
        return { outcome, editId: change ? repo.saveEdit(ctx.db, { kind: type, summary: logged, before: change.before, after: change.after, conversationId: ctx.convId, vacancyId }) : null };
      });
      outcome.followUp?.();
      return { editId, summary: outcome.summary ?? detail, mapSubjects: outcome.mapSubjects ?? [], warning: outcome.file ? exportFile(ctx, outcome.file) : null };
    },
    undo:
      'none' in undo
        ? null
        : {
            places: (edit) => undo.places(undo.read(edit)),
            send: undo.send ? async (deps, edit) => undo.send?.(deps, undo.read(edit)) : null,
            revert: (deps, edit) => undo.revert(deps, undo.read(edit), edit),
          },
  };
}

/** Файл — копия базы: не записался — правка в силе, следующая выгрузка его догонит. Возвращает, что сказать человеку. */
export function exportFile(deps: Pick<EditDeps, 'db' | 'proximityMapPath' | 'storiesPath'>, file: ExportFile): string | null {
  try {
    if (file === 'map') exportProximityMap(deps.db, deps.proximityMapPath);
    else exportStories(deps.db, deps.storiesPath);
    return null;
  } catch (error) {
    log('warn', `выгрузка в файл не удалась: ${file}`, error);
    return `файл ${file === 'map' ? 'карты' : 'историй'} не обновился (${messageOf(error)}) — сама правка записана и отменяется`;
  }
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const str = (value: unknown): string => text(value).trim();
export const optStr = (value: unknown): string | null => str(value) || null;
