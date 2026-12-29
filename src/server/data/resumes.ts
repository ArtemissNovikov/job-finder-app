import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import { RESUME_LANGS, readResumeDoc } from '../../shared/resume.ts';
import type { ResumeDoc, ResumeLang } from '../../shared/resume.ts';
import { record } from '../../shared/read.ts';
import { all, choice, flag, json, marks, now, number, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';

export interface ResumeVersion {
  id: number;
  lang: ResumeLang;
  doc: ResumeDoc | null;
  edited: boolean;
  current: boolean;
  dataHash: string | null;
  createdAt: string;
}

function storedDoc(row: Row): ResumeDoc | null {
  const stored = record(json(row, 'doc_json'));
  const doc = readResumeDoc(stored);
  if (!doc) return null;
  const places = Array.isArray(stored.places) ? stored.places.map(record) : [];
  return { ...stored, ...doc, places: doc.places.map((place, i) => ({ ...places[i], ...place })) };
}

const toVersion = (row: Row): ResumeVersion => ({
  id: number(row, 'id'),
  lang: choice(row, 'lang', RESUME_LANGS),
  doc: storedDoc(row),
  edited: flag(row, 'edited'),
  current: flag(row, 'current'),
  dataHash: textOrNull(row, 'data_hash'),
  createdAt: text(row, 'created_at'),
});

export function resumeVersions(db: Db, vacancyId: number): ResumeVersion[] {
  const rows = all(db, "SELECT id, lang, doc_json, edited, current, data_hash, created_at FROM resumes WHERE vacancy_id = ? AND kind = 'version' ORDER BY id", vacancyId);
  return readAll(rows, toVersion);
}

export function resumeError(db: Db, vacancyId: number): { lang: ResumeLang; error: string | null } | null {
  const row = one(db, "SELECT lang, error FROM resumes WHERE vacancy_id = ? AND kind = 'error' ORDER BY id DESC LIMIT 1", vacancyId);
  return row ? { lang: choice(row, 'lang', RESUME_LANGS), error: textOrNull(row, 'error') } : null;
}

export function saveResumeError(db: Db, vacancyId: number, lang: ResumeLang, error: string): void {
  const at = now();
  transaction(db, () => {
    deleteResumeError(db, vacancyId);
    run(db, "INSERT INTO resumes (vacancy_id, lang, kind, error, created_at, updated_at) VALUES (?, ?, 'error', ?, ?, ?)", vacancyId, lang, error, at, at);
  });
}

export function deleteResumeError(db: Db, vacancyId: number): void {
  run(db, "DELETE FROM resumes WHERE vacancy_id = ? AND kind = 'error'", vacancyId);
}

export function addResumeVersion(db: Db, vacancyId: number, version: { lang: ResumeLang; doc: ResumeDoc; edited: boolean; dataHash: string }): void {
  const at = now();
  transaction(db, () => {
    clearCurrent(db, vacancyId);
    run(
      db,
      "INSERT INTO resumes (vacancy_id, lang, kind, doc_json, edited, current, data_hash, created_at, updated_at) VALUES (?, ?, 'version', ?, ?, 1, ?, ?, ?)",
      vacancyId,
      version.lang,
      JSON.stringify(version.doc),
      version.edited ? 1 : 0,
      version.dataHash,
      at,
      at,
    );
  });
}

export function chooseResumeVersion(db: Db, vacancyId: number, id: number): void {
  transaction(db, () => {
    clearCurrent(db, vacancyId);
    run(db, 'UPDATE resumes SET current = 1, updated_at = ? WHERE id = ?', now(), id);
  });
}

function clearCurrent(db: Db, vacancyId: number): void {
  run(db, "UPDATE resumes SET current = 0 WHERE vacancy_id = ? AND kind = 'version'", vacancyId);
}

export function currentResumeId(db: Db, vacancyId: number): number | null {
  const row = one(db, "SELECT id FROM resumes WHERE vacancy_id = ? AND kind = 'version' AND current = 1", vacancyId);
  return row ? number(row, 'id') : null;
}

export function fitResume(db: Db, vacancyId: number, built: number, doc: ResumeDoc): void {
  run(db, "UPDATE resumes SET doc_json = ?, updated_at = ? WHERE id = ? AND vacancy_id = ? AND kind = 'version' AND current = 1", JSON.stringify(doc), now(), built, vacancyId);
}

export function deleteResumeVersions(db: Db, versions: Pick<ResumeVersion, 'id'>[]): void {
  run(db, `DELETE FROM resumes WHERE id IN (${marks(versions)})`, ...versions.map((v) => v.id));
}
