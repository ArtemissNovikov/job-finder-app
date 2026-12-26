import { countryName } from './countries.ts';
import { EMPTY_LISTS, describeList, sanitizeLists } from './country-lists.ts';
import type { CountryLists } from './country-lists.ts';
import { record } from './read.ts';

export const LANGUAGE_LABEL: Record<string, string> = {
  ru: 'русский',
  en: 'английский',
  uk: 'украинский',
  be: 'белорусский',
  kk: 'казахский',
  sr: 'сербский',
  pl: 'польский',
  de: 'немецкий',
  fr: 'французский',
  es: 'испанский',
  pt: 'португальский',
  it: 'итальянский',
  nl: 'нидерландский',
  tr: 'турецкий',
  cs: 'чешский',
  ro: 'румынский',
  ka: 'грузинский',
  hy: 'армянский',
  ar: 'арабский',
  he: 'иврит',
  zh: 'китайский',
  ja: 'японский',
  ko: 'корейский',
};

export const LANGUAGE_PREP: Record<string, string> = {
  ru: 'русском', en: 'английском', uk: 'украинском', be: 'белорусском', kk: 'казахском', sr: 'сербском', pl: 'польском',
  de: 'немецком', fr: 'французском', es: 'испанском', pt: 'португальском', it: 'итальянском', nl: 'нидерландском',
  tr: 'турецком', cs: 'чешском', ro: 'румынском', ka: 'грузинском', hy: 'армянском', ar: 'арабском', he: 'иврите',
  zh: 'китайском', ja: 'японском', ko: 'корейском',
};

export interface Conditions extends CountryLists {
  languages: string[];
}

export const DEFAULT_CONDITIONS: Conditions = { ...EMPTY_LISTS, languages: [] };

const strList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? [...new Set(v.map((x) => x.trim()).filter(Boolean))] : null;

export function sanitizeLanguages(v: unknown): string[] | null {
  const langs = strList(v)?.map((l) => l.toLowerCase());
  return langs && langs.length && langs.every((l) => l in LANGUAGE_LABEL) ? langs : null;
}

export function sanitizeConditions(body: unknown): Conditions {
  return { ...sanitizeLists(body), languages: sanitizeLanguages(record(body).languages) ?? [] };
}

export const CONDITION_KEYS = ['anyFormat', 'remoteOnly', 'languages'] as const;
export type ConditionKey = (typeof CONDITION_KEYS)[number];

export const CONDITION_LABEL: Record<ConditionKey, string> = {
  anyFormat: 'Страны: в любом формате',
  remoteOnly: 'Страны: только удалённо',
  languages: 'Языки',
};

export function conditionValue(c: Conditions, key: ConditionKey): string {
  if (key === 'languages') return c.languages.map((l) => LANGUAGE_LABEL[l] ?? l).join(', ') || '—';
  return describeList(c, key);
}

export const CONDITIONS_MARK = '{{условия}}';
export const ANY_FORMAT_MARK = '{{страны любой формат}}';
export const REMOTE_ONLY_MARK = '{{страны удалённо}}';
export const LANGUAGES_MARK = '{{языки}}';

export function extractConditionsBlock(rules: string): string | null {
  const match = rules.match(/<!-- начало условий -->\s*([\s\S]*?)\s*<!-- конец условий -->/);
  return match ? match[1].trim() : null;
}

export function renderConditions(c: Conditions, block: string): string {
  const langs = c.languages.map((l) => LANGUAGE_LABEL[l] ?? l).join(' и ');
  const names = (codes: string[]) => (codes.length ? codes.map(countryName).join(', ') : 'нет');
  return block
    .split(ANY_FORMAT_MARK)
    .join(names(c.anyFormat))
    .split(REMOTE_ONLY_MARK)
    .join(names(c.remoteOnly))
    .split(LANGUAGES_MARK)
    .join(langs || 'не заданы — по языку не отказывай');
}

export function withConditions(text: string, c: Conditions, block: string): string {
  return text.split(CONDITIONS_MARK).join(renderConditions(c, block));
}
