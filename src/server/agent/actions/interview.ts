import * as interviews from '../../interviews.ts';
import type { InterviewFields } from '../../interviews.ts';
import * as repo from '../../repo.ts';
import { numberOrNull, oneOf, orNull, record } from '../../../shared/read.ts';
import { dayTimeRu, hhmm, isTimeZone, parseLocal, zoneLabel } from '../../../shared/time.ts';
import { INTERVIEW_OUTCOMES, INTERVIEW_STAGES, STAGE_STATUS, STATUS_LABEL, stageLabel } from '../../../shared/types.ts';
import { ActionFailure, defineAction, messageOf, optStr, str } from '../action.ts';
import type { Context, Params } from '../action.ts';
import { ownFields, undoStatus } from '../undo.ts';

interface InterviewChange {
  before: { before: InterviewFields | null; statusEvent: number | null };
  after: { id: number; vacancyId: number; saved: InterviewFields | null };
}

const given = (value: unknown) => value !== undefined && value !== null;

function interviewInput({ db, vacancyId }: Context, params: Params): interviews.InterviewInput {
  const vid = given(params.vacancy_id) ? Number(params.vacancy_id) : vacancyId;
  if (vid === null || !Number.isInteger(vid)) throw new ActionFailure('не указан отклик');
  const stage = oneOf(INTERVIEW_STAGES, str(params.stage));
  if (!stage) throw new ActionFailure(`неизвестный этап: ${String(params.stage)}`);
  const tz = isTimeZone(params.tz) ? params.tz : repo.getSettings(db).timeZone;
  const startsAt = parseLocal(str(params.local), tz);
  if (!startsAt) throw new ActionFailure(`непонятное время: ${String(params.local)}`);
  const durationMin = Number(params.duration_min);
  if (!Number.isInteger(durationMin) || durationMin <= 0) throw new ActionFailure('нет длительности интервью — спросите у соискателя');
  return {
    interviewId: given(params.interview_id) ? Number(params.interview_id) : null,
    vacancyId: vid,
    stage,
    stageName: optStr(params.stage_name),
    startsAt,
    durationMin,
    employerTz: tz,
    link: optStr(params.link),
    inCalendar: params.in_calendar === true,
  };
}

/** Правила интервью проверяет `interviews.ts`; человеку и модели его отказ уходит как есть. */
function checked<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    throw new ActionFailure(messageOf(error));
  }
}

function storedFields(value: unknown): InterviewFields | null {
  const i = record(value);
  const stage = oneOf(INTERVIEW_STAGES, i.stage);
  if (!stage || typeof i.startsAt !== 'string' || typeof i.durationMin !== 'number' || typeof i.employerTz !== 'string') return null;
  return {
    stage,
    stageName: orNull(i.stageName),
    startsAt: i.startsAt,
    durationMin: i.durationMin,
    employerTz: i.employerTz,
    link: orNull(i.link),
    inCalendar: i.inCalendar === true,
    outcome: oneOf(INTERVIEW_OUTCOMES, i.outcome),
  };
}

export const interviewSet = defineAction<interviews.InterviewInput, InterviewChange>({
  help: '- interview_set {"vacancy_id", "interview_id": номер для переноса или null, "stage": "screen|tech|fit|manager|other", "stage_name": название этапа — только у other, иначе null, "local": "ГГГГ-ММ-ДДTЧЧ:ММ", "tz": пояс IANA, в котором названо время, "duration_min", "link": ссылка или null, "in_calendar": true|false} — записать интервью по отклику или перенести записанное (08 TP-5b). Только у активного отклика из <applications>.',
  mode: 'confirm',
  parse: interviewInput,
  describe({ db }, input) {
    checked(() => interviews.checkInput(db, input));
    const tz = repo.getSettings(db).timeZone;
    const v = repo.vacancyHead(db, input.vacancyId);
    const theirs = input.employerTz !== tz ? ` · ${hhmm(input.startsAt, input.employerTz)} ${zoneLabel(input.employerTz)}` : '';
    return [
      `Интервью · ${input.interviewId !== null ? 'перенести · ' : ''}${v?.company ? `${v.company} — ` : ''}${v?.title ?? ''}`,
      stageLabel({ stage: input.stage, stageName: input.stageName ?? null }),
      `${dayTimeRu(input.startsAt, tz)} у вас${theirs}`,
      `${input.durationMin} мин`,
      input.link ? `ссылка: ${input.link}` : 'ссылки нет',
      input.inCalendar ? 'в календаре: да' : 'в календаре: нет',
    ].join(' · ');
  },
  apply({ db }, input, detail) {
    const { vacancyId } = input;
    const { id, before, saved, statusEvent, statusChanged } = checked(() => interviews.saveInterview(db, input));
    const status = STAGE_STATUS[input.stage];
    return {
      change: { before: { before, statusEvent }, after: { id, vacancyId, saved } },
      vacancyId,
      summary: statusChanged && status ? `${detail} · статус → «${STATUS_LABEL[status]}»` : detail,
    };
  },
  undo: {
    read(edit) {
      const before = record(edit.before);
      const after = record(edit.after);
      return {
        before: { before: storedFields(before.before), statusEvent: numberOrNull(before.statusEvent) },
        after: { id: Number(after.id), vacancyId: Number(after.vacancyId), saved: storedFields(after.saved) },
      };
    },
    places: ({ after }) => [`interview:${after.id}`],
    revert({ db }, { before: { before, statusEvent }, after: { id, saved } }, edit) {
      if (before) {
        const now = storedFields(interviews.getInterview(db, id));
        // До 2026-12-26 в журнале не было, каким интервью стало: известно лишь, что запись снимала исход.
        const left = saved ?? (now && { ...now, outcome: null });
        if (now && left) interviews.changeInterview(db, id, ownFields(() => 'интервью', now, before, left));
      } else interviews.removeInterview(db, id);
      undoStatus(db, edit, statusEvent);
      return [];
    },
  },
});
