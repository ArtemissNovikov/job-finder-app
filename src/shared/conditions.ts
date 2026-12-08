import { countryName } from './countries.ts';
import { EMPTY_LISTS, describeList, sanitizeLists } from './country-lists.ts';
import type { CountryLists } from './country-lists.ts';

// «Мои условия» (06 раздел 6a, CN-01…CN-06): личные условия соискателя — значения, а не правила.
// Правила оценки — в 06; сюда — два списка стран «где могу» (06 LR-03) и языки. Где искать, задают фильтры источника (06 раздел 6).

/** Языки, которые различает проверка языка вакансии (06 MR-13). */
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

/** Названия языка в родительном/предложном падеже — для причины «Вакансия на украинском». */
export const LANGUAGE_PREP: Record<string, string> = {
  ru: 'русском', en: 'английском', uk: 'украинском', be: 'белорусском', kk: 'казахском', sr: 'сербском', pl: 'польском',
  de: 'немецком', fr: 'французском', es: 'испанском', pt: 'португальском', it: 'итальянском', nl: 'нидерландском',
  tr: 'турецком', cs: 'чешском', ro: 'румынском', ka: 'грузинском', hy: 'армянском', ar: 'арабском', he: 'иврите',
  zh: 'китайском', ja: 'японском', ko: 'корейском',
};

export interface Conditions extends CountryLists {
  /** Языки, которыми соискатель владеет (MR-12, MR-13) — коды из LANGUAGE_LABEL. Заданы — проверка языка вакансии включена. */
  languages: string[];
}

/**
 * У нового профиля условия пустые: их задаёт соискатель через агента (CN-02). Языков нет — нет и проверки языка вакансии.
 * Оба списка стран пусты — подходит только удалёнка без привязки к стране (LR-03).
 */
export const DEFAULT_CONDITIONS: Conditions = { ...EMPTY_LISTS, languages: [] };

const strList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? [...new Set(v.map((x) => x.trim()).filter(Boolean))] : null;

/** Языки из правки: только известные коды; иначе — null, правка языков не принимается. */
export function sanitizeLanguages(v: unknown): string[] | null {
  const langs = strList(v)?.map((l) => l.toLowerCase());
  return langs && langs.length && langs.every((l) => l in LANGUAGE_LABEL) ? langs : null;
}

/** Условия из базы: списки стран проверены, прежние поля отброшены: до 2026-12-03 вместо двух списков был один, со странами, куда нельзя. */
export function sanitizeConditions(body: unknown): Conditions {
  const b = (body ?? {}) as Record<string, unknown>;
  return { ...sanitizeLists(b), languages: sanitizeLanguages(b.languages) ?? [] };
}

export const CONDITION_KEYS = ['anyFormat', 'remoteOnly', 'languages'] as const;
export type ConditionKey = (typeof CONDITION_KEYS)[number];

export const CONDITION_LABEL: Record<ConditionKey, string> = {
  anyFormat: 'Страны: в любом формате',
  remoteOnly: 'Страны: только удалённо',
  languages: 'Языки',
};

/** Значение условия строкой — для интерфейса и строки «что изменится». */
export function conditionValue(c: Conditions, key: ConditionKey): string {
  if (key === 'languages') return c.languages.map((l) => LANGUAGE_LABEL[l] ?? l).join(', ') || '—';
  return describeList(c, key);
}

// Метки текстов для модели (06 CN-03): блок условий — в памятке и отсеве, значения — в самом блоке.
export const CONDITIONS_MARK = '{{условия}}';
export const ANY_FORMAT_MARK = '{{страны любой формат}}';
export const REMOTE_ONLY_MARK = '{{страны удалённо}}';
export const LANGUAGES_MARK = '{{языки}}';

/** Блок условий — текст между метками файла правил: один для памятки анализа и инструкции отсева (06 CN-03). */
export function extractConditionsBlock(rules: string): string | null {
  const match = rules.match(/<!-- начало условий -->\s*([\s\S]*?)\s*<!-- конец условий -->/);
  return match ? match[1].trim() : null;
}

/** Блок условий со значениями соискателя. Модели уходят только страны — регионы нужны для показа (22). Список пуст — «нет». */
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

/** Текст для модели с блоком условий на месте метки `{{условия}}`. */
export function withConditions(text: string, c: Conditions, block: string): string {
  return text.split(CONDITIONS_MARK).join(renderConditions(c, block));
}
