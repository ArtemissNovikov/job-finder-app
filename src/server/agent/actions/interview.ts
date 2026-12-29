import * as interviews from '../../interviews.ts';
import type { InterviewFields } from '../../interviews.ts';
import * as repo from '../../repo.ts';
import { numberOrNull, oneOf, orNull, record } from '../../../shared/read.ts';
import { dayTimeRu, hhmm, parseLocal, readTimeZone, zoneLabel } from '../../../shared/time.ts';
import { INTERVIEW_OUTCOMES, INTERVIEW_STAGES, STAGE_STATUS, STATUS_LABEL, stageLabel } from '../../../shared/types.ts';
import { ActionFailure, defineAction, fieldLines, messageOf, optStr, str } from '../action.ts';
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
  const named = str(params.tz);
  const tz = named ? readTimeZone(named) : repo.getSettings(db).timeZone;
  if (!tz) throw new ActionFailure(`пояс «${named}» не узнан, а без него время вышло бы неверным — назови его как «Europe/Belgrade» или «UTC+1», не знаешь — уточни у соискателя`);
  const startsAt = parseLocal(str(params.local), tz);
  if (!startsAt) throw new ActionFailure(`такой даты или времени нет: ${String(params.local)} — уточни у соискателя`);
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

function checked<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    throw new ActionFailure(messageOf(error));
  }
}

const shownFields = (i: Omit<InterviewFields, 'outcome'> & Partial<Pick<InterviewFields, 'outcome'>>, tz: string) => ({
  Этап: stageLabel(i),
  Время: `${dayTimeRu(new Date(i.startsAt), tz)} у вас`,
  Длительность: `${i.durationMin} мин`,
  'Пояс, в котором назвали время': zoneLabel(i.employerTz),
  Ссылка: i.link,
  'В календаре': i.inCalendar ? 'да' : 'нет',
  '«Как прошло?»': i.outcome ? { next: 'дальше', declined: 'отказ' }[i.outcome] : null,
});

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
  help: '- interview_set {"vacancy_id", "interview_id": номер для переноса или null, "stage": "screen|tech|fit|manager|other", "stage_name": название этапа — только у other, иначе null, "local": "ГГГГ-ММ-ДДTЧЧ:ММ", "tz": пояс IANA, в котором названо время, "duration_min", "link": ссылка или null, "in_calendar": true|false} — записать интервью по отклику или перенести записанное. Только у активного отклика из <applications>.',
  mode: 'confirm',
  parse: interviewInput,
  describe({ db }, input) {
    checked(() => interviews.checkInput(db, input));
    const tz = repo.getSettings(db).timeZone;
    const v = repo.vacancyHead(db, input.vacancyId);
    const old = input.interviewId === null ? null : interviews.getInterview(db, input.interviewId);
    const status = STAGE_STATUS[input.stage];
    const next = { ...input, stageName: input.stageName ?? null, startsAt: input.startsAt.toISOString() };
    const theirs = input.employerTz !== tz ? ` · ${hhmm(input.startsAt, input.employerTz)} ${zoneLabel(input.employerTz)}` : '';
    return [
      `Интервью · ${input.interviewId !== null ? 'перенести · ' : ''}${v?.company ? `${v.company} — ` : ''}${v?.title ?? ''}`,
      stageLabel({ stage: input.stage, stageName: input.stageName ?? null }),
      `${dayTimeRu(input.startsAt, tz)} у вас${theirs}`,
      `${input.durationMin} мин`,
      input.link ? `ссылка: ${input.link}` : 'ссылки нет',
      [
        input.inCalendar ? 'в календаре: да' : 'в календаре: нет',
        ...(old ? fieldLines(shownFields(old, tz), shownFields(next, tz)) : []),
        ...(v && status ? fieldLines({ 'Статус отклика': STATUS_LABEL[v.status] }, { 'Статус отклика': STATUS_LABEL[status] }) : []),
      ].join('\n'),
    ].join(' · ');
  },
  apply({ db }, input) {
    const { vacancyId } = input;
    const { id, before, saved, statusEvent } = checked(() => interviews.saveInterview(db, input));
    return { change: { before: { before, statusEvent }, after: { id, vacancyId, saved } }, vacancyId };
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
        const left = saved ?? (now && { ...now, outcome: null });
        if (now && left) interviews.changeInterview(db, id, ownFields(() => 'интервью', now, before, left));
      } else interviews.removeInterview(db, id);
      undoStatus(db, edit, statusEvent);
      return [];
    },
  },
});
