import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { AgentActionType, EditRow, ProximityKind, ProximityLevel } from '../shared/types.ts';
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

interface Edit {
  id: number;
  kind: string;
  summary: string;
  before: unknown;
  after: unknown;
  vacancyId: number | null;
  createdAt: string;
  undone: boolean;
}

const SELECT = 'SELECT id, kind, summary, before_json, after_json, vacancy_id, created_at, undone_at FROM edits';

function toEdit(row: Record<string, unknown>): Edit {
  const parse = (json: unknown): unknown => (typeof json === 'string' ? JSON.parse(json) : null);
  return {
    id: Number(row.id),
    kind: String(row.kind),
    summary: String(row.summary),
    before: parse(row.before_json),
    after: parse(row.after_json),
    vacancyId: typeof row.vacancy_id === 'number' ? row.vacancy_id : null,
    createdAt: String(row.created_at),
    undone: row.undone_at !== null,
  };
}

/** Звать в той же транзакции, что и саму правку. */
export function logEdit(db: Db, edit: { kind: EditKind; summary: string; before: unknown; after: unknown; conversationId: number; vacancyId: number | null }): number {
  return Number(
    db
      .prepare('INSERT INTO edits (kind, summary, before_json, after_json, conversation_id, vacancy_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(edit.kind, edit.summary, JSON.stringify(edit.before ?? null), JSON.stringify(edit.after ?? null), edit.conversationId, edit.vacancyId, new Date().toISOString()).lastInsertRowid,
  );
}

export function undoneEdits(db: Db): Set<number> {
  return new Set(db.prepare('SELECT id FROM edits WHERE undone_at IS NOT NULL').all().map((r) => Number(r.id)));
}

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

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const orNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x) => typeof x === 'string') : []);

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
  const event = db.prepare('SELECT MAX(id) AS id FROM status_events WHERE vacancy_id = ? AND at <= ?').get(edit.vacancyId, edit.createdAt);
  return typeof event?.id === 'number' ? event.id : null;
}

function undoStatus(db: Db, edit: Edit): void {
  const event = statusEventOf(db, edit);
  if (event === null || edit.vacancyId === null) return;
  const shared = db.prepare("SELECT 1 FROM edits WHERE id <> ? AND undone_at IS NULL AND vacancy_id = ? AND json_extract(before_json, '$.statusEvent') = ?").get(edit.id, edit.vacancyId, event);
  if (!shared) undoStatusEvent(db, edit.vacancyId, event);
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
      db.prepare('DELETE FROM disagreements WHERE id = ?').run(Number(before.disagreementId));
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
  const row = db.prepare(`${SELECT} WHERE id = ?`).get(editId);
  if (!row) throw new ActionError('правка не найдена');
  const edit = toEdit(row);
  const { kind } = edit;
  if (edit.undone) throw new ActionError('правка уже отменена');
  if (!isEditKind(kind)) throw new ActionError('эту правку отменить нельзя');
  if (kind === 'filters_set') {
    requireLatest(db, kind, edit);
    await returnFeeds(db, filtersOf(edit), deps.hirifyKey);
  }
  const followUps = transaction(db, () => {
    requireLatest(db, kind, edit);
    const { changes } = db.prepare('UPDATE edits SET undone_at = ? WHERE id = ? AND undone_at IS NULL').run(new Date().toISOString(), editId);
    if (!changes) throw new ActionError('правка уже отменена');
    return revert(deps, kind, edit);
  });
  for (const followUp of followUps) followUp();
}

function requireLatest(db: Db, kind: EditKind, edit: Edit): void {
  const places = new Set(placesOf(kind, edit));
  const later = db.prepare(`${SELECT} WHERE id > ? AND undone_at IS NULL ORDER BY id DESC`).all(edit.id).map(toEdit);
  const blocker = later.find((e) => isEditKind(e.kind) && placesOf(e.kind, e).some((place) => places.has(place)));
  if (blocker) throw new ActionError(`сначала отмените более позднюю правку того же: «${blocker.summary}» — иначе отмена сотрёт и её`);
}

export function listEdits(db: Db, limit = 200): EditRow[] {
  const rows = db
    .prepare(
      `SELECT e.id, e.kind, e.summary, e.vacancy_id, v.title, e.created_at, e.undone_at
       FROM edits e LEFT JOIN vacancies v ON v.id = e.vacancy_id ORDER BY e.id DESC LIMIT ?`,
    )
    .all(limit);
  return rows.map((r) => ({
    id: Number(r.id),
    kind: String(r.kind),
    summary: String(r.summary),
    vacancyId: typeof r.vacancy_id === 'number' ? r.vacancy_id : null,
    vacancyTitle: orNull(r.title),
    createdAt: String(r.created_at),
    undoneAt: orNull(r.undone_at),
  }));
}
