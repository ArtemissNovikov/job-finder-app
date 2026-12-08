import { inflateRawSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { ResumeLang } from '../shared/resume.ts';
import type { ResumeContacts } from '../shared/setup.ts';

// Резюме файлом при первичной настройке (08 ON-04, NFR-35): текст достаёт приложение, без модели; контакты находит
// регулярными выражениями, человек их проверяет, подтверждённое вырезается из текста до отправки агенту.

export type ResumeKind = 'pdf' | 'docx' | 'text';

export type FoundContacts = ResumeContacts;

export const CONTACT_FIELDS: (keyof FoundContacts)[] = ['name', 'email', 'phone', 'linkedin', 'telegram'];

/** Строка текста PDF: что написано, где на странице (в точках PDF) и каким размером — для разметки и закраски контактов. */
export interface PdfLine {
  page: number;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExtractedResume {
  kind: ResumeKind;
  text: string;
  pages: number;
  /** Только у PDF: строки первой страницы с координатами. */
  lines: PdfLine[];
}

export const MAX_RESUME_CHARS = 40_000;

export function resumeKind(bytes: Uint8Array, fileName: string): ResumeKind {
  const head = Buffer.from(bytes.subarray(0, 5)).toString('latin1');
  if (head.startsWith('%PDF') || /\.pdf$/i.test(fileName)) return 'pdf';
  if (head.startsWith('PK') || /\.docx$/i.test(fileName)) return 'docx';
  return 'text';
}

export async function extractResume(bytes: Uint8Array, fileName: string): Promise<ExtractedResume> {
  const kind = resumeKind(bytes, fileName);
  if (kind === 'pdf') return pdfText(bytes);
  if (kind === 'docx') return { kind, text: docxText(bytes), pages: 0, lines: [] };
  return { kind, text: decodeText(bytes), pages: 0, lines: [] };
}

/** Текст файла: UTF-8 (с BOM или без), UTF-16 с BOM, иначе Windows-1251 — как у транскриптов интервью. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1251').decode(bytes);
  }
}

async function pdfText(bytes: Uint8Array): Promise<ExtractedResume> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // Стандартные шрифты PDF — из пакета: без них pdf.js предупреждает в журнале; текст достаётся и так.
  const fonts = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts').split('\\').join('/') + '/';
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), standardFontDataUrl: fonts, verbosity: 0 });
  const doc = await task.promise;
  const pages: string[] = [];
  const lines: PdfLine[] = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      // Куски текста одной строки — с одной высотой по y; строки сверху вниз, куски слева направо.
      const rows = new Map<number, { x: number; width: number; height: number; str: string }[]>();
      for (const item of content.items as { str?: string; transform: number[]; width: number; height: number }[]) {
        if (!item.str?.trim()) continue;
        const y = Math.round(item.transform[5]);
        const key = [...rows.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
        rows.set(key, [...(rows.get(key) ?? []), { x: item.transform[4], width: item.width, height: item.height, str: item.str }]);
      }
      const sorted = [...rows.entries()].sort((a, b) => b[0] - a[0]);
      const text: string[] = [];
      for (const [y, parts] of sorted) {
        parts.sort((a, b) => a.x - b.x);
        let line = '';
        parts.forEach((p, i) => {
          const prev = parts[i - 1];
          const gap = prev ? p.x - (prev.x + prev.width) : 0;
          line += prev && gap > Math.max(1, prev.height * 0.15) ? ` ${p.str}` : p.str;
        });
        line = line.replace(/\s+/g, ' ').trim();
        text.push(line);
        if (n === 1) {
          const x = parts[0].x;
          const right = Math.max(...parts.map((p) => p.x + p.width));
          lines.push({ page: n, text: line, x, y, width: right - x, height: Math.max(...parts.map((p) => p.height)) });
        }
      }
      pages.push(text.join('\n'));
    }
  } finally {
    await task.destroy();
  }
  return { kind: 'pdf', text: pages.join('\n\n'), pages: pages.length, lines };
}

/** DOCX — zip-архив; текст — в word/document.xml. Разбор архива свой: зависимость ради одного файла не нужна. */
export function docxText(bytes: Uint8Array): string {
  const xml = zipEntry(Buffer.from(bytes), 'word/document.xml');
  if (!xml) throw new Error('в файле нет текста документа Word — сохраните резюме как PDF или DOCX');
  return xml
    .toString('utf8')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function zipEntry(zip: Buffer, name: string): Buffer | null {
  // Конец центрального каталога: подпись 0x06054b50 в последних 64 КБ.
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let k = 0; k < count && at + 46 <= zip.length; k++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const entry = zip.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    if (entry === name) {
      const dataAt = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(dataAt, dataAt + size);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data);
      return null;
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const SECTION_WORDS = /^(resume|cv|curriculum vitae|summary|profile|experience|резюме|о себе|опыт работы|контакты)$/i;

/** Контакты из текста резюме — регулярными выражениями, без модели (08 ON-04). Не нашлось — пустая строка. */
export function findContacts(text: string): FoundContacts {
  const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(text)?.[0] ?? '';
  const linkedin = /(?:https?:\/\/)?(?:[\w-]+\.)?linkedin\.com\/in\/[\w%-]+\/?/i.exec(text)?.[0] ?? '';
  const telegram =
    /(?:https?:\/\/)?t\.me\/[\w]{4,}/i.exec(text)?.[0] ??
    /(?:telegram|телеграм|tg)\s*[:\-–]?\s*(@[\w]{4,})/i.exec(text)?.[1] ??
    /(?:^|[\s(])(@[A-Za-z][\w]{3,})(?![\w.@-]*\.[a-z])/m.exec(text)?.[1] ??
    '';
  let phone = '';
  for (const m of text.matchAll(/\+?\d[\d\s().\-–]{7,}\d/g)) {
    const digits = m[0].replace(/\D/g, '');
    // Годы работы («2019 — 2023») — не телефон: у телефона 9–15 цифр и не только годы.
    if (digits.length >= 9 && digits.length <= 15 && !/^(19|20)\d{2}\s*[–-]\s*(19|20)\d{2}$/.test(m[0].trim())) {
      phone = m[0].trim();
      break;
    }
  }
  let name = '';
  for (const raw of text.split(/\r?\n/).slice(0, 8)) {
    const line = raw.trim();
    if (!line) continue;
    const words = line.split(/\s+/);
    if (
      words.length >= 2 &&
      words.length <= 4 &&
      line.length <= 50 &&
      !/[\d@:|/]/.test(line) &&
      words.every((w) => /^[A-ZА-ЯЁ][\p{L}'’.-]*$/u.test(w)) &&
      !SECTION_WORDS.test(line)
    ) {
      name = line;
      break;
    }
  }
  return { name, email, phone, linkedin, telegram };
}

/** Язык резюме — по буквам: кириллицы больше латиницы — русский. */
export function resumeLang(text: string): ResumeLang {
  const cyr = (text.match(/[А-Яа-яЁё]/g) ?? []).length;
  const lat = (text.match(/[A-Za-z]/g) ?? []).length;
  return cyr > lat ? 'ru' : 'en';
}

const LABEL_ONLY = /^[\s|·•,;:()\-–—]*((e-?mail|email|почта|phone|tel|mob(ile)?|телефон|linkedin|telegram|телеграм|tg)[\s|·•,;:()\-–—]*)*$/i;

const esc = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Ник без обёртки: «@nick», «t.me/nick», «https://www.linkedin.com/in/nick/» → «nick». */
const bare = (value: string, host: RegExp) =>
  value.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(host, '').replace(/^@/, '').replace(/[/?#].*$/, '');
/** Ник отдельным словом — не внутри другого слова, адреса или почты. */
const alone = (nick: string) => new RegExp(`(?<![\\w@./-])${esc(nick)}(?![\\w-])`, 'gi');

/**
 * Как контакт может быть записан в тексте (25 FL-06): по сути, а не по написанию. Telegram и LinkedIn — по нику, без «@»,
 * «t.me/» и «linkedin.com/in/»; телефон — по цифрам, без пробелов, скобок и дефисов; почта и имя — без учёта регистра.
 * Длинные написания — первыми: адрес вырезается целиком, а не только ник из него.
 */
export function contactPatterns(contacts: Partial<FoundContacts>): RegExp[] {
  const out: RegExp[] = [];
  const email = contacts.email?.trim() ?? '';
  if (email.length >= 3) out.push(new RegExp(esc(email), 'gi'));
  const linkedin = bare(contacts.linkedin ?? '', /^(?:[\w-]+\.)?linkedin\.com\/(?:in\/)?/i);
  if (linkedin.length >= 3) {
    out.push(new RegExp(`(?:https?://)?(?:[\\w-]+\\.)?linkedin\\.com/in/${esc(linkedin)}/?(?:\\?[^\\s]*)?`, 'gi'));
    out.push(new RegExp(`(?<![\\w.])/?in/${esc(linkedin)}/?(?![\\w-])`, 'gi'));
    if (linkedin.length >= 4) out.push(alone(linkedin));
  }
  const telegram = bare(contacts.telegram ?? '', /^(?:t|telegram)\.me\//i);
  if (telegram.length >= 4 && /^\w+$/.test(telegram)) {
    out.push(new RegExp(`(?:https?://)?(?:www\\.)?(?:t|telegram)\\.me/${esc(telegram)}/?`, 'gi'));
    out.push(new RegExp(`@${esc(telegram)}(?![\\w])`, 'gi'));
    out.push(alone(telegram));
  }
  const digits = (contacts.phone ?? '').replace(/\D/g, '');
  if (digits.length >= 7) out.push(new RegExp(`\\+?\\(?${digits.split('').join('[\\s().\\-–]*')}\\)?`, 'g'));
  const name = (contacts.name ?? '').trim().split(/\s+/).filter(Boolean);
  if (name.join('').length >= 3) out.push(new RegExp(name.map(esc).join('\\s+'), 'giu'));
  return out;
}

/**
 * Текст без контактов: каждый контакт вырезается во всех написаниях (25 FL-06); строки, где остались только подписи
 * и разделители, убираются. Наборов несколько — подтверждённые соискателем и найденные в файле: вырезаются все.
 */
export function stripContacts(text: string, sets: Partial<FoundContacts>[]): string {
  let out = text;
  for (const pattern of sets.flatMap(contactPatterns)) out = out.replace(pattern, '');
  return out
    .split(/\r?\n/)
    .filter((line, i, all) => !(LABEL_ONLY.test(line) && (line.trim() || all[i - 1]?.trim() === '')))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
