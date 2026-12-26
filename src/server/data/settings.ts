import type { Db } from '../db.ts';
import type { Settings, WorkerPause } from '../../shared/types.ts';
import { DEFAULT_SETTINGS, PAUSE_REASONS } from '../../shared/types.ts';
import { sanitizeConditions } from '../../shared/conditions.ts';
import { sanitizeFilters } from '../../shared/filters.ts';
import type { Filter, LinkedinFilter } from '../../shared/filters.ts';
import { RESUME_LANGS } from '../../shared/resume.ts';
import type { ResumeHeader } from '../../shared/resume.ts';
import { nextStyle, styleOf } from '../../shared/resume-style.ts';
import { CONTACT_FIELDS, sanitizeOnboarding } from '../../shared/setup.ts';
import type { ResumeFileInfo } from '../../shared/setup.ts';
import { sanitizeRole, upgradeRole, withRoleIds } from '../../shared/role.ts';
import type { Role } from '../../shared/role.ts';
import { booleanOrNull, isRecord, listOf, numberOrNull, oneOf, orNull, readable, record, strings, text } from '../../shared/read.ts';
import { one, run, text as column } from './sql.ts';
import { hasVacancies } from './vacancies.ts';

/** Битый JSON — ошибка, а не «настроек нет»: иначе следующая запись стёрла бы их значениями по умолчанию. */
export function getSetting(db: Db, key: string): unknown {
  const row = one(db, 'SELECT value FROM settings WHERE key = ?', key);
  return row ? JSON.parse(column(row, 'value')) : undefined;
}

export function setSetting(db: Db, key: string, value: unknown): void {
  if (value === undefined) run(db, 'DELETE FROM settings WHERE key = ?', key);
  else run(db, 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
}

function legacyLinkedinFilter(value: unknown): Omit<LinkedinFilter, 'id'> | null {
  const s = record(value);
  const geoId = typeof s.geoId === 'number' ? String(s.geoId) : text(s.geoId);
  if (typeof s.keywords !== 'string' || !/^\d+$/.test(geoId)) return null;
  const on = s.enabled !== false;
  return {
    source: 'linkedin', roleIds: [], keywords: s.keywords, place: { kind: 'other', label: text(s.label) }, remote: s.remote === true, level: null,
    approved: on, enabled: on, reset: null, countryFlagged: false, geoId, feed: null,
  };
}

const legacyLinkedinFilters = (searches: unknown): Filter[] => readable(searches, legacyLinkedinFilter).map((filter, i) => ({ id: `f${i + 1}`, ...filter }));

/** Роль из базы или журнала правок; прежний вид переводится в нынешний. */
export function readRole(stored: unknown, legacyExtra?: unknown): Role {
  const role = { ...DEFAULT_SETTINGS.role, ...sanitizeRole(upgradeRole(stored, legacyExtra)) };
  return { ...role, roles: withRoleIds(role.roles, role.roles) };
}

/** Шапка резюме из базы или формы: чего нет — пустая строка. */
export function readHeader(value: unknown): ResumeHeader | null {
  if (!isRecord(value)) return null;
  const line = (field: keyof ResumeHeader) => text(value[field]).trim();
  return {
    name: line('name'), city: line('city'), email: line('email'), phone: line('phone'), linkedin: line('linkedin'), telegram: line('telegram'),
    availability: line('availability'), languages: line('languages'), education: line('education'),
  };
}

function readHeaders(value: unknown): Settings['resumeHeaders'] {
  const { en, ru } = record(value);
  return { en: readHeader(en), ru: readHeader(ru) };
}

function readResumeFile(value: unknown): ResumeFileInfo | null {
  const { fileName, lang: storedLang, pages, uploadedAt } = record(value);
  const lang = oneOf(RESUME_LANGS, storedLang);
  return typeof fileName === 'string' && lang ? { fileName, lang, pages: numberOrNull(pages), uploadedAt: text(uploadedAt) } : null;
}

function readWorkHours(value: unknown): Settings['workHours'] | null {
  const hours = record(value);
  const days = listOf(hours.days, numberOrNull);
  const from = numberOrNull(hours.from);
  const to = numberOrNull(hours.to);
  return days && from !== null && to !== null ? { days, from, to } : null;
}

const readFeeds = (value: unknown): Settings['hirifyLegacyFeeds'] => (value === 'all' ? value : Array.isArray(value) ? readable(value, numberOrNull) : null);

export function getSettings(db: Db): Settings {
  const { linkedinSearches, hirifyFeedIds, ...stored } = record(getSetting(db, 'settings'));
  const beforeFilters = stored.filters === undefined;
  const migrate = beforeFilters && (linkedinSearches !== undefined || hirifyFeedIds !== undefined) && hasVacancies(db);
  const read = <K extends keyof Settings>(key: K, parse: (value: unknown) => Settings[K] | null): Settings[K] => parse(stored[key]) ?? DEFAULT_SETTINGS[key];
  const known: Settings = {
    autoContinue: read('autoContinue', booleanOrNull),
    perWindowCap: stored.perWindowCap === null ? null : read('perWindowCap', numberOrNull),
    concurrency: read('concurrency', numberOrNull),
    claudeModel: read('claudeModel', orNull),
    claudeEffort: read('claudeEffort', orNull),
    profileText: read('profileText', orNull),
    enabledSources: strings(stored.enabledSources),
    hirifyLegacyFeeds: beforeFilters ? (migrate ? (readFeeds(hirifyFeedIds) ?? 'all') : null) : readFeeds(stored.hirifyLegacyFeeds),
    hirifyMaxReads: read('hirifyMaxReads', numberOrNull),
    filters: migrate ? legacyLinkedinFilters(linkedinSearches) : sanitizeFilters(stored.filters),
    linkedinLoggedIn: read('linkedinLoggedIn', booleanOrNull),
    linkedinMaxReads: read('linkedinMaxReads', numberOrNull),
    prefilterModel: read('prefilterModel', orNull),
    prefilterEffort: read('prefilterEffort', orNull),
    maxAgeDays: read('maxAgeDays', numberOrNull),
    emailMaxChars: read('emailMaxChars', numberOrNull),
    telegramMaxChars: read('telegramMaxChars', numberOrNull),
    linkedinMaxChars: read('linkedinMaxChars', numberOrNull),
    messageModel: read('messageModel', orNull),
    messageEffort: read('messageEffort', orNull),
    contactSearchModel: read('contactSearchModel', orNull),
    contactSearchEffort: read('contactSearchEffort', orNull),
    agentModel: read('agentModel', orNull),
    agentEffort: read('agentEffort', orNull),
    agentHistoryLimit: read('agentHistoryLimit', numberOrNull),
    timeZone: read('timeZone', orNull),
    workHours: read('workHours', readWorkHours),
    conditions: sanitizeConditions(stored.conditions),
    role: readRole(stored.role, record(stored.conditions).extra),
    resumeHeaders: read('resumeHeaders', readHeaders),
    resumeFile: readResumeFile(stored.resumeFile),
    contactsManual: readable(stored.contactsManual, (field) => oneOf(CONTACT_FIELDS, field)),
    onboarding: sanitizeOnboarding(stored.onboarding),
    resumeStyle: nextStyle(styleOf(null), record(stored.resumeStyle)),
    resumeModel: read('resumeModel', orNull),
    resumeEffort: read('resumeEffort', orNull),
    resumeDir: orNull(stored.resumeDir),
    resumeRules: strings(stored.resumeRules),
    messageRules: strings(stored.messageRules),
    resumeSummaryMaxChars: read('resumeSummaryMaxChars', numberOrNull),
  };
  // Незнакомые поля остаются как есть и уходят в базу со следующей записью: их могла добавить более новая версия.
  return { ...DEFAULT_SETTINGS, ...stored, ...known };
}

export function updateSettings(db: Db, patch: Partial<Settings>): Settings {
  const next = { ...getSettings(db), ...patch };
  setSetting(db, 'settings', next);
  return next;
}

export interface WorkerPersisted {
  pause: WorkerPause | null;
  waitingForCheck: boolean;
  windowStart: string | null;
  windowCount: number;
}

function readPause(value: unknown): WorkerPause | null {
  const { reason: storedReason, resetAt } = record(value);
  const reason = oneOf(PAUSE_REASONS, storedReason);
  return reason && { reason, resetAt: orNull(resetAt) };
}

export function getWorkerState(db: Db): WorkerPersisted {
  const { pause, waitingForCheck, windowStart, windowCount } = record(getSetting(db, 'worker'));
  return { pause: readPause(pause), waitingForCheck: waitingForCheck === true, windowStart: orNull(windowStart), windowCount: numberOrNull(windowCount) ?? 0 };
}

export function setWorkerState(db: Db, state: WorkerPersisted): void {
  setSetting(db, 'worker', state);
}
