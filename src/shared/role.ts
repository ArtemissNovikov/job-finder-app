/** Колонки грейда (06 GR-02). Слова вакансии с колонками соотносит модель — списка слов грейда в коде нет. */
export const GRADES = ['intern', 'junior', 'middle', 'senior', 'lead'] as const;
export type Grade = (typeof GRADES)[number];

export const GRADE_LABEL: Record<Grade, string> = {
  intern: 'Intern',
  junior: 'Junior',
  middle: 'Middle',
  senior: 'Senior',
  lead: 'Lead и выше',
};

export interface GradeCell {
  fits: boolean;
  condition: string;
}

export interface RoleRow {
  /** Постоянный номер роли: не меняется при правке названия — по нему к роли привязаны фильтры (25, раздел 3.3). */
  id: string;
  name: string;
  aliases: string[];
  grades: Record<Grade, GradeCell>;
}

export interface Role {
  name: string;
  roles: RoleRow[];
  foreignProfessions: string[];
  memoRules: string[];
  hiringManagers: string;
  hiringManagerQueries: string[];
  skillGroups: string[];
}

/** У нового профиля роль пустая: её задаёт соискатель через агента (RL-02). */
export const DEFAULT_ROLE: Role = {
  name: '',
  roles: [],
  foreignProfessions: [],
  memoRules: [],
  hiringManagers: '',
  hiringManagerQueries: [],
  skillGroups: [],
};

export const ROLE_FIELDS = ['name', 'roles', 'foreignProfessions', 'memoRules', 'hiringManagers', 'hiringManagerQueries', 'skillGroups'] as const;

const LISTS = ['foreignProfessions', 'memoRules', 'hiringManagerQueries', 'skillGroups'] as const;
const TEXTS = ['name', 'hiringManagers'] as const;
/** Названия профессий — без учёта регистра: хранятся строчными. */
const LOWER: readonly string[] = ['foreignProfessions'];

const strList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? [...new Set(v.map((x) => x.trim()).filter(Boolean))] : null;

const VERDICT_WORDS = /^(не\s+подходит|подходит|не\s+беру|беру|нет|да|no|yes)\s*[,;:—–-]?\s*/i;

function gradeCell(v: unknown): GradeCell {
  if (typeof v === 'boolean') return { fits: v, condition: '' };
  if (typeof v === 'string') {
    const text = v.trim();
    return { fits: !/^(не\s|нет|no\b)/i.test(text), condition: text.replace(VERDICT_WORDS, '').trim() };
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return { fits: o.fits !== false, condition: typeof o.condition === 'string' ? o.condition.trim() : '' };
  }
  return { fits: true, condition: '' };
}

/** Таблица из правки: строки без названия отбрасываются; одна и та же роль дважды — остаётся последняя. */
function roleRows(v: unknown): RoleRow[] | null {
  if (!Array.isArray(v)) return null;
  const rows = new Map<string, RoleRow>();
  for (const item of v) {
    const o = (item ?? {}) as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (!name) continue;
    const cells = (o.grades && typeof o.grades === 'object' ? o.grades : {}) as Record<string, unknown>;
    rows.set(name.toLowerCase(), {
      id: typeof o.id === 'string' ? o.id.trim() : '',
      name,
      aliases: strList(o.aliases) ?? [],
      grades: Object.fromEntries(GRADES.map((g) => [g, gradeCell(cells[g])])) as Record<Grade, GradeCell>,
    });
  }
  return [...rows.values()];
}

/**
 * Постоянные номера ролей. Строка с номером, который есть в прежней таблице, сохраняет его — так роль переименовывают;
 * без номера — получает номер прежней роли с тем же названием; новая роль — новый номер.
 */
export function withRoleIds(rows: RoleRow[], current: RoleRow[]): RoleRow[] {
  const known = new Set(current.map((r) => r.id).filter(Boolean));
  const byName = new Map(current.map((r) => [r.name.trim().toLowerCase(), r.id]));
  const used = new Set<string>();
  let n = 1;
  const fresh = () => {
    while (known.has(`r${n}`) || used.has(`r${n}`)) n++;
    return `r${n}`;
  };
  return rows.map((row) => {
    let id = row.id && known.has(row.id) && !used.has(row.id) ? row.id : (byName.get(row.name.trim().toLowerCase()) ?? '');
    if (!id || used.has(id)) id = fresh();
    used.add(id);
    return { ...row, id };
  });
}

/** Проверка правки роли — общая для агента и загрузки из файла; неверные поля отбрасываются. */
export function sanitizeRole(body: unknown): Partial<Role> {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: Partial<Role> = {};
  for (const key of TEXTS) if (typeof b[key] === 'string') patch[key] = (b[key] as string).trim();
  for (const key of LISTS) {
    const list = strList(b[key]);
    if (list) patch[key] = LOWER.includes(key) ? [...new Set(list.map((x) => x.toLowerCase()))] : list;
  }
  const rows = roleRows(b.roles);
  if (rows) patch.roles = rows;
  return patch;
}

export const JUNIOR_GRADE_RULE = 'Junior или стажировка — не подходит.';

export const GRADE_RULE_PREFIX = 'Грейд: ';

const LEGACY = { others: 'otherProfessions', junior: 'juniorStop' } as const;
const LEGACY_GRADE = 'gradeRule';
const LEGACY_TITLES = { target: 'targetTitles', stop: 'stopTitles' } as const;

export function upgradeRole(raw: unknown, extraStops: unknown = []): Record<string, unknown> {
  const b = { ...((raw ?? {}) as Record<string, unknown>) };
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const others = list(b[LEGACY.others]);
  const notMine = [...list(b[LEGACY_TITLES.stop]), ...others];
  let grade = typeof b[LEGACY_GRADE] === 'string' ? (b[LEGACY_GRADE] as string).trim() : '';
  if (b[LEGACY.junior] === true && !/junior|джун|стаж|intern|trainee/i.test(grade)) grade = [JUNIOR_GRADE_RULE, grade].filter(Boolean).join(' ');
  const stops = list(extraStops).map((s) => s.trim()).filter(Boolean);
  const rules = [...list(b.memoRules), ...stops.map((s) => `${s} — не подходит`)];
  if (grade) rules.push(`${GRADE_RULE_PREFIX}${grade}`);
  if (rules.length) b.memoRules = rules;
  if (b.foreignProfessions === undefined && notMine.length) b.foreignProfessions = notMine;
  delete b[LEGACY_TITLES.target];
  delete b[LEGACY_TITLES.stop];
  delete b[LEGACY.others];
  delete b[LEGACY.junior];
  delete b[LEGACY_GRADE];
  return b;
}

export const ROLE_LABEL: Record<keyof Role, string> = {
  name: 'Роль',
  roles: 'Роли и грейды',
  foreignProfessions: 'Чужие профессии',
  memoRules: 'Особые правила',
  hiringManagers: 'Нанимающий менеджер',
  hiringManagerQueries: 'Поиск нанимающего менеджера',
  skillGroups: 'Группы навыков в резюме',
};

export function gradeCellText(c: GradeCell): string {
  return `${c.fits ? 'подходит' : 'не подходит'}${c.condition ? `, ${c.condition}` : ''}`;
}

export function roleRowText(row: RoleRow): string {
  const aliases = row.aliases.length ? ` (также: ${row.aliases.join(', ')})` : '';
  return `${row.name}${aliases}: ${GRADES.map((g) => `${GRADE_LABEL[g]} — ${gradeCellText(row.grades[g])}`).join('; ')}`;
}

export function rolesDiff(was: RoleRow[], will: RoleRow[]): string | null {
  const key = (r: RoleRow) => r.name.toLowerCase();
  const before = new Map(was.map((r) => [key(r), r]));
  const after = new Set(will.map(key));
  const parts: string[] = [];
  for (const row of will) {
    const old = before.get(key(row));
    if (!old) parts.push(`+ ${roleRowText(row)}`);
    else if (roleRowText(old) !== roleRowText(row)) parts.push(`${roleRowText(old)} → ${roleRowText(row)}`);
  }
  for (const row of was) if (!after.has(key(row))) parts.push(`− ${row.name}`);
  return parts.length ? parts.join(' | ') : null;
}

export function roleValue(r: Role, key: keyof Role): string {
  if (key === 'roles') return r.roles.length ? r.roles.map(roleRowText).join(' | ') : '—';
  const v = r[key];
  if (Array.isArray(v)) return v.length ? v.join(key === 'memoRules' ? '; ' : ', ') : '—';
  return (v as string) || '—';
}

export const roleIsEmpty = (r: Role): boolean => JSON.stringify(r) === JSON.stringify(DEFAULT_ROLE);

export function roleForAgent(r: Role): Record<string, unknown> {
  return {
    name: r.name,
    roles: r.roles.map((row) => ({
      id: row.id,
      name: row.name,
      aliases: row.aliases,
      grades: Object.fromEntries(GRADES.map((g) => [g, gradeCellText(row.grades[g])])),
    })),
    foreignProfessions: r.foreignProfessions,
    memoRules: r.memoRules,
    hiringManagers: r.hiringManagers,
    hiringManagerQueries: r.hiringManagerQueries,
    skillGroups: r.skillGroups,
  };
}

export const GRADES_MARK = '{{грейды}}';
export const FOREIGN_MARK = '{{чужие профессии}}';
export const ROLE_RULES_MARK = '{{правила роли}}';

export function renderRoles(r: Role): string {
  if (!r.roles.length) return 'Таблица ролей соискателя не задана: роль и грейд не оценивай.';
  return r.roles.map((row) => `- ${roleRowText(row)}.`).join('\n');
}

export function withRole(text: string, r: Role): string {
  return text
    .split(FOREIGN_MARK)
    .join(r.foreignProfessions.length ? ` (${r.foreignProfessions.join(', ')})` : '')
    .split(ROLE_RULES_MARK)
    .join(r.memoRules.length ? `Особые правила соискателя: ${r.memoRules.join('; ')}.` : 'Особых правил у соискателя нет.')
    .split(GRADES_MARK)
    .join(renderRoles(r));
}
