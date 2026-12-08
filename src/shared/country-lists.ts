import { countryCode, countryName, isCountry, sortCountries } from './countries.ts';
import { REGIONS } from './regions.ts';
import type { Region } from './regions.ts';

// Два списка стран и регионы в них (06 LR-03; 22, «Страны» и «Регионы»; 25 FL-03, FL-04).
// Чистые функции: одни и те же для агента, правок щелчком и экрана. Страна — код из перечня стран.

export type CountryList = 'remoteOnly' | 'anyFormat';
export const COUNTRY_LISTS: CountryList[] = ['remoteOnly', 'anyFormat'];
export const LIST_LABEL: Record<CountryList, string> = { remoteOnly: 'Только удалённо', anyFormat: 'В любом формате' };
export const otherList = (list: CountryList): CountryList => (list === 'remoteOnly' ? 'anyFormat' : 'remoteOnly');

/** Метка «соискатель назвал этот регион для этого списка»; порядок в массиве — порядок, в котором регионы названы. */
export interface RegionMark {
  region: string;
  list: CountryList;
}

/** Чем состав региона у соискателя отличается от справочника (25, UC-13). */
export interface RegionEdit {
  region: string;
  country: string;
  op: 'add' | 'remove';
}

export interface CountryLists {
  remoteOnly: string[];
  anyFormat: string[];
  regions: RegionMark[];
  regionEdits: RegionEdit[];
}

export const EMPTY_LISTS: CountryLists = { remoteOnly: [], anyFormat: [], regions: [], regionEdits: [] };

const norm = (text: string) => text.trim().toLowerCase().replace(/ё/g, 'е').replace(/[\s\-–—]+/g, ' ');
const REGION_BY_KEY = new Map(REGIONS.map((r) => [r.key, r]));
const REGION_BY_NAME = new Map<string, string>();
for (const r of REGIONS) for (const name of [r.key, r.name, ...r.names]) REGION_BY_NAME.set(norm(name), r.key);
// Как регионы называют словами, помимо написаний справочника.
for (const [name, key] of [
  ['евросоюз', 'eu'], ['страны ес', 'eu'], ['шенген', 'schengen'], ['страны залива', 'gcc'], ['персидский залив', 'gcc'], ['залив', 'gcc'],
  ['страны снг', 'cis'], ['скандинавия', 'nordics'], ['страны балтии', 'baltics'], ['балтия', 'baltics'], ['латинская америка', 'latam'],
  ['северная америка', 'na'], ['юго восточная азия', 'southeast_asia'],
] as const) REGION_BY_NAME.set(name, key);

export const findRegion = (name: string): Region | null => REGION_BY_KEY.get(REGION_BY_NAME.get(norm(name)) ?? '') ?? null;
export const regionName = (key: string): string => REGION_BY_KEY.get(key)?.name ?? key;
export const isRegion = (key: string): boolean => REGION_BY_KEY.has(key);

/** Действующий состав региона: справочник с правками соискателя. */
export function regionCountries(key: string, edits: RegionEdit[]): string[] {
  const base = REGION_BY_KEY.get(key)?.countries ?? [];
  const own = edits.filter((e) => e.region === key);
  const removed = new Set(own.filter((e) => e.op === 'remove').map((e) => e.country));
  const added = own.filter((e) => e.op === 'add').map((e) => e.country);
  return [...new Set([...base, ...added])].filter((c) => !removed.has(c));
}

/** В каком списке стоит страна; ни в каком — null. */
export function listOf(lists: CountryLists, country: string): CountryList | null {
  return COUNTRY_LISTS.find((l) => lists[l].includes(country)) ?? null;
}

/** Регион, в цвет которого окрашена страна списка: первая по порядку метка этого списка, в чей состав страна входит. */
export function colorRegion(lists: CountryLists, list: CountryList, country: string): string | null {
  return lists.regions.find((m) => m.list === list && regionCountries(m.region, lists.regionEdits).includes(country))?.region ?? null;
}

export interface MissingCountry {
  country: string;
  /** null — страны нет ни в одном списке («убрана»); иначе — список, где она стоит. */
  where: CountryList | null;
}

/** Каких стран региона нет в списке, где стоит его метка, и где каждая (подсказка «!», FL-04). */
export function regionMissing(lists: CountryLists, mark: RegionMark): MissingCountry[] {
  return sortCountries(regionCountries(mark.region, lists.regionEdits).filter((c) => !lists[mark.list].includes(c))).map((country) => ({
    country,
    where: listOf(lists, country),
  }));
}

/** Сколько стран региона стоит в списке метки и сколько их в регионе всего. */
export function regionCount(lists: CountryLists, mark: RegionMark): { inList: number; total: number } {
  const all = regionCountries(mark.region, lists.regionEdits);
  return { inList: all.filter((c) => lists[mark.list].includes(c)).length, total: all.length };
}

const without = (codes: string[], drop: string[]) => codes.filter((c) => !drop.includes(c));
const put = (lists: CountryLists, list: CountryList, codes: string[]): CountryLists => ({
  ...lists,
  [list]: sortCountries([...new Set([...lists[list], ...codes])]),
  [otherList(list)]: without(lists[otherList(list)], codes),
});

/** Страна, названная для списка, встаёт в него и уходит из другого (FL-03). */
export const addCountry = (lists: CountryLists, list: CountryList, country: string): CountryLists => (isCountry(country) ? put(lists, list, [country]) : lists);

/** Убрать страну из списка, где она стоит. */
export function removeCountry(lists: CountryLists, country: string): CountryLists {
  return { ...lists, remoteOnly: without(lists.remoteOnly, [country]), anyFormat: without(lists.anyFormat, [country]) };
}

/** Перенести страну в другой список. */
export function moveCountry(lists: CountryLists, country: string): CountryLists {
  const from = listOf(lists, country);
  return from ? put(lists, otherList(from), [country]) : lists;
}

/**
 * Регион, названный для списка: метка встаёт в список, страны региона добавляются — кроме тех, что уже стоят в другом
 * списке (FL-03). Метка региона в другом списке, если была, остаётся: там могут стоять его страны.
 */
export function addRegion(lists: CountryLists, list: CountryList, region: string): CountryLists {
  if (!isRegion(region)) return lists;
  const other = lists[otherList(list)];
  const codes = regionCountries(region, lists.regionEdits).filter((c) => !other.includes(c));
  const regions = lists.regions.some((m) => m.region === region && m.list === list) ? lists.regions : [...lists.regions, { region, list }];
  return { ...lists, [list]: sortCountries([...new Set([...lists[list], ...codes])]), regions };
}

/** «✕» у метки региона: уходят метка и страны региона в этом списке, которых не держит другая метка того же списка. */
export function removeRegion(lists: CountryLists, list: CountryList, region: string): CountryLists {
  const regions = lists.regions.filter((m) => !(m.region === region && m.list === list));
  const kept = new Set(regions.filter((m) => m.list === list).flatMap((m) => regionCountries(m.region, lists.regionEdits)));
  const drop = regionCountries(region, lists.regionEdits).filter((c) => !kept.has(c));
  return { ...lists, [list]: without(lists[list], drop), regions };
}

/**
 * Правка состава региона у соискателя (UC-13). Добавленная страна появляется в списках, где стоит метка региона, если её нет
 * в другом списке; убранная из состава остаётся в списке — теряет только цвет. Правка, возвращающая справочный состав, стирается.
 */
export function editRegion(lists: CountryLists, region: string, country: string, op: 'add' | 'remove'): CountryLists {
  if (!isRegion(region) || !isCountry(country)) return lists;
  const base = REGION_BY_KEY.get(region)!.countries.includes(country);
  const regionEdits = lists.regionEdits.filter((e) => !(e.region === region && e.country === country));
  if ((op === 'add' && !base) || (op === 'remove' && base)) regionEdits.push({ region, country, op });
  let next: CountryLists = { ...lists, regionEdits };
  if (op === 'add') {
    for (const mark of next.regions.filter((m) => m.region === region)) {
      if (!listOf(next, country)) next = { ...next, [mark.list]: sortCountries([...next[mark.list], country]) };
    }
  }
  return next;
}

/** Что назвал соискатель: страна, регион или неизвестное слово. */
export type NamedPlace = { kind: 'country'; code: string } | { kind: 'region'; key: string } | { kind: 'unknown'; name: string };

export function namedPlace(name: string): NamedPlace {
  const region = findRegion(name);
  if (region) return { kind: 'region', key: region.key };
  const code = countryCode(name);
  return code ? { kind: 'country', code } : { kind: 'unknown', name: name.trim() };
}

/** Правка одного списка словами: что добавить и что убрать — страны и регионы. */
export interface ListChange {
  add?: string[];
  remove?: string[];
}

/**
 * Применить названное соискателем. Сначала регионы всех списков, потом страны по одной — так «ЕС, а Португалия только
 * удалённо» не зависит от порядка слов; в конце — убранное. Неизвестные слова возвращаются отдельно.
 */
export function changeLists(lists: CountryLists, changes: Partial<Record<CountryList, ListChange>>): { lists: CountryLists; unknown: string[] } {
  const unknown: string[] = [];
  let next = lists;
  const each = (kind: 'add' | 'remove', fn: (list: CountryList, place: Exclude<NamedPlace, { kind: 'unknown' }>) => void) => {
    for (const list of COUNTRY_LISTS) {
      for (const name of changes[list]?.[kind] ?? []) {
        const place = namedPlace(name);
        if (place.kind === 'unknown') unknown.push(place.name);
        else fn(list, place);
      }
    }
  };
  // Страны, названные по одной, из региона другого списка уходят: сначала они, потом регионы — регион их уже не тронет.
  each('add', (list, place) => {
    if (place.kind === 'country') next = addCountry(next, list, place.code);
  });
  each('add', (list, place) => {
    if (place.kind === 'region') next = addRegion(next, list, place.key);
  });
  each('remove', (list, place) => {
    if (place.kind === 'region') next = removeRegion(next, list, place.key);
    else if (next[list].includes(place.code)) next = removeCountry(next, place.code);
  });
  return { lists: next, unknown: [...new Set(unknown)] };
}

/** Списки из базы или из чужих рук: только известные страны и регионы, страна — в одном списке, без повторов. */
export function sanitizeLists(body: unknown): CountryLists {
  const b = (body ?? {}) as Record<string, unknown>;
  const codes = (v: unknown): string[] => (Array.isArray(v) ? sortCountries([...new Set(v.filter((x): x is string => typeof x === 'string' && isCountry(x)))]) : []);
  const anyFormat = codes(b.anyFormat);
  const remoteOnly = without(codes(b.remoteOnly), anyFormat);
  const regions: RegionMark[] = [];
  for (const m of Array.isArray(b.regions) ? (b.regions as RegionMark[]) : []) {
    if (m && isRegion(m.region) && COUNTRY_LISTS.includes(m.list) && !regions.some((x) => x.region === m.region && x.list === m.list)) {
      regions.push({ region: m.region, list: m.list });
    }
  }
  const regionEdits: RegionEdit[] = [];
  for (const e of Array.isArray(b.regionEdits) ? (b.regionEdits as RegionEdit[]) : []) {
    if (e && isRegion(e.region) && isCountry(e.country) && (e.op === 'add' || e.op === 'remove') && !regionEdits.some((x) => x.region === e.region && x.country === e.country)) {
      regionEdits.push({ region: e.region, country: e.country, op: e.op });
    }
  }
  return { remoteOnly, anyFormat, regions, regionEdits };
}

/** Список строкой — для «что изменится» и для экрана настроек: метки регионов со счётом, затем страны. */
export function describeList(lists: CountryLists, list: CountryList): string {
  if (!lists[list].length) return '—';
  const marks = lists.regions
    .filter((m) => m.list === list)
    .map((m) => {
      const { inList, total } = regionCount(lists, m);
      return `${regionName(m.region)} (${inList} из ${total})`;
    });
  const single = lists[list].filter((c) => !colorRegion(lists, list, c)).map(countryName);
  return [...marks, ...single].join(', ');
}
