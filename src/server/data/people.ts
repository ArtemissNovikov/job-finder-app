import type { Db } from '../db.ts';
import type { CompanyPeople, ContactCandidate } from '../../shared/types.ts';
import { CONFIDENCES, EMAIL_KINDS } from '../../shared/types.ts';
import { all, choiceOrNull, number, numberOrNull, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';

export type FoundPerson = Omit<ContactCandidate, 'id' | 'foundAt'>;

const toPerson = (row: Row): ContactCandidate => ({
  id: number(row, 'id'),
  name: text(row, 'name'),
  role: textOrNull(row, 'role'),
  priority: numberOrNull(row, 'priority'),
  why: textOrNull(row, 'why'),
  linkedinUrl: textOrNull(row, 'linkedin_url'),
  email: textOrNull(row, 'email'),
  emailKind: choiceOrNull(row, 'email_kind', EMAIL_KINDS),
  emailEvidenceUrl: textOrNull(row, 'email_evidence_url'),
  emailPattern: textOrNull(row, 'email_pattern'),
  telegram: textOrNull(row, 'telegram'),
  sourceUrl: text(row, 'source_url'),
  confidence: choiceOrNull(row, 'confidence', CONFIDENCES),
  foundAt: text(row, 'found_at'),
});

/** Последний поиск по компании и все найденные люди; не искали — `null`. */
export function companyPeople(db: Db, companyKey: string): CompanyPeople | null {
  const search = one(db, 'SELECT company_label, searched_at, notes, company_linkedin_url FROM company_searches WHERE company_key = ?', companyKey);
  if (!search) return null;
  const people = all(
    db,
    `SELECT id, name, role, priority, why, linkedin_url, email, email_kind, email_evidence_url, email_pattern, telegram, source_url,
       confidence, found_at
     FROM company_people WHERE company_key = ? ORDER BY priority, id`,
    companyKey,
  );
  return {
    company: text(search, 'company_label'),
    searchedAt: text(search, 'searched_at'),
    notes: textOrNull(search, 'notes'),
    companyLinkedinUrl: textOrNull(search, 'company_linkedin_url'),
    people: readAll(people, toPerson),
  };
}

const personValues = (p: FoundPerson, at: string) => [
  p.name, p.role, p.priority, p.why, p.linkedinUrl, p.email, p.emailKind, p.emailEvidenceUrl, p.emailPattern, p.telegram, p.sourceUrl, p.confidence, at,
];

export function addCompanyPerson(db: Db, companyKey: string, person: FoundPerson, at: string): void {
  run(
    db,
    `INSERT INTO company_people (name, role, priority, why, linkedin_url, email, email_kind, email_evidence_url,
       email_pattern, telegram, source_url, confidence, found_at, company_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ...personValues(person, at),
    companyKey,
  );
}

export function updateCompanyPerson(db: Db, id: number, person: FoundPerson, at: string): void {
  run(
    db,
    `UPDATE company_people SET name = ?, role = ?, priority = ?, why = ?, linkedin_url = ?, email = ?, email_kind = ?,
       email_evidence_url = ?, email_pattern = ?, telegram = ?, source_url = ?, confidence = ?, found_at = ? WHERE id = ?`,
    ...personValues(person, at),
    id,
  );
}

export interface CompanySearch {
  companyKey: string;
  company: string;
  searchedAt: string;
  notes: string;
  model: string;
  durationMs: number;
  companyLinkedinUrl: string | null;
}

/** Страница компании, найденная раньше, не теряется, если в этот раз её не нашли. */
export function saveCompanySearch(db: Db, search: CompanySearch): void {
  run(
    db,
    `INSERT INTO company_searches (company_key, company_label, searched_at, notes, model, duration_ms, company_linkedin_url)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(company_key) DO UPDATE SET company_label = excluded.company_label, searched_at = excluded.searched_at,
       notes = excluded.notes, model = excluded.model, duration_ms = excluded.duration_ms,
       company_linkedin_url = COALESCE(excluded.company_linkedin_url, company_searches.company_linkedin_url)`,
    search.companyKey,
    search.company,
    search.searchedAt,
    search.notes,
    search.model,
    search.durationMs,
    search.companyLinkedinUrl,
  );
}
