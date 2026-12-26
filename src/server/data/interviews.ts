import type { Db } from '../db.ts';
import type { Interview } from '../../shared/types.ts';
import { INTERVIEW_OUTCOMES, INTERVIEW_STAGES, STATUSES } from '../../shared/types.ts';
import { all, choice, choiceOrNull, flag, now, number, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';

export type InterviewFields = Pick<Interview, 'stage' | 'stageName' | 'startsAt' | 'durationMin' | 'employerTz' | 'link' | 'inCalendar' | 'outcome'>;

const SELECT = `SELECT i.id, i.vacancy_id, v.title, v.company, v.status, i.stage, i.stage_name, i.starts_at, i.duration_min, i.employer_tz, i.link, i.in_calendar, i.outcome
  FROM interviews i JOIN vacancies v ON v.id = i.vacancy_id`;

const toInterview = (row: Row): Interview => ({
  id: number(row, 'id'),
  vacancyId: number(row, 'vacancy_id'),
  title: text(row, 'title'),
  company: textOrNull(row, 'company'),
  status: choice(row, 'status', STATUSES),
  stage: choice(row, 'stage', INTERVIEW_STAGES),
  stageName: textOrNull(row, 'stage_name'),
  startsAt: text(row, 'starts_at'),
  durationMin: number(row, 'duration_min'),
  employerTz: text(row, 'employer_tz'),
  link: textOrNull(row, 'link'),
  inCalendar: flag(row, 'in_calendar'),
  outcome: choiceOrNull(row, 'outcome', INTERVIEW_OUTCOMES),
});

export function listInterviews(db: Db, from?: string, to?: string): Interview[] {
  const where: string[] = [];
  const params: string[] = [];
  if (from) {
    where.push('i.starts_at >= ?');
    params.push(from);
  }
  if (to) {
    where.push('i.starts_at < ?');
    params.push(to);
  }
  return readAll(all(db, `${SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY i.starts_at`, ...params), toInterview);
}

export function interviewsOf(db: Db, vacancyId: number): Interview[] {
  return readAll(all(db, `${SELECT} WHERE i.vacancy_id = ? ORDER BY i.starts_at`, vacancyId), toInterview);
}

export function findInterview(db: Db, id: number): Interview | null {
  const row = one(db, `${SELECT} WHERE i.id = ?`, id);
  return row ? toInterview(row) : null;
}

export function insertInterview(db: Db, vacancyId: number, f: Omit<InterviewFields, 'outcome'>): number {
  const at = now();
  return run(
    db,
    'INSERT INTO interviews (vacancy_id, stage, stage_name, starts_at, duration_min, employer_tz, link, in_calendar, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    vacancyId,
    f.stage,
    f.stageName,
    f.startsAt,
    f.durationMin,
    f.employerTz,
    f.link,
    f.inCalendar ? 1 : 0,
    at,
    at,
  ).id;
}

export function updateInterview(db: Db, id: number, f: InterviewFields): void {
  run(
    db,
    'UPDATE interviews SET stage = ?, stage_name = ?, starts_at = ?, duration_min = ?, employer_tz = ?, link = ?, in_calendar = ?, outcome = ?, updated_at = ? WHERE id = ?',
    f.stage,
    f.stageName,
    f.startsAt,
    f.durationMin,
    f.employerTz,
    f.link,
    f.inCalendar ? 1 : 0,
    f.outcome,
    now(),
    id,
  );
}

export function markInterviewInCalendar(db: Db, id: number, inCalendar: boolean): void {
  run(db, 'UPDATE interviews SET in_calendar = ?, updated_at = ? WHERE id = ?', inCalendar ? 1 : 0, now(), id);
}

/** Транскрипт и разбор уходят каскадом. */
export function deleteInterview(db: Db, id: number): void {
  run(db, 'DELETE FROM interviews WHERE id = ?', id);
}
