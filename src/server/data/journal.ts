import type { Db } from '../db.ts';
import type { EditRow } from '../../shared/types.ts';
import { all, json, now, number, numberOrNull, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';

export interface Edit {
  id: number;
  kind: string;
  summary: string;
  before: unknown;
  after: unknown;
  vacancyId: number | null;
  createdAt: string;
  undone: boolean;
}

export type NewEdit = Pick<Edit, 'kind' | 'summary' | 'before' | 'after' | 'vacancyId'> & { conversationId: number };

const SELECT = 'SELECT id, kind, summary, before_json, after_json, vacancy_id, created_at, undone_at FROM edits';

const toEdit = (row: Row): Edit => ({
  id: number(row, 'id'),
  kind: text(row, 'kind'),
  summary: text(row, 'summary'),
  before: json(row, 'before_json'),
  after: json(row, 'after_json'),
  vacancyId: numberOrNull(row, 'vacancy_id'),
  createdAt: text(row, 'created_at'),
  undone: row.undone_at !== null,
});

export function saveEdit(db: Db, edit: NewEdit): number {
  return run(
    db,
    'INSERT INTO edits (kind, summary, before_json, after_json, conversation_id, vacancy_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    edit.kind,
    edit.summary,
    JSON.stringify(edit.before ?? null),
    JSON.stringify(edit.after ?? null),
    edit.conversationId,
    edit.vacancyId,
    now(),
  ).id;
}

export function findEdit(db: Db, id: number): Edit | null {
  const row = one(db, `${SELECT} WHERE id = ?`, id);
  return row ? toEdit(row) : null;
}

export function laterEdits(db: Db, id: number): Edit[] {
  return readAll(all(db, `${SELECT} WHERE id > ? AND undone_at IS NULL ORDER BY id DESC`, id), toEdit);
}

export function markUndone(db: Db, id: number): boolean {
  return run(db, 'UPDATE edits SET undone_at = ? WHERE id = ? AND undone_at IS NULL', now(), id).changes > 0;
}

export function undoneEdits(db: Db): Set<number> {
  return new Set(all(db, 'SELECT id FROM edits WHERE undone_at IS NOT NULL').map((row) => number(row, 'id')));
}

export function sharesStatusEvent(db: Db, edit: Edit, event: number): boolean {
  return (
    one(
      db,
      `SELECT 1 FROM edits e JOIN status_events s ON s.id = json_extract(e.before_json, '$.statusEvent') AND s.at <= e.created_at
         WHERE e.id <> ? AND e.undone_at IS NULL AND e.vacancy_id = ? AND s.id = ?`,
      edit.id,
      edit.vacancyId,
      event,
    ) !== undefined
  );
}

export function listEdits(db: Db, limit = 200): EditRow[] {
  const rows = all(
    db,
    `SELECT e.id, e.kind, e.summary, e.vacancy_id, v.title, e.created_at, e.undone_at
       FROM edits e LEFT JOIN vacancies v ON v.id = e.vacancy_id ORDER BY e.id DESC LIMIT ?`,
    limit,
  );
  return readAll(rows, (row) => ({
    id: number(row, 'id'),
    kind: text(row, 'kind'),
    summary: text(row, 'summary'),
    vacancyId: numberOrNull(row, 'vacancy_id'),
    vacancyTitle: textOrNull(row, 'title'),
    createdAt: text(row, 'created_at'),
    undoneAt: textOrNull(row, 'undone_at'),
  }));
}
