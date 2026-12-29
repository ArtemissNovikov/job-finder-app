import { api } from '../api.ts';
import { useLoaded } from '../common.tsx';

const KIND_LABEL: Record<string, string> = {
  analysis: 'Анализ вакансий',
  message: 'Сообщения',
  resume: 'Резюме',
  prefilter: 'Предварительный отсев',
  titles: 'Отбор по названию',
  contacts: 'Поиск контактов',
  agent: 'Агент',
  probe: 'Пробы',
};

export function UsageView() {
  const { data, failed } = useLoaded('Расход Claude', api.usage, 0);
  if (!data) return failed && <div className="settings">{failed}</div>;
  const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)} тыс.` : String(n));
  return (
    <div className="settings">
      <h2>Расход Claude</h2>
      {failed}
      <p className="wide muted small">
        Стоимость — расчётная по ценам API: по подписке деньги не списываются, но она показывает, сколько лимита съел вызов. Если в claude.ai включены
        usage credits («Settings → Usage»), после исчерпания лимита Claude может брать деньги сверх подписки: не нужно — выключите их там.
      </p>
      {data.map((period) => (
        <div key={period.hours} className="wide">
          <h3 className="small">
            За {period.hours === 5 ? '5 часов (окно подписки)' : period.hours === 24 ? 'сутки' : 'неделю'} — ${period.totalCostUsd.toFixed(2)}
          </h3>
          {period.groups.length === 0 ? (
            <p className="muted small">Вызовов не было.</p>
          ) : (
            <table className="requirements">
              <thead>
                <tr>
                  <th>Что</th>
                  <th>Модель</th>
                  <th>Вызовов</th>
                  <th>Вход / из кеша / выход, токенов</th>
                  <th>Стоимость</th>
                  <th>Доля</th>
                </tr>
              </thead>
              <tbody>
                {period.groups.map((g) => (
                  <tr key={`${g.kind}-${g.model}-${g.effort}`}>
                    <td>{KIND_LABEL[g.kind] ?? g.kind}</td>
                    <td className="muted">
                      {g.model}, {g.effort}
                    </td>
                    <td>{g.calls}</td>
                    <td className="muted">
                      {tokens(g.inputTokens + g.cacheCreationTokens)} / {tokens(g.cacheReadTokens)} / {tokens(g.outputTokens)}
                    </td>
                    <td>${g.costUsd.toFixed(2)}</td>
                    <td className="muted">{period.totalCostUsd ? Math.round((g.costUsd / period.totalCostUsd) * 100) : 0}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ))}
    </div>
  );
}
