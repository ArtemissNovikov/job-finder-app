import { saveFilters, withoutRoleEdit } from '../../filters.ts';
import * as repo from '../../repo.ts';
import { filterTitle, resetByRoleChange, sanitizeFilters } from '../../../shared/filters.ts';
import type { Filter } from '../../../shared/filters.ts';
import { record, strings } from '../../../shared/read.ts';
import { ROLE_FIELDS, ROLE_LABEL, roleValue, rolesDiff, sanitizeRole, withRoleIds } from '../../../shared/role.ts';
import type { Role } from '../../../shared/role.ts';
import { ActionFailure, defineAction } from '../action.ts';
import { ownFields, same } from '../undo.ts';

interface RoleAndFilters {
  role: Role;
  filters: Filter[];
}

const has = (list: string[], item: string) => list.some((x) => x.trim().toLowerCase() === item.trim().toLowerCase());
const ownNames = (role: Role) => role.roles.flatMap((row) => [row.name, ...row.aliases]);

function changeRules(rules: string[], value: unknown): string[] {
  const { add, remove } = Array.isArray(value) ? { add: value, remove: [] } : record(value);
  const named = (list: unknown) => strings(list).map((rule) => rule.trim()).filter(Boolean);
  const removed = named(remove);
  const unknown = removed.filter((rule) => !has(rules, rule));
  if (unknown.length) throw new ActionFailure(`нет такого особого правила: ${unknown.map((rule) => `«${rule}»`).join(', ')} — назови его дословно, как в memoRules`);
  const kept = rules.filter((rule) => !has(removed, rule));
  return [...kept, ...new Set(named(add).filter((rule) => !has(kept, rule)))];
}

const rulesDiff = (was: string[], will: string[]) => ({ added: will.filter((rule) => !was.includes(rule)), removed: was.filter((rule) => !will.includes(rule)) });

function rulesBack(now: string[], before: string[], after: string[]): string[] {
  const { added, removed } = rulesDiff(before, after);
  const left = now.filter((rule) => !added.includes(rule));
  return removed.reduce((rules, rule) => (rules.includes(rule) ? rules : rules.toSpliced(before.indexOf(rule), 0, rule)), left);
}

function fieldChange(key: keyof Role, was: Role, will: Role): string[] {
  if (key === 'roles') {
    const diff = rolesDiff(was.roles, will.roles);
    return diff ? [`${ROLE_LABEL.roles}: ${diff}`] : [];
  }
  if (key === 'memoRules') {
    const { added, removed } = rulesDiff(was.memoRules, will.memoRules);
    const parts = [...added.map((rule) => `+ «${rule}»`), ...removed.map((rule) => `− «${rule}»`)];
    return parts.length ? [`${ROLE_LABEL.memoRules}: ${parts.join(', ')}`] : [];
  }
  const [before, after] = [roleValue(was, key), roleValue(will, key)];
  return before === after ? [] : [`${ROLE_LABEL[key]}: ${before} → ${after}`];
}

function stored(value: unknown): RoleAndFilters {
  const v = record(value);
  return { role: repo.readRole('role' in v ? v.role : v), filters: sanitizeFilters(v.filters) };
}

export const roleSet = defineAction<{ next: Role; parts: string[] }, { before: RoleAndFilters; after: RoleAndFilters }>({
  help: '- role_set {поля из <role>, только меняемые: "name", "roles": [{"name": "роль своими словами", "aliases": ["как ещё называют"], "grades": {"intern": "не подходит", "junior": "не подходит", "middle": "подходит", "senior": "подходит", "lead": "не подходит, если обязательно управление людьми"}}], "foreignProfessions": [...], "memoRules": {"add": ["новое правило"], "remove": ["прежнее правило дословно"]}, "hiringManagers", "hiringManagerQueries": [...], "skillGroups": [...]} — правка роли соискателя (06 раздел 6b). Список и таблица roles — целиком новым значением (было + добавленное − убранное): меняешь одну роль — верни все строки таблицы. memoRules — наоборот, только то, что добавить и убрать: остальные правила остаются сами.',
  mode: 'confirm',
  parse({ db }, params) {
    const { role } = repo.getSettings(db);
    const patched = { ...role, ...sanitizeRole({ ...params, memoRules: null }), memoRules: changeRules(role.memoRules, params.memoRules) };
    const mine = ownNames(patched);
    const next = { ...patched, foreignProfessions: patched.foreignProfessions.filter((name) => !has(mine, name)) };
    const parts = ROLE_FIELDS.flatMap((key) => fieldChange(key, role, next));
    if (!parts.length) {
      const own = patched.foreignProfessions.filter((name) => has(mine, name));
      throw new ActionFailure(own.length ? `${own.map((name) => `«${name}»`).join(', ')} — ваша роль, в чужие профессии её записать нельзя` : 'в правке роли ничего не меняется');
    }
    return { next: { ...next, roles: withRoleIds(next.roles, role.roles) }, parts };
  },
  describe({ db, filterNumbers }, { next, parts }) {
    const { role, filters } = repo.getSettings(db);
    const { reset } = resetByRoleChange(filters, role, next, (id) => filterNumbers?.(id) != null);
    const lines = reset.map((f) => `Фильтр «${filterTitle(role, f)}» · проверка сбросится${filters.some((x) => x.id === f.id && x.approved) ? ', отметка «Подходит» снимется' : ''}: ${f.reset?.note ?? ''}`);
    return [`Роль · ${parts.join(' · ')}`, ...lines].join('\n');
  },
  apply({ db, filterNumbers, onRole, wake }, { next }) {
    const before = repo.getSettings(db);
    const { filters, reset } = resetByRoleChange(before.filters, before.role, next, (id) => filterNumbers?.(id) != null);
    repo.updateSettings(db, { role: next, filters });
    return {
      change: { before: { role: before.role, filters: before.filters }, after: { role: next, filters } },
      followUp: () => {
        onRole?.(before.role, next, reset);
        wake();
      },
    };
  },
  undo: {
    read: (edit) => ({ before: stored(edit.before), after: stored(edit.after) }),
    places({ before, after }) {
      const { added, removed } = rulesDiff(before.role.memoRules, after.role.memoRules);
      const others = !same({ ...before.role, memoRules: null }, { ...after.role, memoRules: null });
      return [...(others ? ['role'] : []), ...[...added, ...removed].map((rule) => `rule:${rule.toLowerCase()}`)];
    },
    revert({ db, filterNumbers, onFilters, wake }, { before, after }) {
      const now = repo.getSettings(db);
      const memoRules = rulesBack(now.role.memoRules, before.role.memoRules, after.role.memoRules);
      const role = { ...now.role, ...ownFields(() => 'роль', now.role, { ...before.role, memoRules }, { ...after.role, memoRules }), memoRules };
      const filters = withoutRoleEdit(now.filters, { before: before.filters, after: after.filters }, { now: now.role, back: role }, (id) => filterNumbers?.(id) != null);
      repo.updateSettings(db, { role });
      saveFilters(db, filters);
      return [() => onFilters?.(), wake];
    },
  },
});
