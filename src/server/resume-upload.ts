import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import * as repo from './repo.ts';
import { HEADER_FIELDS } from '../shared/resume.ts';
import type { ResumeHeader, ResumeLang } from '../shared/resume.ts';
import type { ResumeContacts, ResumeUploadBrief } from '../shared/setup.ts';
import { MAX_RESUME_CHARS, extractResume, findContacts, resumeLang, stripContacts } from './resume-file.ts';
import type { PdfLine, ResumeKind } from './resume-file.ts';
import { ActionError } from './applications.ts';

// Резюме файлом (08 ON-04; 25 UC-05, UC-06): загрузка → найденные контакты на проверку → подтверждённое — в шапку,
// агенту — текст без контактов. До подтверждения загрузка живёт только в памяти: новый файл заменяет прежний после
// кнопки, а не раньше (25 UC-06 AF-1). После — файл в папке профиля (для оформления, ON-08), текст — в profileText.

export interface Upload {
  id: string;
  fileName: string;
  kind: ResumeKind;
  text: string;
  lang: ResumeLang;
  found: ResumeContacts;
  /** Строки первой страницы PDF с координатами — чтобы закрасить контакты на картинке оформления. */
  lines: PdfLine[];
  pages: number | null;
  bytes: Uint8Array;
  /** Куда файл ляжет после подтверждения. */
  path: string;
  /** Подтверждённые контакты — после «Отправить агенту». */
  confirmed: ResumeContacts | null;
  at: number;
}

const uploads = new Map<string, Upload>();
const TTL_MS = 2 * 60 * 60 * 1000;

/** Почему файл не принят (25 ER-RES-01): причина — одна из трёх, с тем, что делать. */
const REFUSAL = {
  format: 'это не PDF, не DOCX и не текстовый файл — сохраните резюме в одном из этих форматов',
  broken: 'файл не читается: он повреждён или защищён паролем — сохраните резюме заново без пароля',
  scan: 'в файле нет текста — похоже, это скан. Сохраните резюме из редактора в PDF или DOCX либо загрузите текстовый файл',
};
/** Меньше знаков на страницу — часть резюме, скорее всего, картинкой. */
const THIN_PAGE_CHARS = 400;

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
  // Двоичный файл, прочитанный как текст, — знаки замены и управляющие символы.
  if (extracted.kind === 'text' && (text.match(/[\uFFFD\u0000-\u0008\u000E-\u001F]/g) ?? []).length > text.length / 50) throw new ActionError(REFUSAL.format);
  if (text.replace(/\s/g, '').length < 50) throw new ActionError(REFUSAL.scan);
  const ext = extracted.kind === 'pdf' ? 'pdf' : extracted.kind === 'docx' ? 'docx' : 'txt';
  const pages = extracted.kind === 'pdf' && extracted.pages > 0 ? extracted.pages : null;
  const found = findContacts(text);
  const settings = db ? repo.getSettings(db) : null;
  const lang = resumeLang(text);
  const header = settings?.resumeHeaders?.[lang] ?? null;
  // 25 UC-06: вписанное руками остаётся в поле; найденное в новом файле показывается рядом, если отличается.
  const manual: Partial<ResumeContacts> = {};
  for (const key of settings?.resumeFile ? settings.contactsManual : []) if (header?.[key]?.trim()) manual[key] = header[key];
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
    confirmed: null,
    at: Date.now(),
  };
  uploads.set(upload.id, upload);
  const warning = pages && text.length / pages < THIN_PAGE_CHARS ? 'Текста в файле мало для такого числа страниц — часть резюме могла оказаться картинкой. Проверьте, что в файле есть текст, а не снимок страницы.' : null;
  return { id: upload.id, fileName, kind: upload.kind, lang, found, chars: text.length, pages, warning, manual };
}

/** Забыть неподтверждённую загрузку: соискатель ушёл с шага, не нажав кнопку (25 UC-06 AF-1). */
export function discard(id: string): void {
  uploads.delete(id);
}

export function get(id: string): Upload | null {
  return uploads.get(id) ?? null;
}

/** Ссылки — видимым текстом без протокола, как в шапке резюме (19 RS-05). */
const shortLink = (value: string) => value.trim().replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Подтверждение: непустые контакты — в шапку резюме языка `lang` (остальные поля шапки не трогаются); из текста вырезаются
 * по сути и подтверждённые, и найденные в файле, но не выбранные (25 FL-06). Файл ложится в папку профиля, текст без
 * контактов — в profileText. Возвращает текст для агента.
 */
export function confirm(db: Db, id: string, contacts: ResumeContacts, lang: ResumeLang): { upload: Upload; message: string; text: string } {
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
  const empty = Object.fromEntries(HEADER_FIELDS.map((k) => [k, ''])) as unknown as ResumeHeader;
  const current = settings.resumeHeaders?.[lang] ?? empty;
  const filled = Object.fromEntries(Object.entries(clean).filter(([, v]) => v)) as Partial<ResumeHeader>;
  const text = stripContacts(upload.text, [clean, { ...contacts }, upload.found]);
  writeFileSync(upload.path, upload.bytes);
  // Вписано руками — то, что не совпадает с найденным в файле.
  const contactsManual = (Object.keys(clean) as (keyof ResumeContacts)[]).filter((k) => clean[k] && !same(clean[k], k === 'linkedin' ? shortLink(upload.found[k]) : upload.found[k]));
  repo.updateSettings(db, {
    resumeHeaders: { ...settings.resumeHeaders, [lang]: { ...empty, ...current, ...filled } },
    profileText: text,
    resumeFile: { fileName: upload.fileName, lang, pages: upload.pages, uploadedAt: new Date().toISOString() },
    contactsManual,
  });
  upload.confirmed = clean;
  return { upload, message: `Моё резюме — файл «${upload.fileName}», контакты убраны приложением:\n\n${text}`, text };
}
