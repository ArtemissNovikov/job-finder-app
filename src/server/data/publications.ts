import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import type { DuplicateRow, SourceResult, TitleDroppedRow, VacancyStatus } from '../../shared/types.ts';
import { LINKEDIN_BLOCKS, STATUSES } from '../../shared/types.ts';
import { isRecord, numberOrNull as finite, oneOf, orNull, readable, record } from '../../shared/read.ts';
import { enqueue } from './queue.ts';
import { getSetting, setSetting } from './settings.ts';
import { all, choice, json, now, number, numberOrNull, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';
import { addEvent } from './status.ts';

const DAY_MS = 86_400_000;

export interface StoredPublication {
  id: number;
  vacancyId: number;
  description: string;
  fingerprint: string;
  status: VacancyStatus;
  statusSince: string;
}

export function findPublication(db: Db, sourceId: string, externalId: string): { id: number } | undefined {
  const row = one(db, 'SELECT id FROM publications WHERE source_id = ? AND external_id = ?', sourceId, externalId);
  return row && { id: number(row, 'id') };
}

export function touchPublication(db: Db, id: number): void {
  run(db, 'UPDATE publications SET last_seen_at = ? WHERE id = ?', now(), id);
}

export function copyCandidates(db: Db, matchKey: string, fingerprint: string): StoredPublication[] {
  const rows = all(
    db,
    `SELECT p.id, p.vacancy_id, p.description, p.fingerprint, v.status,
              COALESCE((SELECT e.at FROM status_events e WHERE e.vacancy_id = v.id ORDER BY e.id DESC LIMIT 1), v.updated_at) AS status_since
       FROM publications p JOIN vacancies v ON v.id = p.vacancy_id
       WHERE p.is_copy = 0 AND (p.match_key = ? OR p.fingerprint = ?)`,
    matchKey,
    fingerprint,
  );
  return readAll(rows, (row) => ({
    id: number(row, 'id'),
    vacancyId: number(row, 'vacancy_id'),
    description: text(row, 'description'),
    fingerprint: text(row, 'fingerprint'),
    status: choice(row, 'status', STATUSES),
    statusSince: text(row, 'status_since'),
  }));
}

export function originalText(db: Db, vacancyId: number): { description: string; hints: Record<string, unknown> | null } | null {
  const row = one(db, 'SELECT description, hints_json FROM publications WHERE vacancy_id = ? AND is_copy = 0', vacancyId);
  if (!row) return null;
  const hints = json(row, 'hints_json');
  return { description: text(row, 'description'), hints: isRecord(hints) ? hints : null };
}

export interface NewPublication {
  sourceId: string;
  externalId: string;
  url: string;
  title: string;
  company: string | null;
  description: string;
  publishedAt: string | null;
  matchKey: string;
  fingerprint: string;
  hints?: Record<string, unknown> | null;
}

export function createVacancy(db: Db, pub: NewPublication): number {
  return transaction(db, () => {
    const at = now();
    const { id } = run(db, "INSERT INTO vacancies (title, company, status, created_at, updated_at) VALUES (?, ?, 'new', ?, ?)", pub.title, pub.company, at, at);
    insertPublication(db, id, pub, null, null);
    addEvent(db, id, { status: 'new', actor: 'system', note: null, at });
    enqueue(db, id, at);
    return id;
  });
}

export function addCopy(db: Db, vacancyId: number, pub: NewPublication, reason: string, similarity: number): void {
  insertPublication(db, vacancyId, pub, reason, similarity);
}

function insertPublication(db: Db, vacancyId: number, pub: NewPublication, copyReason: string | null, similarity: number | null): void {
  const at = now();
  run(
    db,
    `INSERT INTO publications (vacancy_id, source_id, external_id, url, title, company, description, published_at,
       match_key, fingerprint, is_copy, copy_reason, similarity, first_seen_at, last_seen_at, hints_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    vacancyId,
    pub.sourceId,
    pub.externalId,
    pub.url,
    pub.title,
    pub.company,
    pub.description,
    pub.publishedAt,
    pub.matchKey,
    pub.fingerprint,
    copyReason ? 1 : 0,
    copyReason,
    similarity,
    at,
    at,
    pub.hints ? JSON.stringify(pub.hints) : null,
  );
}

export function hasSeenAny(db: Db, sourceId: string): boolean {
  return one(db, 'SELECT 1 FROM source_seen WHERE source_id = ? LIMIT 1', sourceId) !== undefined;
}

export function isSeen(db: Db, sourceId: string, externalId: string): boolean {
  return one(db, 'SELECT 1 FROM source_seen WHERE source_id = ? AND external_id = ?', sourceId, externalId) !== undefined;
}

export function markSeen(db: Db, sourceId: string, externalIds: string[]): void {
  if (externalIds.length === 0) return;
  transaction(db, () => {
    const at = now();
    for (const id of externalIds) run(db, 'INSERT OR IGNORE INTO source_seen (source_id, external_id, seen_at) VALUES (?, ?, ?)', sourceId, id, at);
  });
}

export const TITLE_DROPPED_DAYS = 30;
const DROPPED: TitleDroppedRow['decision'][] = ['drop_role', 'drop_grade'];

export interface TitleCardRow {
  externalId: string;
  title: string;
  company: string | null;
  url: string | null;
}

const toTitleCard = (row: Row): TitleCardRow => ({
  externalId: text(row, 'external_id'),
  title: text(row, 'title'),
  company: textOrNull(row, 'company'),
  url: textOrNull(row, 'url'),
});

export function titleDecisions(db: Db, sourceId: string, externalIds: string[]): Map<string, { decision: string; restored: boolean }> {
  const found = new Map<string, { decision: string; restored: boolean }>();
  for (const id of externalIds) {
    const row = one(db, 'SELECT decision, restored_at FROM title_decisions WHERE source_id = ? AND external_id = ?', sourceId, id);
    if (row) found.set(id, { decision: text(row, 'decision'), restored: row.restored_at !== null });
  }
  return found;
}

export function saveTitleDecisions(
  db: Db,
  sourceId: string,
  rows: (TitleCardRow & { decision: string; role: string | null; grade: string | null })[],
): void {
  if (rows.length === 0) return;
  transaction(db, () => {
    const at = now();
    for (const r of rows) {
      run(
        db,
        `INSERT INTO title_decisions (source_id, external_id, title, company, url, decision, role, grade, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id, external_id) DO NOTHING`,
        sourceId,
        r.externalId,
        r.title,
        r.company,
        r.url,
        r.decision,
        r.role,
        r.grade,
        at,
      );
    }
  });
}

export function listTitleDropped(db: Db, days = TITLE_DROPPED_DAYS): TitleDroppedRow[] {
  const rows = all(
    db,
    `SELECT source_id, external_id, title, company, url, decision, role, grade, decided_at FROM title_decisions
       WHERE decision != 'keep' AND restored_at IS NULL AND decided_at >= ? ORDER BY decided_at DESC, rowid DESC`,
    new Date(Date.now() - days * DAY_MS).toISOString(),
  );
  return readAll(rows, (row) => ({
    sourceId: text(row, 'source_id'),
    ...toTitleCard(row),
    decision: choice(row, 'decision', DROPPED),
    role: textOrNull(row, 'role'),
    grade: textOrNull(row, 'grade'),
    decidedAt: text(row, 'decided_at'),
  }));
}

export function restoreTitleDecision(db: Db, sourceId: string, externalId: string): boolean {
  return transaction(db, () => {
    const { changes } = run(
      db,
      "UPDATE title_decisions SET restored_at = ? WHERE source_id = ? AND external_id = ? AND decision != 'keep' AND restored_at IS NULL",
      now(),
      sourceId,
      externalId,
    );
    if (!changes) return false;
    run(db, 'DELETE FROM source_seen WHERE source_id = ? AND external_id = ?', sourceId, externalId);
    return true;
  });
}

export function restoredTitleCards(db: Db, sourceId: string, days = TITLE_DROPPED_DAYS): TitleCardRow[] {
  const rows = all(
    db,
    `SELECT d.external_id, d.title, d.company, d.url FROM title_decisions d
       WHERE d.source_id = ? AND d.restored_at >= ?
         AND NOT EXISTS (SELECT 1 FROM publications p WHERE p.source_id = d.source_id AND p.external_id = d.external_id)
       ORDER BY d.restored_at`,
    sourceId,
    new Date(Date.now() - days * DAY_MS).toISOString(),
  );
  return readAll(rows, toTitleCard);
}

export const UNREAD_DAYS = 7;

export interface UnreadCard {
  id: string;
  title: string;
  company: string | null;
  location: string | null;
  postedAt: string | null;
  search: string;
  foundAt: string;
}

function readUnread(value: unknown): UnreadCard | null {
  const r = record(value);
  const [id, title, search, foundAt] = [orNull(r.id), orNull(r.title), orNull(r.search), orNull(r.foundAt)];
  if (id === null || title === null || search === null || foundAt === null) return null;
  return { id, title, company: orNull(r.company), location: orNull(r.location), postedAt: orNull(r.postedAt), search, foundAt };
}

export function unreadCards(db: Db, days = UNREAD_DAYS): UnreadCard[] {
  const since = new Date(Date.now() - days * DAY_MS).toISOString();
  return readable(getSetting(db, 'linkedinUnread'), readUnread).filter((c) => c.foundAt >= since);
}

export function saveUnreadCards(db: Db, cards: UnreadCard[]): void {
  setSetting(db, 'linkedinUnread', cards);
}

export function startCheckRun(db: Db): number {
  return run(db, 'INSERT INTO check_runs (started_at) VALUES (?)', now()).id;
}

export function finishCheckRun(db: Db, id: number, results: SourceResult[]): void {
  run(db, 'UPDATE check_runs SET finished_at = ?, results_json = ? WHERE id = ?', now(), JSON.stringify(results), id);
}

function toSourceResult(value: unknown, checkedAt: string): SourceResult | null {
  const r = record(value);
  const sourceId = orNull(r.sourceId);
  if (sourceId === null) return null;
  return {
    ...r,
    sourceId,
    name: orNull(r.name) ?? sourceId,
    newCount: finite(r.newCount) ?? 0,
    copies: finite(r.copies) ?? 0,
    error: orNull(r.error),
    warning: orNull(r.warning) ?? undefined,
    blocked: oneOf(LINKEDIN_BLOCKS, r.blocked) ?? (r.needsLogin === true ? 'needs_login' : undefined),
    titleDropped: finite(r.titleDropped) ?? undefined,
    checkedAt,
  };
}

function finishedRuns(db: Db, limit: number): { startedAt: string; finishedAt: string; results: SourceResult[] }[] {
  return readAll(all(db, 'SELECT started_at, finished_at, results_json FROM check_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT ?', limit), (row) => {
    const finishedAt = text(row, 'finished_at');
    return { startedAt: text(row, 'started_at'), finishedAt, results: readable(json(row, 'results_json'), (item) => toSourceResult(item, finishedAt)) };
  });
}

export function latestSourceResults(db: Db): { finishedAt: string; results: SourceResult[] } | null {
  const runs = finishedRuns(db, 30);
  if (!runs.length) return null;
  const bySource = new Map<string, SourceResult>();
  for (const result of runs.flatMap((r) => r.results)) if (!bySource.has(result.sourceId)) bySource.set(result.sourceId, result);
  const finishedAt = runs.reduce((last, run) => (run.finishedAt > last ? run.finishedAt : last), '');
  return { finishedAt, results: [...bySource.values()] };
}

export function lastSourceSuccessStart(db: Db, sourceId: string): string | null {
  return finishedRuns(db, 50).find(({ results }) => results.some((r) => r.sourceId === sourceId && !r.error && !r.warning && !r.blocked))?.startedAt ?? null;
}

export function listDuplicates(db: Db): DuplicateRow[] {
  const rows = all(
    db,
    `SELECT c.id, c.title, c.company, c.source_id, c.url, c.copy_reason, c.similarity,
              v.id AS vacancy_id, v.title AS original_title, v.company AS original_company
       FROM publications c JOIN vacancies v ON v.id = c.vacancy_id
       WHERE c.is_copy = 1
       ORDER BY c.id DESC`,
  );
  return readAll(rows, (row) => ({
    publicationId: number(row, 'id'),
    title: text(row, 'title'),
    company: textOrNull(row, 'company'),
    sourceId: text(row, 'source_id'),
    url: text(row, 'url'),
    reason: textOrNull(row, 'copy_reason') ?? '',
    similarity: numberOrNull(row, 'similarity'),
    original: { vacancyId: number(row, 'vacancy_id'), title: text(row, 'original_title'), company: textOrNull(row, 'original_company') },
  }));
}

export function externalIdOf(db: Db, vacancyId: number, sourceId: string): string | null {
  const row = one(db, 'SELECT external_id FROM publications WHERE vacancy_id = ? AND source_id = ? AND is_copy = 0', vacancyId, sourceId);
  return row ? text(row, 'external_id') : null;
}
