import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import type { StatusEvent, VacancyStatus, Verdict } from '../../shared/types.ts';
import { STATUSES } from '../../shared/types.ts';
import { all, choice, marks, now, number, numberOrNull, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';

export type StoredEvent = StatusEvent & { id: number };

const ACTORS: StatusEvent['actor'][] = ['system', 'user'];
const SELECT = 'SELECT id, status, actor, note, at FROM status_events WHERE vacancy_id = ?';

const toEvent = (row: Row): StoredEvent => ({
  id: number(row, 'id'),
  status: choice(row, 'status', STATUSES),
  actor: choice(row, 'actor', ACTORS),
  note: textOrNull(row, 'note'),
  at: text(row, 'at'),
});

export function statusHistory(db: Db, vacancyId: number): StoredEvent[] {
  return readAll(all(db, `${SELECT} ORDER BY id`, vacancyId), toEvent);
}

export type StatusMove = { note: string | null; at: string } & ({ actor: 'user'; status: Exclude<VacancyStatus, 'new'> } | { actor: 'system'; status: 'ignored' });

export function moveStatus(db: Db, vacancyId: number, move: StatusMove): number {
  return transaction(db, () => {
    const owner = move.actor === 'user' ? ", status_owner = 'user'" : '';
    run(db, `UPDATE vacancies SET status = ?${owner}, updated_at = ? WHERE id = ?`, move.status, move.at, vacancyId);
    return addEvent(db, vacancyId, move);
  });
}

export function noteEvent(db: Db, vacancyId: number, status: VacancyStatus, note: string, at: string): number {
  return addEvent(db, vacancyId, { status, actor: 'user', note, at });
}

export function addEvent(db: Db, vacancyId: number, event: StatusEvent): number {
  return run(db, 'INSERT INTO status_events (vacancy_id, status, actor, note, at) VALUES (?, ?, ?, ?, ?)', vacancyId, event.status, event.actor, event.note, event.at).id;
}

export function removeEvent(db: Db, vacancyId: number, eventId: number): void {
  run(db, 'DELETE FROM status_events WHERE id = ? AND vacancy_id = ?', eventId, vacancyId);
}

export function setEventStatus(db: Db, eventId: number, status: VacancyStatus): void {
  run(db, 'UPDATE status_events SET status = ? WHERE id = ?', status, eventId);
}

export function returnStatus(db: Db, vacancyId: number, eventId: number, before: { status: VacancyStatus; owner: 'system' | 'user' }): void {
  transaction(db, () => {
    removeEvent(db, vacancyId, eventId);
    run(db, 'UPDATE vacancies SET status = ?, status_owner = ?, updated_at = ? WHERE id = ?', before.status, before.owner, now(), vacancyId);
  });
}

export function lastStatusEvent(db: Db, vacancyId: number, at?: string): number | null {
  const row =
    at === undefined
      ? one(db, 'SELECT MAX(id) AS id FROM status_events WHERE vacancy_id = ?', vacancyId)
      : one(db, 'SELECT MAX(id) AS id FROM status_events WHERE vacancy_id = ? AND at <= ?', vacancyId, at);
  return row ? numberOrNull(row, 'id') : null;
}

export function standingEvent(db: Db, vacancyId: number, status: VacancyStatus, notePrefix: string): number | null {
  const row = one(
    db,
    `SELECT MAX(e.id) AS id FROM status_events e WHERE e.vacancy_id = ? AND e.status = ? AND e.note LIKE ?
       AND NOT EXISTS (SELECT 1 FROM status_events l WHERE l.vacancy_id = e.vacancy_id AND l.id > e.id AND l.status <> e.status)`,
    vacancyId,
    status,
    `${notePrefix}%`,
  );
  return row ? numberOrNull(row, 'id') : null;
}

const SYSTEM_STATUSES: VacancyStatus[] = ['new', 'to_decide', 'rejected'];

export function setAnalysisResult(db: Db, vacancyId: number, status: VacancyStatus, fields: { verdict: Verdict | null; analysisError: string | null }): void {
  const at = now();
  const { changes } = run(
    db,
    `UPDATE vacancies SET status = ?, verdict = ?, analysis_error = ?, updated_at = ?
       WHERE id = ? AND status_owner = 'system' AND status IN (${marks(SYSTEM_STATUSES)})`,
    status,
    fields.verdict,
    fields.analysisError,
    at,
    vacancyId,
    ...SYSTEM_STATUSES,
  );
  if (changes) addEvent(db, vacancyId, { status, actor: 'system', note: null, at });
  else run(db, 'UPDATE vacancies SET verdict = COALESCE(?, verdict), analysis_error = ? WHERE id = ?', fields.verdict, fields.analysisError, vacancyId);
}
