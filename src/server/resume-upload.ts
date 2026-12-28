import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import * as repo from './repo.ts';
import { EMPTY_HEADER, RESUME_LANGS } from '../shared/resume.ts';
import type { ResumeLang } from '../shared/resume.ts';
import { RESUME_SAID } from '../shared/setup.ts';
import type { ResumeContacts, ResumeUploadBrief } from '../shared/setup.ts';
import { CONTACT_FIELDS, MAX_RESUME_CHARS, extractResume, findContacts, nameIsIn, resumeLang, withoutContacts } from './resume-file.ts';
import type { PdfLine, ResumeKind } from './resume-file.ts';
import { ActionError } from './applications.ts';

export interface Upload {
  id: string;
  fileName: string;
  kind: ResumeKind;
  text: string;
  lang: ResumeLang;
  found: ResumeContacts;
  lines: PdfLine[];
  pages: number | null;
  bytes: Uint8Array;
  path: string;
  at: number;
}

const uploads = new Map<string, Upload>();
const TTL_MS = 2 * 60 * 60 * 1000;

const REFUSAL = {
  format: 'это не PDF, не DOCX и не текстовый файл — сохраните резюме в одном из этих форматов',
  broken: 'файл не читается: он повреждён или защищён паролем — сохраните резюме заново без пароля',
  scan: 'в файле нет текста — похоже, это скан. Сохраните резюме из редактора в PDF или DOCX либо загрузите текстовый файл',
};
const THIN_PAGE_CHARS = 400;

function isBinary(char: string): boolean {
  const code = char.charCodeAt(0);
  return code === 0xfffd || code <= 0x08 || (code >= 0x0e && code <= 0x1f);
}

export async function receive(profileDir: string, bytes: Uint8Array, fileName: string, db?: Db): Promise<ResumeUploadBrief> {
  for (const [id, u] of uploads) if (Date.now() - u.at > TTL_MS) uploads.delete(id);
  if (!bytes.length) throw new ActionError('пустой файл');
  let extracted;
  try {
    extracted = await extractResume(bytes, fileName);
  } catch {
    throw new ActionError(REFUSAL.broken);
  }
  const text = extracted.text.trim().slice(0, MAX_RESUME_CHARS);
  if (extracted.kind === 'text' && text.split('').filter(isBinary).length > text.length / 50) throw new ActionError(REFUSAL.format);
  if (text.replace(/\s/g, '').length < 50) throw new ActionError(REFUSAL.scan);
  const ext = extracted.kind === 'pdf' ? 'pdf' : extracted.kind === 'docx' ? 'docx' : 'txt';
  const pages = extracted.kind === 'pdf' && extracted.pages > 0 ? extracted.pages : null;
  const found = findContacts(text);
  const settings = db ? repo.getSettings(db) : null;
  const lang = resumeLang(text);
  const manual = settings?.resumeFile ? settings.contactsManual : [];
  const kept: ResumeUploadBrief['kept'] = { en: {}, ru: {} };
  for (const headerLang of RESUME_LANGS) {
    const header = settings?.resumeHeaders[headerLang];
    for (const key of CONTACT_FIELDS) if (header?.[key].trim() && (!found[key] || manual.includes(key))) kept[headerLang][key] = header[key];
  }
  const upload: Upload = {
    id: randomUUID(),
    fileName,
    kind: extracted.kind,
    text,
    lang,
    found,
    lines: extracted.lines,
    pages,
    bytes,
    path: join(profileDir, `resume-source.${ext}`),
    at: Date.now(),
  };
  uploads.set(upload.id, upload);
  const warning = pages && text.length / pages < THIN_PAGE_CHARS ? 'Текста в файле мало для такого числа страниц — часть резюме могла оказаться картинкой. Проверьте, что в файле есть текст, а не снимок страницы.' : null;
  return { id: upload.id, fileName, kind: upload.kind, lang, found, chars: text.length, pages, warning, kept };
}

export function discard(id: string): void {
  uploads.delete(id);
}

export function get(id: string): Upload | null {
  return uploads.get(id) ?? null;
}

const shortLink = (value: string) => value.trim().replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function confirm(db: Db, id: string, contacts: ResumeContacts, lang: ResumeLang): { upload: Upload; message: string; text: string; known: Partial<ResumeContacts>[] } {
  const upload = uploads.get(id);
  if (!upload) throw new ActionError('загрузка устарела — загрузите резюме ещё раз');
  const clean: ResumeContacts = {
    name: contacts.name?.trim() ?? '',
    email: contacts.email?.trim() ?? '',
    phone: contacts.phone?.trim() ?? '',
    linkedin: shortLink(contacts.linkedin ?? ''),
    telegram: contacts.telegram?.trim() ?? '',
  };
  const settings = repo.getSettings(db);
  const before = settings.resumeHeaders[lang];
  if (!clean.name) throw new ActionError('впишите имя — по нему приложение убирает его из текста, который читает Claude');
  const known = [clean, contacts, upload.found, settings.resumeHeaders.en, settings.resumeHeaders.ru].filter((set) => set !== null);
  const guess = nameIsIn(upload.text, clean.name) ? '' : upload.found.name;
  const { text } = withoutContacts(upload.text.replace(upload.found.name, ''), known.map((set) => (set === upload.found ? { ...set, name: guess } : set)));
  writeFileSync(upload.path, upload.bytes);
  const inFile = { ...upload.found, linkedin: shortLink(upload.found.linkedin) };
  const contactsManual = CONTACT_FIELDS.filter((k) => clean[k] && !same(clean[k], inFile[k]) && (!same(clean[k], before?.[k] ?? '') || settings.contactsManual.includes(k)));
  repo.updateSettings(db, {
    resumeHeaders: { ...settings.resumeHeaders, [lang]: { ...EMPTY_HEADER, ...before, ...clean } },
    profileText: text,
    resumeFile: { fileName: upload.fileName, lang, pages: upload.pages, uploadedAt: new Date().toISOString() },
    contactsManual,
  });
  return { upload, message: `${RESUME_SAID}\n\n${text}`, text, known };
}
