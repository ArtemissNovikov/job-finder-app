import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { ApplicationRow, ApplyWarning, Channel, ContactType, StatusEvent, VacancyCard, VacancyStatus, Verdict } from '../shared/types.ts';
import { ACTIVE_STATUSES, AFTER_APPLY_STATUSES, FINISHED_STATUSES, RECHECK_STATUSES, VERDICTS, VERDICT_LABEL, verdictStatus } from '../shared/types.ts';
import * as repo from './repo.ts';
import { daysSince, ddmm } from '../shared/time.ts';
import { normalizeCompany, normalizeText } from './dedup.ts';
import { mapHashOf } from './profile.ts';

export { markRejectedSeen, markVacancySeen as markSeen, messagesOf, saveMessage } from './repo.ts';

const now = () => new Date().toISOString();
const DAY_MS = 86_400_000;
export const IGNORE_AFTER_DAYS = 14;

export class ActionError extends Error {}

function vacancy(db: Db, id: number): repo.VacancyState {
  const state = repo.vacancyState(db, id);
  if (!state) throw new ActionError('вакансия не найдена');
  return state;
}

export function skip(db: Db, id: number): void {
  const v = vacancy(db, id);
  if (v.status !== 'to_decide') throw new ActionError('пропустить можно только вакансию «К решению»');
  repo.moveStatus(db, id, { actor: 'user', status: 'skipped', note: null, at: now() });
}

const DISAGREED = 'не согласен';
const WROTE = 'написали ';

export interface Disagreed {
  disagreementId: number;
  /** Событие переезда; вакансия осталась на месте — null. */
  statusEvent: number | null;
}

export function disagree(db: Db, id: number, correct: Verdict, comment: string | null): Disagreed {
  const v = vacancy(db, id);
  if (!VERDICTS.includes(correct)) throw new ActionError('неизвестный вердикт');
  const status = verdictStatus(correct);
  const moves = v.statusOwner === 'system' && RECHECK_STATUSES.includes(v.status);
  return transaction(db, () => {
    const at = now();
    const disagreementId = repo.addDisagreement(db, id, { system: v.verdict, correct }, comment, at);
    const note = `${DISAGREED}: правильный вердикт — ${VERDICT_LABEL[correct]}`;
    const statusEvent = moves ? repo.moveStatus(db, id, { actor: 'user', status, note, at }) : null;
    return { disagreementId, statusEvent };
  });
}

/** Убрать событие истории. Последнее — вместе со статусом; после него статус уже меняли — он остаётся. */
export function undoStatusEvent(db: Db, id: number, eventId: number): void {
  if (repo.lastStatusEvent(db, id) === eventId) undoLastStatus(db, id);
  else repo.removeEvent(db, id, eventId);
}

export function undoLastStatus(db: Db, id: number): void {
  const events = repo.statusHistory(db, id);
  const last = events.pop();
  const previous = events.at(-1);
  if (!last || !previous || last.actor !== 'user') throw new ActionError('нечего отменять');
  const wasApplication = AFTER_APPLY_STATUSES.includes(previous.status);
  transaction(db, () => {
    repo.returnStatus(db, id, last.id, { status: previous.status, owner: previous.actor === 'user' || wasApplication ? 'user' : 'system' });
    // Отмена несогласия убирает и его запись журнала (BR-09), иначе она испортит M-01, M-02.
    if (last.note?.startsWith(DISAGREED)) repo.deleteDisagreementAt(db, id, last.at);
    // Отмена отклика убирает и то, что записал шаг «Я откликнулся» или ручной перевод в отклик: контакты, канал, время контакта.
    if (AFTER_APPLY_STATUSES.includes(last.status) && !wasApplication) {
      repo.deleteContactsSince(db, id, last.at);
      repo.setApplication(db, id, null, null);
    } else if (last.note?.startsWith(WROTE)) {
      repo.deleteContactAt(db, id, last.at);
      repo.setLastContact(db, id, lastContactAt(events), now());
    }
  });
}

/** Время последнего «написали», а без них — самого отклика. */
function lastContactAt(events: StatusEvent[]): string | null {
  return events.reduce<string | null>((at, e) => {
    if (!AFTER_APPLY_STATUSES.includes(e.status)) return null;
    return at === null || e.note?.startsWith(WROTE) ? e.at : at;
  }, null);
}

export function normalizeContact(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/^(t\.me|telegram\.me)\//, '')
    .replace(/^linkedin\.com\/in\//, '')
    .replace(/^mailto:/, '')
    .replace(/^@/, '')
    .replace(/\/+$/, '');
}

interface NewContact {
  type: ContactType;
  value: string;
  name?: string | null;
}

function insertContacts(db: Db, id: number, contacts: NewContact[], at: string): void {
  for (const { type, value, name } of contacts) {
    if (!value.trim()) continue;
    repo.insertContact(db, id, { type, value: value.trim(), normalized: normalizeContact(value), name: name?.trim() || null, createdAt: at });
  }
}

/** Канал отклика — по публикатору из анализа (D-10, 2026-11-03): соискатель его не выбирает; неизвестно — null. */
export function channelOf(publisher: string | null | undefined): Channel | null {
  if (publisher === 'employer') return 'direct';
  if (publisher === 'agency') return 'agency';
  return null;
}

function startApplication(db: Db, id: number, at: string): void {
  repo.setApplication(db, id, channelOf(repo.getAnalysisDetails(db, id)?.facts?.publisher), at);
}

export function apply(db: Db, id: number, contacts: NewContact[]): void {
  const v = vacancy(db, id);
  if (v.status !== 'to_decide' && v.status !== 'skipped') throw new ActionError('отклик возможен из «К решению» или «Пропущена»');
  transaction(db, () => {
    // Время одно на всю операцию: контакты отклика и событие статуса должны совпасть, по нему их убирает отмена.
    const at = now();
    insertContacts(db, id, contacts, at);
    startApplication(db, id, at);
    repo.moveStatus(db, id, { actor: 'user', status: 'applied', note: null, at });
  });
}

export function addContact(db: Db, id: number, contact: NewContact): void {
  const v = vacancy(db, id);
  if (!ACTIVE_STATUSES.includes(v.status)) throw new ActionError('контакт добавляется к активному отклику');
  transaction(db, () => {
    const at = now();
    insertContacts(db, id, [contact], at);
    repo.setLastContact(db, id, at, at);
    const note = `${WROTE}${contact.value.trim()}`;
    if (v.status === 'ignored') repo.moveStatus(db, id, { actor: 'user', status: 'applied', note, at });
    else repo.noteEvent(db, id, v.status, note, at);
  });
}

/**
 * Ручная смена статуса (ST-03): любой этап, в том числе исправление ошибки. Из статуса до отклика сразу в «Отклик»
 * или дальше — как «Я откликнулся» без контактов: иначе нет времени контакта и не идёт таймер «Игнора».
 */
export function setStatus(db: Db, id: number, status: VacancyStatus, note: string | null = null): number {
  const v = vacancy(db, id);
  if (status === 'new' || (!AFTER_APPLY_STATUSES.includes(status) && status !== 'skipped' && status !== 'to_decide')) {
    throw new ActionError('такой статус вручную не ставится');
  }
  return transaction(db, () => {
    const at = now();
    if (AFTER_APPLY_STATUSES.includes(status) && !AFTER_APPLY_STATUSES.includes(v.status)) startApplication(db, id, at);
    return repo.moveStatus(db, id, { actor: 'user', status, note, at });
  });
}

/** «Отклик» → «Игнор» через 14 дней без ответа с последнего контакта — единственный системный переход после отклика (ST-01). */
export function sweepIgnored(db: Db, at = new Date()): number {
  const ids = repo.silentApplications(db, new Date(at.getTime() - IGNORE_AFTER_DAYS * DAY_MS).toISOString());
  if (ids.length === 0) return 0;
  transaction(db, () => {
    for (const id of ids) repo.moveStatus(db, id, { actor: 'system', status: 'ignored', note: `${IGNORE_AFTER_DAYS} дней без ответа`, at: at.toISOString() });
  });
  return ids.length;
}

export function applyWarnings(db: Db, id: number, contactValues: string[] = []): ApplyWarning[] {
  const v = vacancy(db, id);
  const warnings: ApplyWarning[] = [];
  if (v.company) {
    const key = normalizeCompany(v.company);
    const tz = repo.getSettings(db).timeZone;
    for (const o of repo.otherApplications(db, id)) {
      if (normalizeCompany(o.company) !== key) continue;
      // Дата — в поясе соискателя: время хранится в UTC, около полуночи день другой.
      const date = o.appliedAt ? ` от ${ddmm(new Date(o.appliedAt), tz)}` : '';
      warnings.push({ kind: 'company', text: `В ${o.company} уже есть ваш отклик${date}: «${o.title}».` });
    }
  }
  const seen = new Set<string>();
  for (const value of contactValues) {
    const normalized = normalizeContact(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    for (const h of repo.vacanciesWithContact(db, id, normalized)) {
      warnings.push({ kind: 'contact', text: `Контакт ${value.trim()} уже есть в отклике: «${h.title}»${h.company ? `, ${h.company}` : ''}.` });
    }
  }
  return warnings;
}

export function getCard(db: Db, id: number): VacancyCard {
  const row = repo.findVacancy(db, id);
  const original = repo.originalText(db, id);
  if (!row || !original) throw new ActionError('вакансия не найдена');
  const details = repo.getAnalysisDetails(db, id);
  const contactsFromText = details?.facts?.contact ? [details.facts.contact] : [];
  return {
    row,
    description: original.description,
    hints: original.hints,
    details,
    contacts: repo.contactsOf(db, id),
    messages: repo.messagesOf(db, id),
    history: repo.statusHistory(db, id).map(({ status, actor, note, at }) => ({ status, actor, note, at })),
    warnings: applyWarnings(db, id, contactsFromText),
    interviews: repo.interviewsOf(db, id),
    ...recheckState(db, id, row.status),
  };
}

/**
 * Плашка «вердикт мог устареть» (ADR 0012): карта сейчас не та, по которой разобрана вакансия.
 * Только «К решению» и «Отсеянные» — вакансии в работе не перепроверяются.
 */
function recheckState(db: Db, id: number, status: VacancyStatus): { mapChanged: boolean; rechecking: boolean } {
  const rechecking = repo.isQueued(db, id);
  if (rechecking || !RECHECK_STATUSES.includes(status)) return { mapChanged: false, rechecking };
  const analyzed = repo.analyzedMapHash(db, id);
  return { mapChanged: Boolean(analyzed) && analyzed !== mapHashOf(db), rechecking };
}

/** Перепроверка (ADR 0012): вакансия снова в очереди анализа; только «К решению» и «Отсеянные». */
export function recheck(db: Db, ids: number[]): number[] {
  const at = now();
  return transaction(db, () => {
    const queued = [...new Set(ids)].filter((id) => {
      const v = repo.vacancyState(db, id);
      return v !== null && RECHECK_STATUSES.includes(v.status);
    });
    for (const id of queued) repo.enqueue(db, id, at);
    return queued;
  });
}

export type ApplicationFilter = 'active' | 'finished' | 'skipped';

const FILTER_STATUSES: Record<ApplicationFilter, VacancyStatus[]> = { active: ACTIVE_STATUSES, finished: FINISHED_STATUSES, skipped: ['skipped'] };

export function listApplications(db: Db, filter: ApplicationFilter, query: string): ApplicationRow[] {
  const rows = repo.listVacancies(db, FILTER_STATUSES[filter], 'updated').map((row) => ({
    ...row,
    contacts: repo.contactsOf(db, row.id),
    daysWithoutReply: row.status === 'applied' && row.lastContactAt ? daysSince(row.lastContactAt) : null,
  }));
  const q = query.trim();
  if (!q) return rows;
  const text = normalizeText(q);
  const contact = normalizeContact(q);
  return rows.filter(
    (r) =>
      normalizeText(`${r.title} ${r.company ?? ''}`).includes(text) ||
      r.contacts.some((c) => normalizeContact(c.value).includes(contact) || (c.name && normalizeText(c.name).includes(text))),
  );
}
