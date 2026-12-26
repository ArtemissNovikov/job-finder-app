import { GRADES, GRADE_LABEL, ROLE_FIELDS, ROLE_LABEL, gradeCellText, roleValue } from '../../shared/role.ts';
import type { Role } from '../../shared/role.ts';

/** «Роль» (06 RL-06): только просмотр; правка — через агента после «Да». */
export function RoleView({ role, onEdit }: { role: Role; onEdit: () => void }) {
  return (
    <div className="wide conditions">
      <strong>{ROLE_LABEL.roles}</strong>
      {role.roles.length ? (
        <table className="role-grades">
          <thead>
            <tr>
              <th>Роль</th>
              <th>Как ещё называют</th>
              {GRADES.map((g) => (
                <th key={g}>{GRADE_LABEL[g]}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {role.roles.map((row) => (
              <tr key={row.name}>
                <th>{row.name}</th>
                <td className="muted">{row.aliases.join(', ') || '—'}</td>
                {GRADES.map((g) => (
                  <td key={g} className={row.grades[g].fits ? 'grade-yes' : 'grade-no'}>
                    {gradeCellText(row.grades[g])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="warn-text">Таблица пустая: роль и грейд вакансий не оцениваются. Попросите агента её заполнить — «ищу такие роли, беру такие грейды».</p>
      )}
      <table className="conditions-table">
        <tbody>
          {ROLE_FIELDS.filter((key) => key !== 'roles').map((key) => (
            <tr key={key}>
              <th>{ROLE_LABEL[key]}</th>
              <td>{roleValue(role, key)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        Роль — кого вы ищете: по таблице оцениваются роль и грейд каждой вакансии, остальное уходит в правила анализа, поиск контактов и резюме. Грейд без условия «не подходит» — вакансия уходит в
        «Отсеянные»; с условием — условие проверяется по тексту. Правка действует на новые вакансии.
      </p>
      <div className="actions">
        <button type="button" onClick={onEdit}>Изменить через агента</button>
      </div>
    </div>
  );
}
