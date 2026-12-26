import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import type { ProximityEntry } from '../../shared/types.ts';
import { PROXIMITY_KINDS, PROXIMITY_LEVELS } from '../../shared/types.ts';
import { all, choice, choiceOrNull, now, number, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';

export type ProfileDocName = 'stories' | 'resume_design';

export function profileDoc(db: Db, name: ProfileDocName): { text: string; updatedAt: string } | null {
  const row = one(db, 'SELECT text, updated_at FROM profile_docs WHERE name = ?', name);
  return row ? { text: text(row, 'text'), updatedAt: text(row, 'updated_at') } : null;
}

export function saveProfileDoc(db: Db, name: ProfileDocName, content: string): void {
  run(
    db,
    'INSERT INTO profile_docs (name, text, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at',
    name,
    content,
    now(),
  );
}

export type MapEntryInput = Omit<ProximityEntry, 'id' | 'updatedAt'>;

const SOURCES: ProximityEntry['source'][] = ['seeker', 'agent'];

/** `updated_at` рядом с `updatedAt` — часть ответа API и записей журнала правок. */
const toMapEntry = (row: Row) => ({
  id: number(row, 'id'),
  subject: text(row, 'subject'),
  kind: choice(row, 'kind', PROXIMITY_KINDS),
  level: choice(row, 'level', PROXIMITY_LEVELS),
  evidence: textOrNull(row, 'evidence'),
  aliases: textOrNull(row, 'aliases'),
  source: choiceOrNull(row, 'source', SOURCES) ?? 'seeker',
  section: textOrNull(row, 'section'),
  updated_at: text(row, 'updated_at'),
  updatedAt: text(row, 'updated_at'),
});

export function proximityMap(db: Db): ProximityEntry[] {
  return readAll(all(db, 'SELECT id, subject, kind, level, evidence, aliases, source, section, updated_at FROM proximity_map ORDER BY id'), toMapEntry);
}

/** Названия всех записей, и тех, что `proximityMap` не прочитал: название в карте одно, и запись должна находиться для правки. */
export function mapSubjects(db: Db): { id: number; subject: string }[] {
  return all(db, 'SELECT id, subject FROM proximity_map ORDER BY id').map((row) => ({ id: number(row, 'id'), subject: text(row, 'subject') }));
}

const INSERT_ENTRY = 'INSERT INTO proximity_map (subject, kind, level, evidence, aliases, source, section, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
const entryValues = (e: MapEntryInput, at: string) => [e.subject, e.kind, e.level, e.evidence, e.aliases, e.source, e.section, at];

/** Прежние записи соискателя заменяются целиком; запись агента с тем же названием обновляется, её синонимы остаются. */
export function replaceSeekerMap(db: Db, entries: MapEntryInput[]): void {
  const at = now();
  transaction(db, () => {
    run(db, "DELETE FROM proximity_map WHERE source = 'seeker'");
    for (const entry of entries) {
      run(
        db,
        `${INSERT_ENTRY}
         ON CONFLICT(subject) DO UPDATE SET kind = excluded.kind, level = excluded.level, evidence = excluded.evidence,
           source = excluded.source, section = excluded.section, updated_at = excluded.updated_at`,
        ...entryValues(entry, at),
      );
    }
  });
}

export function addMapEntry(db: Db, entry: MapEntryInput): void {
  run(db, INSERT_ENTRY, ...entryValues(entry, now()));
}

export function updateMapEntry(db: Db, id: number, entry: MapEntryInput): void {
  run(
    db,
    'UPDATE proximity_map SET subject = ?, kind = ?, level = ?, evidence = ?, aliases = ?, source = ?, section = ?, updated_at = ? WHERE id = ?',
    ...entryValues(entry, now()),
    id,
  );
}

export function removeMapEntry(db: Db, id: number): void {
  run(db, 'DELETE FROM proximity_map WHERE id = ?', id);
}
