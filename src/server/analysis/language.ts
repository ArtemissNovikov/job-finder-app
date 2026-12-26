const WORD = /[\p{L}'’]+/gu;

const LATIN_STOP: Record<string, string[]> = {
  en: ['the', 'and', 'of', 'to', 'with', 'for', 'you', 'we', 'our', 'is', 'are', 'will', 'in', 'on', 'be', 'as', 'or', 'an', 'your', 'this', 'that', 'experience', 'work', 'team', 'from', 'at', 'have'],
  pl: ['i', 'w', 'z', 'na', 'się', 'nie', 'jest', 'oraz', 'dla', 'do', 'że', 'będzie', 'doświadczenie', 'pracy', 'jako', 'lub', 'od', 'oferujemy', 'wymagania', 'znajomość'],
  de: ['und', 'der', 'die', 'das', 'mit', 'für', 'wir', 'sie', 'ist', 'nicht', 'oder', 'ein', 'eine', 'zu', 'von', 'den', 'im', 'auf', 'bei', 'erfahrung', 'deine', 'ihre'],
  sr: ['i', 'je', 'u', 'za', 'sa', 'se', 'na', 'od', 'ili', 'iskustvo', 'rad', 'koji', 'kao', 'da', 'nudimo', 'poznavanje', 'znanje', 'rada', 'će'],
  tr: ['ve', 'bir', 'için', 'ile', 'olarak', 'deneyim', 'bu', 'en', 'az', 'olan', 'iş', 'veya', 'çalışma', 'bilgi', 'sahibi'],
  es: ['el', 'la', 'de', 'que', 'y', 'en', 'los', 'las', 'con', 'para', 'por', 'una', 'del', 'experiencia', 'trabajo', 'equipo'],
  fr: ['le', 'la', 'les', 'de', 'des', 'et', 'en', 'du', 'pour', 'avec', 'une', 'vous', 'nous', 'est', 'sur', 'expérience', 'équipe'],
  pt: ['o', 'a', 'de', 'que', 'e', 'em', 'os', 'as', 'com', 'para', 'por', 'uma', 'do', 'da', 'experiência', 'trabalho', 'equipe', 'não'],
  it: ['il', 'la', 'di', 'che', 'e', 'in', 'per', 'con', 'una', 'del', 'della', 'esperienza', 'lavoro', 'sono', 'gli'],
  nl: ['de', 'het', 'en', 'een', 'van', 'voor', 'met', 'je', 'wij', 'ons', 'jij', 'ervaring', 'werk', 'bij', 'zijn'],
  cs: ['a', 'v', 'na', 'se', 's', 'je', 'pro', 'do', 'od', 'nebo', 'zkušenosti', 'práce', 'nabízíme', 'znalost'],
  ro: ['și', 'de', 'în', 'cu', 'pentru', 'la', 'un', 'o', 'este', 'experiență', 'echipă', 'sau'],
};
const LATIN_SETS = Object.fromEntries(Object.entries(LATIN_STOP).map(([k, v]) => [k, new Set(v)]));

const SCRIPTS: [string, RegExp][] = [
  ['ka', /[Ⴀ-ჿ]/],
  ['hy', /[԰-֏]/],
  ['ar', /[؀-ۿ]/],
  ['he', /[֐-׿]/],
  ['ja', /[぀-ヿ]/],
  ['ko', /[가-힯]/],
  ['zh', /[一-鿿]/],
];

/** `own` — буквы только этого языка, `all` — все, которых нет в русском. «і» общая: по ней одной казахский выглядел украинским. */
const CYRILLIC = [
  { code: 'kk', own: /[әғқңөұүһ]/, all: /[іәғқңөұүһ]/, russian: /[ъё]/ },
  { code: 'be', own: /ў/, all: /[іў]/, russian: /[ъщи]/ },
  { code: 'sr', own: /[ђјљњћџ]/, all: /[ђјљњћџ]/, russian: /[ыэъёйщ]/ },
  { code: 'uk', own: /[іїєґ]/, all: /[іїєґ]/, russian: /[ыэъё]/ },
];
/** В этих языках своя буква есть в каждом третьем-четвёртом слове: столько слов подряд без неё — русская строка. */
const LONG_LINE = 8;
const isCyrillic = (word: string) => /[а-яёіїєґәғқңөұүһђјљњћџў]/.test(word);

/**
 * Слова на кириллице по языкам. Весь текст одному языку не засчитывается: у вакансии бывает дубль или приписка
 * на другом. Язык строки — по её буквам, строка без признаков идёт к языку, которого в тексте больше.
 */
function cyrillicWords(text: string): { code: string; count: number; sample: string }[] {
  const lines = text.split(/\n+|(?<=[.!?;:])\s+/).map((line) => (line.match(WORD) ?? []).filter(isCyrillic));
  const all = lines.flat();
  if (!all.length) return [];
  const foreign = CYRILLIC.find(({ own }) => all.filter((word) => own.test(word)).length >= 3);
  if (!foreign) return [{ code: 'ru', count: all.length, sample: all[0] }];
  const theirs: string[] = [];
  const russian: string[] = [];
  const unclear: string[] = [];
  for (const words of lines) {
    const a = words.filter((word) => foreign.all.test(word)).length;
    const b = words.filter((word) => foreign.russian.test(word)).length;
    if (a > b) theirs.push(...words);
    else if (b > a || (a === 0 && words.length >= LONG_LINE)) russian.push(...words);
    else unclear.push(...words);
  }
  (theirs.length >= russian.length ? theirs : russian).push(...unclear);
  return [
    { code: foreign.code, count: theirs.length, sample: theirs.find((word) => foreign.all.test(word)) ?? '' },
    { code: 'ru', count: russian.length, sample: russian[0] ?? '' },
  ].filter(({ count }) => count);
}

export interface DetectedLanguage {
  code: string;
  sample: string;
  scores: Record<string, number>;
}

export function detectLanguage(text: string): DetectedLanguage | null {
  const words = (text.toLowerCase().match(WORD) ?? []).filter((w) => w.length > 0);
  if (words.length < 30) return null;

  const scores: Record<string, number> = {};
  const samples: Record<string, string> = {};
  const add = (code: string, n: number, word: string) => {
    scores[code] = (scores[code] ?? 0) + n;
    samples[code] ??= word;
  };

  for (const w of words) {
    const script = SCRIPTS.find(([, re]) => re.test(w));
    if (script) {
      add(script[0], 1, w);
      continue;
    }
    if (isCyrillic(w)) continue;
    // Латиница: служебные слова ~ треть прозы, поэтому вес 3; польские и прочие буквы с диакритикой — признак языка.
    for (const [code, set] of Object.entries(LATIN_SETS)) if (set.has(w)) add(code, 3, w);
    if (/[ąęłńśźż]/.test(w)) add('pl', 3, w);
    if (/[äöüß]/.test(w)) add('de', 2, w);
    if (/[čćšžđ]/.test(w)) add('sr', 3, w);
    if (/[ğış]/.test(w)) add('tr', 3, w);
  }

  for (const { code, count, sample } of cyrillicWords(text.toLowerCase())) add(code, count, sample);

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return null;
  const [code, score] = ranked[0];
  if (score < words.length * 0.25) return null;
  if (ranked[1] && ranked[1][1] > score * 0.8) return null;
  return { code, sample: samples[code] ?? '', scores };
}

const OWN_SHARE = 0.2;

export function languageStop(text: string, languages: string[]): { code: string; quote: string } | null {
  if (!languages.length) return null;
  const found = detectLanguage(text);
  if (!found || languages.includes(found.code)) return null;
  const own = Math.max(0, ...languages.map((l) => found.scores[l] ?? 0));
  if (own >= found.scores[found.code] * OWN_SHARE) return null;
  // Цитата — фрагмент текста вокруг слова-признака, дословно (MR-08).
  const at = Math.max(0, text.toLowerCase().indexOf(found.sample));
  const start = Math.max(0, text.lastIndexOf(' ', Math.max(0, at - 20)) + 1);
  const quote = text.slice(start, start + 60).replace(/\s+\S*$/, '').trim() || text.slice(0, 60).trim();
  return { code: found.code, quote };
}
