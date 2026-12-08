// Первичная настройка, этап 1 (22, разделы 3–5; 25): отдельный экран по шагам. Здесь — шаги, их состояние и правила
// закрытия, общие для сервера и экрана. Дальний шаг, доступность и итог шага не хранятся — вычисляются (25, раздел 3.3).

import type { Conversation, ProximityEntry } from './types.ts';
import type { Filter, FilterSource } from './filters.ts';
import type { Role } from './role.ts';
import type { Conditions } from './conditions.ts';

export const ONB_STEPS = ['resume', 'role', 'did', 'didnt', 'conditions', 'sources'] as const;
export type OnbStep = (typeof ONB_STEPS)[number];

export const STEP_TITLE: Record<OnbStep, string> = {
  resume: 'Резюме',
  role: 'Роль',
  did: 'Опыт: что делали',
  didnt: 'Опыт: чего не делали',
  conditions: 'Условия',
  sources: 'Источники',
};

export const STEP_HINT: Record<OnbStep, string> = {
  resume: 'текст и контакты, без модели',
  role: 'какие вакансии ваши и на каких грейдах',
  did: 'один список, один ответ',
  didnt: 'частые требования к вашим ролям',
  conditions: 'языки, страны, особые правила',
  sources: 'настроить фильтры и посмотреть, что по ним приходит',
};

/** Кнопка, которой соискатель закрывает шаг (25 FL-01). */
export const STEP_BUTTON: Record<OnbStep, string> = {
  resume: 'Контакты верны, дальше',
  role: 'Роль готова, дальше',
  did: 'Список верен, дальше',
  didnt: 'Отметки верны, дальше',
  conditions: 'Условия верны, дальше',
  sources: 'Закончить настройку',
};

/** Шаги, у которых есть разговор с агентом; у шага «Резюме» его нет. */
export const hasAgent = (step: OnbStep): boolean => step !== 'resume';

export interface StepState {
  /** Соискатель закрыл шаг кнопкой; снимается приложением, когда обязательное для шага перестало выполняться. */
  closed: boolean;
  /** Ранний шаг правили после того, как этот был закрыт: агент скажет о сверке, когда шаг откроют (25 FL-02). */
  stale: boolean;
  /** Агент уже начал разговор шага. */
  greeted: boolean;
}

/** Частое требование шага «Опыт: чего не делали» (25, раздел 3.3). */
export interface Requirement {
  n: number;
  text: string;
  mark: RequirementMark | null;
}
export type RequirementMark = 'did' | 'similar' | 'didnt';
export const MARK_LABEL: Record<RequirementMark, string> = { did: 'делал', similar: 'похожее', didnt: 'не делал' };

export interface Onboarding {
  /** Соискатель нажал «Закончить настройку»; ставится один раз, не снимается (25 FL-07). */
  done: boolean;
  doneAt: string | null;
  /** Шаг «Резюме» закрывался хотя бы раз: до этого ничего не сохраняется. */
  started: boolean;
  /** Шаг, на котором соискатель остановился. */
  openStep: OnbStep;
  steps: Record<OnbStep, StepState>;
  requirements: Requirement[];
}

const freshStep = (): StepState => ({ closed: false, stale: false, greeted: false });
export const DEFAULT_ONBOARDING: Onboarding = {
  done: false,
  doneAt: null,
  started: false,
  openStep: 'resume',
  steps: Object.fromEntries(ONB_STEPS.map((s) => [s, freshStep()])) as Record<OnbStep, StepState>,
  requirements: [],
};

export function sanitizeOnboarding(raw: unknown): Onboarding {
  const o = (raw ?? {}) as Partial<Onboarding>;
  const steps = Object.fromEntries(
    ONB_STEPS.map((s) => {
      const st = (o.steps?.[s] ?? {}) as Partial<StepState>;
      return [s, { closed: st.closed === true, stale: st.stale === true, greeted: st.greeted === true }];
    }),
  ) as Record<OnbStep, StepState>;
  const requirements = (Array.isArray(o.requirements) ? o.requirements : [])
    .filter((r) => r && Number.isInteger(r.n) && typeof r.text === 'string' && r.text.trim())
    .map((r) => ({ n: r.n, text: r.text.trim(), mark: r.mark === 'did' || r.mark === 'similar' || r.mark === 'didnt' ? r.mark : null }));
  const next: Onboarding = {
    done: o.done === true,
    doneAt: typeof o.doneAt === 'string' ? o.doneAt : null,
    started: o.started === true,
    openStep: ONB_STEPS.includes(o.openStep as OnbStep) ? (o.openStep as OnbStep) : 'resume',
    steps,
    requirements,
  };
  // Открытый шаг — не дальше дальнего.
  if (ONB_STEPS.indexOf(next.openStep) > ONB_STEPS.indexOf(farStep(next))) next.openStep = farStep(next);
  return next;
}

/** Настройка считается пройденной: нажата «Закончить настройку» или в базе уже есть вакансии — профиль настроен по-старому (25 FL-07). */
export const setupPassed = (onboarding: Onboarding, hasVacancies: boolean): boolean => onboarding.done || hasVacancies;

/** Дальний шаг — первый незакрытый по порядку: до него соискатель дошёл (25 FL-01). */
export function farStep(onboarding: Onboarding): OnbStep {
  return ONB_STEPS.find((s) => !onboarding.steps[s].closed) ?? 'sources';
}

/** Шаг можно открыть: он не дальше дальнего. Шаги после дальнего не открываются, даже если закрыты. */
export const stepAvailable = (onboarding: Onboarding, step: OnbStep): boolean => ONB_STEPS.indexOf(step) <= ONB_STEPS.indexOf(farStep(onboarding));

/** То, по чему решается, можно ли закрыть шаг, и из чего складывается его итог. */
export interface StepFacts {
  hasResume: boolean;
  roles: number;
  rolesWithGrade: number;
  foreign: number;
  /** Записи карты уровня «есть». */
  have: number;
  requirements: number;
  marked: number;
  languages: number;
  anyFormat: number;
  remoteOnly: number;
  rules: number;
  filters: number;
  approved: number;
}

/**
 * Обязательное для закрытия шага (25 FL-01): шаг 1 — загружен файл; шаг 2 — хотя бы одна роль с хотя бы одним грейдом;
 * шаг 3 — хотя бы одна запись карты уровня «есть»; шаги 4 и 5 — всегда; шаг 6 — хотя бы один фильтр «Подходит».
 */
export function canClose(step: OnbStep, f: StepFacts): boolean {
  if (step === 'resume') return f.hasResume;
  if (step === 'role') return f.rolesWithGrade > 0;
  if (step === 'did') return f.have > 0;
  if (step === 'sources') return f.approved > 0;
  return true;
}

/** Чего не хватает, чтобы закрыть шаг, — подпись у недоступной кнопки. */
export function closeBlocker(step: OnbStep, f: StepFacts): string | null {
  if (canClose(step, f)) return null;
  if (step === 'resume') return 'Сначала загрузите резюме';
  if (step === 'role') return 'Нужна хотя бы одна роль с хотя бы одним грейдом';
  if (step === 'did') return 'Нужна хотя бы одна запись';
  return 'Кнопка станет доступна, когда подойдёт хотя бы один фильтр';
}

const plural = (n: number, one: string, few: string, many: string) => {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
};
const count = (n: number, one: string, few: string, many: string) => `${n} ${plural(n, one, few, many)}`;

/** Итог шага одной строкой — под названием шага слева. */
export function stepSummary(step: OnbStep, f: StepFacts): string {
  switch (step) {
    case 'resume':
      return f.hasResume ? 'файл загружен' : 'текст и контакты';
    case 'role':
      return f.roles ? `${count(f.roles, 'роль', 'роли', 'ролей')}${f.foreign ? `, ${count(f.foreign, 'чужая профессия', 'чужие профессии', 'чужих профессий')}` : ''}` : 'роли и грейды';
    case 'did':
      return f.have ? count(f.have, 'запись', 'записи', 'записей') : 'записи из резюме';
    case 'didnt':
      return f.requirements ? `отмечено ${f.marked} из ${f.requirements}` : 'частые требования';
    case 'conditions':
      return f.languages || f.anyFormat || f.remoteOnly || f.rules
        ? `${count(f.languages, 'язык', 'языка', 'языков')}, страны: ${f.remoteOnly} и ${f.anyFormat}${f.rules ? `, ${count(f.rules, 'правило', 'правила', 'правил')}` : ''}`
        : 'языки, страны, правила';
    case 'sources':
      return f.filters ? `подходит ${f.approved} из ${f.filters}` : 'фильтры и что по ним приходит';
  }
}

/** Приветствие на пустом шаге «Резюме» — пишет приложение, модель не вызывается (25 UC-01). */
export const WELCOME =
  'Приложение ищет вакансии, оценивает их по вашему опыту и готовит отклики. Настройка — шесть шагов: резюме, роль, опыт (два шага), условия, источники. Начните с резюме: текст из файла достаёт само приложение, контакты модели не уходят.';

/** Контакты из резюме, найденные приложением без модели (08 ON-04). */
export interface ResumeContacts {
  name: string;
  email: string;
  phone: string;
  linkedin: string;
  telegram: string;
}

/** Загруженное резюме — до подтверждения контактов. */
export interface ResumeUploadBrief {
  id: string;
  fileName: string;
  kind: 'pdf' | 'docx' | 'text';
  lang: 'en' | 'ru';
  found: ResumeContacts;
  chars: number;
  /** Число страниц — у PDF; у DOCX и текста его нет. */
  pages: number | null;
  /** Текста меньше, чем должно быть на таком числе страниц: часть резюме могла оказаться картинкой (25 ER-RES-06). */
  warning: string | null;
  /**
   * Замена резюме (25 UC-06): контакты, которые соискатель раньше вписал руками, — они остаются в поле, а найденное
   * в новом файле показывается рядом. Первая загрузка — пусто.
   */
  manual: Partial<ResumeContacts>;
}

/** Числа проверки фильтра (22, шаг 6): найдено, взято по названию, отсеяно «не роль» и «не грейд». Живут в памяти проверки. */
export interface FilterNumbers {
  found: number;
  kept: number;
  notRole: number;
  notGrade: number;
}

/** Действующее резюме (25, раздел 3.3): что за файл загружен. Сам файл — в папке профиля, текст без контактов — profileText. */
export interface ResumeFileInfo {
  fileName: string;
  lang: 'en' | 'ru';
  pages: number | null;
  uploadedAt: string;
}

/** Строка фильтра на шаге «Источники» — как её показывает экран (25 FL-05). */
export interface FilterRow {
  filter: Filter;
  title: string;
  state: 'new' | 'checking' | 'checked' | 'approved';
  numbers: (FilterNumbers & { truncated: boolean; stale: boolean }) | null;
  /** «!» с причиной сброса: изменена роль или грейд, роль удалена, поиска нет в аккаунте hirify. */
  reset: string | null;
  /** «!» по стране — по состоянию. */
  mismatch: string | null;
  /** Поиск не отнесён ни к одной роли. */
  noRole: string | null;
  /** Почему фильтр нельзя проверить сейчас. */
  blocked: string | null;
  /** Почему он не проверился в последний раз. */
  error: string | null;
}

/** Всё, что экран настройки показывает, — одним ответом сервера. */
export interface OnboardingView {
  passed: boolean;
  openStep: OnbStep;
  far: OnbStep;
  steps: { id: OnbStep; title: string; closed: boolean; available: boolean; summary: string; canClose: boolean; blocker: string | null }[];
  /** Разговор открытого шага; у шага «Резюме» — null. */
  conversation: Conversation | null;
  /** Агент сейчас отвечает на этом шаге. */
  thinking: boolean;
  /** Последнее обращение к агенту не удалось — показывается «Повторить» (25 ER-MOD-01, ER-MOD-03). */
  agentFailed: boolean;
  resume: ResumeFileInfo | null;
  contacts: ResumeContacts;
  /** Таблица ролей и чужие профессии — объект шага «Роль». */
  role: Role;
  /** Записи уровня «есть» — объект шага «Опыт: что делали». */
  records: { n: number; section: string; subject: string; evidence: string | null }[];
  requirements: Requirement[];
  /** Языки и два списка стран — объект шага «Условия»; особые правила — отдельно. */
  conditions: Conditions;
  rules: string[];
  check: { running: boolean; pending: number };
  sources: Record<FilterSource, boolean>;
  linkedinWindow: boolean;
  filters: FilterRow[];
  /** Строка «Что сейчас» на шаге «Источники» — одно следующее действие (25 FL-08). */
  now: string;
}

/** Разделы карты на шаге «Опыт: что делали» (22: «Общее», навыки, инструменты, домены). */
export const MAP_SECTIONS = ['Общее', 'Навыки', 'Инструменты', 'Домены'];
/** Раздел карты для записей из отмеченных частых требований — на шаге «что делали» их нет. */
export const REQUIREMENTS_SECTION = 'Частые требования';

/**
 * Записи шага «Опыт: что делали» — уровень «есть», по разделам, со сквозной нумерацией (25 UC-09). Один порядок для экрана
 * и для агента: «седьмое убери» значит одно и то же.
 */
export function haveList(entries: ProximityEntry[]): { n: number; section: string; entry: ProximityEntry }[] {
  const own = entries.filter((e) => e.level === 'have' && e.section !== REQUIREMENTS_SECTION);
  const order = (e: ProximityEntry) => {
    const i = MAP_SECTIONS.indexOf(e.section ?? '');
    return i < 0 ? MAP_SECTIONS.length : i;
  };
  return [...own].sort((a, b) => order(a) - order(b) || a.id - b.id).map((entry, i) => ({ n: i + 1, section: entry.section ?? 'Прочее', entry }));
}
