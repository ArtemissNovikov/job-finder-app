import { inflateRawSync } from 'node:zlib';
import type { TextContent } from 'pdfjs-dist/types/src/display/api.d.ts';
import type { ResumeLang } from '../shared/resume.ts';
import type { ResumeContacts } from '../shared/setup.ts';
import type { Settings } from '../shared/types.ts';

export type ResumeKind = 'pdf' | 'docx' | 'text';

export type FoundContacts = ResumeContacts;

export const CONTACT_FIELDS: (keyof FoundContacts)[] = ['name', 'email', 'phone', 'linkedin', 'telegram'];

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
  return { kind, text: plainHyphens(kind === 'docx' ? docxText(bytes) : decodeText(bytes)), pages: 0, lines: [] };
}

export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1251').decode(bytes);
  }
}

const plainHyphens = (value: string) => value.replace(/[\u2010\u2011\u00ad]/g, '-');

export interface PdfPart {
  x: number;
  y: number;
  width: number;
  height: number;
  str: string;
}

function pdfRows({ items }: TextContent): Map<number, PdfPart[]> {
  const rows = new Map<number, PdfPart[]>();
  for (const item of items) {
    if (!('str' in item) || !item.str.trim()) continue;
    const part = { x: Number(item.transform[4]), y: Number(item.transform[5]), width: item.width, height: item.height, str: plainHyphens(item.str) };
    const y = Math.round(part.y);
    const key = [...rows.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
    rows.set(key, [...(rows.get(key) ?? []), part]);
  }
  return rows;
}

function rowText(parts: PdfPart[]): string {
  let line = '';
  parts.forEach((p, i) => {
    const prev = parts[i - 1];
    const gap = prev ? p.x - (prev.x + prev.width) : 0;
    line += prev && gap > Math.max(1, prev.height * 0.15) ? ` ${p.str}` : p.str;
  });
  return line.replace(/\s+/g, ' ').trim();
}

export interface PageRow {
  y: number;
  parts: PdfPart[];
  text: string;
}

export function pageRows(content: TextContent): PageRow[] {
  return [...pdfRows(content)]
    .sort((a, b) => b[0] - a[0])
    .map(([y, row]) => {
      const parts = row.toSorted((a, b) => a.x - b.x);
      return { y, parts, text: rowText(parts) };
    });
}

async function pdfText(bytes: Uint8Array): Promise<ExtractedResume> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const doc = await task.promise;
  const pages: string[] = [];
  const lines: PdfLine[] = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const rows = pageRows(await page.getTextContent());
      if (n === 1) {
        for (const { y, parts, text } of rows) {
          const x = parts[0].x;
          const right = Math.max(...parts.map((p) => p.x + p.width));
          lines.push({ page: n, text, x, y, width: right - x, height: Math.max(...parts.map((p) => p.height)) });
        }
      }
      pages.push(rows.map((row) => row.text).join('\n'));
    }
  } finally {
    await task.destroy();
  }
  return { kind: 'pdf', text: pages.join('\n\n'), pages: pages.length, lines };
}

// Свой разбор zip: зависимость ради одного файла не нужна.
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
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function zipEntry(zip: Buffer, name: string): Buffer | null {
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

const ROUND_NUMBER = /^\d{1,3}(?: \d{3})* 000 000$/;
const DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const MONTH = '(?:0?[1-9]|1[0-2])';
const YEAR = '(?:19|20)\\d{2}';
const DATE = `(?:${YEAR}[./-]${MONTH}(?:[./-]${DAY})?|(?:${DAY}[./-])?${MONTH}[./-]${YEAR}|${YEAR})(?!\\d)`;
const DASH = '‐‑‒–—−\\-';
const DATES = new RegExp(DATE, 'g');
const DATE_BEFORE = new RegExp(`^${DATE}[\\s${DASH}]*`);
const DATE_AFTER = new RegExp(`[\\s(${DASH}]+${DATE}$`);
const PERIOD_BEFORE = new RegExp(`^${DATE}\\s*[${DASH}]`);
const PHONE = /\+?\d[\d\s().‐‑–-]{7,}\d/g;
const MAX_CANDIDATE = 80;

const digitsIn = (value: string) => value.replace(/\D/g, '').length;

function withoutDates(value: string): string {
  const next = value.replace(DATE_BEFORE, '').replace(DATE_AFTER, '');
  return next === value ? value : withoutDates(next);
}

function phoneIn(candidate: string): string {
  if (digitsIn(candidate) > 15 && candidate.includes('\n')) return candidate.split('\n').map((line) => phoneIn(line.trim())).find(Boolean) ?? '';
  if (candidate.length > MAX_CANDIDATE) return '';
  const rest = withoutDates(candidate);
  if (!rest || ROUND_NUMBER.test(rest)) return '';
  const [digits, left] = [digitsIn(candidate), digitsIn(rest)];
  if (rest !== candidate && left <= 15 && left >= (/^[+(0]/.test(rest) ? 9 : 10)) return rest;
  return digits >= 9 && digits <= 15 && !PERIOD_BEFORE.test(candidate) ? candidate : '';
}

const LINKEDIN_LABELLED = /linkedin[ \t]{0,5}[:|\-–]?[ \t]{0,5}\/?(in\/[\w%-]{3,})/i;

export function findContacts(text: string): FoundContacts {
  const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(text)?.[0] ?? '';
  const short = LINKEDIN_LABELLED.exec(text)?.[1];
  const linkedin = /(?:https?:\/\/)?(?:[\w-]+\.)?linkedin\.com\/in\/[\w%-]+\/?/i.exec(text)?.[0] ?? (short ? `linkedin.com/${short}` : '');
  const telegram =
    /(?:https?:\/\/)?t\.me\/[\w]{4,}/i.exec(text)?.[0] ??
    /(?:telegram|телеграм|tg)\s*[:\-–]?\s*(@[\w]{4,})/i.exec(text)?.[1] ??
    /(?<![\p{L}\p{N}_.])(@[A-Za-z][\w]{3,})(?![\w.@-]*\.[a-z])/u.exec(text)?.[1] ??
    '';
  let phone = '';
  for (const m of text.matchAll(PHONE)) {
    phone = phoneIn(m[0].replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n'));
    if (phone) break;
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

export function resumeLang(text: string): ResumeLang {
  const cyr = (text.match(/[А-Яа-яЁё]/g) ?? []).length;
  const lat = (text.match(/[A-Za-z]/g) ?? []).length;
  return cyr > lat ? 'ru' : 'en';
}

const LABEL_ONLY = /^[\s|·•,;:()\-–—]*((e-?mail|email|почта|phone|tel|mob(ile)?|телефон|linkedin|telegram|телеграм|tg)[\s|·•,;:()\-–—]*)*$/i;

const esc = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bare = (value: string, host: RegExp) =>
  value.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(host, '').replace(/^@/, '').replace(/[/?#].*$/, '');
const letters = (value: string, gap: string) => Array.from(value.replace(/\s+/g, '')).map(esc).join(gap);
const loose = (value: string) => letters(value, '\\s*');
const spaced = (value: string) => new RegExp(letters(value, '\\s+'), 'giu');
const alone = (nick: string) => new RegExp(`(?<![\\w@./-])${esc(nick)}(?![\\w-])`, 'gi');

const linkedinNick = (contacts: Partial<FoundContacts>) => bare(contacts.linkedin ?? '', /^(?:[\w-]+\.)?linkedin\.com\/(?:in\/)?/i);
const telegramNick = (contacts: Partial<FoundContacts>) => bare(contacts.telegram ?? '', /^(?:t|telegram)\.me\//i);

export function contactPatterns(contacts: Partial<FoundContacts>): RegExp[] {
  const out: RegExp[] = [];
  const email = contacts.email?.trim() ?? '';
  if (email.length >= 3) out.push(new RegExp(loose(email), 'gi'));
  const linkedin = linkedinNick(contacts);
  if (linkedin.length >= 3) {
    out.push(new RegExp(`(?:https?://)?(?:[\\w-]+\\.)?linkedin\\.com/in/${loose(linkedin)}/?(?:\\?[^\\s]*)?`, 'gi'));
    out.push(new RegExp(`(?<![\\w.])/?in/${loose(linkedin)}/?(?![\\w-])`, 'gi'));
    if (linkedin.length >= 4) out.push(alone(linkedin), spaced(linkedin));
  }
  const telegram = telegramNick(contacts);
  if (telegram.length >= 4 && /^\w+$/.test(telegram)) {
    out.push(new RegExp(`(?:https?://)?(?:www\\.)?(?:t|telegram)\\.me/${esc(telegram)}/?`, 'gi'));
    out.push(new RegExp(`@${esc(telegram)}(?![\\w])`, 'gi'));
    out.push(alone(telegram), spaced(telegram));
  }
  const digits = (contacts.phone ?? '').replace(/\D/g, '');
  if (digits.length >= 7) out.push(new RegExp(`\\+?\\(?${digits.split('').join(`[\\s().${DASH}]*`)}\\)?`, 'g'));
  const name = (contacts.name ?? '').trim().split(/\s+/).filter(Boolean);
  if (name.join('').length >= 3) out.push(new RegExp(name.map(esc).join('\\s+'), 'giu'), spaced(name.join('')));
  return out;
}

const CUT = '\0';
const MAX_CONTACTS = 20;
const LINKEDIN_ALONE = /(?<=^[ \t]{0,20}|[^\p{L}\p{N}\s/.@_(-][ \t]{0,5}|\((?=\/?in\/[\w%]*[-\d]))\/?in\/(?!out)[\w%-]{3,}\/?(?=[ \t]{0,20}(?:$|[\0|·•,;)—–]|\.(?:\s|$)))/gimu;

const blank = (found: string) => found.replace(/[^\n]/g, CUT);

function cutKnown(text: string, sets: Partial<FoundContacts>[]): string {
  return sets.flatMap(contactPatterns).reduce((out, pattern) => out.replace(pattern, blank), text);
}

function cutAll(text: string, known: (Partial<FoundContacts> | null)[]): string {
  let out = cutKnown(text, known.filter((set) => set !== null));
  for (let i = 0; i < MAX_CONTACTS; i++) {
    const next = cutKnown(out, [{ ...findContacts(out), name: '' }]);
    if (next === out) break;
    out = next;
  }
  return out.replace(LINKEDIN_ALONE, blank);
}

const CONTACT_HINT = /@|linkedin|telegram|телеграм|t\.me\/|(?<![\p{L}\p{N}])in\/(?!out)\w{3}/iu;
const compact = (value: string) => value.replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, '').toLowerCase();
const digitsOf = (value: string) => value.replace(/\D/g, '');
const MIN_PIECE = 5;
const longNumber = (row: string) => (row.match(/\d[\d\s().\-–—−‑/]{5,}\d/g) ?? []).some((found) => digitsIn(found.replace(DATES, ' ')) >= 7);

const nameWords = (name = '') => name.toLowerCase().split(/\s+/).filter((word) => word.length >= 3);

function hasName({ text, parts }: PageRow, names: string[]): boolean {
  const words = [...text.toLowerCase().split(/[^\p{L}\p{M}'’-]+/u), ...parts.map(({ str }) => compact(str)), compact(text)];
  return names.some((name) => words.includes(name));
}

export const nameIsText = (rows: PageRow[], name = '') => !name.trim() || rows.some((row) => hasName(row, nameWords(name))) || rows.some((row) => compact(row.text).includes(compact(name)));

export function rowsWithContacts(rows: PageRow[], known: Partial<FoundContacts>[]): boolean[] {
  const cut = cutAll(rows.map(({ text }) => text).join('\n'), known).split('\n');
  const nicks = known.flatMap((set) => [linkedinNick(set), telegramNick(set)]);
  const values = [...known.flatMap((set) => Object.values(set)), ...nicks].map(compact).filter((value) => value.length >= 3);
  const phones = known.map((set) => digitsOf(set.phone ?? '')).filter((digits) => digits.length >= 7);
  const names = known.flatMap((set) => nameWords(set.name));
  const piece = ({ str }: PdfPart) =>
    (compact(str).length >= MIN_PIECE && values.some((value) => value.includes(compact(str)))) ||
    (digitsOf(str).length >= MIN_PIECE && phones.some((digits) => digits.includes(digitsOf(str))));
  return rows.map(
    (row, i) =>
      row.text !== cut[i] ||
      CONTACT_HINT.test(row.text) ||
      longNumber(row.text) ||
      values.some((value) => compact(row.text).includes(value)) ||
      phones.some((digits) => digitsOf(row.text).includes(digits)) ||
      row.parts.some(piece) ||
      hasName(row, names),
  );
}

export function stripContacts(text: string, sets: Partial<FoundContacts>[]): string {
  return tidy(cutKnown(text, sets));
}

function tidy(text: string): string {
  return text
    .replaceAll(CUT, '')
    .split(/\r?\n/)
    .filter((line, i, all) => !(LABEL_ONLY.test(line) && (line.trim() || all[i - 1]?.trim() === '')))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const stripped: unique symbol = Symbol('stripped');

export interface ContactFree {
  readonly [stripped]: true;
  readonly text: string;
}

export function withoutContacts(text: string, known: (Partial<FoundContacts> | null)[]): ContactFree {
  return { [stripped]: true, text: tidy(cutAll(text, known)) };
}

export function resumeForModel({ profileText, resumeHeaders, resumeFile }: Pick<Settings, 'profileText' | 'resumeHeaders' | 'resumeFile'>, fallback: () => string = () => ''): ContactFree {
  const text = profileText.trim() || fallback();
  const name = resumeFile ? '' : findContacts(text).name;
  return withoutContacts(text, [resumeHeaders.en, resumeHeaders.ru, { name }]);
}
