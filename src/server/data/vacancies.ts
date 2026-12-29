import { transaction } from '../db.ts';
import type { Db } from '../db.ts';
import type {
  AnalysisDetails,
  AppState,
  Channel,
  MapProposal,
  Reason,
  StaleReason,
  TaskKind,
  VacancyFacts,
  VacancyRow,
  VacancyStatus,
  Verdict,
} from '../../shared/types.ts';
import { ACTIVE_STATUSES, AFTER_APPLY_STATUSES, ASSESSMENTS, CHANNELS, REASON_LEVELS, REQUIREMENT_KINDS, STATUSES, TASK_KINDS, VERDICTS } from '../../shared/types.ts';
import * as read from '../../shared/read.ts';
import { interruptedOn, workingOn } from '../working.ts';
import { all, choice, choiceOrNull, json, marks, now, number, numberOrNull, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';

const OWNERS: VacancyRow['statusOwner'][] = ['system', 'user'];

export function hasVacancies(db: Db): boolean {
  return one(db, 'SELECT 1 FROM vacancies LIMIT 1') !== undefined;
}

const yesNo = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

// Незнакомые поля остаются: их могла записать прежняя версия.
function toReason(value: unknown): Reason | null {
  const r = read.record(value);
  const level = read.oneOf(REASON_LEVELS, r.level);
  if (!level) return null;
  return {
    ...r,
    level,
    requirement: read.text(r.requirement),
    quote: read.text(r.quote),
    quoteFound: yesNo(r.quoteFound),
    mandatory: yesNo(r.mandatory),
    kind: read.oneOf(REQUIREMENT_KINDS, r.kind) ?? undefined,
    assessment: read.oneOf(ASSESSMENTS, r.assessment) ?? undefined,
    mapEntry: r.mapEntry === undefined ? undefined : read.orNull(r.mapEntry),
    rationale: read.orNull(r.rationale) ?? undefined,
    needsCaveat: yesNo(r.needsCaveat),
    uncounted: yesNo(r.uncounted),
  };
}

function toFacts(value: unknown): VacancyFacts | null {
  if (!read.isRecord(value)) return null;
  return {
    ...value,
    language: read.orNull(value.language),
    roleType: read.orNull(value.roleType),
    grade: read.orNull(value.grade),
    teamLeadRequired: read.orNull(value.teamLeadRequired),
    workFormat: read.orNull(value.workFormat),
    country: read.orNull(value.country),
    remoteRestriction: read.orNull(value.remoteRestriction),
    relocation: read.orNull(value.relocation),
    salary: read.orNull(value.salary),
    publisher: read.orNull(value.publisher),
    agencyClient: read.orNull(value.agencyClient),
    contact: read.orNull(value.contact),
  };
}

function toMapProposal(value: unknown): MapProposal | null {
  if (!read.isRecord(value)) return null;
  return { ...value, subject: read.text(value.subject), kind: read.text(value.kind), level: read.text(value.level), evidence: read.text(value.evidence) };
}

export type StoredVacancy = VacancyRow & { updatedAt: string };

const CLIENT = `(SELECT iif(json_valid(a.result_json), json_extract(a.result_json, '$.facts.agencyClient'), NULL)
                 FROM analyses a WHERE a.vacancy_id = v.id ORDER BY a.id DESC LIMIT 1) AS client`;

const VACANCY_SELECT = `SELECT v.id, v.title, v.company, ${CLIENT}, v.status, v.status_owner, v.verdict, v.analysis_error,
              v.seen_at, v.channel, v.last_contact_at, v.ready_result, v.updated_at,
              p.source_id, p.url, p.published_at,
              (SELECT a.reasons_json FROM analyses a WHERE a.vacancy_id = v.id ORDER BY a.id DESC LIMIT 1) AS reasons_json,
              (SELECT iif(json_valid(a.result_json), json_extract(a.result_json, '$.summary'), NULL)
                 FROM analyses a WHERE a.vacancy_id = v.id ORDER BY a.id DESC LIMIT 1) AS summary,
              (SELECT COUNT(*) FROM publications c WHERE c.vacancy_id = v.id AND c.is_copy = 1) AS copies,
              (SELECT d.correct_verdict FROM disagreements d WHERE d.vacancy_id = v.id ORDER BY d.id DESC LIMIT 1) AS user_verdict
       FROM vacancies v
       JOIN publications p ON p.vacancy_id = v.id AND p.is_copy = 0`;

const ORDER = { created: 'v.created_at DESC, v.id DESC', updated: 'v.updated_at DESC, v.id DESC' };

function toVacancy(row: Row): StoredVacancy {
  const id = number(row, 'id');
  const statusOwner = choice(row, 'status_owner', OWNERS);
  return {
    id,
    title: text(row, 'title'),
    company: textOrNull(row, 'company'),
    client: read.orNull(row.client),
    sourceId: text(row, 'source_id'),
    url: text(row, 'url'),
    publishedAt: textOrNull(row, 'published_at'),
    status: choice(row, 'status', STATUSES),
    statusOwner,
    verdict: choiceOrNull(row, 'verdict', VERDICTS),
    userVerdict: statusOwner === 'user' ? choiceOrNull(row, 'user_verdict', VERDICTS) : null,
    analysisError: textOrNull(row, 'analysis_error'),
    reasons: read.readable(json(row, 'reasons_json'), toReason),
    copies: number(row, 'copies'),
    summary: textOrNull(row, 'summary'),
    seen: row.seen_at !== null,
    channel: choiceOrNull(row, 'channel', CHANNELS),
    lastContactAt: textOrNull(row, 'last_contact_at'),
    working: workingOn(id),
    ready: choiceOrNull(row, 'ready_result', TASK_KINDS),
    interrupted: interruptedOn(id),
    updatedAt: text(row, 'updated_at'),
  };
}

export function listVacancies(db: Db, status: VacancyStatus | readonly VacancyStatus[], order: keyof typeof ORDER = 'created'): StoredVacancy[] {
  const statuses = [status].flat();
  return readAll(all(db, `${VACANCY_SELECT} WHERE v.status IN (${marks(statuses)}) ORDER BY ${ORDER[order]}`, ...statuses), toVacancy);
}

export function findVacancy(db: Db, id: number): StoredVacancy | null {
  return readAll(all(db, `${VACANCY_SELECT} WHERE v.id = ?`, id), toVacancy)[0] ?? null;
}

export interface VacancyHead {
  id: number;
  title: string;
  company: string | null;
  status: VacancyStatus;
}

const HEAD = 'SELECT id, title, company, status FROM vacancies';
const toHead = (row: Row): VacancyHead => ({ id: number(row, 'id'), title: text(row, 'title'), company: textOrNull(row, 'company'), status: choice(row, 'status', STATUSES) });

export function vacancyHead(db: Db, id: number): VacancyHead | null {
  const row = one(db, `${HEAD} WHERE id = ?`, id);
  return row ? toHead(row) : null;
}

export function activeVacancies(db: Db, limit = 200): VacancyHead[] {
  return readAll(all(db, `${HEAD} WHERE status IN (${marks(ACTIVE_STATUSES)}) ORDER BY updated_at DESC LIMIT ?`, ...ACTIVE_STATUSES, limit), toHead);
}

export type VacancyState = Pick<VacancyRow, 'status' | 'statusOwner' | 'verdict' | 'company'>;

export function vacancyState(db: Db, id: number): VacancyState | null {
  const row = one(db, 'SELECT status, status_owner, verdict, company FROM vacancies WHERE id = ?', id);
  if (!row) return null;
  return {
    status: choice(row, 'status', STATUSES),
    statusOwner: choice(row, 'status_owner', OWNERS),
    verdict: choiceOrNull(row, 'verdict', VERDICTS),
    company: textOrNull(row, 'company'),
  };
}

export function markVacancySeen(db: Db, id: number): void {
  run(db, 'UPDATE vacancies SET seen_at = COALESCE(seen_at, ?), ready_result = NULL WHERE id = ?', now(), id);
}

export function markRejectedSeen(db: Db, ids: number[], seen: boolean): void {
  const at = now();
  const value = seen ? 'COALESCE(seen_at, ?)' : 'NULL';
  transaction(db, () => {
    for (const id of ids) run(db, `UPDATE vacancies SET seen_at = ${value} WHERE id = ? AND status = 'rejected' AND status_owner = 'system'`, ...(seen ? [at, id] : [id]));
  });
}

export function markReady(db: Db, id: number, kind: TaskKind): void {
  run(db, 'UPDATE vacancies SET ready_result = ? WHERE id = ?', kind, id);
}

export function countReady(db: Db): number {
  return Number(one(db, 'SELECT COUNT(*) AS n FROM vacancies WHERE ready_result IS NOT NULL')?.n);
}

export function setApplication(db: Db, id: number, channel: Channel | null, lastContactAt: string | null): void {
  run(db, 'UPDATE vacancies SET channel = ?, last_contact_at = ? WHERE id = ?', channel, lastContactAt, id);
}

export function setLastContact(db: Db, id: number, lastContactAt: string | null, updatedAt: string): void {
  run(db, 'UPDATE vacancies SET last_contact_at = ?, updated_at = ? WHERE id = ?', lastContactAt, updatedAt, id);
}

export function silentApplications(db: Db, threshold: string): number[] {
  const rows = all(
    db,
    `SELECT v.id FROM vacancies v WHERE v.status = 'applied' AND v.last_contact_at IS NOT NULL AND v.last_contact_at <= ?
       AND NOT EXISTS (SELECT 1 FROM interviews i WHERE i.vacancy_id = v.id)
       AND NOT EXISTS (SELECT 1 FROM status_events back JOIN status_events earlier ON earlier.vacancy_id = back.vacancy_id AND earlier.id < back.id
                         WHERE back.vacancy_id = v.id AND back.status = 'applied' AND back.actor = 'user' AND back.at > ?
                           AND earlier.status IN (${marks(AFTER_APPLY_STATUSES)}))`,
    threshold,
    threshold,
    ...AFTER_APPLY_STATUSES,
  );
  return rows.map((row) => number(row, 'id'));
}

export function otherApplications(db: Db, id: number): (Pick<VacancyRow, 'title' | 'company' | 'client'> & { appliedAt: string | null })[] {
  const rows = all(
    db,
    `SELECT v.title, v.company, ${CLIENT}, (SELECT MIN(e.at) FROM status_events e WHERE e.vacancy_id = v.id AND e.status = 'applied') AS applied_at
       FROM vacancies v WHERE v.id != ? AND v.status IN (${marks(AFTER_APPLY_STATUSES)})`,
    id,
    ...AFTER_APPLY_STATUSES,
  );
  return readAll(rows, (row) => ({ title: text(row, 'title'), company: textOrNull(row, 'company'), client: read.orNull(row.client), appliedAt: textOrNull(row, 'applied_at') }));
}

export function addDisagreement(db: Db, vacancyId: number, verdicts: { system: Verdict | null; correct: Verdict }, comment: string | null, at: string): number {
  return run(
    db,
    'INSERT INTO disagreements (vacancy_id, system_verdict, correct_verdict, comment, created_at) VALUES (?, ?, ?, ?, ?)',
    vacancyId,
    verdicts.system,
    verdicts.correct,
    comment,
    at,
  ).id;
}

export function deleteDisagreement(db: Db, id: number, recordedBy: string): void {
  run(db, 'DELETE FROM disagreements WHERE id = ? AND created_at <= ?', id, recordedBy);
}

export function deleteDisagreementAt(db: Db, vacancyId: number, at: string): void {
  run(
    db,
    'DELETE FROM disagreements WHERE id = (SELECT id FROM disagreements WHERE vacancy_id = ? AND created_at <= ? ORDER BY created_at DESC, id LIMIT 1)',
    vacancyId,
    at,
  );
}

export function getAnalysisDetails(db: Db, vacancyId: number): AnalysisDetails | null {
  const row = one(db, 'SELECT result_json, model, effort, duration_ms FROM analyses WHERE vacancy_id = ? ORDER BY id DESC LIMIT 1', vacancyId);
  if (!row) return null;
  const details = read.record(json(row, 'result_json'));
  return {
    summary: read.orNull(details.summary),
    facts: toFacts(details.facts),
    mapProposals: read.readable(details.mapProposals, toMapProposal),
    model: textOrNull(row, 'model'),
    effort: textOrNull(row, 'effort'),
    durationMs: numberOrNull(row, 'duration_ms'),
  };
}

export function analyzedWith(db: Db, vacancyId: number): Record<StaleReason, string | null> {
  const row = one(db, 'SELECT map_hash, terms_hash FROM analyses WHERE vacancy_id = ? ORDER BY id DESC LIMIT 1', vacancyId);
  return { map: row ? textOrNull(row, 'map_hash') : null, terms: row ? textOrNull(row, 'terms_hash') : null };
}

export function counts(db: Db): Omit<AppState['counts'], 'interviews' | 'interviewsPending'> {
  const count = (from: string, ...params: string[]) => Number(one(db, `SELECT COUNT(*) AS n FROM ${from}`, ...params)?.n);
  return {
    inbox: count("vacancies WHERE status = 'to_decide'"),
    unseen: count("vacancies WHERE status = 'to_decide' AND seen_at IS NULL"),
    applications: count(`vacancies WHERE status IN (${marks(ACTIVE_STATUSES)})`, ...ACTIVE_STATUSES),
    rejected: count("vacancies WHERE status = 'rejected'"),
    rejectedUnseen: count("vacancies WHERE status = 'rejected' AND status_owner = 'system' AND seen_at IS NULL"),
    duplicates: count('publications WHERE is_copy = 1'),
  };
}
