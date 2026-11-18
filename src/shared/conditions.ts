// «Мои условия» (06 раздел 6a, CN-01…CN-06): личные условия соискателя — значения, а не правила.
// Правила оценки — в 06; сюда — страны, гражданство, языки и прочие стоп-факторы условий.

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

export interface Conditions {
  /** Страна проживания (C-13): удалёнка оттуда подходит. */
  residence: string;
  citizenship: string;
  /** LR-03: офис, гибрид, релокация или удалёнка только оттуда — стоп-фактор. */
  bannedCountries: string[];
  /** LR-04: страны, куда соискатель переедет сам. */
  relocateSelf: string[];
  /** Языки, которыми соискатель владеет (MR-12, MR-13) — коды из LANGUAGE_LABEL. */
  languages: string[];
  /** MR-13: отсеивать вакансии, написанные на другом языке. */
  vacancyLanguageStop: boolean;
  /** Прочие стоп-факторы условий своими словами (CN-01). */
  extra: string[];
}

/** У нового профиля условия пустые: их задаёт соискатель через агента (CN-02). Отсев по языку вакансии выключен, пока языки не названы. */
export const DEFAULT_CONDITIONS: Conditions = {
  residence: '',
  citizenship: '',
  bannedCountries: [],
  relocateSelf: [],
  languages: [],
  vacancyLanguageStop: false,
  extra: [],
};

const strList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? [...new Set(v.map((x) => x.trim()).filter(Boolean))] : null;

/** Проверка правки условий — общая для агента и сервера; неверные поля отбрасываются. */
export function sanitizeConditions(body: unknown): Partial<Conditions> {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: Partial<Conditions> = {};
  if (typeof b.residence === 'string' && b.residence.trim()) patch.residence = b.residence.trim();
  if (typeof b.citizenship === 'string' && b.citizenship.trim()) patch.citizenship = b.citizenship.trim();
  for (const key of ['bannedCountries', 'relocateSelf', 'extra'] as const) {
    const list = strList(b[key]);
    if (list) patch[key] = list;
  }
  const langs = strList(b.languages)?.map((l) => l.toLowerCase());
  if (langs && langs.length && langs.every((l) => l in LANGUAGE_LABEL)) patch.languages = langs;
  if (typeof b.vacancyLanguageStop === 'boolean') patch.vacancyLanguageStop = b.vacancyLanguageStop;
  return patch;
}

export const CONDITION_LABEL: Record<keyof Conditions, string> = {
  residence: 'Страна проживания',
  citizenship: 'Гражданство',
  bannedCountries: 'Недопустимые страны',
  relocateSelf: 'Переезд сам',
  languages: 'Языки',
  vacancyLanguageStop: 'Отсев по языку вакансии',
  extra: 'Прочие стоп-факторы',
};

/** Значение условия строкой — для интерфейса и строки «что изменится». */
export function conditionValue(c: Conditions, key: keyof Conditions): string {
  const v = c[key];
  if (key === 'languages') return (v as string[]).map((l) => LANGUAGE_LABEL[l] ?? l).join(', ');
  if (typeof v === 'boolean') return v ? 'да' : 'нет';
  if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
  return String(v);
}

/** Условия для памятки анализа и инструкции отсева (06 CN-03) — на месте метки {{условия}}. */
export function renderConditions(c: Conditions): string {
  const langs = c.languages.map((l) => LANGUAGE_LABEL[l] ?? l).join(' и ');
  const lines = [
    // Пустой профиль: условия ещё не заданы — анализ не должен отсеивать по стране.
    c.citizenship && c.residence
      ? `Соискатель: гражданин страны ${c.citizenship}, живёт в стране ${c.residence} и может работать удалённо оттуда.`
      : 'Страна проживания и гражданство соискателя не заданы: по стране, формату работы и праву на работу стоп-фактор не ставь, отметь это как вопрос.',
    c.relocateSelf.length
      ? `Готов переехать сам: ${c.relocateSelf.join(', ')}; в другие страны — только если работодатель перевозит (релокация, виза).`
      : 'Сам никуда не переезжает; в другие страны — только если работодатель перевозит (релокация, виза).',
    c.bannedCountries.length ? `Недопустимые страны — офис, гибрид, релокация или удалёнка только оттуда: ${c.bannedCountries.join(', ')}.` : '',
    langs ? `Языки: ${langs}.` : '',
    c.extra.length ? `Прочие стоп-факторы соискателя: ${c.extra.join('; ')}.` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

export const CONDITIONS_MARK = '{{условия}}';

export function withConditions(text: string, c: Conditions): string {
  return text.split(CONDITIONS_MARK).join(renderConditions(c));
}
