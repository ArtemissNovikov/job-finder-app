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

// Резюме файлом в общем разговоре (08 ON-04): загрузка → найденные контакты на проверку → подтверждённое — в шапку,
// агенту — текст без контактов. Загрузка живёт в памяти до подтверждения; файл — в папке профиля, для оформления (ON-08).

export interface Upload {
  id: string;
  fileName: string;
  kind: ResumeKind;
  text: string;
  lang: ResumeLang;
  found: ResumeContacts;
  /** Строки первой страницы PDF с координатами — чтобы закрасить контакты на картинке оформления. */
  lines: PdfLine[];
  path: string;
  /** Подтверждённые контакты — после «Отправить агенту». */
  confirmed: ResumeContacts | null;
  at: number;
}

const uploads = new Map<string, Upload>();
const TTL_MS = 2 * 60 * 60 * 1000;

export async function receive(profileDir: string, bytes: Uint8Array, fileName: string): Promise<ResumeUploadBrief> {
  for (const [id, u] of uploads) if (Date.now() - u.at > TTL_MS) uploads.delete(id);
  if (!bytes.length) throw new ActionError('пустой файл');
  let extracted;
  try {
    extracted = await extractResume(bytes, fileName);
  } catch (error) {
    throw new ActionError(`не удалось прочитать файл: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = extracted.text.trim().slice(0, MAX_RESUME_CHARS);
  if (text.replace(/\s/g, '').length < 50) {
    throw new ActionError('в файле почти нет текста — возможно, это скан. Сохраните резюме как PDF с текстом или DOCX, или вставьте текст в поле');
  }
  const ext = extracted.kind === 'pdf' ? 'pdf' : extracted.kind === 'docx' ? 'docx' : 'txt';
  const path = join(profileDir, `resume-source.${ext}`);
  writeFileSync(path, bytes);
  const upload: Upload = {
    id: randomUUID(),
    fileName,
    kind: extracted.kind,
    text,
    lang: resumeLang(text),
    found: findContacts(text),
    lines: extracted.lines,
    path,
    confirmed: null,
    at: Date.now(),
  };
  uploads.set(upload.id, upload);
  return { id: upload.id, fileName, kind: upload.kind, lang: upload.lang, found: upload.found, chars: text.length };
}

export function get(id: string): Upload | null {
  return uploads.get(id) ?? null;
}

/** Ссылки — видимым текстом без протокола, как в шапке резюме (19 RS-05). */
const shortLink = (value: string) => value.trim().replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');

/**
 * Подтверждение: непустые контакты — в шапку резюме языка `lang` (остальные поля шапки не трогаются);
 * из текста вырезаются и подтверждённые, и найденные значения. Возвращает реплику для агента.
 */
export function confirm(db: Db, id: string, contacts: ResumeContacts, lang: ResumeLang): { upload: Upload; message: string } {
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
  repo.updateSettings(db, { resumeHeaders: { ...settings.resumeHeaders, [lang]: { ...empty, ...current, ...filled } } });
  upload.confirmed = clean;
  const values = [...Object.values(clean), ...Object.values(upload.found), contacts.linkedin ?? ''];
  const text = stripContacts(upload.text, values);
  return { upload, message: `Моё резюме — файл «${upload.fileName}», контакты убраны приложением:\n\n${text}` };
}
