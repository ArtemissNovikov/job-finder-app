import { listOf, orNull, record } from './read.ts';
import type { ResumeStyle } from './resume-style.ts';

export type ResumeLang = 'en' | 'ru';
export const RESUME_LANGS: ResumeLang[] = ['en', 'ru'];

export interface ResumeHeader {
  name: string;
  city: string;
  email: string;
  phone: string;
  linkedin: string;
  telegram: string;
  availability: string;
  languages: string;
  education: string;
}

export const HEADER_FIELDS: (keyof ResumeHeader)[] = ['name', 'city', 'email', 'phone', 'linkedin', 'telegram', 'availability', 'languages', 'education'];
export const EMPTY_HEADER: ResumeHeader = { name: '', city: '', email: '', phone: '', linkedin: '', telegram: '', availability: '', languages: '', education: '' };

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

export type ChosenPlace = Omit<ResumePlace, 'dates'>;

function readChosenPlace(value: unknown): ChosenPlace | null {
  const { title, company, domain, bullets } = record(value);
  const lines = listOf(bullets, orNull);
  if (typeof title !== 'string' || typeof company !== 'string' || typeof domain !== 'string' || !lines) return null;
  return { title, company, domain, bullets: lines };
}

function readPlace(value: unknown): ResumePlace | null {
  const place = readChosenPlace(value);
  const { dates } = record(value);
  if (!place || typeof dates !== 'string') return null;
  return { title: place.title, company: place.company, domain: place.domain, dates, bullets: place.bullets };
}

function readSkills(value: unknown): ResumeDoc['skills'][number] | null {
  const { group, items } = record(value);
  const names = listOf(items, orNull);
  return typeof group === 'string' && names ? { group, items: names } : null;
}

function readCoverage(value: unknown): ResumeDoc['coverage'][number] | null {
  const { requirement, covered } = record(value);
  return typeof requirement === 'string' && (covered === null || typeof covered === 'string') ? { requirement, covered } : null;
}

export type ResumeChoice = Pick<ResumeDoc, 'summary' | 'skills' | 'coverage'> & { places: ChosenPlace[] };

export function readResumeChoice(value: unknown): ResumeChoice | null {
  const answer = record(value);
  const places = listOf(answer.places, readChosenPlace);
  const skills = listOf(answer.skills, readSkills);
  const coverage = listOf(answer.coverage, readCoverage);
  if (typeof answer.summary !== 'string' || !places || !skills || !coverage) return null;
  return { ...answer, summary: answer.summary, places, skills, coverage };
}

export function readResumeDoc(value: unknown): ResumeDoc | null {
  const { summary, places: rawPlaces, skills: rawSkills, languages = '', education = '', coverage: rawCoverage } = record(value);
  const places = listOf(rawPlaces, readPlace);
  const skills = listOf(rawSkills, readSkills);
  const coverage = listOf(rawCoverage, readCoverage);
  if (typeof summary !== 'string' || typeof languages !== 'string' || typeof education !== 'string' || !places || !skills || !coverage) return null;
  return { summary, places, skills, languages, education, coverage };
}

export const SUMMARY_MAX_CHARS = 350;
const CLICHES = [
  'results-driven', 'passionate', 'detail-oriented', 'team player', 'self-starter', 'go-getter', 'proven track record', 'hard-working',
  'leverag', 'spearhead', 'seamless', 'robust', 'synergy', 'dynamic', 'cutting-edge', 'motivated',
  'ответственн', 'коммуникабельн', 'стрессоустойчив', 'целеустремл', 'командный игрок', 'обладаю', 'имею навыки', 'имею опыт',
];

export const RESUME_RULE_MAX = 300;
export const MESSAGE_RULE_MAX = 600;
export const RULES_MAX = 30;

export function readRules(value: unknown[]): string[] {
  return [...new Set(value.map((r) => (typeof r === 'string' ? r.trim().replace(/\s+/g, ' ') : '')).filter(Boolean))];
}

export function cleanRules(value: unknown, maxLength: number): string[] | null {
  return Array.isArray(value) ? readRules(value).filter((r) => r.length <= maxLength).slice(0, RULES_MAX) : null;
}

export interface SummaryFacts {
  years: number | null;
  numbers: number[];
}

const YEARS = /(?<![\p{L}\d.,])(\d+)\s*\+?[\s-]*(?:years?|yrs?|лет|года?)(?!\p{L})/giu;

const NUMBER = /(?<![\p{L}\d.,/-])(\d{1,3}(?:[ ,\u00a0\u202f]\d{3})+|\d+(?:[.,]\d+)?)(?![\d/])(?:\s?(k|тыс|thousand|m|млн|million|x)(?!\p{L})|(?!\p{L}))/giu;
const TIMES: Record<string, number> = { k: 1e3, тыс: 1e3, thousand: 1e3, m: 1e6, млн: 1e6, million: 1e6 };

function numbersWithText(text: string): { said: string; value: number }[] {
  return [...text.matchAll(NUMBER)].map(([said, digits, unit]) => {
    const plain = /^\d{1,3}(?:[ ,\u00a0\u202f]\d{3})+$/.test(digits) ? digits.replace(/\D/g, '') : digits.replace(',', '.');
    return { said, value: Math.round(Number(plain) * (TIMES[unit?.toLowerCase()] ?? 1) * 100) / 100 };
  });
}

export const numbersIn = (text: string): number[] => [...new Set(numbersWithText(text).map((n) => n.value))];

export function unknownNumbers(summary: string, { years, numbers }: SummaryFacts): string[] {
  const out: string[] = [];
  const over = [...summary.matchAll(YEARS)].filter((m) => years !== null && Number(m[1]) > years).map((m) => `«${m[0].trim()}»`);
  if (over.length) out.push(`стаж больше, чем в ваших историях (полных лет: ${years}): ${over.join(', ')}`);
  const unknown = numbersWithText(summary.replace(YEARS, ' ')).filter((n) => !numbers.includes(n.value)).map((n) => n.said);
  if (unknown.length) out.push(`чисел нет в ваших историях: ${[...new Set(unknown)].join(', ')}`);
  return out;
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

export interface ResumeView {
  lang: ResumeLang;
  style: ResumeStyle;
  status: ResumeStatus;
  missing: string[];
  summaryMaxChars: number;
  summaryFacts: SummaryFacts;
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

// Модель ставит пункты места по релевантности: последний — самый слабый.
export function trimOne(doc: ResumeDoc): ResumeDoc | null {
  let target = -1;
  doc.places.forEach((p, i) => {
    if (p.bullets.length > 1 && (target < 0 || p.bullets.length >= doc.places[target].bullets.length)) target = i;
  });
  const removed = doc.places[target]?.bullets.at(-1);
  if (removed === undefined) return null;
  const start = removed.slice(0, 30);
  return {
    ...doc,
    places: doc.places.map((p, i) => (i === target ? { ...p, bullets: p.bullets.slice(0, -1) } : p)),
    coverage: doc.coverage.map((c) => (c.covered && start.startsWith(c.covered.replace(/…$/, '').slice(0, 30)) ? { ...c, covered: null } : c)),
  };
}
