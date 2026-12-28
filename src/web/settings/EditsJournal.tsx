import { useState } from 'react';
import { api } from '../api.ts';
import { useLoaded, useOnce } from '../common.tsx';
import { Applied } from '../Proposals.tsx';

export function EditsJournal({ version, onChanged }: { version: string; onChanged: () => void }) {
  const { data: edits, failed } = useLoaded('Журнал правок', api.edits, version);
  const [error, setError] = useState<string | null>(null);
  const [, once] = useOnce();
  if (!edits) return failed && <div className="settings">{failed}</div>;
  const undo = async (id: number) => {
    setError(null);
    try {
      await api.undoEdit(id);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div className="settings">
      <h2>Журнал правок</h2>
      <div className="wide">
        {failed}
        {edits.length === 0 ? (
          <p className="muted">Агент пока ничего не менял.</p>
        ) : (
          <table className="requirements">
            <thead>
              <tr>
                <th>Когда</th>
                <th>Что изменено</th>
                <th>Разговор</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {edits.map((e) => (
                <tr key={e.id} className={e.undoneAt ? 'muted' : undefined}>
                  <td className="muted">{new Date(e.createdAt).toLocaleString('ru-RU')}</td>
                  <td>
                    <Applied detail={e.summary} />
                  </td>
                  <td className="muted">{e.vacancyTitle ?? 'настройки'}</td>
                  <td>
                    {e.undoneAt ? (
                      <span className="muted small">отменено</span>
                    ) : (
                      <button className="link" onClick={() => once(() => undo(e.id))}>
                        Отменить
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {error && <p className="warn-text">{error}</p>}
      </div>
    </div>
  );
}
