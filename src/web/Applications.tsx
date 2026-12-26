import { useEffect, useMemo, useState } from 'react';
import type { ApplicationRow, VacancyStatus } from '../shared/types.ts';
import { AFTER_APPLY_STATUSES, CONTACT_TYPE_LABEL, STATUS_LABEL } from '../shared/types.ts';
import { oneOf } from '../shared/read.ts';
import { api } from './api.ts';
import { RowTask, SortHeader, formatTime, keysOf, rowStripe, sortRows, useList, useSort } from './common.tsx';
import type { SortColumn } from './common.tsx';

type Filter = 'active' | 'finished' | 'skipped';
const FILTER_LABEL: Record<Filter, string> = { active: 'Активные', finished: 'Завершённые', skipped: 'Пропущенные' };

/** Воронка (08 UX-20): дальше продвинулись — выше; Игнор и Отказ — внизу. */
const FUNNEL: VacancyStatus[] = ['offer', 'fit', 'tech', 'screen', 'reply', 'applied', 'ignored', 'declined', 'skipped', 'to_decide'];

const SKIPPED_CHOICES: VacancyStatus[] = ['skipped', 'to_decide', ...AFTER_APPLY_STATUSES];
const choicesFor = (status: VacancyStatus) => (status === 'skipped' ? SKIPPED_CHOICES : AFTER_APPLY_STATUSES);

const SORT = {
  status: { value: (r) => FUNNEL.indexOf(r.status), first: 'asc' },
  silence: { value: (r) => r.daysWithoutReply, first: 'desc' },
  updated: { value: (r) => r.updatedAt, first: 'desc' },
} satisfies Record<string, SortColumn<ApplicationRow>>;

export function Applications(props: {
  version: string;
  selectedId: number | null;
  narrow: boolean;
  onOpen: (id: number) => void;
  onRows: (rows: ApplicationRow[]) => void;
  onChanged: () => void;
}) {
  const [filter, setFilter] = useState<Filter>('active');
  const [query, setQuery] = useState('');
  const [reload, setReload] = useState(0);
  const loaded = useList(() => api.applications(filter, query), `${filter}-${query}-${props.version}-${reload}`);
  const [sort, toggleSort] = useSort<keyof typeof SORT>('jf-sort-applications', SORT);
  const rows = useMemo(() => (loaded ? sortRows(loaded, sort, SORT) : null), [loaded, sort]);
  useEffect(() => {
    if (rows) props.onRows(rows);
  }, [rows]);

  return (
    <section>
      <div className="list-toolbar">
        <div className="segmented">
          {keysOf(FILTER_LABEL).map((f) => (
            <button key={f} className={f === filter ? 'active' : ''} onClick={() => setFilter(f)}>
              {FILTER_LABEL[f]}
            </button>
          ))}
        </div>
        <input
          className="search"
          placeholder="Поиск: вакансия, компания, @ник, почта, имя рекрутера"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {rows && rows.length === 0 && (
        <p className="empty">{query ? 'Ничего не найдено.' : filter === 'active' ? 'Активных откликов нет.' : 'Пусто.'}</p>
      )}
      {rows && rows.length > 0 && (
        <table className={props.narrow ? 'narrow' : ''}>
          <thead>
            <tr>
              <th>Вакансия</th>
              {!props.narrow && (
                <>
                  <SortHeader id="status" first={SORT.status.first} sort={sort} onSort={toggleSort}>
                    Статус
                  </SortHeader>
                  <th>Кому писали</th>
                  <SortHeader id="silence" first={SORT.silence.first} sort={sort} onSort={toggleSort}>
                    Без ответа
                  </SortHeader>
                  <SortHeader id="updated" first={SORT.updated.first} sort={sort} onSort={toggleSort}>
                    Изменено
                  </SortHeader>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.id}
                className={row.id === props.selectedId ? 'row selected' : 'row'}
                onClick={() => props.onOpen(row.id)}
              >
                <td {...rowStripe(row)}>
                  <div className="row-title">
                    <span>{row.title}</span>
                  </div>
                  <div className="muted small row-sub">{row.company ?? 'Неизвестно'}</div>
                  <RowTask row={row} />
                </td>
                {!props.narrow && (
                  <>
                    <td onClick={(e) => e.stopPropagation()}>
                      <select
                        value={row.status}
                        onChange={async (e) => {
                          const status = oneOf(choicesFor(row.status), e.target.value);
                          if (!status) return;
                          await api.setStatus(row.id, status);
                          setReload((n) => n + 1);
                          props.onChanged();
                        }}
                      >
                        {choicesFor(row.status).map((s) => (
                          <option key={s} value={s}>
                            {s === 'to_decide' ? 'Вернуть во «Входящие»' : STATUS_LABEL[s]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="small">
                      {row.contacts.map((c) => (
                        <div key={c.id}>
                          {CONTACT_TYPE_LABEL[c.type]}: {c.value}
                          {c.name && ` (${c.name})`}
                        </div>
                      ))}
                    </td>
                    <td className={row.daysWithoutReply !== null && row.daysWithoutReply >= 7 ? 'warn-text' : 'muted'}>
                      {row.daysWithoutReply === null ? '—' : `${row.daysWithoutReply} дн.`}
                      {row.daysWithoutReply !== null && row.daysWithoutReply >= 7 && <div className="small">пора написать ещё раз</div>}
                    </td>
                    <td className="muted small">{formatTime(row.updatedAt)}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
