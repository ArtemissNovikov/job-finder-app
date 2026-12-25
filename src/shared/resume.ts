import type { ResumeStyle } from './resume-style.ts';

export type ResumeLang = 'en' | 'ru';
export const RESUME_LANGS: ResumeLang[] = ['en', 'ru'];

/** Шапка резюме (19 RS-05): только в базе, в модель не передаётся (NFR-35). */
export interface ResumeHeader {
  name: string;
  city: string;
  email: string;
  phone: string;
  linkedin: string;
  telegram: string;
  availability: string;
  /** Строки «Языки» и «Образование» (19 RS-14, RS-15): постоянные, модель их не пишет. Образование может быть пустым. */
  languages: string;
  education: string;
}

export const HEADER_FIELDS: (keyof ResumeHeader)[] = ['name', 'city', 'email', 'phone', 'linkedin', 'telegram', 'availability', 'languages', 'education'];

export interface ResumePlace {
  title: string;
  company: string;
  domain: string;
  dates: string;
  bullets: string[];
}

export interface ResumeDoc {
  summary: string;
  places: ResumePlace[];
  skills: { group: string; items: string[] }[];
  languages: string;
  education: string;
  coverage: { requirement: string; covered: string | null }[];
}

/** 19 RS-06: сводка не длиннее 350 символов и без штампов — проверка без модели, только предупреждение. */
export const SUMMARY_MAX_CHARS = 350;
const CLICHES = [
  'results-driven', 'passionate', 'detail-oriented', 'team player', 'self-starter', 'go-getter', 'proven track record', 'hard-working',
  'leverag', 'spearhead', 'seamless', 'robust', 'synergy', 'dynamic', 'cutting-edge', 'motivated',
  'ответственн', 'коммуникабельн', 'стрессоустойчив', 'целеустремл', 'командный игрок', 'обладаю', 'имею навыки', 'имею опыт',
];

export function cleanRules(value: unknown, maxLength = 300): string[] | null {
  if (!Array.isArray(value)) return null;
  const rules = value.map((r) => (typeof r === 'string' ? r.trim().replace(/\s+/g, ' ') : '')).filter((r) => r && r.length <= maxLength);
  return [...new Set(rules)].slice(0, 30);
}

export function summaryWarnings(summary: string, max = SUMMARY_MAX_CHARS): string[] {
  const out: string[] = [];
  const length = summary.trim().length;
  if (length > max) out.push(`длиннее ${max} символов (${length})`);
  const found = CLICHES.filter((c) => new RegExp(`(^|[^\\p{L}])${c}`, 'iu').test(summary));
  if (found.length) out.push(`штампы: ${found.map((c) => `«${c}»`).join(', ')}`);
  return out;
}

export type ResumeStatus = 'not_applicable' | 'missing' | 'none' | 'building' | 'ready' | 'error';

/** Состояние блока «Резюме» (08 TP-3b, «Состояния блока»): одно резюме на вакансию, на языке вакансии (RV-03). */
export interface ResumeView {
  lang: ResumeLang;
  style: ResumeStyle;
  status: ResumeStatus;
  missing: string[];
  summaryMaxChars: number;
  header: ResumeHeader | null;
  draft: {
    id: number;
    doc: ResumeDoc;
    edited: boolean;
    stale: boolean;
    createdAt: string;
  } | null;
  history: { index: number; total: number; canUndo: boolean; canRedo: boolean };
  error: string | null;
}

export const RESUME_LABEL = {
  en: { summary: 'Professional summary', experience: 'Experience', skills: 'Skills', languages: 'Languages', education: 'Education', present: 'Present' },
  ru: { summary: 'О себе', experience: 'Опыт работы', skills: 'Навыки', languages: 'Языки', education: 'Образование', present: 'по настоящее время' },
} as const;

/**
 * RV-05: убрать один наименее релевантный пункт — последний у места с наибольшим числом пунктов (при равенстве — у более
 * раннего места); у каждого места остаётся хотя бы один. Модель ставит пункты места по релевантности, поэтому последний — слабейший.
 */
export function trimOne(doc: ResumeDoc): ResumeDoc | null {
  let target = -1;
  doc.places.forEach((p, i) => {
    if (p.bullets.length > 1 && (target < 0 || p.bullets.length >= doc.places[target].bullets.length)) target = i;
  });
  if (target < 0) return null;
  const removed = doc.places[target].bullets.at(-1)!;
  const start = removed.slice(0, 30);
  return {
    ...doc,
    places: doc.places.map((p, i) => (i === target ? { ...p, bullets: p.bullets.slice(0, -1) } : p)),
    coverage: doc.coverage.map((c) => (c.covered && start.startsWith(c.covered.replace(/…$/, '').slice(0, 30)) ? { ...c, covered: null } : c)),
  };
}

/** Правило сообщений может быть длиннее правила резюме: в нём бывает готовая формулировка (16 MS-01). */
export const MESSAGE_RULE_MAX = 600;
