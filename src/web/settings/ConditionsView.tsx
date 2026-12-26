import { conditionValue } from '../../shared/conditions.ts';
import type { Conditions } from '../../shared/conditions.ts';
import { COUNTRIES_RULE, CountryListsView } from '../Countries.tsx';

/** «Мои условия» (06 CN-06): только просмотр; правка — через агента после «Да». */
export function ConditionsView({ conditions, onEdit }: { conditions: Conditions; onEdit: () => void }) {
  return (
    <div className="wide conditions">
      <p>
        <span className="muted">Языки: </span>
        {conditionValue(conditions, 'languages')}
      </p>
      <CountryListsView lists={conditions} />
      <p className="muted small">
        {conditions.anyFormat.length + conditions.remoteOnly.length === 0 ? 'Списки пусты — подойдёт только удалёнка откуда угодно. ' : ''}
        {COUNTRIES_RULE} Вакансия на языке не из списка отсеивается без анализа. Правка действует на новые вакансии.
      </p>
      <div className="actions">
        <button type="button" onClick={onEdit}>Изменить через агента</button>
      </div>
    </div>
  );
}
