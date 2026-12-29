import { RESUME_LABEL, numbersIn } from '../shared/resume.ts';
import type { ChosenPlace, ResumeDoc, ResumeLang, ResumePlace, SummaryFacts } from '../shared/resume.ts';
import { record } from '../shared/read.ts';

export type { ChosenPlace } from '../shared/resume.ts';

export interface BankBullet {
  story: string;
  n: number;
  en: string;
  ru: string;
  only: number | null;
}

export interface BankPlace {
  company: string;
  period: string;
  official: string | null;
  grade: string | null;
  domain: Record<ResumeLang, string> | null;
  functions: string | null;
  banned: string | null;
  bullets: BankBullet[];
}

export interface BulletInput {
  en: string;
  ru: string;
  only: number | null;
}

export const MAX_BULLET_CHARS = 440;

const OFFICIAL_LINE = /^- \*\*Для резюме — официально:\*\*\s*(.*?)\s*·\s*\*\*грейд:\*\*\s*(.*?)\s*·\s*\*\*домен \(EN \/ RU\):\*\*\s*(.*)$/m;
const FUNCTIONS_LINE = /^- \*\*Для резюме — функции:\*\*\s*(.*?)\s*·\s*\*\*не ставится:\*\*\s*(.*)$/m;
const PERIOD_LINE = /^- \*\*Для резюме — период:\*\*\s*(.*?)\s*$/m;
const BULLETS_HEAD = '- **Пункты резюме:**';

export function parseBullets(block: string): BulletInput[] {
  const lines = block.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === BULLETS_HEAD);
  if (start < 0) return [];
  const out: BulletInput[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) break;
    const text = line.trim();
    const en = /^\d+\.\s+EN:\s*(.*)$/.exec(text);
    if (en) out.push({ en: en[1], ru: '', only: null });
    else if (out.length && text.startsWith('RU:')) out[out.length - 1].ru = text.slice(3).trim();
    else if (out.length && /^Только с:\s*\d+$/.test(text)) out[out.length - 1].only = Number(text.replace(/\D+/g, ''));
  }
  return out;
}

export function renderBullets(bullets: BulletInput[]): string[] {
  if (!bullets.length) return [];
  return [
    BULLETS_HEAD,
    ...bullets.flatMap((b, i) => [`  ${i + 1}. EN: ${b.en}`, `     RU: ${b.ru}`, ...(b.only ? [`     Только с: ${b.only}`] : [])]),
  ];
}

export function checkBullets(value: unknown): BulletInput[] {
  if (!Array.isArray(value)) throw new Error('пункты резюме — списком');
  return value.map((item, i) => {
    const b = record(item);
    const en = typeof b.en === 'string' ? b.en.trim() : '';
    const ru = typeof b.ru === 'string' ? b.ru.trim() : '';
    if (!en || !ru) throw new Error(`у пункта ${i + 1} нет английского или русского текста`);
    for (const text of [en, ru]) {
      if (text.length > MAX_BULLET_CHARS) throw new Error(`пункт ${i + 1} длиннее ${MAX_BULLET_CHARS} символов`);
    }
    const only = b.only === null || b.only === undefined || b.only === '' ? null : Number(b.only);
    if (only !== null && !(Number.isInteger(only) && only >= 1 && only <= i)) throw new Error(`«Только с» у пункта ${i + 1} — номер пункта выше него`);
    return { en, ru, only };
  });
}

export const NO_COMPANY = 'Без компании';

export function parseBank(doc: string): BankPlace[] {
  const places: BankPlace[] = [];
  for (const section of doc.split(/^## /m).slice(1)) {
    const [heading, ...rest] = section.split('\n');
    if (heading.trim() === NO_COMPANY) continue;
    const body = rest.join('\n').split(/^---\s*$/m)[0];
    const parts = body.split(/^### /m);
    if (parts.length === 1) continue;
    const official = OFFICIAL_LINE.exec(parts[0]);
    const functions = FUNCTIONS_LINE.exec(parts[0]);
    const [domainEn, domainRu] = (official?.[3] ?? '').split(' / ').map((s) => s.trim());
    const bullets: BankBullet[] = [];
    for (const part of parts.slice(1)) {
      const story = /^(PR-\d+)\./.exec(part)?.[1];
      if (story) parseBullets(part).forEach((b, i) => bullets.push({ story, n: i + 1, ...b }));
    }
    const head = heading.split(' · ').map((x) => x.trim());
    places.push({
      company: head[0],
      period: PERIOD_LINE.exec(parts[0])?.[1] ?? (head.length > 1 ? (head.at(-1) ?? '') : ''),
      official: official?.[1] || null,
      grade: !official || official[2].startsWith('—') ? null : official[2],
      domain: domainEn && domainRu ? { en: domainEn, ru: domainRu } : null,
      functions: functions?.[1] || null,
      banned: functions?.[2] || null,
      bullets,
    });
  }
  return places;
}

const MONTHS: Record<ResumeLang, string[]> = {
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  ru: ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'],
};
const MONTH_START = [/^(jan|янв)/, /^(feb|фев)/, /^(mar|мар)/, /^(apr|апр)/, /^(may|ма[йяе])/, /^(jun|июн)/, /^(jul|июл)/, /^(aug|авг)/, /^(sep|сен)/, /^(oct|окт)/, /^(nov|ноя)/, /^(dec|дек)/];

type Point = 'now' | { year: number; month: number | null };

function readPoint(text: string): Point | null {
  if (/сейчас|настоящ|н\. ?в\.|present|current|\bnow\b/i.test(text)) return 'now';
  const year = Number(/(?<!\d)(?:19|20)\d{2}(?!\d)/.exec(text)?.[0]);
  if (!year) return null;
  const digits = Number(/(?<!\d)(\d{1,2})[./]\d{4}/.exec(text)?.[1]);
  if (digits) return digits <= 12 ? { year, month: digits - 1 } : null;
  const words: string[] = text.toLowerCase().match(/\p{L}{3,}/gu) ?? [];
  const month = MONTH_START.findIndex((start) => words.some((word) => start.test(word)));
  return { year, month: month < 0 ? null : month };
}

interface Period {
  from: Point;
  to: Point;
}

export function readPeriod(text: string): Period | null {
  const points = text.split(/\s*[—–]\s*|\s+-\s+|(?<=\d{4})-(?=\d)/).map(readPoint);
  const [from, to = from] = points;
  return from && to && from !== 'now' && points.length <= 2 ? { from, to } : null;
}

function datesIn({ from, to }: Period, lang: ResumeLang): string {
  const say = (point: Point) => (point === 'now' ? RESUME_LABEL[lang].present : point.month === null ? String(point.year) : `${MONTHS[lang][point.month]} ${point.year}`);
  return say(from) === say(to) ? say(from) : `${say(from)} — ${say(to)}`;
}

export function placeDates(place: Pick<BankPlace, 'period'>, lang: ResumeLang): string {
  const period = readPeriod(place.period);
  return period ? datesIn(period, lang) : '';
}

export function monthsOf(period: string, now = new Date()): number | null {
  const read = readPeriod(period);
  if (!read) return null;
  const index = (point: Point) => (point === 'now' ? now.getFullYear() * 12 + now.getMonth() : point.month === null ? null : point.year * 12 + point.month);
  const from = index(read.from);
  const to = index(read.to);
  return from === null || to === null || to < from ? null : to - from;
}

const plural = (n: number, one: string, few: string, many: string) =>
  n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many;
const years = (months: number) => `${Math.floor(months / 12)}+ ${plural(Math.floor(months / 12), 'год', 'года', 'лет')}`;

export function experienceBlock(bank: BankPlace[], now = new Date()): string {
  let total = 0;
  const lines = bank.map((p) => {
    const months = monthsOf(p.period, now);
    if (months !== null) total += months;
    const span = months === null ? 'срок неизвестен' : `${months} мес (${months >= 12 ? years(months) : 'меньше года'})`;
    return `- ${p.company} · ${p.period} · ${span} · функции: ${p.functions ?? '—'}`;
  });
  return [...lines, `Всего: ${total} мес (${years(total)})`].join('\n');
}

export function summaryFacts(doc: string, now = new Date()): SummaryFacts {
  const spans = parseBank(doc).map((p) => monthsOf(p.period, now));
  const total = spans.reduce<number | null>((sum, months) => (sum === null || months === null ? null : sum + months), 0);
  return { years: total === null ? null : Math.floor(total / 12), numbers: numbersIn(doc.replace(/^#.*$/gm, '').replace(/^\s*\d+\. /gm, '').replace(/\bPR-\d+/g, '')) };
}

export function bankMissing(bank: BankPlace[]): string[] {
  if (!bank.length) return ['места работы в списке историй'];
  const out: string[] = [];
  const undated = bank.filter((p) => !readPeriod(p.period)).map((p) => p.company);
  if (undated.length) out.push(`период работы: ${undated.join(', ')}`);
  const undescribed = bank.filter((p) => !p.official || !p.domain || !p.functions || !p.banned).map((p) => p.company);
  if (undescribed.length) out.push(`описание места работы для резюме: ${undescribed.join(', ')}`);
  const empty = bank.filter((p) => !p.bullets.length).map((p) => p.company);
  if (empty.length) out.push(`пункты резюме у историй: ${empty.join(', ')}`);
  return out;
}

export function renderPlaceLines(p: Pick<BankPlace, 'official' | 'grade' | 'domain' | 'functions' | 'banned'>, period: string | null): string[] {
  return [
    ...(period ? [`- **Для резюме — период:** ${period}`] : []),
    `- **Для резюме — официально:** ${p.official} · **грейд:** ${p.grade ?? '—'} · **домен (EN / RU):** ${p.domain?.en} / ${p.domain?.ru}`,
    `- **Для резюме — функции:** ${p.functions} · **не ставится:** ${p.banned}`,
  ];
}

const isPlaceLine = (line: string) => [PERIOD_LINE, OFFICIAL_LINE, FUNCTIONS_LINE].some((kind) => kind.test(line));

function placeHeading(doc: string, company: string): RegExpExecArray | null {
  const wanted = company.trim().toLowerCase();
  for (const m of doc.matchAll(/^## (.+)$/gm)) {
    if (m[1].split(' · ')[0].trim().toLowerCase() === wanted) return m;
  }
  return null;
}

export function placeLines(doc: string, company: string): string[] | null {
  const head = placeHeading(doc, company);
  if (!head) return null;
  const from = head.index + head[0].length;
  const intro = doc.slice(from).split(/^(### |## |---)/m)[0];
  return intro.split('\n').filter(isPlaceLine);
}

export function replacePlaceLines(doc: string, company: string, lines: string[]): string {
  const head = placeHeading(doc, company);
  if (!head) throw new Error(`нет места работы «${company}» в списке историй`);
  const from = head.index + head[0].length;
  const tail = doc.slice(from);
  const introEnd = /^(### |## |---)/m.exec(tail)?.index ?? tail.length;
  const intro = tail
    .slice(0, introEnd)
    .split('\n')
    .filter((l) => !isPlaceLine(l))
    .join('\n')
    .replace(/^\n+/, '');
  const block = lines.length ? `\n\n${lines.join('\n')}\n\n` : '\n\n';
  return `${doc.slice(0, from)}${block}${intro}${tail.slice(introEnd)}`.replace(/\n{3,}/g, '\n\n');
}

const LADDER = ['middle', 'senior', 'lead', 'principal', 'head', 'director', 'chief'];
const hasWord = (text: string, word: string) => new RegExp(`(^|[^a-zа-яё])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-zа-яё])`, 'i').test(text);

export function titleAllowed(title: string, place: BankPlace): boolean {
  if (/как есть/i.test(place.functions ?? '') && place.official) return same(title, place.official);
  const banned = place.banned ?? '';
  const required = /без «(.+?)» не ставится/i.exec(banned)?.[1];
  if (required) return hasWord(title, required);
  for (const item of banned.split(',').map((s) => s.trim()).filter(Boolean)) {
    const up = /^(.+?)\s+и выше$/i.exec(item);
    const from = up ? LADDER.indexOf(up[1].toLowerCase()) : -1;
    const words = up ? (from >= 0 ? LADDER.slice(from) : [up[1]]) : [item];
    if (words.some((w) => hasWord(title, w))) return false;
  }
  const grade = place.grade ? LADDER.indexOf(place.grade.toLowerCase()) : -1;
  return !LADDER.some((w, i) => i > grade && hasWord(title, w));
}

const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

function placeBullets(chosen: string[], place: BankPlace, lang: ResumeLang): string[] {
  let picked = chosen.map((text) => place.bullets.find((b) => same(b[lang], text))).filter((b) => b !== undefined);
  picked = picked.filter((b, i) => picked.indexOf(b) === i);
  for (let i = 0; i < picked.length; i++) {
    const b = picked[i];
    const base = b.only ? place.bullets.find((x) => x.story === b.story && x.n === b.only) : undefined;
    if (base && !picked.includes(base)) picked.splice(i, 0, base);
  }
  const byStory = new Map<string, BankBullet[]>();
  for (const b of picked) byStory.set(b.story, [...(byStory.get(b.story) ?? []), b]);
  for (const list of byStory.values()) list.sort((a, b) => a.n - b.n);
  const ordered = picked.flatMap((b) => byStory.get(b.story)?.splice(0, 1) ?? []);
  if (!ordered.length && place.bullets.length) ordered.push(place.bullets[0]);
  return ordered.map((b) => b[lang]);
}

export function applyBank<T extends Pick<ResumeDoc, 'coverage'> & { places: ChosenPlace[] }>(doc: T, bank: BankPlace[], lang: ResumeLang): Omit<T, 'places'> & Pick<ResumeDoc, 'places'> {
  const chosen = bank.map((place) => ({ place, out: doc.places.find((p) => p.company.trim().toLowerCase() === place.company.toLowerCase()) }));
  const places = chosen.map(({ place, out }): ResumePlace => {
    const title = out?.title ?? place.official ?? '';
    return {
      company: place.company,
      dates: placeDates(place, lang),
      title: place.official && !titleAllowed(title, place) ? place.official : title,
      domain: place.domain?.[lang] ?? out?.domain ?? '',
      bullets: placeBullets(out?.bullets ?? [], place, lang),
    };
  });
  if (!chosen.some(({ out }) => out)) places.length = 0;
  const all = places.flatMap((p) => p.bullets);
  const coverage = doc.coverage.map((c) => {
    if (!c.covered) return c;
    const start = c.covered.replace(/…$/, '').trim().slice(0, 30);
    return all.some((b) => b.startsWith(start)) ? c : { ...c, covered: null };
  });
  return { ...doc, places, coverage };
}
