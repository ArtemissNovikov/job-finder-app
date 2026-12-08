// Язык текста вакансии (06 MR-13): основной язык — без модели, по буквам и служебным словам.
// Не уверены — null: вакансия проходит (MR-04). Приложение отказывает, только когда весь текст на чужом языке;
// смешанные тексты — описание на одном языке, «о компании» или приписка на другом — решает модель по блоку условий.

const WORD = /[\p{L}'’]+/gu;

/** Служебные слова латиницы: доля их в тексте показывает язык, технические термины не мешают. */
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

/** Буквы, по которым кириллица — не русский. */
const CYR_MARKERS: [string, RegExp][] = [
  ['uk', /[іїєґ]/],
  ['kk', /[әғқңөұүһ]/],
  ['sr', /[ђјљњћџ]/],
  ['be', /ў/],
];
const RU_MARKER = /[ыэъё]/;

export interface DetectedLanguage {
  code: string;
  /** Слово-признак из текста — для цитаты в причине. */
  sample: string;
  /** Вес каждого найденного языка — чтобы видеть, есть ли в тексте заметная доля другого языка. */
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

  let cyr = 0;
  const cyrMarks: Record<string, number> = {};
  let ruMarks = 0;
  for (const w of words) {
    const script = SCRIPTS.find(([, re]) => re.test(w));
    if (script) {
      add(script[0], 1, w);
      continue;
    }
    if (/[а-яёіїєґәғқңөұүһђјљњћџў]/.test(w)) {
      cyr++;
      const marker = CYR_MARKERS.find(([, re]) => re.test(w));
      if (marker) {
        cyrMarks[marker[0]] = (cyrMarks[marker[0]] ?? 0) + 1;
        samples[marker[0]] ??= w;
      }
      if (RU_MARKER.test(w)) ruMarks++;
      continue;
    }
    // Латиница: служебные слова ~ треть прозы, поэтому вес 3; польские и прочие буквы с диакритикой — признак языка.
    for (const [code, set] of Object.entries(LATIN_SETS)) if (set.has(w)) add(code, 3, w);
    if (/[ąęłńśźż]/.test(w)) add('pl', 3, w);
    if (/[äöüß]/.test(w)) add('de', 2, w);
    if (/[čćšžđ]/.test(w)) add('sr', 3, w);
    if (/[ğış]/.test(w)) add('tr', 3, w);
  }

  // Кириллица: язык по буквам-признакам; без них — русский.
  if (cyr) {
    const [code, marks] = Object.entries(cyrMarks).sort((a, b) => b[1] - a[1])[0] ?? ['ru', 0];
    const lang = marks >= 3 && marks > ruMarks ? code : 'ru';
    scores[lang] = (scores[lang] ?? 0) + cyr;
    samples[lang] ??= words.find((w) => /[а-я]/.test(w)) ?? '';
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return null;
  const [code, score] = ranked[0];
  // Слабый сигнал или близкий второй язык — не уверены.
  if (score < words.length * 0.25) return null;
  if (ranked[1] && ranked[1][1] > score * 0.8) return null;
  return { code, sample: samples[code] ?? '', scores };
}

/** Доля веса основного языка, с которой язык соискателя считается заметной частью текста. */
const OWN_SHARE = 0.2;

/**
 * Отказ «язык текста» без модели (06 MR-13) — или null, если язык свой, не определился или языки соискателя не заданы.
 * Заметная доля языка соискателя в тексте — тоже null: это смешанный текст (дубль на двух языках, приписка, «о компании»),
 * его решает модель. Проба 2026-11-29: английская вакансия с юридической припиской на сербском определялась как сербская.
 */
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
