import { useState } from 'react';
import type { SetupState, SetupStep } from '../shared/setup.ts';
import { SETUP_CONTINUE, SETUP_START } from '../shared/setup.ts';

// Первичная настройка профиля (08 TP-0, ON-01…ON-04): «С чего начать» вместо пустых «Входящих»;
// когда вакансии уже есть, а профиль заполнен не до конца, — строка над списком, шаги по щелчку.

interface SetupProps {
  setup: SetupState;
  /** Вакансий ещё нет — шаги на весь экран. */
  full: boolean;
  /** Открыть чат «Агента» с началом реплики. */
  onAgent: (text: string) => void;
  onSettings: () => void;
}

const agentText = (step: SetupStep) => (step.id === 'profile' ? SETUP_START : `${SETUP_CONTINUE}${step.title[0].toLowerCase()}${step.title.slice(1)}. `);

export function SetupGuide({ setup, full, onAgent, onSettings }: SetupProps) {
  const [open, setOpen] = useState(false);
  const left = setup.steps.filter((s) => !s.done && s.required);
  const nextAgent = setup.steps.find((s) => !s.done && s.how === 'agent' && s.required);
  const go = (step: SetupStep) => (step.how === 'agent' ? onAgent(agentText(step)) : onSettings());

  const steps = (
    <ol className="setup-steps">
      {setup.steps.map((s, i) => (
        <li key={s.id} className={s.done ? 'done' : undefined}>
          <span className="setup-mark">{s.done ? '✓' : i + 1}</span>
          <div className="setup-text">
            <b>{s.title}</b>
            {!s.required && <span className="muted small"> · необязательно</span>}
            <div className="muted small">{s.detail}</div>
          </div>
          {!s.done && (
            <button type="button" onClick={() => go(s)}>
              {s.how === 'agent' ? 'С агентом' : 'В настройках'}
            </button>
          )}
        </li>
      ))}
    </ol>
  );
  const main = nextAgent ? (
    <button type="button" className="primary" onClick={() => go(nextAgent)}>
      {nextAgent.id === 'profile' ? 'Начать настройку с агентом' : 'Продолжить настройку с агентом'}
    </button>
  ) : (
    <button type="button" className="primary" onClick={onSettings}>
      Открыть настройки
    </button>
  );

  if (!full) {
    return (
      <div className="setup-banner">
        <div className="row-gap">
          <span>
            Профиль настроен не полностью — осталось: {left.map((s) => s.title.toLowerCase()).join(', ')}.
          </span>
          <button type="button" className="link" onClick={() => setOpen(!open)}>
            {open ? 'Скрыть шаги' : 'Показать шаги'}
          </button>
        </div>
        {open && (
          <>
            {steps}
            {main}
          </>
        )}
      </div>
    );
  }
  return (
    <section className="setup-guide">
      <h2>С чего начать</h2>
      <p>
        Приложение собирает вакансии и оценивает их по вашему опыту — пока оно о вас ничего не знает. Настройка — разговор с агентом: вы вставляете резюме и
        отвечаете на вопросы, агент предлагает записи, вы подтверждаете каждую правку. Вернуться можно в любой момент: сделанное сохраняется.
      </p>
      {steps}
      <div className="row-gap">{main}</div>
      <p className="muted small">Когда обязательные шаги сделаны — «Проверить» в верхней строке соберёт первые вакансии.</p>
    </section>
  );
}
