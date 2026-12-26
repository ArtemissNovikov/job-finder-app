/** «Правила сообщений» (16 MS-04): только просмотр; правка — через агента после «Да». */
export function MessageRulesView({ rules, onEdit }: { rules: string[]; onEdit: () => void }) {
  return (
    <div className="wide conditions">
      {rules.length ? (
        <ol className="resume-rules">
          {rules.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ol>
      ) : (
        <p className="muted">Своих правил нет — сообщения пишутся по общим правилам: вступление о роли и стаже, письмо без подписи с именем.</p>
      )}
      <p className="muted small">
        Ваше в сообщениях для отклика: фраза вступления, подпись, одобренные формулировки, чего не упоминать. Генератор ставит эти правила выше общих; факты всё равно только из историй. Правка действует на новые сообщения.
      </p>
      <div className="actions">
        <button type="button" onClick={onEdit}>Изменить через агента</button>
      </div>
    </div>
  );
}

/** «Правила резюме» (19 RS-18): только просмотр; правка — через агента после «Да». */
export function ResumeRulesView({ rules, summaryMax, onEdit }: { rules: string[]; summaryMax: number; onEdit: () => void }) {
  return (
    <div className="wide conditions">
      {rules.length ? (
        <ol className="resume-rules">
          {rules.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ol>
      ) : (
        <p className="muted">Своих правил нет — резюме собирается по правилам по умолчанию (документ 19).</p>
      )}
      <p className="muted small">
        Сборщик ставит эти правила выше правил по умолчанию — сводка, порядок и число пунктов, навыки. Не отменяют: пункты только из банка, факты только из историй, названия в границах мест. Сводка
        проверяется на длину до {summaryMax} символов. Правка действует на новые сборки; собранные резюме получат «могло устареть».
      </p>
      <div className="actions">
        <button type="button" onClick={onEdit}>Изменить через агента</button>
      </div>
    </div>
  );
}
