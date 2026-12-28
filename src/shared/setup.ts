import type { Conversation, HirifyTrouble, ProximityEntry } from './types.ts';
import type { Filter, FilterSource } from './filters.ts';
import type { Role } from './role.ts';
import type { Conditions } from './conditions.ts';
import { numberOrNull, oneOf, orNull, readable, record, text } from './read.ts';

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

export const STEP_BUTTON: Record<OnbStep, string> = {
  resume: 'Контакты верны, дальше',
  role: 'Роль готова, дальше',
  did: 'Список верен, дальше',
  didnt: 'Отметки верны, дальше',
  conditions: 'Условия верны, дальше',
  sources: 'Закончить настройку',
};

export const hasAgent = (step: OnbStep): boolean => step !== 'resume';

export interface StepState {
  closed: boolean;
  stale: boolean;
  greeted: boolean;
}

export interface Requirement {
  n: number;
  text: string;
  mark: RequirementMark | null;
}
const REQUIREMENT_MARKS = ['did', 'similar', 'didnt'] as const;
export type RequirementMark = (typeof REQUIREMENT_MARKS)[number];
export const MARK_LABEL: Record<RequirementMark, string> = { did: 'делал', similar: 'похожее', didnt: 'не делал' };

export const TURN_REASONS = ['reply', 'confirmed', 'open', 'stale', 'checked', 'connected'] as const;
export type TurnReason = (typeof TURN_REASONS)[number];

export interface Onboarding {
  done: boolean;
  doneAt: string | null;
  started: boolean;
  openStep: OnbStep;
  steps: Record<OnbStep, StepState>;
  requirements: Requirement[];
  unanswered: Partial<Record<OnbStep, TurnReason>>;
}

function readSteps(value: unknown): Record<OnbStep, StepState> {
  const steps = record(value);
  const read = (step: OnbStep): StepState => {
    const { closed, stale, greeted } = record(steps[step]);
    return { closed: closed === true, stale: stale === true, greeted: greeted === true };
  };
  return { resume: read('resume'), role: read('role'), did: read('did'), didnt: read('didnt'), conditions: read('conditions'), sources: read('sources') };
}

export const DEFAULT_ONBOARDING: Onboarding = {
  done: false,
  doneAt: null,
  started: false,
  openStep: 'resume',
  steps: readSteps(null),
  requirements: [],
  unanswered: {},
};

function readUnanswered(value: unknown): Onboarding['unanswered'] {
  const asked = record(value);
  const unanswered: Onboarding['unanswered'] = {};
  for (const step of ONB_STEPS) {
    const reason = oneOf(TURN_REASONS, asked[step]);
    if (reason) unanswered[step] = reason;
  }
  return unanswered;
}

function readRequirement(value: unknown): Requirement | null {
  const r = record(value);
  const n = numberOrNull(r.n);
  const line = text(r.text).trim();
  return n !== null && Number.isInteger(n) && line ? { n, text: line, mark: oneOf(REQUIREMENT_MARKS, r.mark) } : null;
}

export function sanitizeOnboarding(raw: unknown): Onboarding {
  const o = record(raw);
  const next: Onboarding = {
    done: o.done === true,
    doneAt: orNull(o.doneAt),
    started: o.started === true,
    openStep: oneOf(ONB_STEPS, o.openStep) ?? 'resume',
    steps: readSteps(o.steps),
    requirements: readable(o.requirements, readRequirement),
    unanswered: readUnanswered(o.unanswered),
  };
  if (ONB_STEPS.indexOf(next.openStep) > ONB_STEPS.indexOf(farStep(next))) next.openStep = farStep(next);
  return next;
}

export const setupPassed = (onboarding: Onboarding, hasVacancies: boolean): boolean => onboarding.done || hasVacancies;

export function farStep(onboarding: Onboarding): OnbStep {
  return ONB_STEPS.find((s) => !onboarding.steps[s].closed) ?? 'sources';
}

export const stepAvailable = (onboarding: Onboarding, step: OnbStep): boolean => ONB_STEPS.indexOf(step) <= ONB_STEPS.indexOf(farStep(onboarding));

export interface StepFacts {
  hasResume: boolean;
  roles: number;
  rolesWithGrade: number;
  foreign: number;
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

export function canClose(step: OnbStep, f: StepFacts): boolean {
  if (step === 'resume') return f.hasResume;
  if (step === 'role') return f.rolesWithGrade > 0;
  if (step === 'did') return f.have > 0;
  if (step === 'conditions') return f.languages > 0;
  if (step === 'sources') return f.approved > 0;
  return true;
}

export function closeBlocker(step: OnbStep, f: StepFacts): string | null {
  if (canClose(step, f)) return null;
  if (step === 'resume') return 'Сначала загрузите резюме';
  if (step === 'role') return 'Нужна хотя бы одна роль с хотя бы одним грейдом';
  if (step === 'did') return 'Нужна хотя бы одна запись';
  if (step === 'conditions') return 'Нужен хотя бы один язык — назовите его агенту';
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

export const WELCOME =
  'Приложение ищет вакансии, оценивает их по вашему опыту и готовит отклики. Настройка — шесть шагов: резюме, роль, опыт (два шага), условия, источники. Начните с резюме: текст из файла достаёт само приложение, контакты модели не уходят.';

export interface ResumeContacts {
  name: string;
  email: string;
  phone: string;
  linkedin: string;
  telegram: string;
}

export const CONTACT_FIELDS: (keyof ResumeContacts)[] = ['name', 'email', 'phone', 'linkedin', 'telegram'];

export interface ResumeUploadBrief {
  id: string;
  fileName: string;
  kind: 'pdf' | 'docx' | 'text';
  lang: 'en' | 'ru';
  found: ResumeContacts;
  chars: number;
  pages: number | null;
  warning: string | null;
  kept: Record<'en' | 'ru', Partial<ResumeContacts>>;
}

export interface FilterNumbers {
  found: number;
  kept: number;
  notRole: number;
  notGrade: number;
}

export interface ResumeFileInfo {
  fileName: string;
  lang: 'en' | 'ru';
  pages: number | null;
  uploadedAt: string;
}

export interface FilterRow {
  filter: Filter;
  title: string;
  state: 'new' | 'checking' | 'checked' | 'approved';
  numbers: (FilterNumbers & { truncated: boolean; stale: boolean }) | null;
  reset: string | null;
  mismatch: string | null;
  noRole: string | null;
  blocked: string | null;
  error: string | null;
}

export const MAX_RESUME_MB = 15;
export const RESUME_SAID = 'Моё резюме из файла, контакты убраны приложением:';
export const MAX_TRANSCRIPT_MB = 8;

export interface OnboardingView {
  passed: boolean;
  openStep: OnbStep;
  far: OnbStep;
  steps: { id: OnbStep; title: string; closed: boolean; available: boolean; summary: string; canClose: boolean; blocker: string | null }[];
  conversation: Conversation | null;
  thinking: boolean;
  agentFailed: boolean;
  resume: ResumeFileInfo | null;
  contacts: ResumeContacts;
  role: Role;
  records: { n: number; section: string; subject: string; evidence: string | null }[];
  requirements: Requirement[];
  conditions: Conditions;
  rules: string[];
  check: { running: boolean; pending: number };
  sources: Record<FilterSource, boolean>;
  linkedinWindow: boolean;
  hirifyTrouble: HirifyTrouble | null;
  filters: FilterRow[];
  now: string;
}

export const MAP_SECTIONS = ['Общее', 'Навыки', 'Инструменты', 'Домены'];
export const REQUIREMENTS_SECTION = 'Частые требования';

export function haveList(entries: ProximityEntry[]): { n: number; section: string; entry: ProximityEntry }[] {
  const own = entries.filter((e) => e.level === 'have' && e.section !== REQUIREMENTS_SECTION);
  const order = (e: ProximityEntry) => {
    const i = MAP_SECTIONS.indexOf(e.section ?? '');
    return i < 0 ? MAP_SECTIONS.length : i;
  };
  return [...own].sort((a, b) => order(a) - order(b) || a.id - b.id).map((entry, i) => ({ n: i + 1, section: entry.section ?? 'Прочее', entry }));
}
