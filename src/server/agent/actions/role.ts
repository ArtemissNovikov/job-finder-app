import { saveFilters, withoutRoleEdit } from '../../filters.ts';
import * as repo from '../../repo.ts';
import { resetByRoleChange, sanitizeFilters } from '../../../shared/filters.ts';
import type { Filter } from '../../../shared/filters.ts';
import { record } from '../../../shared/read.ts';
import { ROLE_LABEL, roleValue, rolesDiff, sanitizeRole, withRoleIds } from '../../../shared/role.ts';
import type { Role } from '../../../shared/role.ts';
import { ActionFailure, defineAction } from '../action.ts';
import { ownFields } from '../undo.ts';

interface RoleAndFilters {
  role: Role;
  filters: Filter[];
}

const isRoleField = (key: string): key is keyof Role => Object.hasOwn(ROLE_LABEL, key);

function fieldChange(key: keyof Role, was: Role, will: Role): string[] {
  if (key === 'roles') {
    const diff = rolesDiff(was.roles, will.roles);
    return diff ? [`${ROLE_LABEL.roles}: ${diff}`] : [];
  }
  const [before, after] = [roleValue(was, key), roleValue(will, key)];
  return before === after ? [] : [`${ROLE_LABEL[key]}: ${before} → ${after}`];
}

/** До 2026-12-03 в журнале лежала сама роль, без фильтров. */
function stored(value: unknown): RoleAndFilters {
  const v = record(value);
  return { role: repo.readRole('role' in v ? v.role : v), filters: sanitizeFilters(v.filters) };
}

export const roleSet = defineAction<{ next: Role; parts: string[] }, { before: RoleAndFilters; after: RoleAndFilters }>({
  help: '- role_set {поля из <role>, только меняемые: "name", "roles": [{"name": "роль своими словами", "aliases": ["как ещё называют"], "grades": {"intern": "не подходит", "junior": "не подходит", "middle": "подходит", "senior": "подходит", "lead": "не подходит, если обязательно управление людьми"}}], "foreignProfessions": [...], "memoRules": [...], "hiringManagers", "hiringManagerQueries": [...], "skillGroups": [...]} — правка роли соискателя (06 раздел 6b). Список и таблица roles — целиком новым значением (было + добавленное − убранное): меняешь одну роль — верни все строки таблицы.',
  mode: 'confirm',
  parse({ db }, params) {
    const patch = sanitizeRole(params);
    const { role } = repo.getSettings(db);
    const next = { ...role, ...patch };
    const parts = Object.keys(patch).filter(isRoleField).flatMap((key) => fieldChange(key, role, next));
    if (!parts.length) throw new ActionFailure('в правке роли ничего не меняется');
    return { next: { ...next, roles: withRoleIds(next.roles, role.roles) }, parts };
  },
  describe: (_ctx, { parts }) => `Роль · ${parts.join(' · ')}`,
  apply({ db, filterNumbers, onRole, wake }, { next }) {
    const before = repo.getSettings(db);
    // 25 FL-05: правка роли или грейда сбрасывает фильтры этой роли; чужие профессии фильтры не задевают.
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
    places: () => ['role'],
    revert({ db, filterNumbers, onFilters, wake }, { before, after }) {
      const now = repo.getSettings(db);
      const role = { ...now.role, ...ownFields(() => 'роль', now.role, before.role, after.role) };
      const filters = withoutRoleEdit(now.filters, { before: before.filters, after: after.filters }, { now: now.role, back: role }, (id) => filterNumbers?.(id) != null);
      repo.updateSettings(db, { role });
      saveFilters(db, filters);
      return [() => onFilters?.(), wake];
    },
  },
});
