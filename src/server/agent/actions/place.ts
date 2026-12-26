import { getStoriesDoc, setStoriesDoc } from '../../profile.ts';
import { parseBank, placeLines, readPeriod, renderPlaceLines, replacePlaceLines } from '../../resume-bank.ts';
import { record, strings, text } from '../../../shared/read.ts';
import { ActionFailure, defineAction, exportFile, str } from '../action.ts';
import type { Params } from '../action.ts';
import { requireLeft } from '../undo.ts';

const FIELDS = ['official', 'grade', 'domain_en', 'domain_ru', 'functions', 'banned'] as const;
type Field = (typeof FIELDS)[number];

interface PlaceLines {
  company: string;
  lines: string[];
}

function readPlace(lines: string[]): Record<Field | 'period', string> {
  const doc = lines.join('\n');
  const official = /официально:\*\*\s*(.*?)\s*·\s*\*\*грейд:\*\*\s*(.*?)\s*·\s*\*\*домен \(EN \/ RU\):\*\*\s*(.*?)\s*\/\s*(.*)$/m.exec(doc);
  const functions = /функции:\*\*\s*(.*?)\s*·\s*\*\*не ставится:\*\*\s*(.*)$/m.exec(doc);
  return {
    period: /период:\*\*\s*(.*)$/m.exec(doc)?.[1].trim() ?? '',
    official: official?.[1] ?? '',
    grade: official?.[2] ?? '',
    domain_en: official?.[3] ?? '',
    domain_ru: official?.[4] ?? '',
    functions: functions?.[1] ?? '',
    banned: functions?.[2] ?? '',
  };
}

/** Описание места работы (19 RS-08, RS-10): поля, которых нет в правке, сохраняются. */
function placeInput(doc: string, params: Params): PlaceLines & { doc: string; before: string[] } {
  const company = str(params.company);
  const before = company ? placeLines(doc, company) : null;
  if (!before) throw new ActionFailure(`нет места работы «${company}» в списке историй`);
  const old = readPlace(before);
  const next = (key: Field | 'period') => str(params[key]) || old[key];
  const missing = FIELDS.filter((key) => key !== 'grade' && !next(key));
  if (missing.length) throw new ActionFailure(`в описании места ${company} не заполнено: ${missing.join(', ')}`);
  const period = next('period');
  const known = period || (parseBank(doc).find((p) => p.company.toLowerCase() === company.toLowerCase())?.period ?? '');
  if (!readPeriod(known)) throw new ActionFailure(`период работы в ${company} ${known ? `не читается: «${known}»` : 'не записан'} — нужен вид «март 2024 — сейчас» или «2018 — 2019»`);
  const grade = next('grade');
  const lines = renderPlaceLines({
    official: next('official'),
    grade: grade && grade !== '—' ? grade : null,
    domain: { en: next('domain_en'), ru: next('domain_ru') },
    functions: next('functions'),
    banned: next('banned'),
  }, period || null);
  return { doc, company, before, lines };
}

const storedPlace = (value: unknown): PlaceLines => {
  const place = record(value);
  return { company: text(place.company), lines: strings(place.lines) };
};

export const placeSet = defineAction({
  help: '- place_set {"company", "period": "март 2024 — сейчас", "official", "grade": "Senior" или "—", "domain_en", "domain_ru", "functions", "banned"} — описание места работы для резюме (19 RS-08…RS-10): период — месяц и год или только год с двух сторон, его ставит в резюме приложение; спроси, если в <stories> его нет, и не угадывай; официальное название, грейд, домен компании на английском и русском, функции, которые там были, названия, которые не ставятся. Место — раздел списка историй; у существующего описания — только меняемые поля.',
  mode: 'confirm',
  parse: ({ db }, params) => placeInput(getStoriesDoc(db), params),
  describe: (_ctx, { company, lines }) => `Место работы · ${company}: ${lines.map((l) => l.replace(/^- /, '').replace(/\*\*/g, '')).join(' · ')}`,
  apply({ db }, { doc, company, before, lines }) {
    setStoriesDoc(db, replacePlaceLines(doc, company, lines));
    return { change: { before: { company, lines: before }, after: { company, lines } }, file: 'stories' };
  },
  undo: {
    read: (edit) => ({ before: storedPlace(edit.before), after: storedPlace(edit.after) }),
    places: ({ after }) => [`place:${after.company.trim().toLowerCase()}`],
    revert(deps, { before, after: { company, lines } }) {
      const doc = getStoriesDoc(deps.db);
      requireLeft(`место работы «${company}»`, placeLines(doc, company), lines);
      setStoriesDoc(deps.db, replacePlaceLines(doc, company, before.lines));
      return [() => exportFile(deps, 'stories')];
    },
  },
});
