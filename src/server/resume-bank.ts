import type { ResumeDoc, ResumeLang, ResumePlace } from '../shared/resume.ts';

// Банк пунктов и места работы (19 RS-08…RS-12, RS-16; ADR 0012) — в списке историй: под заголовком места
// две строки «Для резюме — …», у истории — поле «Пункты резюме». Модель выбирает из банка, приложение проверяет выбор (RS-01).

export interface BankBullet {
  story: string;
  /** Номер пункта в истории (RS-16). */
  n: number;
  en: string;
  ru: string;
  /** «Только с: N» — пункт берётся только вместе с пунктом N той же истории. */
  only: number | null;
}

export interface BankPlace {
  /** Компания — первая часть заголовка «## Компания · роль · период». */
  company: string;
  /** Период из заголовка: «октябрь 2025 — сейчас». */
  period: string;
  official: string | null;
  /** «—» — грейда не было: Senior и выше не ставится (RS-09). */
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

/** RS-11: пункт не длиннее самого длинного пункта соискателя. */
export const MAX_BULLET_CHARS = 440;

const OFFICIAL_LINE = /^- \*\*Для резюме — официально:\*\*\s*(.*?)\s*·\s*\*\*грейд:\*\*\s*(.*?)\s*·\s*\*\*домен \(EN \/ RU\):\*\*\s*(.*)$/m;
const FUNCTIONS_LINE = /^- \*\*Для резюме — функции:\*\*\s*(.*?)\s*·\s*\*\*не ставится:\*\*\s*(.*)$/m;
const BULLETS_HEAD = '- **Пункты резюме:**';

/** Пункты из записи истории: «1. EN: …», «RU: …», «Только с: N» под строкой «Пункты резюме». */
export function parseBullets(block: string): BulletInput[] {
  const lines = block.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === BULLETS_HEAD);
  if (start < 0) return [];
  const out: BulletInput[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) break; // следующее поле истории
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

/** Проверка пунктов от «Агента» (story_set): оба языка, длина (RS-11), «Только с» — на пункт с меньшим номером (RS-16). */
export function checkBullets(value: unknown): BulletInput[] {
  if (!Array.isArray(value)) throw new Error('пункты резюме — списком');
  return value.map((raw, i) => {
    const b = (raw ?? {}) as Record<string, unknown>;
    const en = typeof b.en === 'string' ? b.en.trim() : '';
    const ru = typeof b.ru === 'string' ? b.ru.trim() : '';
    if (!en || !ru) throw new Error(`у пункта ${i + 1} нет английского или русского текста`);
    for (const text of [en, ru]) {
      if (text.length > MAX_BULLET_CHARS) throw new Error(`пункт ${i + 1} длиннее ${MAX_BULLET_CHARS} символов (19 RS-11)`);
    }
    const only = b.only === null || b.only === undefined || b.only === '' ? null : Number(b.only);
    if (only !== null && !(Number.isInteger(only) && only >= 1 && only <= i)) throw new Error(`«Только с» у пункта ${i + 1} — номер пункта выше него`);
    return { en, ru, only };
  });
}

/** Места работы с банком пунктов в порядке документа — обратном хронологическом. Разделы без историй («Общее») — не места. */
export function parseBank(doc: string): BankPlace[] {
  const places: BankPlace[] = [];
  for (const section of doc.split(/^## /m).slice(1)) {
    const [heading, ...rest] = section.split('\n');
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
      period: head.at(-1) ?? '',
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

const MONTHS = ['январ', 'феврал', 'март', 'апрел', 'ма', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'];

function monthIndex(text: string, now: Date): number | null {
  if (/сейчас|настоящ/i.test(text)) return now.getFullYear() * 12 + now.getMonth();
  const m = /([а-яё]+)\s+(\d{4})/i.exec(text);
  if (!m) return null;
  const word = m[1].toLowerCase();
  // «ма» — май и мая; «март» проверяется раньше.
  const month = MONTHS.findIndex((root) => (root === 'ма' ? /^ма[йя]$/.test(word) : word.startsWith(root)));
  return month < 0 ? null : Number(m[2]) * 12 + month;
}

/** Месяцев на месте работы по периоду из заголовка: «сентябрь 2023 — июнь 2025» → 21. */
export function monthsOf(period: string, now = new Date()): number | null {
  const [from, to] = period.split(/\s+[—–-]\s+/);
  const a = from ? monthIndex(from, now) : null;
  const b = to ? monthIndex(to, now) : null;
  return a === null || b === null || b < a ? null : b - a;
}

const plural = (n: number, one: string, few: string, many: string) =>
  n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many;
/** Целые годы с «+», вверх не округляется (19 RS-06). */
const years = (months: number) => `${Math.floor(months / 12)}+ ${plural(Math.floor(months / 12), 'год', 'года', 'лет')}`;

/** Стаж по местам для сводки (19 RS-06): считает приложение, чтобы модель не ошиблась в годах. */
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

/** RV-01: чего в банке не хватает для сборки. */
export function bankMissing(bank: BankPlace[]): string[] {
  if (!bank.length) return ['места работы в списке историй'];
  const out: string[] = [];
  const undescribed = bank.filter((p) => !p.official || !p.domain || !p.functions || !p.banned).map((p) => p.company);
  if (undescribed.length) out.push(`описание места работы для резюме: ${undescribed.join(', ')}`);
  const empty = bank.filter((p) => !p.bullets.length).map((p) => p.company);
  if (empty.length) out.push(`пункты резюме у историй: ${empty.join(', ')}`);
  return out;
}

/** Описание места работы — две строки под заголовком (ADR 0012, place_set). */
export function renderPlaceLines(p: Pick<BankPlace, 'official' | 'grade' | 'domain' | 'functions' | 'banned'>): string[] {
  return [
    `- **Для резюме — официально:** ${p.official} · **грейд:** ${p.grade ?? '—'} · **домен (EN / RU):** ${p.domain?.en} / ${p.domain?.ru}`,
    `- **Для резюме — функции:** ${p.functions} · **не ставится:** ${p.banned}`,
  ];
}

function placeHeading(doc: string, company: string): RegExpExecArray | null {
  const wanted = company.trim().toLowerCase();
  for (const m of doc.matchAll(/^## (.+)$/gm)) {
    if (m[1].split(' · ')[0].trim().toLowerCase() === wanted) return m as RegExpExecArray;
  }
  return null;
}

/** Строки описания места сейчас; null — места нет; [] — место есть, описания нет. */
export function placeLines(doc: string, company: string): string[] | null {
  const head = placeHeading(doc, company);
  if (!head) return null;
  const from = head.index + head[0].length;
  const intro = doc.slice(from).split(/^(### |## |---)/m)[0];
  return intro.split('\n').filter((l) => OFFICIAL_LINE.test(l) || FUNCTIONS_LINE.test(l));
}

/** Заменить описание места: старые строки убираются, новые встают сразу под заголовком. */
export function replacePlaceLines(doc: string, company: string, lines: string[]): string {
  const head = placeHeading(doc, company);
  if (!head) throw new Error(`нет места работы «${company}» в списке историй`);
  const from = head.index + head[0].length;
  const tail = doc.slice(from);
  const introEnd = /^(### |## |---)/m.exec(tail)?.index ?? tail.length;
  const intro = tail
    .slice(0, introEnd)
    .split('\n')
    .filter((l) => !OFFICIAL_LINE.test(l) && !FUNCTIONS_LINE.test(l))
    .join('\n')
    .replace(/^\n+/, '');
  const block = lines.length ? `\n\n${lines.join('\n')}\n\n` : '\n\n';
  return `${doc.slice(0, from)}${block}${intro}${tail.slice(introEnd)}`.replace(/\n{3,}/g, '\n\n');
}

// --- Проверка выбора модели (RS-01, RS-08…RS-12, RS-16) ---

const LADDER = ['middle', 'senior', 'lead', 'principal', 'head', 'director', 'chief'];
const hasWord = (text: string, word: string) => new RegExp(`(^|[^a-zа-яё])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-zа-яё])`, 'i').test(text);

/** RS-08, RS-09: название в границах места — без запрещённого и без грейда выше бывшего. */
export function titleAllowed(title: string, place: BankPlace): boolean {
  // «Junior Project Manager / Analyst — как есть»: название места не меняется.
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

/** Пункты места по банку: чужие — убрать, «Только с: N» — добавить N перед пунктом, пункты одной истории — в порядке номеров. */
function placeBullets(chosen: string[], place: BankPlace, lang: ResumeLang): string[] {
  let picked = chosen.map((text) => place.bullets.find((b) => same(b[lang], text))).filter((b): b is BankBullet => !!b);
  picked = picked.filter((b, i) => picked.indexOf(b) === i);
  for (let i = 0; i < picked.length; i++) {
    const b = picked[i];
    const base = b.only ? place.bullets.find((x) => x.story === b.story && x.n === b.only) : undefined;
    if (base && !picked.includes(base)) picked.splice(i, 0, base);
  }
  // Места, занятые пунктами истории, остаются; внутри истории — по номерам.
  const byStory = new Map<string, BankBullet[]>();
  for (const b of picked) byStory.set(b.story, [...(byStory.get(b.story) ?? []), b]);
  for (const list of byStory.values()) list.sort((a, b) => a.n - b.n);
  const ordered = picked.map((b) => byStory.get(b.story)!.shift()!);
  if (!ordered.length && place.bullets.length) ordered.push(place.bullets[0]);
  return ordered.map((b) => b[lang]);
}

/**
 * RS-01: в резюме — только банк. Места — из банка и в его порядке; домен — из описания места (RS-10);
 * название вне границ — официальное (RS-08, RS-09); требование, закрытое убранным пунктом, — «Нет пункта под».
 */
export function applyBank<T extends Pick<ResumeDoc, 'places' | 'coverage'>>(doc: T, bank: BankPlace[], lang: ResumeLang): T {
  const places: ResumePlace[] = [];
  for (const place of bank) {
    const out = doc.places.find((p) => p.company.trim().toLowerCase() === place.company.toLowerCase());
    if (!out) continue;
    places.push({
      ...out,
      company: place.company,
      title: place.official && !titleAllowed(out.title, place) ? place.official : out.title,
      domain: place.domain?.[lang] ?? out.domain,
      bullets: placeBullets(out.bullets, place, lang),
    });
  }
  const all = places.flatMap((p) => p.bullets);
  const coverage = doc.coverage.map((c) => {
    const start = c.covered?.replace(/…$/, '').trim().slice(0, 30);
    return c.covered && !all.some((b) => b.startsWith(start!)) ? { ...c, covered: null } : c;
  });
  return { ...doc, places, coverage };
}
