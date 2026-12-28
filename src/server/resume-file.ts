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

const DOCUMENT = 'resume|cv|curriculum vitae|резюме';
const NAME_LABEL = new RegExp(`^(?:(?:${DOCUMENT}|name|имя|фио)\\s*[:—–-]\\s*|(?:${DOCUMENT})(?:\\s+of)?\\s+)`, 'i');
const NAME_TAIL = new RegExp(`(?:['’]s)?\\s*[:|—–-]?\\s+(?:${DOCUMENT})$`, 'i');
const AFTER_NAME = /\s*[|,(·•/]|\s+[—–-]\s/;
const JOB_WORDS =
  /(?<!\p{L})(?:analyst|engineer|developer|programmer|manager|owner|architect|designer|consultant|specialist|officer|scientist|administrator|tester|director|lead|head|senior|junior|middle|chief|business|system|systems|product|project|software|data|full-?stack|аналитик|инженер|разработчик|программист|менеджер|архитектор|дизайнер|консультант|специалист|администратор|тестировщик|директор|руководитель|старший|ведущий|младший|главный|бизнес-?аналитик|бизнес|системный|продакт|проджект)(?!\p{L})/iu;
const SECTION_WORDS =
  /(?<!\p{L})(?:resume|cv|curriculum|summary|profile|experience|employment|history|skills|education|contacts?|about|objective|information|details|certifications?|languages|projects|резюме|о себе|обо мне|опыт|навыки|образование|контакты|контактная|информация|сведения|данные|профиль|цель|языки|проекты|сертификаты)(?!\p{L})/iu;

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
const YEAR_AFTER = new RegExp(` [${DASH}] ${YEAR}$`);
const STANDARD = new RegExp(`^(?:\\d{2}\\.\\d{3}|\\d{5}(?:\\.\\d{1,2})?)[${DASH}]${YEAR}$`);
const PHONE_START = /^[+(078]/;
const CUT = '\0';
const PHONE = /\+?\d[\d\s().‐‑–-]{7,}\d/g;
const MAX_CANDIDATE = 80;

const digitsIn = (value: string) => value.replace(/\D/g, '').length;

function withoutDates(value: string): string {
  const next = value.replace(DATE_BEFORE, '').replace(DATE_AFTER, '');
  return next === value ? value : withoutDates(next);
}

function phonesInRow(numbers: string): string[] {
  const phones = [''];
  for (const group of numbers.split(' ')) {
    const last = phones[phones.length - 1];
    if (digitsIn(last) >= 9 && (PHONE_START.test(group) || last.startsWith(`${group} `))) phones.push(group);
    else phones[phones.length - 1] = `${last} ${group}`.trim();
  }
  return phones;
}

function phoneIn(candidate: string): string {
  if (digitsIn(candidate) > 15 && candidate.includes('\n')) return candidate.split('\n').map((line) => phoneIn(line.trim())).find(Boolean) ?? '';
  if (candidate.length > MAX_CANDIDATE) return '';
  const rest = withoutDates(candidate);
  if (!rest || ROUND_NUMBER.test(rest)) return '';
  const [digits, left] = [digitsIn(candidate), digitsIn(rest)];
  if (rest !== candidate && left <= 15 && left >= (/^[+(0]/.test(rest) ? 9 : 10)) return rest;
  if (left > 15) {
    const row = phonesInRow(rest);
    return row.length > 1 && row.every((phone) => digitsIn(phone) >= 9 && phoneIn(phone)) ? row[0] : '';
  }
  return digits >= 9 && digits <= 15 && ![PERIOD_BEFORE, YEAR_AFTER, STANDARD].some((not) => not.test(candidate)) ? candidate : '';
}

const LINKEDIN_LABELLED = /linkedin[ \t]{0,5}[:|\-–]?[ \t]{0,5}\/?(in\/[\w%-]{3,})/i;
const LINKEDIN = 'linkedin|линкедин';
const TELEGRAM = 'telegram|телеграм|tg';
const NETWORK = `${LINKEDIN}|${TELEGRAM}|skype|скайп|discord|github|gitlab|facebook|фейсбук|fb|instagram|twitter|vk`;
const NICK_LABELLED = new RegExp(`(?<![\\p{L}\\p{N}./-])(${NETWORK})(?: id)?[ \\t]{0,5}(:[ \\t]{0,5}\\n|[:|–—-]?)[ \\t]{0,5}(@?(?:live:)?[\\w.-]{3,64}(?:#\\d{4})?)(?![\\w/@:])`, 'giu');
const NOT_NICK = /^(?:actions|ads|api|bots?|business|content|copilot|enterprise|learning|marketing|pages|premium|projects|recruiter|sales)$/i;
const CONTACT_NEXT = new RegExp(`^[,/]?[ \\t]*(?:$|[${CUT}|·•;)]|https?:|www\\.|[\\w.+-]*@|\\+?[\\d(][\\d ().-]{7}|(?:${NETWORK}|e?-?mail|почта)(?!\\p{L}))`, 'iu');

interface Nick {
  label: string;
  nick: string;
  at: number;
  end: number;
}

function labelledNicks(text: string): Nick[] {
  return [...text.matchAll(NICK_LABELLED)].flatMap((found) => {
    const [whole, label, colon, said] = found;
    const nick = said.replace(/[.-]+$/, '');
    const end = found.index + whole.length;
    const next = text.slice(end, end + MAX_CANDIDATE).split('\n', 1)[0];
    const marked = /^@|:/.test(nick);
    const odd = /^[a-z][\w.-]*[\d_.-]/i.test(nick);
    const person = colon !== '' || !/github|gitlab/i.test(label);
    const ends = CONTACT_NEXT.test(next);
    const isNick = colon === ':' ? marked || ends || (odd && /^(?:,| *[^\p{Ll}\s])/u.test(next)) : person && (marked || (odd && /^[a-z]/.test(nick))) && ends;
    return isNick && !NOT_NICK.test(nick) ? [{ label, nick, at: end - said.length, end }] : [];
  });
}

const EMAIL_AT = '(?:@|[ \\t]{0,3}[[({][ \\t]?(?:at|собака|@)[ \\t]?[\\])}][ \\t]{0,3})';
const EMAIL_DOT = '(?:\\.|[ \\t]{0,3}[[({][ \\t]?(?:dot|точка)[ \\t]?[\\])}][ \\t]{0,3})';
const EMAIL = new RegExp(`(?<![\\w.+-])[\\w.+-]+${EMAIL_AT}[\\w-]+(?:${EMAIL_DOT}[\\w-]+)+`, 'i');
const plainEmail = (value: string) => value.replace(new RegExp(EMAIL_AT, 'gi'), '@').replace(new RegExp(EMAIL_DOT, 'gi'), '.');

export function findContacts(text: string): FoundContacts {
  const email = plainEmail(EMAIL.exec(text)?.[0] ?? '');
  const nicks = labelledNicks(text);
  const nickAt = (network: string) => nicks.find(({ label }) => new RegExp(network, 'i').test(label))?.nick.replace(/^@/, '') ?? '';
  const short = LINKEDIN_LABELLED.exec(text)?.[1] ?? (nickAt(LINKEDIN) && `in/${nickAt(LINKEDIN)}`);
  const linkedin = /(?:https?:\/\/)?(?:[\w-]+\.)?linkedin\.com\/in\/[\p{L}\p{N}_%-]+\/?/iu.exec(text)?.[0] ?? (short && `linkedin.com/${short}`);
  const telegram =
    /(?:https?:\/\/)?(?<![\w-])(?:t|telegram)\.me\/[\w]{4,}/i.exec(text)?.[0] ??
    /^\w{4,}$/.exec(nickAt(TELEGRAM))?.[0].replace(/^/, '@') ??
    /(?<![\p{L}\p{N}_.])(@[A-Za-z][\w]{3,})(?![\w.@-]*\.[a-z]|\/?[\w-])/u.exec(text)?.[1] ??
    '';
  let phone = '';
  for (const m of text.matchAll(PHONE)) {
    phone = phoneIn(m[0].replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n'));
    if (phone) break;
  }
  const top = text.split(/\r?\n/).slice(0, 8).map((line) => line.trim().slice(0, 120).replace(NAME_LABEL, '').replace(NAME_TAIL, '')).filter((line) => line && !SECTION_WORDS.test(line));
  const [first = '', second = ''] = top;
  const heading = JOB_WORDS.test(first) ? [nameAtStart(first), first.split(JOB_WORDS).at(-1)?.trim() ?? '', nameAtStart(second)] : [nameAtStart(first)];
  const name = [...heading, ...top.filter((line) => !JOB_WORDS.test(line))].find(isPersonName) ?? '';
  return { name, email, phone, linkedin, telegram };
}

const nameAtStart = (line: string) => line.split(AFTER_NAME)[0].split(JOB_WORDS)[0].trim();

const PARTICLE = /^(?:van|von|der|den|de|da|di|del|la|le|bin|ibn|al)$/;

function isPersonName(line: string): boolean {
  const words = line.split(/\s+/);
  return words.length >= 2 && words.length <= 5 && line.length <= 50 && words.every((w, i) => /^\p{Lu}[\p{L}'’.-]*$/u.test(w) || (i > 0 && PARTICLE.test(w)));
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
const looseEmail = (value: string) => loose(value).replaceAll('@', EMAIL_AT).replaceAll('\\.', EMAIL_DOT);
const spaced = (value: string) => new RegExp(letters(value, '\\s+'), 'giu');
const alone = (nick: string) => new RegExp(`(?<![\\w-])${esc(nick)}(?![\\w-])`, 'gi');

const linkedinNick = (contacts: Partial<FoundContacts>) => bare(contacts.linkedin ?? '', /^(?:[\w-]+\.)?linkedin\.com\/(?:in\/)?/i);
const telegramNick = (contacts: Partial<FoundContacts>) => bare(contacts.telegram ?? '', /^(?:t|telegram)\.me\//i);

export function contactPatterns(contacts: Partial<FoundContacts>): RegExp[] {
  const out: RegExp[] = [];
  const email = contacts.email?.trim() ?? '';
  if (email.length >= 3) out.push(new RegExp(looseEmail(email), 'gi'));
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
  if (name.join('').length >= 3) out.push(new RegExp(name.map(esc).join('\\s+'), 'giu'));
  return out;
}

const MAX_CONTACTS = 20;
const LINKEDIN_ALONE = /(?<=^[ \t]{0,20}|[^\p{L}\p{N}\s/.@_(-][ \t]{0,5}|\((?=\/?in\/[\w%]*[-\d]))\/?in\/(?!out)[\w%-]{3,}\/?(?=[ \t]{0,20}(?:$|[\0|·•,;)—–]|\.(?:\s|$)))/gimu;

const PROFILE_LINK =
  /(?:https?:\/\/)?(?<![\w-])(?:(?:[\w-]+\.)?(?:(?:github|gitlab|facebook|fb|instagram|twitter|x|vk|t|telegram|kaggle|leetcode)\.(?:com|me)|behance\.net|dribbble\.com|bitbucket\.org|linktr\.ee|career\.habr\.com|linkedin\.com\/pub|habr\.com(?:\/\w\w)?\/users|hh\.ru\/resume|stackoverflow\.com\/users|xing\.com\/profile|upwork\.com\/freelancers)\/[^\s\0|·•,;()<>"»]+|[\w-]+\.(?:github\.io|notion\.site)(?:\/[\w./-]*)?|skype:[\w.:-]{3,}(?:\?\w+)?)/gi;
const HANDLE = /(?<![\p{L}\p{N}_.@])@[A-Za-z]\w*-[\w-]+(?![\w./-])/gu;

const blank = (found: string) => found.replace(/[^\n]/g, CUT);
const blankAt = (text: string, at: number, end: number) => text.slice(0, at) + blank(text.slice(at, end)) + text.slice(end);

const CYRILLIC = 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя';
const LATIN = 'a b v g d e e zh z i i k l m n o p r s t u f h ts ch sh sh  i  e iu ia'.split(' ');
const SPELLINGS: [RegExp, string][] = [
  [/shch|sch/g, 'sh'], [/kh/g, 'h'], [/tz/g, 'ts'], [/ph/g, 'f'], [/x/g, 'ks'], [/ck|c(?!h)|q/g, 'k'], [/w/g, 'v'], [/[yj]/g, 'i'], [/['’]/g, ''], [/i+[eo]/g, 'e'], [/(.)\1+/g, '$1'], [/er$/, 'r'],
];
const sound = (word: string) =>
  SPELLINGS.reduce((out, [from, to]) => out.replace(from, to), word.normalize('NFC').toLowerCase().replace(/[а-яё]/g, (letter) => LATIN[CYRILLIC.indexOf(letter)]));

const WORD = /\p{L}[\p{L}\p{M}'’-]*/gu;
const SITE = /(?:https?:\/\/)?(?<![\w@.-])[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?:\/[^\s\0|·•,;()<>"»]*)?(?![\w@-])/gi;
const SPACED_WORD = /(?<!\p{L})\p{L}(?:\s+\p{L}(?!\p{L})){2,}/gu;

function cutName(text: string, name = ''): string {
  const parts = (name.match(WORD) ?? []).map(sound);
  if (!parts.length) return text;
  const whole = [parts.join(''), parts.toReversed().join('')].map(sound);
  const own = new Set(parts.filter((part) => part.length >= 3).flatMap((part) => [part, ...parts.filter((other) => other !== part).map((other) => other[0] + part)]));
  const isOwn = (site: string) => {
    const path = compact(site).replace(/^https?:\/\//, '');
    return path.split(/[./_-]/).some((label) => own.has(sound(label))) || (whole[0].length >= 6 && whole.some((said) => sound(path.replace(/[./_-]/g, '')).includes(said)));
  };
  const noSites = text.replace(SITE, (found) => (isOwn(found) ? blank(found) : found));
  let out = noSites.replace(SPACED_WORD, (found) => (whole.some((said) => sound(compact(found)).includes(said)) ? blank(found) : found));
  const words = [...noSites.matchAll(WORD)].map((found) => ({ said: found[0], sound: sound(found[0]), at: found.index, end: found.index + found[0].length }));
  const near = (word: (typeof words)[number], part: string) =>
    word.sound === part || (/^\p{Lu}/u.test(word.said) && ((part.startsWith(word.sound) && (word.sound.length >= 3 || word.said.length === 1)) || (part.length >= 3 && word.sound.startsWith(part))));
  words.slice(1).forEach((next, i) => {
    const word = words[i];
    if (!/^(?:[.,]?\s+|\.)$/.test(noSites.slice(word.end, next.at))) return;
    const isName = parts.some((a, k) => parts.some((b, n) => k !== n && near(word, a) && near(next, b) && (word.sound === a || next.sound === b)));
    if (isName) out = blankAt(out, word.at, next.end);
  });
  return out;
}

export const nameIsIn = (text: string, name: string): boolean =>
  text.replace(/\S*[@./_]\S*/g, ' ').split('\n').some((line) => cutName(line, name) !== line);

const cutNames = (text: string, sets: Partial<FoundContacts>[]) => sets.reduce((out, { name }) => cutName(out, name), text);

function cutKnown(text: string, sets: Partial<FoundContacts>[]): string {
  return sets.flatMap(contactPatterns).reduce((out, pattern) => out.replace(pattern, blank), text);
}

function cutLinks(text: string): string {
  const cut = text.replace(PROFILE_LINK, blank);
  return labelledNicks(cut).reduce((out, { at, end }) => blankAt(out, at, end), cut).replace(HANDLE, blank);
}

function cutAll(text: string, sets: (Partial<FoundContacts> | null)[]): string {
  const known = sets.filter((set) => set !== null);
  let out = cutLinks(cutKnown(text, known));
  for (let i = 0; i < MAX_CONTACTS; i++) {
    const next = cutKnown(out, [{ ...findContacts(out), name: '' }]);
    if (next === out) break;
    out = next;
  }
  return cutNames(out.replace(LINKEDIN_ALONE, blank), known);
}

const CONTACT_HINT = /@|linkedin|telegram|телеграм|t\.me\/|(?<![\p{L}\p{N}])in\/(?!out)\w{3}/iu;
const compact = (value: string) => value.replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, '').toLowerCase();
const digitsOf = (value: string) => value.replace(/\D/g, '');
const MIN_PIECE = 5;
const longNumber = (row: string) => (row.match(/\d[\d\s().\-–—−‑/]{5,}\d/g) ?? []).some((found) => digitsIn(found.replace(DATES, ' ')) >= 7);

const nameWords = (name = '') => name.split(/\s+/).filter((word) => word.length >= 3).map(sound);

function hasName({ text, parts }: PageRow, names: string[]): boolean {
  const words = [...(text.match(WORD) ?? []), ...parts.map(({ str }) => compact(str)), compact(text)].map(sound);
  return names.some((name) => words.includes(name));
}

export const nameIsText = (rows: PageRow[], name = '') => !!name.trim() && rows.some((row) => hasName(row, nameWords(name)) || compact(row.text).includes(compact(name)));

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
  return tidy(cutNames(cutKnown(text, sets), sets));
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
  const named = resumeFile && (resumeHeaders.en?.name || resumeHeaders.ru?.name);
  const name = named ? '' : findContacts(text).name;
  return withoutContacts(text, [resumeHeaders.en, resumeHeaders.ru, { name }]);
}
