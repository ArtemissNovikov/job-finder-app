import { useState } from 'react';
import type { ProximityEntry } from '../../shared/types.ts';

const LEVEL_LABEL: Record<string, string> = { have: 'есть', near: 'близко', far: 'далеко' };
const LEVEL_BADGE: Record<string, string> = { have: 'covered', near: 'near', far: 'far' };

export function MapView({ entries }: { entries: ProximityEntry[] }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = q ? entries.filter((e) => `${e.subject} ${e.section ?? ''} ${e.evidence ?? ''} ${e.aliases ?? ''}`.toLowerCase().includes(q)) : entries;
  return (
    <div className="wide">
      <input className="search map-search" placeholder="Поиск: Kafka, BPMN, финтех…" value={query} onChange={(e) => setQuery(e.target.value)} />
      {q && (
        <p className="muted small">
          Найдено {shown.length} из {entries.length}
        </p>
      )}
      {shown.length === 0 ? (
        <p className="muted">Ничего не найдено.</p>
      ) : (
        <table className="requirements">
          <thead>
            <tr>
              <th>Что</th>
              <th>Уровень</th>
              <th>Чем подтверждается</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((e) => (
              <tr key={e.id}>
                <td>
                  {e.subject}
                  <div className="muted small">{e.section}</div>
                </td>
                <td>
                  <span className={`badge ${LEVEL_BADGE[e.level]}`}>{LEVEL_LABEL[e.level]}</span>
                </td>
                <td className="muted">{e.evidence ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
