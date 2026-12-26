import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { AgentActionType, ProximityKind, ProximityLevel } from '../shared/types.ts';
import { isRecord, orNull, record, strings, text } from '../shared/read.ts';
import { INTERVIEW_STAGES } from '../shared/types.ts';
import { sanitizeConditions } from '../shared/conditions.ts';
import { sanitizeFilters } from '../shared/filters.ts';
import type { Filter } from '../shared/filters.ts';
import type { FilterNumbers } from '../shared/setup.ts';
import { ActionError, undoStatusEvent } from './applications.ts';
import { returnFeeds, saveFilters, withoutEdit, withoutRoleEdit } from './filters.ts';
import { changeInterview, getInterview, removeInterview } from './interviews.ts';
import type { InterviewFields } from './interviews.ts';
import { log } from './log.ts';
import { KIND_LABEL, LEVEL_LABEL, deleteMapEntry, exportProximityMap, exportStories, findMapEntry, getStoriesDoc, levelFor, replaceStoryBlock, setStoriesDoc, storyBlock, upsertMapEntry } from './profile.ts';
import type { MapEntryInput } from './profile.ts';
import * as repo from './repo.ts';
import type { Edit } from './repo.ts';
import { placeLines, replacePlaceLines } from './resume-bank.ts';
import { nextStyle, styleOf } from '../shared/resume-style.ts';

/** Действия без записи в журнале: отменять у них нечего. Любое другое действие обязано уметь отменяться. */
type Unlogged = 'recheck' | 'resume_build' | 'map_fill' | 'requirements_set' | 'requirements_mark';
export type EditKind = Exclude<AgentActionType, Unlogged>;

export interface EditDeps {
  db: Db;
  proximityMapPath: string;
  storiesPath: string;
  hirifyKey: () => Promise<string | null>;
  filterNumbers?: (id: string) => FilterNumbers | null;
  onFilters?: () => void;
  onCountries?: (unapproved: Filter[]) => void;
  wake: () => void;
}

/** Звать в той же транзакции, что и саму правку. */
export const logEdit = (db: Db, edit: repo.NewEdit & { kind: EditKind }): number => repo.saveEdit(db, edit);

export type ExportFile = 'map' | 'stories';

/** Файл — копия базы: не записался — правка в силе, следующая выгрузка его догонит. Возвращает, что сказать человеку. */
export function exportFile(deps: Pick<EditDeps, 'db' | 'proximityMapPath' | 'storiesPath'>, file: ExportFile): string | null {
  try {
    if (file === 'map') exportProximityMap(deps.db, deps.proximityMapPath);
    else exportStories(deps.db, deps.storiesPath);
    return null;
  } catch (error) {
    log('warn', `выгрузка в файл не удалась: ${file}`, error);
    return `файл ${file === 'map' ? 'карты' : 'историй'} не обновился (${error instanceof Error ? error.message : String(error)}) — сама правка записана и отменяется`;
  }
}

/** Порядок полей не важен: в журнале и в базе он бывает разным. */
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isRecord(a) && isRecord(b)) return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => same(a[key], b[key]));
  return (a ?? null) === (b ?? null);
}

const touched = (place: string) => new ActionError(`${place} с тех пор меняли не через агента — отмена стёрла бы ту правку. Поправьте вручную или попросите агента`);

function requireLeft(place: string, now: unknown, left: unknown): void {
  if (!same(now, left)) throw touched(place);
}

/** Поля, которые изменила правка, — какими она их застала. */
function ownFields<T extends object>(place: (key: string) => string, now: T, before: T, left: T): Partial<T> {
  const own: Partial<T> = {};
  for (const key in { ...before, ...left }) {
    if (same(before[key], left[key])) continue;
    requireLeft(place(key), now[key], left[key]);
    own[key] = before[key];
  }
  return own;
}

const isKind = (value: unknown): value is ProximityKind => typeof value === 'string' && Object.hasOwn(KIND_LABEL, value);
const isLevel = (value: unknown): value is ProximityLevel => typeof value === 'string' && Object.hasOwn(LEVEL_LABEL, value);

function mapEntry(value: unknown): MapEntryInput | null {
  const e = record(value);
  if (typeof e.subject !== 'string' || !isKind(e.kind) || !isLevel(e.level)) return null;
  return { subject: e.subject, kind: e.kind, level: levelFor(e.kind, e.level), evidence: orNull(e.evidence), aliases: orNull(e.aliases), source: e.source === 'agent' ? 'agent' : 'seeker', section: orNull(e.section) };
}

function interviewFields(value: unknown): InterviewFields | null {
  const i = record(value);
  const stage = INTERVIEW_STAGES.find((s) => s === i.stage);
  if (!stage || typeof i.startsAt !== 'string' || typeof i.durationMin !== 'number' || typeof i.employerTz !== 'string') return null;
  const outcome = i.outcome === 'next' || i.outcome === 'declined' ? i.outcome : null;
  return { stage, stageName: orNull(i.stageName), startsAt: i.startsAt, durationMin: i.durationMin, employerTz: i.employerTz, link: orNull(i.link), inCalendar: i.inCalendar === true, outcome };
}

const filtersOf = (edit: Edit) => ({ before: sanitizeFilters(edit.before), after: sanitizeFilters(edit.after) });

const KINDS: Record<EditKind, true> = {
  settings: true, disagree: true, map_set: true, map_delete: true, story_set: true, place_set: true, resume_style_set: true, filters_set: true, filter_approve: true,
  interview_set: true, conditions_set: true, region_edit: true, role_set: true, resume_rules_set: true, message_rules_set: true,
};
const isEditKind = (kind: string): kind is EditKind => Object.hasOwn(KINDS, kind);

/** Места, которые изменила правка: по ним видно, что позже то же место правил агент. */
function placesOf(kind: EditKind, edit: Edit): string[] {
  const key = (value: unknown) => (typeof value === 'number' ? String(value) : text(value).trim().toLowerCase());
  const before = record(edit.before);
  const after = record(edit.after);
  switch (kind) {
    case 'settings':
      return Object.keys(after).map((k) => `settings:${k}`);
    case 'map_set':
    case 'map_delete':
      return [after.subject, before.subject].filter(Boolean).map((s) => `map:${key(s)}`);
    case 'story_set':
      return [`story:${key(after.code)}`];
    case 'place_set':
      return [`place:${key(after.company)}`];
    case 'interview_set':
      return [`interview:${key(after.id)}`];
    case 'filters_set':
    case 'filter_approve': {
      const { before: was, after: left } = filtersOf(edit);
      return [...new Set([...was, ...left].map((f) => f.id))].filter((id) => !same(was.find((f) => f.id === id), left.find((f) => f.id === id))).map((id) => `filter:${id}`);
    }
    case 'conditions_set':
    case 'region_edit':
      return ['conditions'];
    case 'role_set':
    case 'resume_rules_set':
    case 'message_rules_set':
    case 'resume_style_set':
      return [kind];
    case 'disagree':
      return [];
  }
}

/** Событие статуса этой правки. До 2026-12-26 номер не записывался: это последнее событие на момент записи в журнал. */
function statusEventOf(db: Db, edit: Edit): number | null {
  const before = record(edit.before);
  if (typeof before.statusEvent === 'number') return before.statusEvent;
  if (before.statusChanged !== true && before.moved !== true) return null;
  return edit.vacancyId === null ? null : repo.lastStatusEvent(db, edit.vacancyId, edit.createdAt);
}

function undoStatus(db: Db, edit: Edit): void {
  const event = statusEventOf(db, edit);
  if (event === null || edit.vacancyId === null) return;
  if (!repo.sharesStatusEvent(db, edit, event)) undoStatusEvent(db, edit.vacancyId, event);
}

/** Вернуть то, что изменила правка. Возвращает, что сделать после записи. */
function revert(deps: EditDeps, kind: EditKind, edit: Edit): (() => void)[] {
  const { db, wake } = deps;
  const settings = repo.getSettings(db);
  const before = record(edit.before);
  const after = record(edit.after);
  const filtersChanged = () => deps.onFilters?.();
  switch (kind) {
    case 'settings': {
      const now: Record<string, unknown> = { ...settings };
      repo.updateSettings(db, ownFields((key) => `настройку ${key}`, now, before, after));
      return [wake];
    }
    case 'disagree':
      undoStatus(db, edit);
      repo.deleteDisagreement(db, Number(before.disagreementId));
      return [];
    case 'map_set':
    case 'map_delete': {
      const was = mapEntry(edit.before);
      const left = mapEntry(edit.after);
      const subject = left?.subject ?? was?.subject ?? '';
      requireLeft(`запись карты «${subject}»`, mapEntry(findMapEntry(db, subject)), left);
      const renamed = was && left && was.subject.toLowerCase() !== left.subject.toLowerCase();
      if (renamed && findMapEntry(db, was.subject)) throw touched(`запись карты «${was.subject}»`);
      if (was) upsertMapEntry(db, was, subject);
      else deleteMapEntry(db, subject);
      return [() => exportFile(deps, 'map')];
    }
    case 'story_set': {
      const doc = getStoriesDoc(db);
      const code = text(after.code);
      requireLeft(`историю ${code}`, storyBlock(doc, code)?.trim(), text(after.block).trim());
      setStoriesDoc(db, replaceStoryBlock(doc, code, orNull(before.block)));
      return [() => exportFile(deps, 'stories')];
    }
    case 'place_set': {
      const doc = getStoriesDoc(db);
      const company = text(after.company);
      requireLeft(`место работы «${company}»`, placeLines(doc, company), strings(after.lines));
      setStoriesDoc(db, replacePlaceLines(doc, company, strings(before.lines)));
      return [() => exportFile(deps, 'stories')];
    }
    case 'filters_set':
    case 'filter_approve':
      saveFilters(db, withoutEdit(settings.filters, filtersOf(edit)));
      return [filtersChanged];
    case 'conditions_set':
    case 'region_edit': {
      const own = ownFields(() => '«Мои условия»', settings.conditions, sanitizeConditions(edit.before), sanitizeConditions(edit.after));
      repo.updateSettings(db, { conditions: { ...settings.conditions, ...own } });
      const { unapproved } = saveFilters(db, settings.filters);
      return [() => deps.onCountries?.(unapproved), wake];
    }
    case 'role_set': {
      // До 2026-12-03 в журнале лежала сама роль, без фильтров.
      const withFilters = 'role' in before;
      const was = repo.readRole(withFilters ? before.role : before);
      const left = repo.readRole(withFilters ? after.role : after);
      const role = { ...settings.role, ...ownFields(() => 'роль', settings.role, was, left) };
      const own = { before: sanitizeFilters(before.filters), after: sanitizeFilters(after.filters) };
      const filters = withoutRoleEdit(settings.filters, own, { now: settings.role, back: role }, (id) => deps.filterNumbers?.(id) != null);
      repo.updateSettings(db, { role });
      saveFilters(db, filters);
      return [filtersChanged, wake];
    }
    case 'resume_rules_set':
      requireLeft('правила резюме', settings.resumeRules, edit.after);
      repo.updateSettings(db, { resumeRules: strings(edit.before) });
      return [];
    case 'message_rules_set':
      requireLeft('правила сообщений', settings.messageRules, edit.after);
      repo.updateSettings(db, { messageRules: strings(edit.before) });
      return [];
    case 'resume_style_set':
      requireLeft('оформление резюме', settings.resumeStyle, edit.after);
      repo.updateSettings(db, { resumeStyle: nextStyle(styleOf(null), before) });
      return [];
    case 'interview_set': {
      const id = Number(after.id);
      const was = interviewFields(before.before);
      if (was) {
        const now = getInterview(db, id);
        const fields = interviewFields(now);
        // До 2026-12-26 в журнале не было, каким интервью стало: известно лишь, что запись снимала исход.
        const left = interviewFields(after.saved) ?? (fields && { ...fields, outcome: null });
        if (fields && left) changeInterview(db, id, ownFields(() => 'интервью', fields, was, left));
      } else removeInterview(db, id);
      undoStatus(db, edit);
      return [];
    }
  }
}

export async function undoEdit(deps: EditDeps, editId: number): Promise<void> {
  const { db } = deps;
  const edit = repo.findEdit(db, editId);
  if (!edit) throw new ActionError('правка не найдена');
  const { kind } = edit;
  if (edit.undone) throw new ActionError('правка уже отменена');
  if (!isEditKind(kind)) throw new ActionError('эту правку отменить нельзя');
  if (kind === 'filters_set') {
    requireLatest(db, kind, edit);
    await returnFeeds(db, filtersOf(edit), deps.hirifyKey);
  }
  const followUps = transaction(db, () => {
    requireLatest(db, kind, edit);
    if (!repo.markUndone(db, editId)) throw new ActionError('правка уже отменена');
    return revert(deps, kind, edit);
  });
  for (const followUp of followUps) followUp();
}

function requireLatest(db: Db, kind: EditKind, edit: Edit): void {
  const places = new Set(placesOf(kind, edit));
  const blocker = repo.laterEdits(db, edit.id).find((e) => isEditKind(e.kind) && placesOf(e.kind, e).some((place) => places.has(place)));
  if (blocker) throw new ActionError(`сначала отмените более позднюю правку того же: «${blocker.summary}» — иначе отмена сотрёт и её`);
}
