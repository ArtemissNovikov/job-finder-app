import { useState } from 'react';
import type { AppState, LinkedinState, PauseReason, SourceProbe, SourceResult } from '../shared/types.ts';
import { BLOCK_TEXT, linkedinNow } from '../shared/types.ts';
import { Unanswered, api } from './api.ts';
import { MOD, formatTime, workNames } from './common.tsx';

export function TopBar({ state, onChange, onAgent }: { state: AppState; onChange: () => Promise<void>; onAgent: () => void }) {
  const { check, queue, settings } = state;
  const [typedCap, setTypedCap] = useState<string | null>(null);

  const run = async (action: () => Promise<unknown>) => {
    await action();
    await onChange();
  };

  const saveCap = async () => {
    if (typedCap === null) return;
    await api.settings({ perWindowCap: typedCap ? Number(typedCap) : null });
    await onChange();
    setTypedCap((now) => (now === typedCap ? null : now));
  };

  const shutdown = async () => {
    const { queue: { running }, tasks } = await api.state().catch(() => state);
    const lines = [
      'Выключить Job Finder?',
      running > 0 && `Сейчас анализируется вакансий: ${running} — анализ продолжится при следующем запуске.`,
      tasks.now.length > 0 && `Прервётся: ${workNames(tasks.now)} — само не продолжится, после запуска можно повторить.`,
      'Запустить снова — ярлыком на рабочем столе.',
    ];
    if (!window.confirm(lines.filter(Boolean).join('\n'))) return;
    await run(() =>
      api.shutdown().catch((error: unknown) => {
        if (!(error instanceof Unanswered)) throw error;
      }),
    );
  };

  return (
    <header className="topbar">
      <button
        className="primary"
        disabled={check.running || settings.enabledSources.length === 0}
        title={settings.enabledSources.length === 0 ? 'Не включён ни один источник — «Настройки → Источники»' : undefined}
        onClick={() => run(api.check)}
      >
        {check.running ? 'Проверяю…' : 'Проверить'}
      </button>
      <button className="agent-button" onClick={onAgent} title={`Агент — ${MOD}K`}>
        Агент <span className="kbd">{MOD}K</span>
      </button>

      <div className="sources">
        {settings.enabledSources.length === 0 && <span className="muted small">источники не включены — «Настройки → Источники»</span>}
        {check.sources.map((s) => {
          const linkedin = linkedinNow(state);
          if (s.sourceId === 'linkedin' && linkedin !== 'idle') return <LinkedinChip key={s.sourceId} state={linkedin} run={run} />;
          return <SourceChip key={s.sourceId} result={s} probe={check.probes[s.sourceId]} run={run} />;
        })}
      </div>

      <div className="queue">
        <QueueStatus state={state} />
        {(queue.pause || queue.waitingForCheck) && <button onClick={() => run(api.resume)}>Продолжить</button>}
      </div>

      <label className="toggle" title="Продолжать анализ самому после сброса лимита">
        <input
          type="checkbox"
          checked={settings.autoContinue}
          onChange={(e) => run(() => api.settings({ autoContinue: e.target.checked }))}
        />
        дорабатывать очередь
      </label>
      <label className="cap" title="Не больше N вакансий на анализ за 5-часовое окно, повтор после ошибки считается ещё раз; пусто — без ограничения">
        не больше
        <input
          value={typedCap ?? settings.perWindowCap?.toString() ?? ''}
          inputMode="numeric"
          placeholder="—"
          onChange={(e) => setTypedCap(e.target.value.replace(/\D/g, ''))}
          onBlur={saveCap}
        />
        за окно
      </label>

      <Tasks state={state} />
      <span className="last-check">{check.lastCheckAt ? `проверено ${formatTime(check.lastCheckAt)}` : 'ещё не проверяли'}</span>
      <span className="alive" title="Сервер приложения отвечает">
        ● работает
      </span>
      <button onClick={shutdown} title="Остановить приложение">
        Выключить
      </button>
    </header>
  );
}

function SourceChip({ result, probe, run }: { result: SourceResult; probe?: SourceProbe; run: (action: () => Promise<unknown>) => unknown }) {
  const probeNewer = !!probe && (!result.checkedAt || probe.at > result.checkedAt);
  const probing = probeNewer && probe.ok === null;
  const warning = result.warning ?? (result.blocked && 'сбор не закончен');
  const failed = probeNewer ? probe.ok === false : !!result.error;
  const reason = probeNewer ? probe.detail : result.error;
  const text = probing ? 'проверяю…' : failed ? (probeNewer ? 'нет доступа' : 'ошибка') : `+${result.newCount}${result.copies > 0 ? ` (копий ${result.copies})` : ''}${warning ? ` · ${warning}` : ''}`;
  const hint = [probe?.ok ? `${probe.detail} · ${new Date(probe.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : null, result.titleDropped ? `отсеяно по названию: ${result.titleDropped}` : null]
    .filter(Boolean)
    .join(' · ');
  if (failed && probe) {
    return (
      <button type="button" className="source problem" title={`${reason} · щёлкните — проверить доступ`} onClick={() => run(() => api.probeSource(result.sourceId))}>
        {result.name}: {text}
      </button>
    );
  }
  return (
    <span className={failed || (!probing && warning) ? 'source problem' : 'source'} title={failed ? (reason ?? undefined) : hint || undefined}>
      {result.name}: {text}
    </span>
  );
}

function LinkedinChip({ state, run }: { state: Exclude<LinkedinState, 'idle'>; run: (action: () => Promise<unknown>) => unknown }) {
  if (state === 'collecting') return <span className="source">LinkedIn: собираю…</span>;
  if (state === 'login_window') return <span className="source problem">LinkedIn: войдите в открытом окне</span>;
  return (
    <span className="source problem" title={BLOCK_TEXT[state].advice}>
      LinkedIn: {BLOCK_TEXT[state].chip}{' '}
      <button className="quiet" onClick={() => run(api.linkedinLogin)}>
        Открыть окно LinkedIn
      </button>
    </span>
  );
}

function Tasks({ state }: { state: AppState }) {
  const { working, ready } = state.tasks;
  if (!working && !ready) return null;
  return (
    <span className="tasks-chip" title="Письма и поиск контактов в фоне; «готово» гаснет, когда откроете вакансию">
      {working > 0 && <span className="working">пишется {working}</span>}
      {working > 0 && ready > 0 && ' · '}
      {ready > 0 && <span className="ready">готово {ready}</span>}
    </span>
  );
}

const resetText = (at: string | null) => (at ? `сбросится в ${formatTime(at)}` : 'время сброса неизвестно');
const PAUSE_TEXT: Record<PauseReason, (at: string | null) => string> = {
  limit: (at) => `лимит исчерпан, ${resetText(at)}`,
  cap: (at) => `потолок за окно, ${resetText(at)}`,
  offline: (at) => `Claude не отвечает — проверьте интернет${at ? `, следующая попытка в ${formatTime(at)}` : ''}`,
  missing: () => 'Claude Code не найден: установите его, войдите командой «claude auth login», перезапустите приложение и нажмите «Продолжить»',
  login: () => 'войдите в Claude: команда «claude auth login» в терминале, затем «Продолжить»',
};

function QueueStatus({ state }: { state: AppState }) {
  const { queue } = state;
  const waiting = queue.pending + queue.running;
  if (queue.pause) {
    return (
      <span className="status warn">
        ожидают анализа: {waiting} · {PAUSE_TEXT[queue.pause.reason](queue.pause.resetAt)}
      </span>
    );
  }
  if (queue.waitingForCheck) return <span className="status warn">лимит сброшен · ожидают анализа: {waiting} · нажмите «Проверить»</span>;
  if (waiting === 0) return <span className="status">анализ: очередь пуста</span>;
  return <span className="status busy">анализирую… ожидают: {waiting}</span>;
}
