import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type {
  ApplicationMessage,
  ApplicationRow,
  ApplyWarning,
  Channel,
  Contact,
  ContactType,
  MessageFormat,
  StatusEvent,
  VacancyCard,
  VacancyStatus,
  Verdict,
} from '../shared/types.ts';
import { ACTIVE_STATUSES, AFTER_APPLY_STATUSES, FINISHED_STATUSES, RECHECK_STATUSES, VERDICT_LABEL, verdictStatus } from '../shared/types.ts';
import { getAnalysisDetails, getSettings, queryVacancies } from './repo.ts';
import { daysSince, ddmm } from '../shared/time.ts';
import { normalizeCompany, normalizeText } from './dedup.ts';
import { mapHashOf } from './profile.ts';
import { interviewsOf } from './interviews.ts';

const now = () => new Date().toISOString();
const DAY_MS = 86_400_000;
export const IGNORE_AFTER_DAYS = 14;

export class ActionError extends Error {}

function vacancy(db: Db, id: number) {
  const row = db.prepare('SELECT id, status, status_owner, verdict, company FROM vacancies WHERE id = ?').get(id) as
    | { id: number; status: VacancyStatus; status_owner: 'system' | 'user'; verdict: Verdict | null; company: string | null }
    | undefined;
  if (!row) throw new ActionError('вакансия не найдена');
  return row;
}

/** Смена статуса соискателем: статус становится его (ST-01), смена — в истории (ST-02). */
/** `at` — время всей операции: контакты отклика и событие статуса должны совпасть, по нему их убирает отмена. */
function setUserStatus(db: Db, id: number, status: VacancyStatus, note: string | null = null, at = now()): number {
  db.prepare("UPDATE vacancies SET status = ?, status_owner = 'user', updated_at = ? WHERE id = ?").run(status, at, id);
  return Number(db.prepare('INSERT INTO status_events (vacancy_id, status, actor, note, at) VALUES (?, ?, ?, ?, ?)').run(id, status, 'user', note, at).lastInsertRowid);
}

export function markSeen(db: Db, id: number): void {
  db.prepare('UPDATE vacancies SET seen_at = COALESCE(seen_at, ?), ready_result = NULL WHERE id = ?').run(now(), id);
}

export function markRejectedSeen(db: Db, ids: number[], seen: boolean): void {
  const update = db.prepare(
    `UPDATE vacancies SET seen_at = ${seen ? 'COALESCE(seen_at, ?)' : 'NULL'} WHERE id = ? AND status = 'rejected' AND status_owner = 'system'`,
  );
  const at = now();
  transaction(db, () => {
    for (const id of ids) {
      if (seen) update.run(at, id);
      else update.run(id);
    }
  });
}

export function skip(db: Db, id: number): void {
  const v = vacancy(db, id);
  if (v.status !== 'to_decide') throw new ActionError('пропустить можно только вакансию «К решению»');
  transaction(db, () => setUserStatus(db, id, 'skipped'));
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
  if (!(correct in VERDICT_LABEL)) throw new ActionError('неизвестный вердикт');
  const moves = v.status_owner === 'system' && RECHECK_STATUSES.includes(v.status);
  return transaction(db, () => {
    const at = now();
    const { lastInsertRowid } = db
      .prepare('INSERT INTO disagreements (vacancy_id, system_verdict, correct_verdict, comment, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, v.verdict, correct, comment, at);
    const statusEvent = moves ? setUserStatus(db, id, verdictStatus(correct), `${DISAGREED}: правильный вердикт — ${VERDICT_LABEL[correct]}`, at) : null;
    return { disagreementId: Number(lastInsertRowid), statusEvent };
  });
}

/** Убрать событие истории. Последнее — вместе со статусом; после него статус уже меняли — он остаётся. */
export function undoStatusEvent(db: Db, id: number, eventId: number): void {
  const last = db.prepare('SELECT MAX(id) AS id FROM status_events WHERE vacancy_id = ?').get(id);
  if (last?.id === eventId) undoLastStatus(db, id);
  else db.prepare('DELETE FROM status_events WHERE id = ? AND vacancy_id = ?').run(eventId, id);
}

export function undoLastStatus(db: Db, id: number): void {
  const events = db
    .prepare('SELECT id, status, actor, note, at FROM status_events WHERE vacancy_id = ? ORDER BY id DESC LIMIT 2')
    .all(id) as { id: number; status: VacancyStatus; actor: string; note: string | null; at: string }[];
  if (events.length < 2 || events[0].actor !== 'user') throw new ActionError('нечего отменять');
  const [last, previous] = events;
  transaction(db, () => {
    db.prepare('DELETE FROM status_events WHERE id = ?').run(last.id);
    const owner = previous.actor === 'user' || AFTER_APPLY_STATUSES.includes(previous.status) ? 'user' : 'system';
    db.prepare('UPDATE vacancies SET status = ?, status_owner = ?, updated_at = ? WHERE id = ?').run(previous.status, owner, now(), id);
    // Отмена несогласия убирает и его запись журнала (BR-09), иначе она испортит M-01, M-02. Раньше запись была старше события на миллисекунды.
    if (last.note?.startsWith(DISAGREED)) {
      db.prepare('DELETE FROM disagreements WHERE id = (SELECT id FROM disagreements WHERE vacancy_id = ? AND created_at <= ? ORDER BY created_at DESC, id LIMIT 1)').run(id, last.at);
    }
    // Отмена отклика убирает и то, что записал шаг «Я откликнулся» или ручной перевод в отклик: контакты, канал, время контакта.
    if (AFTER_APPLY_STATUSES.includes(last.status) && !AFTER_APPLY_STATUSES.includes(previous.status)) {
      db.prepare('DELETE FROM contacts WHERE vacancy_id = ? AND created_at >= ?').run(id, last.at);
      db.prepare('UPDATE vacancies SET channel = NULL, last_contact_at = NULL WHERE id = ?').run(id);
    } else if (last.note?.startsWith(WROTE)) {
      db.prepare('DELETE FROM contacts WHERE id = (SELECT MAX(id) FROM contacts WHERE vacancy_id = ? AND created_at = ?)').run(id, last.at);
      db.prepare('UPDATE vacancies SET last_contact_at = ? WHERE id = ?').run(lastContactAt(db, id), id);
    }
  });
}

/** Время последнего «написали», а без них — самого отклика. */
function lastContactAt(db: Db, id: number): string | null {
  const events = db.prepare('SELECT status, note, at FROM status_events WHERE vacancy_id = ? ORDER BY id').all(id);
  return events.reduce<string | null>((at, e) => {
    if (!AFTER_APPLY_STATUSES.some((status) => status === e.status)) return null;
    const wrote = typeof e.note === 'string' && e.note.startsWith(WROTE);
    return at === null || wrote ? String(e.at) : at;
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
  const insert = db.prepare(
    'INSERT INTO contacts (vacancy_id, type, value, normalized, name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const c of contacts) {
    if (!c.value?.trim()) continue;
    insert.run(id, c.type, c.value.trim(), normalizeContact(c.value), c.name?.trim() || null, at);
  }
}

/** Канал отклика — по публикатору из анализа (D-10, 2026-11-03): соискатель его не выбирает; неизвестно — null. */
export function channelOf(publisher: string | null | undefined): Channel | null {
  if (publisher === 'employer') return 'direct';
  if (publisher === 'agency') return 'agency';
  return null;
}

function startApplication(db: Db, id: number, at: string): void {
  const channel = channelOf(getAnalysisDetails(db, id)?.facts?.publisher);
  db.prepare('UPDATE vacancies SET channel = ?, last_contact_at = ? WHERE id = ?').run(channel, at, id);
}

export function apply(db: Db, id: number, contacts: NewContact[]): void {
  const v = vacancy(db, id);
  if (v.status !== 'to_decide' && v.status !== 'skipped') throw new ActionError('отклик возможен из «К решению» или «Пропущена»');
  transaction(db, () => {
    const at = now();
    insertContacts(db, id, contacts, at);
    startApplication(db, id, at);
    setUserStatus(db, id, 'applied', null, at);
  });
}

export function addContact(db: Db, id: number, contact: NewContact): void {
  const v = vacancy(db, id);
  if (!ACTIVE_STATUSES.includes(v.status)) throw new ActionError('контакт добавляется к активному отклику');
  transaction(db, () => {
    const at = now();
    insertContacts(db, id, [contact], at);
    db.prepare('UPDATE vacancies SET last_contact_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
    const note = `${WROTE}${contact.value.trim()}`;
    if (v.status === 'ignored') setUserStatus(db, id, 'applied', note, at);
    else db.prepare('INSERT INTO status_events (vacancy_id, status, actor, note, at) VALUES (?, ?, ?, ?, ?)').run(id, v.status, 'user', note, at);
  });
}

/**
 * Ручная смена статуса (ST-03): любой этап, в том числе исправление ошибки. Из статуса до отклика сразу в «Отклик»
 * или дальше — как «Я откликнулся» без контактов: иначе нет времени контакта и не идёт таймер «Игнора».
 */
export function setStatus(db: Db, id: number, status: VacancyStatus, note: string | null = null): number {
  const v = vacancy(db, id);
  if (!AFTER_APPLY_STATUSES.includes(status) && status !== 'skipped' && status !== 'to_decide') {
    throw new ActionError('такой статус вручную не ставится');
  }
  return transaction(db, () => {
    const at = now();
    if (AFTER_APPLY_STATUSES.includes(status) && !AFTER_APPLY_STATUSES.includes(v.status)) startApplication(db, id, at);
    return setUserStatus(db, id, status, note, at);
  });
}

/** «Отклик» → «Игнор» через 14 дней без ответа с последнего контакта — единственный системный переход после отклика (ST-01). */
export function sweepIgnored(db: Db, at = new Date()): number {
  const threshold = new Date(at.getTime() - IGNORE_AFTER_DAYS * DAY_MS).toISOString();
  const ids = db
    .prepare("SELECT id FROM vacancies WHERE status = 'applied' AND last_contact_at IS NOT NULL AND last_contact_at <= ?")
    .all(threshold) as { id: number }[];
  if (ids.length === 0) return 0;
  transaction(db, () => {
    const stamp = at.toISOString();
    for (const { id } of ids) {
      db.prepare("UPDATE vacancies SET status = 'ignored', updated_at = ? WHERE id = ?").run(stamp, id);
      db.prepare('INSERT INTO status_events (vacancy_id, status, actor, note, at) VALUES (?, ?, ?, ?, ?)').run(
        id,
        'ignored',
        'system',
        `${IGNORE_AFTER_DAYS} дней без ответа`,
        stamp,
      );
    }
  });
  return ids.length;
}

function contactsOf(db: Db, id: number): Contact[] {
  return (
    db.prepare('SELECT id, type, value, name, created_at FROM contacts WHERE vacancy_id = ? ORDER BY id').all(id) as {
      id: number;
      type: ContactType;
      value: string;
      name: string | null;
      created_at: string;
    }[]
  ).map((c) => ({ id: c.id, type: c.type, value: c.value, name: c.name, createdAt: c.created_at }));
}

export function messagesOf(db: Db, id: number): ApplicationMessage[] {
  return (
    db.prepare('SELECT format, subject, text, max_chars, stories_json, gaps_json, updated_at FROM messages WHERE vacancy_id = ? ORDER BY id').all(id) as {
      format: MessageFormat;
      subject: string | null;
      text: string;
      max_chars: number | null;
      stories_json: string | null;
      gaps_json: string | null;
      updated_at: string;
    }[]
  ).map((m) => ({
    format: m.format,
    subject: m.subject,
    text: m.text,
    maxChars: m.max_chars,
    stories: m.stories_json ? (JSON.parse(m.stories_json) as string[]) : [],
    gaps: m.gaps_json ? (JSON.parse(m.gaps_json) as string[]) : [],
    updatedAt: m.updated_at,
  }));
}

/** Без `stories` и `gaps` — ручная правка: прежние сохраняются. */
export function saveMessage(
  db: Db,
  id: number,
  message: Omit<ApplicationMessage, 'updatedAt' | 'stories' | 'gaps'> & { stories?: string[]; gaps?: string[] },
): ApplicationMessage {
  const at = now();
  const json = (list?: string[]) => (list ? JSON.stringify(list) : null);
  db.prepare(
    `INSERT INTO messages (vacancy_id, format, subject, text, max_chars, stories_json, gaps_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(vacancy_id, format) DO UPDATE SET subject = excluded.subject, text = excluded.text,
       max_chars = excluded.max_chars, stories_json = COALESCE(excluded.stories_json, messages.stories_json),
       gaps_json = COALESCE(excluded.gaps_json, messages.gaps_json), updated_at = excluded.updated_at`,
  ).run(id, message.format, message.subject, message.text, message.maxChars, json(message.stories), json(message.gaps), at, at);
  return (
    messagesOf(db, id).find((m) => m.format === message.format) ?? { ...message, stories: message.stories ?? [], gaps: message.gaps ?? [], updatedAt: at }
  );
}

export function applyWarnings(db: Db, id: number, contactValues: string[] = []): ApplyWarning[] {
  const v = vacancy(db, id);
  const warnings: ApplyWarning[] = [];
  if (v.company) {
    const key = normalizeCompany(v.company);
    const others = (
      db
        .prepare(
          `SELECT v.id, v.title, v.company,
             (SELECT MIN(e.at) FROM status_events e WHERE e.vacancy_id = v.id AND e.status = 'applied') AS applied_at
           FROM vacancies v
           WHERE v.id != ? AND v.company IS NOT NULL AND v.status IN (${AFTER_APPLY_STATUSES.map(() => '?').join(', ')})`,
        )
        .all(id, ...AFTER_APPLY_STATUSES) as { id: number; title: string; company: string; applied_at: string | null }[]
    ).filter((o) => normalizeCompany(o.company) === key);
    const tz = getSettings(db).timeZone;
    for (const o of others) {
      // Дата — в поясе соискателя: время хранится в UTC, около полуночи день другой.
      const date = o.applied_at ? ` от ${ddmm(new Date(o.applied_at), tz)}` : '';
      warnings.push({ kind: 'company', text: `В ${o.company} уже есть ваш отклик${date}: «${o.title}».` });
    }
  }
  const seen = new Set<string>();
  for (const value of contactValues) {
    const normalized = normalizeContact(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    const hits = db
      .prepare(
        `SELECT DISTINCT v.title, v.company FROM contacts c JOIN vacancies v ON v.id = c.vacancy_id
         WHERE c.normalized = ? AND c.vacancy_id != ?`,
      )
      .all(normalized, id) as { title: string; company: string | null }[];
    for (const h of hits) {
      warnings.push({ kind: 'contact', text: `Контакт ${value.trim()} уже есть в отклике: «${h.title}»${h.company ? `, ${h.company}` : ''}.` });
    }
  }
  return warnings;
}

export function getCard(db: Db, id: number): VacancyCard {
  const [row] = queryVacancies(db, 'v.id = ?', [id]);
  if (!row) throw new ActionError('вакансия не найдена');
  const publication = db.prepare('SELECT description, hints_json FROM publications WHERE vacancy_id = ? AND is_copy = 0').get(id) as {
    description: string;
    hints_json: string | null;
  };
  const description = publication.description;
  const hints = publication.hints_json ? (JSON.parse(publication.hints_json) as Record<string, unknown>) : null;
  const history = (
    db.prepare('SELECT status, actor, note, at FROM status_events WHERE vacancy_id = ? ORDER BY id').all(id) as unknown as StatusEvent[]
  );
  const details = getAnalysisDetails(db, id);
  const contactsFromText = details?.facts?.contact ? [details.facts.contact] : [];
  return {
    row,
    description,
    hints,
    details,
    contacts: contactsOf(db, id),
    messages: messagesOf(db, id),
    history,
    warnings: applyWarnings(db, id, contactsFromText),
    interviews: interviewsOf(db, id),
    ...recheckState(db, id, row.status),
  };
}

/**
 * Плашка «вердикт мог устареть» (ADR 0012): карта сейчас не та, по которой разобрана вакансия.
 * Только «К решению» и «Отсеянные» — вакансии в работе не перепроверяются.
 */
function recheckState(db: Db, id: number, status: VacancyStatus): { mapChanged: boolean; rechecking: boolean } {
  const job = db.prepare('SELECT state FROM jobs WHERE vacancy_id = ?').get(id) as { state: string } | undefined;
  const rechecking = job?.state === 'pending' || job?.state === 'running';
  if (!RECHECK_STATUSES.includes(status)) return { mapChanged: false, rechecking };
  const last = db.prepare("SELECT map_hash FROM analyses WHERE vacancy_id = ? AND analyzer = 'claude' ORDER BY id DESC LIMIT 1").get(id) as
    | { map_hash: string | null }
    | undefined;
  return { mapChanged: Boolean(last?.map_hash) && last!.map_hash !== mapHashOf(db) && !rechecking, rechecking };
}

/** Перепроверка (ADR 0012): вакансия снова в очереди анализа; только «К решению» и «Отсеянные». */
export function recheck(db: Db, ids: number[]): number[] {
  const at = now();
  const queued: number[] = [];
  transaction(db, () => {
    for (const id of new Set(ids)) {
      const v = db.prepare('SELECT status FROM vacancies WHERE id = ?').get(id) as { status: VacancyStatus } | undefined;
      if (!v || !RECHECK_STATUSES.includes(v.status)) continue;
      db.prepare(
        `INSERT INTO jobs (vacancy_id, state, attempts, next_attempt_at, created_at, updated_at) VALUES (?, 'pending', 0, ?, ?, ?)
         ON CONFLICT(vacancy_id) DO UPDATE SET state = 'pending', attempts = 0, last_error = NULL, next_attempt_at = excluded.next_attempt_at,
           updated_at = excluded.updated_at
         WHERE jobs.state NOT IN ('pending', 'running')`,
      ).run(id, at, at, at);
      queued.push(id);
    }
  });
  return queued;
}

export type ApplicationFilter = 'active' | 'finished' | 'skipped';

export function listApplications(db: Db, filter: ApplicationFilter, query: string): ApplicationRow[] {
  const statuses = filter === 'active' ? ACTIVE_STATUSES : filter === 'finished' ? FINISHED_STATUSES : (['skipped'] as VacancyStatus[]);
  let rows = queryVacancies(
    db,
    `v.status IN (${statuses.map(() => '?').join(', ')})`,
    statuses,
    'v.updated_at DESC, v.id DESC',
  ).map((row) => ({
    ...row,
    contacts: contactsOf(db, row.id),
    daysWithoutReply:
      row.status === 'applied' && row.lastContactAt ? daysSince(row.lastContactAt) : null,
  }));
  const q = query.trim();
  if (q) {
    const text = normalizeText(q);
    const contact = normalizeContact(q);
    rows = rows.filter(
      (r) =>
        normalizeText(`${r.title} ${r.company ?? ''}`).includes(text) ||
        r.contacts.some((c) => normalizeContact(c.value).includes(contact) || (c.name && normalizeText(c.name).includes(text))),
    );
  }
  return rows;
}
