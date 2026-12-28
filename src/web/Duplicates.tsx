import { api } from './api.ts';
import { useLoaded } from './common.tsx';

export function Duplicates({ version }: { version: string }) {
  const { data: rows, failed } = useLoaded('Дубли', api.duplicates, version);
  if (!rows) return failed;
  return (
    <>
      {failed}
      {rows.length === 0 ? (
        <p className="empty">Дублей нет.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Копия</th>
              <th>Источник</th>
              <th>Оригинал</th>
              <th>Причина</th>
              <th>Сходство</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.publicationId}>
                <td>
                  <a href={row.url} target="_blank" rel="noreferrer">
                    {row.title}
                  </a>
                  <div className="muted">{row.company ?? 'Неизвестно'}</div>
                </td>
                <td className="muted">{row.sourceId}</td>
                <td>
                  {row.original.title}
                  <div className="muted">{row.original.company ?? 'Неизвестно'}</div>
                </td>
                <td className="muted">{row.reason}</td>
                <td className="muted">{row.similarity === null ? '—' : `${Math.round(row.similarity * 100)} %`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
