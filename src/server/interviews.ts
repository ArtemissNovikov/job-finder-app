import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { Interview, InterviewOutcome, InterviewStage } from '../shared/types.ts';
import { ACTIVE_STATUSES, AFTER_APPLY_STATUSES, INTERVIEW_STAGES, STAGE_STATUS, interviewTitle, stageLabel } from '../shared/types.ts';
import { ActionError, setStatus, undoStatusEvent } from './applications.ts';
import * as repo from './repo.ts';
import type { InterviewFields } from './repo.ts';
import { parseLocal } from '../shared/time.ts';

export { interviewsOf, listInterviews } from './repo.ts';
export type { InterviewFields } from './repo.ts';

const NOTE = 'интервью: ';
const DECLINED = `${NOTE}отказ`;

export function getInterview(db: Db, id: number): Interview {
  const interview = repo.findInterview(db, id);
  if (!interview) throw new ActionError('интервью не найдено');
  return interview;
}

export function upcoming(db: Db, at = new Date()): { next: Interview[]; pending: Interview[] } {
  const open = repo.listInterviews(db).filter((i) => i.outcome === null);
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

const ownStageName = (i: { stage: InterviewStage; stageName?: string | null }): string | null => (i.stage === 'other' ? (i.stageName?.trim() ?? null) : null);

/** Проверка до записи: соискатель подтверждает то, что приложение запишет (ADR 0012). */
export function checkInput(db: Db, input: InterviewInput): void {
  const status = repo.vacancyHead(db, input.vacancyId)?.status;
  if (!status) throw new ActionError('вакансия не найдена');
  if (!ACTIVE_STATUSES.includes(status)) throw new ActionError('интервью — только у активного отклика («Мои отклики»)');
  if (!INTERVIEW_STAGES.includes(input.stage)) throw new ActionError('неизвестный этап интервью');
  if (input.stage === 'other' && !ownStageName(input)) throw new ActionError('у этапа «другое» нет названия — спросите у соискателя');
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
  const { stage, durationMin, employerTz, link, inCalendar } = input;
  const fields = { stage, stageName: ownStageName(input), startsAt: input.startsAt.toISOString(), durationMin, employerTz, link, inCalendar };
  if (before) repo.updateInterview(db, before.id, { ...fields, outcome: null });
  const id = before?.id ?? repo.insertInterview(db, input.vacancyId, fields);
  // IV-05: статус ставят только этапы воронки; «с менеджером» и «другое» его не трогают.
  const target = STAGE_STATUS[stage];
  const statusChanged = !!target && repo.vacancyHead(db, input.vacancyId)?.status !== target;
  if (target && statusChanged) setStatus(db, input.vacancyId, target, `${NOTE}${stageLabel(fields).toLowerCase()}`);
  return { id, before, saved: getInterview(db, id), statusEvent: target ? repo.standingEvent(db, input.vacancyId, target, NOTE) : null, statusChanged };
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
  const status = repo.vacancyHead(db, input.vacancyId)?.status;
  if (!status) throw new ActionError('вакансия не найдена');
  if (!AFTER_APPLY_STATUSES.includes(status)) throw new ActionError('интервью — только у отклика');
  if (!INTERVIEW_STAGES.includes(input.stage)) throw new ActionError('неизвестный этап интервью');
  if (input.stage === 'other' && !ownStageName(input)) throw new ActionError('назовите этап');
  if (Number.isNaN(input.startsAt.getTime())) throw new ActionError('непонятная дата интервью');
  if (input.startsAt.getTime() > Date.now()) throw new ActionError('транскрипт — у прошедшего интервью: дата в будущем');
  return repo.insertInterview(db, input.vacancyId, {
    stage: input.stage,
    stageName: ownStageName(input),
    startsAt: input.startsAt.toISOString(),
    durationMin: 60,
    employerTz: input.employerTz,
    link: null,
    inCalendar: true,
  });
}

/** Отмена созданного: вместе с интервью каскадом пропали бы транскрипт и разбор. */
export function removeInterview(db: Db, id: number): void {
  if (getInterview(db, id).outcome !== null) throw new ActionError('у интервью уже отмечено «Как прошло?» — сначала снимите отметку');
  if (repo.findReview(db, id)) throw new ActionError('к интервью загружен транскрипт — отмена удалила бы и его');
  repo.deleteInterview(db, id);
}

export function changeInterview(db: Db, id: number, patch: Partial<InterviewFields>): void {
  repo.updateInterview(db, id, { ...getInterview(db, id), ...patch });
}

export function setInCalendar(db: Db, id: number, inCalendar: boolean): void {
  getInterview(db, id);
  repo.markInterviewInCalendar(db, id, inCalendar);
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
    if (repo.interviewsOf(db, vacancyId).some((i) => i.outcome === 'declined')) return;
    const last = repo.statusHistory(db, vacancyId).at(-1);
    if (last?.note === DECLINED) undoStatusEvent(db, vacancyId, last.id);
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
