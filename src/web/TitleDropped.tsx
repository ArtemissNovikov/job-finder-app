import { useCallback, useEffect, useState } from 'react';
import type { TitleDroppedRow } from '../shared/types.ts';
import { api } from './api.ts';
import { sourceLabel } from './common.tsx';
import type { ToastData } from './common.tsx';

/**
 * 08 UX-25, 06 TR-09: карточки, отсеянные по названию до чтения текста, — свёрнутый список под группами «Отсеянных».
 * Это не вакансии: текста и вердикта у них нет; список — контроль отбора, в непросмотренные он не входит.
 */
export function TitleDropped({ version, onToast, onAgent }: { version: string; onToast: (toast: ToastData) => void; onAgent: (text: string) => void }) {
  const [rows, setRows] = useState<TitleDroppedRow[] | null>(null);
  const [suggest, setSuggest] = useState<TitleDroppedRow | null>(null);
  const load = useCallback(() => api.titleDropped().then(setRows, () => setRows([])), []);
  useEffect(() => {
    void load();
  }, [version, load]);
  if (!rows || (rows.length === 0 && !suggest)) return null;
  const restore = async (row: TitleDroppedRow) => {
    await api.restoreTitleDropped(row.sourceId, row.externalId);
    await load();
    onToast({ text: `Будет прочитана при следующей проверке: ${row.title}` });
    // Отсеяна как чужая профессия, а соискатель её вернул — возможно, это ещё одно название его роли (06 RL-02).
    setSuggest(row.decision === 'drop_role' ? row : null);
  };
  return (
    <details className="title-dropped">
      <summary>По названию · {rows.length} за 30 дней</summary>
      <p className="muted small">
        Карточки, которые отсеяны по названию до чтения текста: не ваша роль или не ваш грейд по таблице ролей. Текст вакансии не читался, вердикта нет. Нашли здесь нужную —
        верните её: она будет прочитана и разобрана при следующей проверке.
      </p>
      {suggest && (
        <p className="small title-suggest">
          «{suggest.title}» — это тоже ваша роль?{' '}
          <button
            className="link"
            onClick={() => {
              onAgent(`«${suggest.title}» — это тоже моя роль: добавь это название в «как ещё называют». `);
              setSuggest(null);
            }}
          >
            Добавить название к роли через агента
          </button>
        </p>
      )}
      {rows.length > 0 && (
        <table className="title-dropped-table">
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.sourceId}:${row.externalId}`}>
                <td>
                  {row.url ? (
                    <a href={row.url} target="_blank" rel="noreferrer">
                      {row.title}
                    </a>
                  ) : (
                    row.title
                  )}
                  <div className="muted small">{[row.company, sourceLabel(row.sourceId)].filter(Boolean).join(' · ')}</div>
                </td>
                <td className="muted">{row.decision === 'drop_grade' ? `не мой грейд${row.grade ? `: ${row.grade}` : ''}` : 'не моя роль'}</td>
                <td className="muted small">{new Date(row.decidedAt).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}</td>
                <td>
                  <button type="button" onClick={() => void restore(row)}>
                    Всё-таки проверить
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}
