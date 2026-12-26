import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { Interview, InterviewOutcome, InterviewStage, VacancyStatus } from '../shared/types.ts';
import { ACTIVE_STATUSES, AFTER_APPLY_STATUSES, INTERVIEW_STAGES, STAGE_STATUS, interviewTitle, stageLabel } from '../shared/types.ts';
import { ActionError, setStatus, undoStatusEvent } from './applications.ts';
import { parseLocal } from '../shared/time.ts';

const now = () => new Date().toISOString();
const NOTE = 'интервью: ';
const DECLINED = `${NOTE}отказ`;

interface Row {
  id: number;
  vacancy_id: number;
  title: string;
  company: string | null;
  status: VacancyStatus;
  stage: InterviewStage;
  stage_name: string | null;
  starts_at: string;
  duration_min: number;
  employer_tz: string;
  link: string | null;
  in_calendar: number;
  outcome: InterviewOutcome | null;
}

const SELECT = `SELECT i.id, i.vacancy_id, v.title, v.company, v.status, i.stage, i.stage_name, i.starts_at, i.duration_min, i.employer_tz, i.link, i.in_calendar, i.outcome
  FROM interviews i JOIN vacancies v ON v.id = i.vacancy_id`;

function toInterview(r: Row): Interview {
  return {
    id: r.id,
    vacancyId: r.vacancy_id,
    title: r.title,
    company: r.company,
    status: r.status,
    stage: r.stage,
    stageName: r.stage_name,
    startsAt: r.starts_at,
    durationMin: r.duration_min,
    employerTz: r.employer_tz,
    link: r.link,
    inCalendar: r.in_calendar === 1,
    outcome: r.outcome,
  };
}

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
  const sql = `${SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY i.starts_at`;
  return (db.prepare(sql).all(...params) as unknown as Row[]).map(toInterview);
}

export function interviewsOf(db: Db, vacancyId: number): Interview[] {
  return (db.prepare(`${SELECT} WHERE i.vacancy_id = ? ORDER BY i.starts_at`).all(vacancyId) as unknown as Row[]).map(toInterview);
}

export function getInterview(db: Db, id: number): Interview {
  const row = db.prepare(`${SELECT} WHERE i.id = ?`).get(id) as unknown as Row | undefined;
  if (!row) throw new ActionError('интервью не найдено');
  return toInterview(row);
}

export function upcoming(db: Db, at = new Date()): { next: Interview[]; pending: Interview[] } {
  const open = listInterviews(db).filter((i) => i.outcome === null);
  const end = (i: Interview) => Date.parse(i.startsAt) + i.durationMin * 60_000;
  return {
    next: open.filter((i) => end(i) >= at.getTime()),
    pending: open.filter((i) => end(i) < at.getTime()),
  };
}

export interface InterviewInput {
  interviewId: number | null;
  vacancyId: number;
  stage: InterviewStage;
  stageName?: string | null;
  startsAt: Date;
  durationMin: number;
  employerTz: string;
  link: string | null;
  inCalendar: boolean;
}

/** Проверка до записи: соискатель подтверждает то, что приложение запишет (ADR 0012). */
export function checkInput(db: Db, input: InterviewInput): void {
  const v = db.prepare('SELECT status FROM vacancies WHERE id = ?').get(input.vacancyId) as { status: VacancyStatus } | undefined;
  if (!v) throw new ActionError('вакансия не найдена');
  if (!ACTIVE_STATUSES.includes(v.status)) throw new ActionError('интервью — только у активного отклика («Мои отклики»)');
  if (!INTERVIEW_STAGES.includes(input.stage)) throw new ActionError('неизвестный этап интервью');
  if (input.stage === 'other' && !input.stageName?.trim()) throw new ActionError('у этапа «другое» нет названия — спросите у соискателя');
  if (Number.isNaN(input.startsAt.getTime())) throw new ActionError('непонятное время интервью');
  if (!Number.isInteger(input.durationMin) || input.durationMin < 5 || input.durationMin > 480) {
    throw new ActionError('нет длительности интервью — спросите у соискателя');
  }
  if (input.interviewId !== null) {
    const old = getInterview(db, input.interviewId);
    if (old.vacancyId !== input.vacancyId) throw new ActionError('это интервью другого отклика');
  }
}

export interface Saved {
  id: number;
  before: Interview | null;
  saved: Interview;
  /** Событие истории, на котором держится статус этапа: своё или прежнего интервью того же этапа. */
  statusEvent: number | null;
  statusChanged: boolean;
}

export function saveInterview(db: Db, input: InterviewInput): Saved {
  return transaction(db, () => writeInterview(db, input));
}

function writeInterview(db: Db, input: InterviewInput): Saved {
  checkInput(db, input);
  const before = input.interviewId !== null ? getInterview(db, input.interviewId) : null;
  const at = now();
  const stageName = input.stage === 'other' ? (input.stageName?.trim() ?? null) : null;
  const { stage, durationMin, employerTz, link, inCalendar } = input;
  const startsAt = input.startsAt.toISOString();
  const id =
    before?.id ??
    Number(
      db
        .prepare('INSERT INTO interviews (vacancy_id, stage, stage_name, starts_at, duration_min, employer_tz, link, in_calendar, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(input.vacancyId, stage, stageName, startsAt, durationMin, employerTz, link, inCalendar ? 1 : 0, at, at).lastInsertRowid,
    );
  if (before) writeFields(db, id, { stage, stageName, startsAt, durationMin, employerTz, link, inCalendar, outcome: null });
  const { status } = db.prepare('SELECT status FROM vacancies WHERE id = ?').get(input.vacancyId) as { status: VacancyStatus };
  // IV-05: статус ставят только этапы воронки; «с менеджером» и «другое» его не трогают.
  const target = STAGE_STATUS[input.stage];
  const statusChanged = !!target && status !== target;
  if (target && statusChanged) setStatus(db, input.vacancyId, target, `${NOTE}${stageLabel({ stage, stageName }).toLowerCase()}`);
  return { id, before, saved: getInterview(db, id), statusEvent: target ? stageEvent(db, input.vacancyId, target) : null, statusChanged };
}

function stageEvent(db: Db, vacancyId: number, status: VacancyStatus): number | null {
  const event = db
    .prepare(
      `SELECT MAX(e.id) AS id FROM status_events e WHERE e.vacancy_id = ? AND e.status = ? AND e.note LIKE ?
         AND NOT EXISTS (SELECT 1 FROM status_events l WHERE l.vacancy_id = e.vacancy_id AND l.id > e.id AND l.status <> e.status)`,
    )
    .get(vacancyId, status, `${NOTE}%`);
  return typeof event?.id === 'number' ? event.id : null;
}

export type InterviewFields = Pick<Interview, 'stage' | 'stageName' | 'startsAt' | 'durationMin' | 'employerTz' | 'link' | 'inCalendar' | 'outcome'>;

function writeFields(db: Db, id: number, f: InterviewFields): void {
  db.prepare('UPDATE interviews SET stage = ?, stage_name = ?, starts_at = ?, duration_min = ?, employer_tz = ?, link = ?, in_calendar = ?, outcome = ?, updated_at = ? WHERE id = ?').run(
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

/**
 * Начало прошедшего интервью по дате и необязательному времени из формы (08 IR-03). Времени нет — полдень;
 * а если интервью было сегодня и полдень ещё не наступил — текущая минута: иначе утреннее интервью «было бы в будущем».
 */
export function pastStart(date: string, time: string | null, tz: string, now = new Date()): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (time && /^\d{2}:\d{2}$/.test(time)) return parseLocal(`${date}T${time}`, tz);
  const noon = parseLocal(`${date}T12:00`, tz);
  const midnight = parseLocal(`${date}T00:00`, tz);
  if (!noon || !midnight) return null;
  if (noon.getTime() <= now.getTime() || midnight.getTime() > now.getTime()) return noon;
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000);
}

/**
 * Прошедшее интервью, которого нет в приложении, — под загруженный транскрипт (08 IR-03): единственная запись мимо агента.
 * Статус отклика не меняется: это запись о прошлом, а не новый этап.
 */
export function addPast(db: Db, input: { vacancyId: number; stage: InterviewStage; stageName: string | null; startsAt: Date; employerTz: string }): number {
  const v = db.prepare('SELECT status FROM vacancies WHERE id = ?').get(input.vacancyId) as { status: VacancyStatus } | undefined;
  if (!v) throw new ActionError('вакансия не найдена');
  if (!AFTER_APPLY_STATUSES.includes(v.status)) throw new ActionError('интервью — только у отклика');
  if (!INTERVIEW_STAGES.includes(input.stage)) throw new ActionError('неизвестный этап интервью');
  if (input.stage === 'other' && !input.stageName?.trim()) throw new ActionError('назовите этап');
  if (Number.isNaN(input.startsAt.getTime())) throw new ActionError('непонятная дата интервью');
  if (input.startsAt.getTime() > Date.now()) throw new ActionError('транскрипт — у прошедшего интервью: дата в будущем');
  const at = now();
  return Number(
    db
      .prepare('INSERT INTO interviews (vacancy_id, stage, stage_name, starts_at, duration_min, employer_tz, link, in_calendar, created_at, updated_at) VALUES (?, ?, ?, ?, 60, ?, NULL, 1, ?, ?)')
      .run(input.vacancyId, input.stage, input.stage === 'other' ? input.stageName!.trim() : null, input.startsAt.toISOString(), input.employerTz, at, at).lastInsertRowid,
  );
}

/** Отмена созданного: вместе с интервью каскадом пропали бы транскрипт и разбор. */
export function removeInterview(db: Db, id: number): void {
  if (getInterview(db, id).outcome !== null) throw new ActionError('у интервью уже отмечено «Как прошло?» — сначала снимите отметку');
  if (db.prepare('SELECT 1 FROM interview_reviews WHERE interview_id = ?').get(id)) throw new ActionError('к интервью загружен транскрипт — отмена удалила бы и его');
  db.prepare('DELETE FROM interviews WHERE id = ?').run(id);
}

export function changeInterview(db: Db, id: number, patch: Partial<InterviewFields>): void {
  writeFields(db, id, { ...getInterview(db, id), ...patch });
}

export function setInCalendar(db: Db, id: number, inCalendar: boolean): void {
  getInterview(db, id);
  db.prepare('UPDATE interviews SET in_calendar = ?, updated_at = ? WHERE id = ?').run(inCalendar ? 1 : 0, now(), id);
}

export function setOutcome(db: Db, id: number, outcome: InterviewOutcome): void {
  const interview = getInterview(db, id);
  if (outcome !== 'next' && outcome !== 'declined') throw new ActionError('неизвестный исход интервью');
  transaction(db, () => {
    changeInterview(db, id, { outcome });
    if (outcome === 'declined' && interview.status !== 'declined') setStatus(db, interview.vacancyId, 'declined', DECLINED);
  });
}

export function undoOutcome(db: Db, id: number): void {
  const { vacancyId } = getInterview(db, id);
  transaction(db, () => {
    changeInterview(db, id, { outcome: null });
    if (interviewsOf(db, vacancyId).some((i) => i.outcome === 'declined')) return;
    const last = db.prepare('SELECT id, note FROM status_events WHERE vacancy_id = ? ORDER BY id DESC LIMIT 1').get(vacancyId);
    if (last?.note === DECLINED && typeof last.id === 'number') undoStatusEvent(db, vacancyId, last.id);
  });
}

function icsDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function icsText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
}

export function icsOf(db: Db, id: number): string {
  const i = getInterview(db, id);
  const start = new Date(i.startsAt);
  const end = new Date(start.getTime() + i.durationMin * 60_000);
  const summary = `${interviewTitle(i)} · ${i.company ?? i.title}`;
  const description = [i.title, i.link].filter(Boolean).join('\n');
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Job Finder//RU',
    'BEGIN:VEVENT',
    `UID:jobfinder-interview-${i.id}@127.0.0.1`,
    `DTSTAMP:${icsDate(new Date())}`,
    `DTSTART:${icsDate(start)}`,
    `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsText(summary)}`,
    `DESCRIPTION:${icsText(description)}`,
    ...(i.link ? [`LOCATION:${icsText(i.link)}`] : []),
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT30M',
    `DESCRIPTION:${icsText(summary)}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}
