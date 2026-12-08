import { countryName } from '../shared/countries.ts';
import { COUNTRY_LISTS, LIST_LABEL, colorRegion, otherList, regionCount, regionMissing, regionName } from '../shared/country-lists.ts';
import type { CountryList, CountryLists } from '../shared/country-lists.ts';

// Два списка стран с метками регионов (06 LR-03; 22, «Страны» и «Регионы»). В «Настройках» — только просмотр (06 CN-06);
// на экране настройки страны убираются и переносятся щелчком (25 UC-12) — тогда передаётся onAct.

export type CountryAct =
  | { op: 'remove'; country: string }
  | { op: 'move'; country: string }
  | { op: 'restore'; list: CountryList; country: string }
  | { op: 'removeRegion'; list: CountryList; region: string };

const LIST_HINT: Record<CountryList, string> = {
  remoteOnly: 'готов жить там и работать удалённо; в офис не хожу',
  anyFormat: 'готов жить там и работать в офисе, гибридно или удалённо',
};

/** Цвет региона — по порядку, в котором регионы названы; цветов шесть, дальше по кругу. */
const colorClass = (lists: CountryLists, region: string) => `rc${(lists.regions.findIndex((m) => m.region === region) % 6) + 1}`;

export function CountryListsView({ lists, onAct, busy }: { lists: CountryLists; onAct?: (act: CountryAct) => void; busy?: boolean }) {
  return (
    <div className="country-lists">
      {[...COUNTRY_LISTS].map((list) => {
        const marks = lists.regions.filter((m) => m.list === list);
        // Сначала страны, названные по одной, затем — по регионам, в порядке меток.
        const sorted = [...lists[list]].sort((a, b) => {
          const order = (c: string) => {
            const r = colorRegion(lists, list, c);
            return r ? lists.regions.findIndex((m) => m.region === r) + 1 : 0;
          };
          return order(a) - order(b);
        });
        return (
          <div className="country-list" key={list}>
            <h3>
              {LIST_LABEL[list]} · {lists[list].length}
            </h3>
            <p className="muted small">{LIST_HINT[list]}</p>
            {marks.length > 0 && (
              <div className="region-marks">
                {marks.map((mark) => {
                  const { inList, total } = regionCount(lists, mark);
                  const missing = regionMissing(lists, mark);
                  return (
                    <span className={`region-mark ${colorClass(lists, mark.region)}`} key={mark.region}>
                      {regionName(mark.region)} · {inList} из {total}
                      {missing.length > 0 && (
                        <span className="bang" tabIndex={0} aria-label={`Не все страны региона в списке: нет ${missing.length}`}>
                          !
                          <span className="bang-tip">
                            <span className="bang-tip-body">
                              <span className="muted">Входят в «{regionName(mark.region)}», но нет в этом списке:</span>
                              {missing.map((m) => (
                                <span className="bang-row" key={m.country}>
                                  <span>
                                    {countryName(m.country)} <small>{m.where ? `в «${LIST_LABEL[m.where]}»` : 'убрана'}</small>
                                  </span>
                                  {onAct && (
                                    <button type="button" disabled={busy} onClick={() => onAct({ op: 'restore', list, country: m.country })}>
                                      {m.where ? 'перенести сюда' : 'вернуть'}
                                    </button>
                                  )}
                                </span>
                              ))}
                            </span>
                          </span>
                        </span>
                      )}
                      {onAct && (
                        <button
                          type="button"
                          className="chip-x"
                          disabled={busy}
                          title="Убрать регион со всеми его странами"
                          aria-label={`Убрать регион «${regionName(mark.region)}»`}
                          onClick={() => onAct({ op: 'removeRegion', list, region: mark.region })}
                        >
                          ✕
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
            )}
            <div className="country-chips">
              {sorted.length === 0 && <span className="muted small">пусто</span>}
              {sorted.map((code) => {
                const region = colorRegion(lists, list, code);
                return (
                  <span className={`country-chip ${region ? colorClass(lists, region) : ''}`} key={code}>
                    {countryName(code)}
                    {onAct && (
                      <>
                        <button
                          type="button"
                          className="chip-x"
                          disabled={busy}
                          title={`Перенести в «${LIST_LABEL[otherList(list)]}»`}
                          aria-label={`Перенести ${countryName(code)} в «${LIST_LABEL[otherList(list)]}»`}
                          onClick={() => onAct({ op: 'move', country: code })}
                        >
                          ⇄
                        </button>
                        <button type="button" className="chip-x" disabled={busy} title="Убрать" aria-label={`Убрать ${countryName(code)}`} onClick={() => onAct({ op: 'remove', country: code })}>
                          ✕
                        </button>
                      </>
                    )}
                  </span>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Подсказка о правиле стран — одна и та же в «Настройках» и на экране настройки. */
export const COUNTRIES_RULE =
  'Удалёнка без привязки к стране («anywhere», «worldwide») подходит всегда. Страны вне списков не подходят: ни офис, ни удалёнка «только оттуда», ни релокация туда.';
