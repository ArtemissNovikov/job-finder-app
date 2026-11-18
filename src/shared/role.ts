// «Роль» (06 раздел 6b, RL-01…RL-07): кого ищет соискатель — значения, а не правила и не код.
// Правила оценки — в 06; сюда — названия, грейд, особые правила роли, кто нанимает, группы навыков.

export interface Role {
  /** Как назвать роль одной фразой: «бизнес- и системный аналитик». */
  name: string;
  /** Целевые названия (06 раздел 1): подстроки без учёта регистра. Пусто — отбора по названию нет. */
  targetTitles: string[];
  /** TR-01: стоп-слова названия. */
  stopTitles: string[];
  /** TR-02, PF-02: не брать Junior и стажировки. */
  juniorStop: boolean;
  /** MR-10: профессии, которые по обязанностям — не эта роль. */
  otherProfessions: string[];
  /** Раздел 3: как оценивать грейд — одной-двумя фразами для памятки анализа. */
  gradeRule: string;
  /** Особые правила оценки этой роли — для памятки анализа. */
  memoRules: string[];
  /** BR-10: кто нанимающий менеджер у этой роли — словами. */
  hiringManagers: string;
  /** CR-13: запросы поиска нанимающего менеджера в LinkedIn. */
  hiringManagerQueries: string[];
  /** 19: группы навыков в резюме. */
  skillGroups: string[];
}

/** У нового профиля роль пустая: её задаёт соискатель через агента (RL-02). */
export const DEFAULT_ROLE: Role = {
  name: '',
  targetTitles: [],
  stopTitles: [],
  juniorStop: false,
  otherProfessions: [],
  gradeRule: '',
  memoRules: [],
  hiringManagers: '',
  hiringManagerQueries: [],
  skillGroups: [],
};

const LISTS = ['targetTitles', 'stopTitles', 'otherProfessions', 'memoRules', 'hiringManagerQueries', 'skillGroups'] as const;
const TEXTS = ['name', 'gradeRule', 'hiringManagers'] as const;
/** Названия сравниваются без учёта регистра — хранятся строчными. */
const LOWER: readonly string[] = ['targetTitles', 'stopTitles'];

const strList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? [...new Set(v.map((x) => x.trim()).filter(Boolean))] : null;

/** Проверка правки роли — общая для агента и загрузки из файла; неверные поля отбрасываются. */
export function sanitizeRole(body: unknown): Partial<Role> {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: Partial<Role> = {};
  for (const key of TEXTS) if (typeof b[key] === 'string') patch[key] = (b[key] as string).trim();
  for (const key of LISTS) {
    const list = strList(b[key]);
    if (list) patch[key] = LOWER.includes(key) ? [...new Set(list.map((x) => x.toLowerCase()))] : list;
  }
  if (typeof b.juniorStop === 'boolean') patch.juniorStop = b.juniorStop;
  return patch;
}

export const ROLE_LABEL: Record<keyof Role, string> = {
  name: 'Роль',
  targetTitles: 'Целевые названия',
  stopTitles: 'Не берём (стоп-слова названия)',
  juniorStop: 'Не брать Junior и стажировки',
  otherProfessions: 'Другие профессии',
  gradeRule: 'Грейд',
  memoRules: 'Особые правила оценки',
  hiringManagers: 'Нанимающий менеджер',
  hiringManagerQueries: 'Поиск нанимающего менеджера',
  skillGroups: 'Группы навыков в резюме',
};

/** Значение поля роли строкой — для интерфейса и строки «что изменится». */
export function roleValue(r: Role, key: keyof Role): string {
  const v = r[key];
  if (typeof v === 'boolean') return v ? 'да' : 'нет';
  if (Array.isArray(v)) return v.length ? v.join(key === 'memoRules' ? '; ' : ', ') : '—';
  return v || '—';
}

export const roleIsEmpty = (r: Role): boolean => JSON.stringify(r) === JSON.stringify(DEFAULT_ROLE);

// Метки памятки анализа и инструкции отсева (06 RL-03).
export const OTHER_PROFESSIONS_MARK = '{{другие профессии}}';
export const ROLE_RULES_MARK = '{{правила роли}}';
export const GRADE_MARK = '{{грейд}}';
/** Строка с этой меткой в начале остаётся, только если соискатель не берёт Junior. */
export const JUNIOR_STOP_MARK = '{{если не берём junior}}';

/** Роль — в памятку анализа и инструкцию отсева на месте меток (06 RL-03). */
export function withRole(text: string, r: Role): string {
  return text
    .split('\n')
    .flatMap((line) => {
      if (!line.startsWith(JUNIOR_STOP_MARK)) return [line];
      return r.juniorStop ? [line.slice(JUNIOR_STOP_MARK.length).trimStart()] : [];
    })
    .join('\n')
    .split(OTHER_PROFESSIONS_MARK)
    .join(r.otherProfessions.length ? ` (${r.otherProfessions.join(', ')})` : '')
    .split(ROLE_RULES_MARK)
    .join(r.memoRules.length ? `Особые правила соискателя: ${r.memoRules.join('; ')}.` : 'Особых правил у соискателя нет.')
    .split(GRADE_MARK)
    .join(r.gradeRule || 'Целевой грейд соискателя не задан: по грейду ни гэп, ни стоп-фактор не ставь.');
}
