import { useState } from 'react';
import type { TitleDroppedRow } from '../shared/types.ts';
import { api } from './api.ts';
import { sourceLabel, useLoaded, useOnce } from './common.tsx';
import type { ToastData } from './common.tsx';

export function TitleDropped({ version, onToast, onAgent }: { version: string; onToast: (toast: ToastData) => void; onAgent: (text: string) => void }) {
  const [suggest, setSuggest] = useState<TitleDroppedRow | null>(null);
  const { data: rows, failed, reload } = useLoaded('Отсеянные по названию', api.titleDropped, version);
  const [, once] = useOnce();
  if (!rows || (rows.length === 0 && !suggest)) return failed;
  const restore = async (row: TitleDroppedRow) => {
    await api.restoreTitleDropped(row.sourceId, row.externalId);
    reload();
    onToast({ text: `Будет прочитана при следующей проверке: ${row.title}` });
    setSuggest(row.decision === 'drop_role' ? row : null);
  };
  return (
    <>
      {failed}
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
                    <button type="button" onClick={() => once(() => restore(row))}>
                      Всё-таки проверить
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </details>
    </>
  );
}
