import { saveFilters } from '../../filters.ts';
import * as repo from '../../repo.ts';
import { CONDITION_KEYS, CONDITION_LABEL, conditionValue, sanitizeConditions, sanitizeLanguages } from '../../../shared/conditions.ts';
import type { Conditions } from '../../../shared/conditions.ts';
import { countryCode, countryName } from '../../../shared/countries.ts';
import { COUNTRY_LISTS, LIST_LABEL, changeLists, editRegion, findRegion, regionCountries, regionName } from '../../../shared/country-lists.ts';
import type { ListChange } from '../../../shared/country-lists.ts';
import { filterTitle, sanitizeFilters, syncCountryFlags } from '../../../shared/filters.ts';
import type { Filter } from '../../../shared/filters.ts';
import { isRecord, oneOf, record, strings, text } from '../../../shared/read.ts';
import { ActionFailure, defineAction } from '../action.ts';
import type { Context, Outcome, Params, Undo } from '../action.ts';
import { ownFields, same } from '../undo.ts';

interface ConditionsChange {
  before: Conditions & { approved: Filter[] };
  after: Conditions;
}

function saveConditions(ctx: Context, after: Conditions): Outcome & { change: ConditionsChange } {
  const { conditions: before, filters } = repo.getSettings(ctx.db);
  repo.updateSettings(ctx.db, { conditions: after });
  const { unapproved } = saveFilters(ctx.db, filters);
  return {
    change: { before: { ...before, approved: unapproved }, after },
    followUp: () => {
      ctx.onCountries?.(unapproved);
      ctx.wake();
    },
  };
}

function consequences({ db }: Context, next: Conditions): string[] {
  const { conditions, filters, role } = repo.getSettings(db);
  const flags = syncCountryFlags(filters, next).filters.filter((f, i) => f.countryFlagged !== filters[i].countryFlagged);
  const titles = (flagged: boolean) => flags.filter((f) => f.countryFlagged === flagged).map((f) => `«${filterTitle(role, f)}»`);
  const line = (label: string, items: string[]) => (items.length ? [`${label}: ${items.join(', ')}`] : []);
  const names = (codes: string[], known: string[]) => codes.filter((code) => !known.includes(code)).map(countryName);
  return [
    ...COUNTRY_LISTS.flatMap((list) => [
      ...line(`Добавятся в «${LIST_LABEL[list]}»`, names(next[list], conditions[list])),
      ...line(`Уйдут из «${LIST_LABEL[list]}»`, names(conditions[list], next[list])),
    ]),
    ...line('Появится «! страны нет в «Моих условиях»», отметки «Подходит» не будет у фильтров', titles(true)),
    ...line('Снимется «! страны нет в «Моих условиях»» у фильтров', titles(false)),
  ];
}

const undo: Undo<ConditionsChange> = {
  read: (edit) => ({ before: { ...sanitizeConditions(edit.before), approved: sanitizeFilters(record(edit.before).approved) }, after: sanitizeConditions(edit.after) }),
  places: () => ['conditions'],
  revert({ db, onCountries, wake }, { before: { approved, ...before }, after }) {
    const { conditions, filters } = repo.getSettings(db);
    repo.updateSettings(db, { conditions: { ...conditions, ...ownFields(() => '«Мои условия»', conditions, before, after) } });
    const lost = (f: Filter) => approved.some((was) => same({ ...f, approved: true, countryFlagged: was.countryFlagged, enabled: was.enabled }, was));
    const { unapproved } = saveFilters(db, filters.map((f) => (lost(f) ? { ...f, approved: true } : f)));
    return [() => onCountries?.(unapproved), wake];
  },
};

function listChange(value: unknown): ListChange | undefined {
  if (!isRecord(value)) return undefined;
  const names = (list: unknown) => strings(list).filter((name) => name.trim() !== '');
  return { add: names(value.add), remove: names(value.remove) };
}

function conditionsInput(current: Conditions, params: Params): Conditions {
  const { lists, unknown } = changeLists(current, { anyFormat: listChange(params.anyFormat), remoteOnly: listChange(params.remoteOnly) });
  if (unknown.length) throw new ActionFailure(`не знаю такой страны или региона: ${unknown.join(', ')} — попроси соискателя назвать страны по одной`);
  const languages = 'languages' in params ? sanitizeLanguages(params.languages) : current.languages;
  if (!languages) throw new ActionFailure('languages — коды языков из списка, хотя бы один');
  return { ...current, ...lists, languages };
}

export const conditionsSet = defineAction({
  help: '- conditions_set {только меняемое: "anyFormat": {"add": [...], "remove": [...]}, "remoteOnly": {"add": [...], "remove": [...]}, "languages": [коды: ru, en, uk, sr, pl, de, tr…]} — правка «Моих условий» соискателя (06 раздел 6a). В add и remove — названия стран и регионов по-русски, как сказал соискатель: «Сербия», «ЕС», «страны Залива», «EMEA». Регион приложение само развернёт в страны по справочнику. languages — целиком новым значением.',
  mode: 'confirm',
  parse({ db }, params) {
    const current = repo.getSettings(db).conditions;
    const next = conditionsInput(current, params);
    const parts = CONDITION_KEYS.flatMap((key) => {
      const was = conditionValue(current, key);
      const will = conditionValue(next, key);
      return was === will ? [] : [`${CONDITION_LABEL[key]}: ${was} → ${will}`];
    });
    if (!parts.length) throw new ActionFailure('в правке условий ничего не меняется');
    return { next, parts };
  },
  describe: (ctx, { next, parts }) => [`Мои условия · ${parts.join(' · ')}`, ...consequences(ctx, next)].join('\n'),
  apply: (ctx, { next }) => saveConditions(ctx, next),
  undo,
});

export const regionEdit = defineAction({
  help: '- region_edit {"region": "название региона", "country": "страна", "op": "add" или "remove"} — правка состава региона у этого соискателя: «почему в Заливе нет Ирака» — объясни состав из <regions> и предложи добавить.',
  mode: 'confirm',
  parse({ db }, params) {
    const current = repo.getSettings(db).conditions;
    const region = findRegion(text(params.region));
    const country = countryCode(text(params.country));
    const op = oneOf(['add', 'remove'], params.op);
    if (!region) throw new ActionFailure('region — регион из <regions>');
    if (!country) throw new ActionFailure('country — название страны');
    if (!op) throw new ActionFailure('op — add или remove');
    const has = regionCountries(region.key, current.regionEdits).includes(country);
    if ((op === 'add') === has) throw new ActionFailure(op === 'add' ? 'страна уже входит в этот регион' : 'страны в этом регионе нет');
    return { next: { ...current, ...editRegion(current, region.key, country, op) }, region, country, op };
  },
  describe: (ctx, { next, region, country, op }) => [`Регион «${regionName(region.key)}» · ${op === 'add' ? '+' : '−'} ${countryName(country)}`, ...consequences(ctx, next)].join('\n'),
  apply: (ctx, { next }) => saveConditions(ctx, next),
  undo,
});
