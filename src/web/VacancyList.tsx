import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { VERDICTS, VERDICT_LABEL, refusalKind } from '../shared/types.ts';
import type { VacancyRow } from '../shared/types.ts';
import { api } from './api.ts';
import { RowTask, SortHeader, VerdictBadge, daysAgo, isUnseen, mainReason, notes, rowStripe, sortRows, sourceGroup, sourceLabel, useList, useSort } from './common.tsx';
import type { SortColumn, SortDir, SortState, ToastData } from './common.tsx';

interface ListProps {
  list: 'inbox' | 'rejected';
  version: string;
  selectedId: number | null;
  narrow: boolean;
  onOpen: (id: number) => void;
  onRows: (rows: VacancyRow[]) => void;
  sources: string[];
  onToast: (toast: ToastData) => void;
  onChanged: () => void;
  onDisagree?: (row: VacancyRow) => void;
}

const INBOX_SORT = {
  published: { value: (r) => r.publishedAt, first: 'desc' },
  verdict: { value: (r) => (r.verdict ? VERDICTS.indexOf(r.verdict) : null), first: 'asc' },
} satisfies Record<string, SortColumn<VacancyRow>>;
type InboxSort = keyof typeof INBOX_SORT;

export function VacancyList({ list, version, sources, selectedId, narrow, onOpen, onRows, onToast, onChanged, onDisagree }: ListProps) {
  const loaded = useList(() => api.vacancies(list), `${list}-${version}`);
  const [sort, toggleSort] = useSort<InboxSort>(`jf-sort-${list}`, INBOX_SORT);
  const [source, setSource] = useState('all');
  const groups = useMemo(() => [...new Set(sources.map(sourceGroup))], [sources]);
  const showFilter = groups.length >= 2;
  const filtered = useMemo(
    () => (loaded && showFilter && source !== 'all' ? loaded.filter((r) => sourceGroup(r.sourceId) === source) : loaded),
    [loaded, showFilter, source],
  );
  const rows = useMemo(() => (filtered && list === 'inbox' ? sortRows(filtered, sort, INBOX_SORT) : filtered), [filtered, sort, list]);
  const ordered = useMemo(() => (rows && list === 'rejected' ? rejectedGroups(rows).flatMap(([, g]) => g) : rows), [rows, list]);
  useEffect(() => {
    if (ordered) onRows(ordered);
  }, [ordered]);
  if (!rows || !loaded) return null;

  const markSeen = async (ids: number[], text: string) => {
    await api.rejectedSeen(ids);
    onChanged();
    onToast({
      text,
      undo: async () => {
        await api.rejectedSeen(ids, false);
        onChanged();
      },
    });
  };

  const chips: [string, string][] = [
    ['all', `Все ${loaded.length}`],
    ...groups.map((g): [string, string] => [g, `${g} ${loaded.filter((r) => sourceGroup(r.sourceId) === g).length}`]),
  ];
  const filter = showFilter && (
    <div className="source-filter">
      {chips.map(([id, label]) => (
        <button key={id} className={source === id ? 'chip on' : 'chip'} onClick={() => setSource(id)}>
          {label}
        </button>
      ))}
    </div>
  );
  if (rows.length === 0) {
    return (
      <>
        {filter}
        <p className="empty">{list === 'inbox' ? 'Входящие разобраны.' : 'Отсеянных нет.'}</p>
      </>
    );
  }
  if (list === 'rejected') {
    return (
      <>
        {filter}
        {rejectedGroups(rows).map(([title, group]) => {
          const unseen = group.filter(isUnseen);
          return (
            <VacancyTable
              key={title}
              title={title}
              action={
                title === BY_CONDITION && unseen.length > 0 ? (
                  <button className="link group-action" onClick={() => markSeen(unseen.map((r) => r.id), `Отмечено просмотренными: ${unseen.length}`)}>
                    Отметить все просмотренными ({unseen.length})
                  </button>
                ) : null
              }
              rows={group}
              reasonColumn
              selectedId={selectedId}
              narrow={narrow}
              onOpen={onOpen}
              onSeen={(row) => markSeen([row.id], `Просмотрено: ${row.title}`)}
              onDisagree={onDisagree}
            />
          );
        })}
      </>
    );
  }
  return (
    <>
      {filter}
      <VacancyTable rows={rows} sort={sort} onSort={toggleSort} selectedId={selectedId} narrow={narrow} onOpen={onOpen} />
    </>
  );
}

const BY_CONDITION = 'По условию';

/**
 * 08 BR-06: группы — по виду причины отказа, а не по вердикту: «по условию» (страна, язык, грейд, особое правило),
 * «по опыту» (далеко от опыта, другая профессия), «отсеяно вами» (несогласие). Отказы обоих видов — «по условию».
 */
function rejectedGroups(rows: VacancyRow[]): [string, VacancyRow[]][] {
  const byUser = rows.filter((r) => r.statusOwner === 'user');
  const bySystem = rows.filter((r) => r.statusOwner !== 'user');
  const byCondition = (r: VacancyRow) => r.reasons.some((reason) => refusalKind(reason) === 'condition');
  return [
    [BY_CONDITION, bySystem.filter(byCondition)],
    ['По опыту', bySystem.filter((r) => !byCondition(r))],
    ['Отсеяно вами', byUser],
  ];
}

function VacancyTable(props: {
  title?: string;
  action?: ReactNode;
  onSeen?: (row: VacancyRow) => void;
  onDisagree?: (row: VacancyRow) => void;
  rows: VacancyRow[];
  reasonColumn?: boolean;
  sort?: SortState<InboxSort> | null;
  onSort?: (key: InboxSort, first: SortDir) => void;
  selectedId: number | null;
  narrow: boolean;
  onOpen: (id: number) => void;
}) {
  const { title, rows, reasonColumn, narrow, sort = null, onSort, onSeen, onDisagree } = props;
  const hasActions = !!(onSeen || onDisagree);
  if (rows.length === 0) return null;
  return (
    <section>
      {title && (
        <h2>
          {title}
          {props.action}
        </h2>
      )}
      <table className={narrow ? 'narrow' : ''}>
        <thead>
          <tr>
            <th>Вакансия</th>
            {!narrow && (
              <>
                {onSort ? (
                  <SortHeader id="verdict" first={INBOX_SORT.verdict.first} sort={sort} onSort={onSort}>
                    Вердикт
                  </SortHeader>
                ) : (
                  <th>Вердикт</th>
                )}
                <th>{reasonColumn ? 'Причина' : 'Внимание'}</th>
                {onSort ? (
                  <SortHeader id="published" first={INBOX_SORT.published.first} sort={sort} onSort={onSort}>
                    Опубликована
                  </SortHeader>
                ) : (
                  <th>Опубликована</th>
                )}
                {hasActions && <th />}
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.id}
              className={['row', row.id === props.selectedId ? 'selected' : '', isUnseen(row) ? 'unseen' : '']
                .filter(Boolean)
                .join(' ')}
              onClick={() => props.onOpen(row.id)}
            >
              <td {...rowStripe(row)}>
                <div className="row-title">
                  <span>{row.title}</span>
                </div>
                <div className="muted small row-sub">
                  {row.company ?? 'Неизвестно'} · {sourceLabel(row.sourceId)}
                  {narrow && (
                    <>
                      {' · '}
                      <VerdictBadge verdict={row.userVerdict ?? row.verdict} error={row.analysisError} />
                    </>
                  )}
                </div>
                <RowTask row={row} />
              </td>
              {!narrow && (
                <>
                  <td>
                    <VerdictBadge verdict={row.userVerdict ?? row.verdict} error={row.analysisError} />
                    {row.userVerdict && row.verdict && (
                      <div className="muted small">система считала: {VERDICT_LABEL[row.verdict]}</div>
                    )}
                  </td>
                  <td className="muted">{reasonColumn ? (row.summary ?? mainReason(row)) : notes(row)}</td>
                  <td className="muted">{daysAgo(row.publishedAt)}</td>
                  {hasActions && (
                    <td className="row-actions">
                      {onSeen && isUnseen(row) && (
                        <button
                          title="Просмотрено — согласен с отсевом"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSeen(row);
                          }}
                        >
                          ✓
                        </button>
                      )}
                      {onDisagree && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onDisagree(row);
                          }}
                        >
                          Не согласен
                        </button>
                      )}
                    </td>
                  )}
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
