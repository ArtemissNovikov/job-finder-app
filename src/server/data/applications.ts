import type { Db } from '../db.ts';
import type { ApplicationMessage, Contact } from '../../shared/types.ts';
import { CONTACT_TYPES, MESSAGE_FORMATS } from '../../shared/types.ts';
import { strings } from '../../shared/read.ts';
import { all, choice, choiceOrNull, json, now, number, numberOrNull, readAll, run, text, textOrNull } from './sql.ts';

export function contactsOf(db: Db, vacancyId: number): Contact[] {
  return readAll(all(db, 'SELECT id, type, value, name, created_at FROM contacts WHERE vacancy_id = ? ORDER BY id', vacancyId), (row) => ({
    id: number(row, 'id'),
    type: choiceOrNull(row, 'type', CONTACT_TYPES) ?? 'other',
    value: text(row, 'value'),
    name: textOrNull(row, 'name'),
    createdAt: text(row, 'created_at'),
  }));
}

export function insertContact(db: Db, vacancyId: number, contact: Omit<Contact, 'id'> & { normalized: string }): void {
  run(
    db,
    'INSERT INTO contacts (vacancy_id, type, value, normalized, name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    vacancyId,
    contact.type,
    contact.value,
    contact.normalized,
    contact.name,
    contact.createdAt,
  );
}

export function deleteContactsSince(db: Db, vacancyId: number, at: string): void {
  run(db, 'DELETE FROM contacts WHERE vacancy_id = ? AND created_at >= ?', vacancyId, at);
}

export function deleteContactAt(db: Db, vacancyId: number, at: string): void {
  run(db, 'DELETE FROM contacts WHERE id = (SELECT MAX(id) FROM contacts WHERE vacancy_id = ? AND created_at = ?)', vacancyId, at);
}

/** Другие вакансии с тем же контактом; `normalized` — как при записи. */
export function vacanciesWithContact(db: Db, vacancyId: number, normalized: string): { title: string; company: string | null }[] {
  const rows = all(
    db,
    'SELECT DISTINCT v.title, v.company FROM contacts c JOIN vacancies v ON v.id = c.vacancy_id WHERE c.normalized = ? AND c.vacancy_id != ?',
    normalized,
    vacancyId,
  );
  return readAll(rows, (row) => ({ title: text(row, 'title'), company: textOrNull(row, 'company') }));
}

export function messagesOf(db: Db, vacancyId: number): ApplicationMessage[] {
  const rows = all(db, 'SELECT format, subject, text, max_chars, stories_json, gaps_json, updated_at FROM messages WHERE vacancy_id = ? ORDER BY id', vacancyId);
  return readAll(rows, (row) => ({
    format: choice(row, 'format', MESSAGE_FORMATS),
    subject: textOrNull(row, 'subject'),
    text: text(row, 'text'),
    maxChars: numberOrNull(row, 'max_chars'),
    stories: strings(json(row, 'stories_json')),
    gaps: strings(json(row, 'gaps_json')),
    updatedAt: text(row, 'updated_at'),
  }));
}

/** Без `stories` и `gaps` — ручная правка: прежние сохраняются. */
export function saveMessage(
  db: Db,
  vacancyId: number,
  message: Omit<ApplicationMessage, 'updatedAt' | 'stories' | 'gaps'> & { stories?: string[]; gaps?: string[] },
): ApplicationMessage {
  const at = now();
  const list = (items?: string[]) => (items ? JSON.stringify(items) : null);
  run(
    db,
    `INSERT INTO messages (vacancy_id, format, subject, text, max_chars, stories_json, gaps_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(vacancy_id, format) DO UPDATE SET subject = excluded.subject, text = excluded.text,
       max_chars = excluded.max_chars, stories_json = COALESCE(excluded.stories_json, messages.stories_json),
       gaps_json = COALESCE(excluded.gaps_json, messages.gaps_json), updated_at = excluded.updated_at`,
    vacancyId,
    message.format,
    message.subject,
    message.text,
    message.maxChars,
    list(message.stories),
    list(message.gaps),
    at,
    at,
  );
  return messagesOf(db, vacancyId).find((m) => m.format === message.format) ?? { ...message, stories: message.stories ?? [], gaps: message.gaps ?? [], updatedAt: at };
}
