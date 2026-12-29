import { describeOps, filterFields, planFilters, returnFeeds, saveFilters, saveOps, sendOps, withoutEdit } from '../../filters.ts';
import type { FilterOp } from '../../filters.ts';
import * as repo from '../../repo.ts';
import { filterTitle, sanitizeFilters } from '../../../shared/filters.ts';
import type { Filter } from '../../../shared/filters.ts';
import { readable, record } from '../../../shared/read.ts';
import { ActionFailure, defineAction, fieldLines } from '../action.ts';
import type { Undo } from '../action.ts';
import { same } from '../undo.ts';

const undo: Undo<{ before: Filter[]; after: Filter[] }> = {
  read: (edit) => ({ before: sanitizeFilters(edit.before), after: sanitizeFilters(edit.after) }),
  places: ({ before, after }) =>
    [...new Set([...before, ...after].map((f) => f.id))].filter((id) => !same(before.find((f) => f.id === id), after.find((f) => f.id === id))).map((id) => `filter:${id}`),
  revert({ db, onFilters }, change) {
    saveFilters(db, withoutEdit(repo.getSettings(db).filters, change));
    return [() => onFilters?.()];
  },
};

export const filtersSet = defineAction<{ ops: FilterOp[]; notDone: string[] }, { before: Filter[]; after: Filter[] }>({
  help: '- filters_set {"filters": [{"source": "linkedin" или "hirify", "roles": ["название роли из <role>", …] — одна или несколько, "keywords": "слова поиска", "place": "страна или регион по-русски; пусто — без привязки к стране, только у hirify", "remote": true — только удалённо, false — любой формат, "level": "entry" — только у linkedin и только для роли с Intern или Junior, иначе не передавай, "criteria": {...} — только у hirify: условия сохранённого поиска}]} — создать фильтры источника; в одном действии — весь набор. Изменить фильтр — тот же объект с "id" из <filters> и только меняемыми полями; удалить — {"id", "delete": true}; отнести поиск к ролям или сменить их — {"id", "roles": [...]} целиком новым списком. Ключи и значения criteria — только из справочника hirify (<hirify_filter_guide>); названия поиску не давай — его составит приложение.',
  mode: 'confirm',
  parse({ db, working }, params) {
    const inputs = readable(params.filters, record);
    if (!inputs.length) throw new ActionFailure('filters — список фильтров, хотя бы один');
    const ops = planFilters(repo.getSettings(db), inputs, working?.() ?? repo.hasVacancies(db));
    const notDone = ops.flatMap((op) => (op.kind === 'skip' ? [op.note] : []));
    if (notDone.length === ops.length) throw new ActionFailure(notDone.join('; '));
    return { ops, notDone };
  },
  describe({ db }, { ops }) {
    const now = repo.getSettings(db);
    const lines = filterFields(now, ops).map(({ title, was, will }) => `«${title}» · ${fieldLines(was, will).join(' · ')}`);
    return [`Фильтры · ${describeOps(now.role, ops).join(' | ')}`, ...lines].join('\n');
  },
  async send({ db, hirifyKey }, { ops, notDone }) {
    const { done, failed } = await sendOps(db, ops, hirifyKey);
    return { ops: done, notDone: [...failed, ...notDone] };
  },
  apply({ db, onFilters }, { ops, notDone }, detail) {
    const change = saveOps(db, ops);
    if (JSON.stringify(change.before) === JSON.stringify(change.after)) throw new ActionFailure(notDone.join('; ') || 'в фильтрах ничего не изменилось');
    const summary = notDone.length ? `${detail} · не сделано: ${notDone.join('; ')}` : detail;
    return { change, summary, logged: summary, followUp: onFilters };
  },
  undo: { ...undo, send: ({ db, hirifyKey }, change) => returnFeeds(db, change, hirifyKey) },
});

export const filterApprove = defineAction({
  help: '- filter_approve {"ids": [номера из <filters>], "approved": true или false} — отметить фильтры подходящими или снять отметку: только после того, как соискатель в разговоре согласился.',
  mode: 'immediate',
  parse({ db, filterNumbers }, params) {
    const { filters, role } = repo.getSettings(db);
    const approved = params.approved !== false;
    const marked: Filter[] = [];
    const skipped = new Map<string, string[]>();
    for (const id of new Set(readable(params.ids, String))) {
      const f = filters.find((x) => x.id === id);
      const why = !f ? 'таких фильтров нет' : f.approved === approved ? `отметка уже ${approved ? 'стоит' : 'снята'}` : approved && (f.reset || filterNumbers?.(id) == null) ? 'ещё не проверены — сначала «Проверить фильтры»' : null;
      if (f && !why) marked.push(f);
      if (why) skipped.set(why, [...(skipped.get(why) ?? []), f ? filterTitle(role, f) : id]);
    }
    const left = [...skipped].map(([why, titles]) => `${why}: ${titles.join('; ')}`);
    if (!marked.length) throw new ActionFailure(left.join(' · ') || 'ids — номера фильтров из <filters>');
    return { filters, role, marked, approved, left };
  },
  describe: (_ctx, { role, marked, approved, left }) => [`Фильтры · ${approved ? 'подходят' : 'снять отметку'}: ${marked.map((f) => filterTitle(role, f)).join('; ')}`, ...left.map((line) => `Не меняется, ${line}`)].join('. '),
  apply({ db, onFilters }, { filters: before, marked, approved }) {
    const after = before.map((f) => (marked.includes(f) ? { ...f, approved } : f));
    repo.updateSettings(db, { filters: after });
    return { change: { before, after }, followUp: onFilters };
  },
  undo,
});
