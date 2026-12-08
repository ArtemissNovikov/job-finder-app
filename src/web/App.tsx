import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { VERDICTS, VERDICT_LABEL, refusalKind } from '../shared/types.ts';
import { plural } from '../shared/text.ts';
import type { AppState, TitleDroppedRow, DuplicateRow, EditRow, HirifyStatus, LinkedinState, ProximityEntry, Settings, SourceInfo, SourceProbe, SourceResult, StoriesView, UsageSummary, VacancyRow, Verdict } from '../shared/types.ts';
import { api } from './api.ts';
import { conditionValue } from '../shared/conditions.ts';
import { COUNTRIES_RULE, CountryListsView } from './Countries.tsx';
import type { Conditions } from '../shared/conditions.ts';
import { GRADES, GRADE_LABEL, ROLE_FIELDS, ROLE_LABEL, gradeCellText, roleValue } from '../shared/role.ts';
import type { Role } from '../shared/role.ts';
import { Card } from './Card.tsx';
import { AgentChat } from './Chat.tsx';
import { CalendarView } from './Calendar.tsx';
import { ResumeDocument, ResumeHeaderForm } from './Resume.tsx';
import { STYLE_LABEL, styleName, styleOf, styleValue } from '../shared/resume-style.ts';
import type { ResumeStyle } from '../shared/resume-style.ts';
import { SAMPLE_DOC, SAMPLE_HEADER } from '../shared/resume-sample.ts';
import { Onboarding } from './Onboarding.tsx';
import { countryMismatch, filterBlocked, filterTitle, noRoleNote } from '../shared/filters.ts';
import type { Filter, FilterSource } from '../shared/filters.ts';
import type { ChatPrefill } from './Chat.tsx';
import { Applications } from './Applications.tsx';
import { MOD, RowTask, SortHeader, TabGuard, Toast, VerdictBadge, applyTheme, daysAgo, disagreeText, formatTime, isUnseen, rowStripe, mainReason, notes, savedTheme, sortRows, sourceGroup, sourceLabel, useList, useSort } from './common.tsx';
import type { SortColumn, SortDir, SortState } from './common.tsx';
import type { Theme } from './common.tsx';
import type { ToastData } from './common.tsx';

// Интерфейс по 08, раздел 3: верхняя строка, «Входящие», «Мои отклики», «Отсеянные», «Дубли», настройки;
// карточка вакансии — второй панелью, как в почте.

type Tab = 'inbox' | 'applications' | 'rejected' | 'calendar' | 'duplicates' | 'settings';


export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [tab, setTab] = useState<Tab>('inbox');
  const [offline, setOffline] = useState(false);
  const [selected, setSelected] = useState<{ id: number } | null>(null);
  /** Список на экране — в его порядке: по нему «← k из n →» и переход после решения (08, раздел 3). */
  const [navRows, setNavRows] = useState<VacancyRow[]>([]);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [bump, setBump] = useState(0);
  /** Чат агента на месте списка (ADR 0012); идёт за открытой вакансией, ✕ возвращает список. */
  const [chat, setChat] = useState<ChatPrefill | null>(null);
  /** «Агент» в верхней строке (Ctrl+K): разговор без вакансии на месте списка (08, «Чат агента»). */
  const [globalChat, setGlobalChat] = useState<ChatPrefill | null>(null);
  // Разговор с агентом в «Настройках» живёт в разделе «Профиль»; другой раздел открывает его с началом реплики.
  const [settingsAsk, setSettingsAsk] = useState<ChatPrefill | null>(null);

  const refresh = useCallback(async () => {
    try {
      setState(await api.state());
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 1500);
    return () => clearInterval(timer);
  }, [refresh]);

  // Ctrl+K — «Агент» из любой вкладки.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setChat(null);
        setGlobalChat({ text: '', nonce: Date.now() });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const changed = useCallback(() => {
    setBump((n) => n + 1);
    refresh();
  }, [refresh]);
  const closeToast = useCallback(() => setToast(null), []);

  // Интерфейс опрашивает сервер каждые 1,5 с: после запуска ярлыком страница вернётся сама (08, раздел 3).
  if (offline) {
    return (
      <div className="offline">
        Приложение не запущено — откройте ярлык Job Finder на рабочем столе.
        <div className="small">Страница подключится сама.</div>
      </div>
    );
  }
  if (!state) return <div className="offline">Загрузка…</div>;

  // Перезагружаем списки, когда меняются счётчики, очередь или после действия соискателя.
  const c = state.counts;
  const version = `${c.inbox}-${c.unseen}-${c.applications}-${c.rejected}-${c.rejectedUnseen}-${c.duplicates}-${c.interviews}-${c.interviewsPending}-${state.queue.pending}-${state.tasks.working}-${state.tasks.ready}-${bump}`;

  const selectTab = (next: Tab) => {
    setTab(next);
    setSelected(null);
    setChat(null);
    setGlobalChat(null);
  };
  const open = (id: number | null) => {
    if (id === null) {
      setChat(null);
      return setSelected(null);
    }
    setSelected({ id });
  };
  const split = selected !== null && tab !== 'settings' && tab !== 'duplicates';
  const chatOpen = split && chat !== null;
  const agentOpen = globalChat !== null && !chatOpen && tab !== 'settings';
  const openChat = (text: string) => {
    setGlobalChat(null);
    setChat({ text, nonce: Date.now() });
  };
  // IV-07: «Перенесли» — отклик и чат агента с подсказкой.
  // Из «Календаря» отклик открывается в «Моих откликах»: неделе нужна вся ширина.
  const openApplication = (vacancyId: number) => {
    setTab('applications');
    setGlobalChat(null);
    setChat(null);
    setSelected({ id: vacancyId });
  };
  const reschedule = (vacancyId: number) => {
    openApplication(vacancyId);
    openChat('Перенести интервью на ');
  };
  // 08 BR-06, BR-09: «Не согласен» в строке — одним щелчком карточка и чат агента с первой строкой, как в карточке.
  const disagree = (row: VacancyRow) => {
    open(row.id);
    openChat(disagreeText(row.verdict));
  };

  // 22, раздел 5: пока настройка не пройдена, открыт только экран настройки — остальное приложение недоступно (25 FL-07).
  if (!state.setupPassed) return <Onboarding onDone={refresh} />;

  return (
    <div className="app">
      <TopBar state={state} onChange={refresh} onAgent={() => (setChat(null), setGlobalChat({ text: '', nonce: Date.now() }))} />
      <nav className="tabs">
        <TabButton current={tab} id="inbox" onSelect={selectTab}>
          Входящие <span className="count">{c.inbox}</span>
          {c.unseen > 0 && <span className="unseen-count">{c.unseen} новых</span>}
        </TabButton>
        <TabButton current={tab} id="applications" onSelect={selectTab}>
          Мои отклики <span className="count">{c.applications}</span>
        </TabButton>
        <TabButton current={tab} id="rejected" onSelect={selectTab}>
          Отсеянные <span className="count">{c.rejected}</span>
          {c.rejectedUnseen > 0 && <span className="unseen-count">{c.rejectedUnseen} новых</span>}
        </TabButton>
        <TabButton current={tab} id="calendar" onSelect={selectTab}>
          Календарь {c.interviews > 0 && <span className="count">{c.interviews}</span>}
          {c.interviewsPending > 0 && <span className="unseen-count">как прошло: {c.interviewsPending}</span>}
        </TabButton>
        <TabButton current={tab} id="duplicates" onSelect={selectTab}>
          Дубли <span className="count">{c.duplicates}</span>
        </TabButton>
        <span className="spacer" />
        <TabButton current={tab} id="settings" onSelect={selectTab}>
          Настройки
        </TabButton>
      </nav>
      <main className={chatOpen || (agentOpen && split) ? 'split with-chat' : split ? 'split' : agentOpen ? 'with-agent' : ''}>
        <div className="list-pane">
          {chatOpen && selected && (
            <AgentChat vacancyId={selected.id} prefill={chat} onClose={() => setChat(null)} onChanged={changed} />
          )}
          {agentOpen && <AgentChat vacancyId={null} prefill={globalChat} onClose={() => setGlobalChat(null)} onChanged={changed} />}
          {/* Под чатом список скрыт, но живёт: обновляется и задаёт порядок навигации в карточке. */}
          <TabGuard key={tab}>
          <div hidden={chatOpen || agentOpen}>
            {tab === 'inbox' && (
              <VacancyList key="inbox" list="inbox" version={version} sources={state.settings.enabledSources} selectedId={selected?.id ?? null} narrow={split} onOpen={open} onRows={setNavRows} onToast={setToast} onChanged={changed} />
            )}
            {tab === 'applications' && (
              <Applications
                version={version}
                selectedId={selected?.id ?? null}
                narrow={split}
                onOpen={open}
                onRows={setNavRows}
                onChanged={changed}
              />
            )}
            {tab === 'rejected' && (
              <VacancyList key="rejected" list="rejected" version={version} sources={state.settings.enabledSources} selectedId={selected?.id ?? null} narrow={split} onOpen={open} onRows={setNavRows} onToast={setToast} onChanged={changed} onDisagree={disagree} />
            )}
            {tab === 'rejected' && !split && (
              <TitleDropped version={version} onToast={setToast} onAgent={(text) => (setChat(null), setGlobalChat({ text, nonce: Date.now() }))} />
            )}
            {tab === 'calendar' && (
              <CalendarView settings={state.settings} version={version} onOpen={openApplication} onReschedule={reschedule} onToast={setToast} onChanged={changed} />
            )}
          </div>
          {tab === 'duplicates' && <Duplicates version={version} />}
          {tab === 'settings' && (
            <>
              <Appearance />
              <UsageView />
              <ProfileSettings settings={state.settings} onChanged={changed} ask={settingsAsk} />
              <ResumeHeaderForm settings={state.settings} onSaved={refresh} />
              <EditsJournal version={version} onChanged={changed} />
              <SourcesSettings settings={state.settings} linkedinState={state.linkedin} onSaved={refresh} onAgent={() => setSettingsAsk({ text: 'Фильтры источников: ', nonce: Date.now() })} />
              <SettingsForm settings={state.settings} onSaved={refresh} />
            </>
          )}
          </TabGuard>
        </div>
        {split && selected && (
          <Card
            id={selected.id}
            rows={navRows}
            onOpen={open}
            onChanged={changed}
            onToast={setToast}
            version={version}
            chatOpen={chatOpen}
            settings={state.settings}
            onChat={openChat}
          />
        )}
      </main>
      <Toast toast={toast} onClose={closeToast} />
    </div>
  );
}

/** Профиль не настроен и вакансий ещё нет — первый запуск (08 ON-01). */
function TabButton(props: { current: Tab; id: Tab; onSelect: (tab: Tab) => void; children: ReactNode }) {
  return (
    <button className={props.current === props.id ? 'tab active' : 'tab'} onClick={() => props.onSelect(props.id)}>
      {props.children}
    </button>
  );
}

function TopBar({ state, onChange, onAgent }: { state: AppState; onChange: () => void; onAgent: () => void }) {
  const { check, queue, settings } = state;
  const [cap, setCap] = useState(settings.perWindowCap?.toString() ?? '');

  const run = async (action: () => Promise<unknown>) => {
    await action();
    onChange();
  };

  const shutdown = () => {
    const running = queue.running > 0 ? `
Сейчас анализируется вакансий: ${queue.running} — анализ продолжится при следующем запуске.` : '';
    if (!window.confirm(`Выключить Job Finder?${running}
Запустить снова — ярлыком на рабочем столе.`)) return;
    run(api.shutdown).catch(() => undefined);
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
      {/* 08, «Чат агента»: разговор без вакансии — интервью, карта, настройки; Ctrl+K. */}
      <button className="agent-button" onClick={onAgent} title={`Агент — ${MOD}K`}>
        Агент <span className="kbd">{MOD}K</span>
      </button>

      <div className="sources">
        {settings.enabledSources.length === 0 && <span className="muted small">источники не включены — «Настройки → Источники»</span>}
        {check.sources.map((s) => {
          // 08 UX-23: LinkedIn ждёт входа — не ошибка, а шаг соискателя.
          if (s.sourceId === 'linkedin' && state.linkedin !== 'idle') return <LinkedinChip key={s.sourceId} state={state.linkedin} run={run} />;
          if (s.sourceId === 'linkedin' && s.needsLogin) return <LinkedinChip key={s.sourceId} state="needs_login" run={run} />;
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
      <label className="cap" title="Не больше N вакансий за 5-часовое окно; пусто — без ограничения">
        не больше
        <input
          value={cap}
          inputMode="numeric"
          placeholder="—"
          onChange={(e) => setCap(e.target.value.replace(/\D/g, ''))}
          onBlur={() => run(() => api.settings({ perWindowCap: cap ? Number(cap) : null }))}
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

/** Счётчик фоновых задач (08 UI-01): письма и поиск контактов — виден с любой вкладки. */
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

function QueueStatus({ state }: { state: AppState }) {
  const { queue } = state;
  const waiting = queue.pending + queue.running;
  if (queue.pause) {
    const what = queue.pause.reason === 'cap' ? 'потолок за окно' : 'лимит исчерпан';
    const when = queue.pause.resetAt ? `сбросится в ${formatTime(queue.pause.resetAt)}` : 'время сброса неизвестно';
    return (
      <span className="status warn">
        ожидают анализа: {waiting} · {what}, {when}
      </span>
    );
  }
  if (queue.waitingForCheck) return <span className="status warn">лимит сброшен · ожидают анализа: {waiting} · нажмите «Проверить»</span>;
  if (waiting === 0) return <span className="status">анализ: очередь пуста</span>;
  return <span className="status busy">анализирую… ожидают: {waiting}</span>;
}

interface ListProps {
  list: 'inbox' | 'rejected';
  version: string;
  selectedId: number | null;
  narrow: boolean;
  onOpen: (id: number) => void;
  /** Порядок на экране — для навигации в карточке. */
  onRows: (rows: VacancyRow[]) => void;
  /** Включённые источники: фильтр по источнику — при двух группах и больше (08 UX-22). */
  sources: string[];
  onToast: (toast: ToastData) => void;
  onChanged: () => void;
  /** «Не согласен» в строке «Отсеянных» (08 BR-06). */
  onDisagree?: (row: VacancyRow) => void;
}


/** Сортируемые колонки «Входящих» (08 UX-20). */
const INBOX_SORT = {
  published: { value: (r) => r.publishedAt, first: 'desc' },
  verdict: { value: (r) => (r.verdict ? VERDICTS.indexOf(r.verdict) : null), first: 'asc' },
} satisfies Record<string, SortColumn<VacancyRow>>;
type InboxSort = keyof typeof INBOX_SORT;

function VacancyList({ list, version, sources, selectedId, narrow, onOpen, onRows, onToast, onChanged, onDisagree }: ListProps) {
  const loaded = useList(() => api.vacancies(list), `${list}-${version}`);
  const [sort, toggleSort] = useSort<InboxSort>(`jf-sort-${list}`, INBOX_SORT);
  const [source, setSource] = useState('all');
  const groups = useMemo(() => [...new Set(sources.map(sourceGroup))], [sources]);
  const showFilter = groups.length >= 2;
  const filtered = useMemo(
    () => (loaded && showFilter && source !== 'all' ? loaded.filter((r) => sourceGroup(r.sourceId) === source) : loaded),
    [loaded, showFilter, source],
  );
  const rows = useMemo(() => (filtered && list === 'inbox' ? sortRows(filtered, sort, INBOX_SORT) : filtered), [filtered, sort, list]);
  // «Отсеянные»: навигация — по всем в порядке групп.
  const ordered = useMemo(() => (rows && list === 'rejected' ? rejectedGroups(rows).flatMap(([, g]) => g) : rows), [rows, list]);
  useEffect(() => {
    if (ordered) onRows(ordered);
  }, [ordered]);
  if (!rows || !loaded) return null;

  // 08 BR-06: «✓» в строке и «Отметить все просмотренными» в группе «по условию» — с «Отменить».
  const markSeen = async (ids: number[], text: string) => {
    await api.rejectedSeen(ids);
    onChanged();
    onToast({
      text,
      undo: async () => {
        await api.rejectedSeen(ids, false);
        onChanged();
      },
    });
  };

  // 08 UX-22: «Все · hirify N · LinkedIn N» — когда включено две группы источников и больше.
  const chips: [string, string][] = [
    ['all', `Все ${loaded.length}`],
    ...groups.map((g): [string, string] => [g, `${g} ${loaded.filter((r) => sourceGroup(r.sourceId) === g).length}`]),
  ];
  const filter = showFilter && (
    <div className="source-filter">
      {chips.map(([id, label]) => (
        <button key={id} className={source === id ? 'chip on' : 'chip'} onClick={() => setSource(id)}>
          {label}
        </button>
      ))}
    </div>
  );
  if (rows.length === 0) {
    return (
      <>
        {filter}
        <p className="empty">{list === 'inbox' ? 'Входящие разобраны.' : 'Отсеянных нет.'}</p>
      </>
    );
  }
  if (list === 'rejected') {
    return (
      <>
        {filter}
        {rejectedGroups(rows).map(([title, group]) => {
          const unseen = group.filter(isUnseen);
          return (
            <VacancyTable
              key={title}
              title={title}
              action={
                title === BY_CONDITION && unseen.length > 0 ? (
                  <button className="link group-action" onClick={() => markSeen(unseen.map((r) => r.id), `Отмечено просмотренными: ${unseen.length}`)}>
                    Отметить все просмотренными ({unseen.length})
                  </button>
                ) : null
              }
              rows={group}
              reasonColumn
              selectedId={selectedId}
              narrow={narrow}
              onOpen={onOpen}
              onSeen={(row) => markSeen([row.id], `Просмотрено: ${row.title}`)}
              onDisagree={onDisagree}
            />
          );
        })}
      </>
    );
  }
  return (
    <>
      {filter}
      <VacancyTable rows={rows} sort={sort} onSort={toggleSort} selectedId={selectedId} narrow={narrow} onOpen={onOpen} />
    </>
  );
}

/**
 * 08 UX-25, 06 TR-09: карточки, отсеянные по названию до чтения текста, — свёрнутый список под группами «Отсеянных».
 * Это не вакансии: текста и вердикта у них нет; список — контроль отбора, в непросмотренные он не входит.
 */
function TitleDropped({ version, onToast, onAgent }: { version: string; onToast: (toast: ToastData) => void; onAgent: (text: string) => void }) {
  const [rows, setRows] = useState<TitleDroppedRow[] | null>(null);
  const [suggest, setSuggest] = useState<TitleDroppedRow | null>(null);
  const load = useCallback(() => api.titleDropped().then(setRows, () => setRows([])), []);
  useEffect(() => {
    void load();
  }, [version, load]);
  if (!rows || (rows.length === 0 && !suggest)) return null;
  const restore = async (row: TitleDroppedRow) => {
    await api.restoreTitleDropped(row.sourceId, row.externalId);
    await load();
    onToast({ text: `Будет прочитана при следующей проверке: ${row.title}` });
    // Отсеяна как чужая профессия, а соискатель её вернул — возможно, это ещё одно название его роли (06 RL-02).
    setSuggest(row.decision === 'drop_role' ? row : null);
  };
  return (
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
                  <button type="button" onClick={() => void restore(row)}>
                    Всё-таки проверить
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}

const BY_CONDITION = 'По условию';

/**
 * 08 BR-06: группы — по виду причины отказа, а не по вердикту: «по условию» (страна, язык, грейд, особое правило),
 * «по опыту» (далеко от опыта, другая профессия), «отсеяно вами» (несогласие). Отказы обоих видов — «по условию».
 */
function rejectedGroups(rows: VacancyRow[]): [string, VacancyRow[]][] {
  const byUser = rows.filter((r) => r.statusOwner === 'user');
  const bySystem = rows.filter((r) => r.statusOwner !== 'user');
  const byCondition = (r: VacancyRow) => r.reasons.some((reason) => refusalKind(reason) === 'condition');
  return [
    [BY_CONDITION, bySystem.filter(byCondition)],
    ['По опыту', bySystem.filter((r) => !byCondition(r))],
    ['Отсеяно вами', byUser],
  ];
}

function VacancyTable(props: {
  title?: string;
  /** Кнопка у заголовка группы — «Отметить все просмотренными» (08 BR-06). */
  action?: ReactNode;
  /** «✓» в строке непросмотренной отсеянной — без открытия (08 BR-06). */
  onSeen?: (row: VacancyRow) => void;
  /** «Не согласен» в строке — карточка и чат агента (08 BR-06, BR-09). */
  onDisagree?: (row: VacancyRow) => void;
  rows: VacancyRow[];
  reasonColumn?: boolean;
  /** Сортировка — только во «Входящих» (08 UX-20). */
  sort?: SortState<InboxSort> | null;
  onSort?: (key: InboxSort, first: SortDir) => void;
  selectedId: number | null;
  narrow: boolean;
  onOpen: (id: number) => void;
}) {
  const { title, rows, reasonColumn, narrow, sort = null, onSort } = props;
  const hasActions = !!(props.onSeen || props.onDisagree);
  if (rows.length === 0) return null;
  return (
    <section>
      {title && (
        <h2>
          {title}
          {props.action}
        </h2>
      )}
      <table className={narrow ? 'narrow' : ''}>
        <thead>
          <tr>
            <th>Вакансия</th>
            {!narrow && (
              <>
                {onSort ? (
                  <SortHeader id="verdict" first={INBOX_SORT.verdict.first} sort={sort} onSort={onSort}>
                    Вердикт
                  </SortHeader>
                ) : (
                  <th>Вердикт</th>
                )}
                <th>{reasonColumn ? 'Причина' : 'Внимание'}</th>
                {onSort ? (
                  <SortHeader id="published" first={INBOX_SORT.published.first} sort={sort} onSort={onSort}>
                    Опубликована
                  </SortHeader>
                ) : (
                  <th>Опубликована</th>
                )}
                {hasActions && <th />}
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.id}
              className={['row', row.id === props.selectedId ? 'selected' : '', isUnseen(row) ? 'unseen' : '']
                .filter(Boolean)
                .join(' ')}
              onClick={() => props.onOpen(row.id)}
            >
              <td {...rowStripe(row)}>
                <div className="row-title">
                  <span>{row.title}</span>
                </div>
                <div className="muted small row-sub">
                  {row.company ?? 'Неизвестно'} · {sourceLabel(row.sourceId)}
                  {narrow && (
                    <>
                      {' · '}
                      <VerdictBadge verdict={row.userVerdict ?? row.verdict} error={row.analysisError} />
                    </>
                  )}
                </div>
                <RowTask row={row} />
              </td>
              {!narrow && (
                <>
                  <td>
                    {/* «Отсеяно вами» (08 BR-06): бейдж — ваш вердикт, вердикт системы — подписью. */}
                    <VerdictBadge verdict={row.userVerdict ?? row.verdict} error={row.analysisError} />
                    {row.userVerdict && row.verdict && (
                      <div className="muted small">система считала: {VERDICT_LABEL[row.verdict]}</div>
                    )}
                  </td>
                  <td className="muted">{reasonColumn ? (row.summary ?? mainReason(row)) : notes(row)}</td>
                  <td className="muted">{daysAgo(row.publishedAt)}</td>
                  {hasActions && (
                    <td className="row-actions">
                      {/* 08 BR-06: кнопки справа в строке; «Открыть» нет — строка открывается щелчком. */}
                      {props.onSeen && isUnseen(row) && (
                        <button
                          title="Просмотрено — согласен с отсевом"
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onSeen!(row);
                          }}
                        >
                          ✓
                        </button>
                      )}
                      {props.onDisagree && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onDisagree!(row);
                          }}
                        >
                          Не согласен
                        </button>
                      )}
                    </td>
                  )}
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Duplicates({ version }: { version: string }) {
  const rows = useList<DuplicateRow>(api.duplicates, version);
  if (!rows) return null;
  if (rows.length === 0) return <p className="empty">Дублей нет.</p>;
  return (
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
  );
}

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

/** Расход Claude (П-5): на что ушёл лимит — за окно подписки, сутки, неделю. */
function UsageView() {
  const [data, setData] = useState<UsageSummary[] | null>(null);
  useEffect(() => {
    api.usage().then(setData, () => setData(null));
  }, []);
  if (!data) return null;
  const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)} тыс.` : String(n));
  return (
    <div className="settings">
      <h2>Расход Claude</h2>
      <p className="wide muted small">
        Стоимость — расчётная по ценам API: по подписке деньги не списываются, но она показывает, сколько лимита съел вызов.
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

/** Профиль соискателя: карта близости (06 MR-09, ADR 0008) — мастер в базе, правится в разговоре с агентом (ADR 0012). */
/** «Настройки → Профиль» (08 UI-04): сводка карты и историй, одна кнопка агента, просмотр карты с поиском и списка историй. */
function ProfileSettings({ settings, onChanged, ask }: { settings: Settings; onChanged: () => void; ask: ChatPrefill | null }) {
  const [entries, setEntries] = useState<ProximityEntry[] | null>(null);
  const [stories, setStories] = useState<StoriesView | null>(null);
  const [view, setView] = useState<'map' | 'stories' | 'conditions' | 'role' | 'rules' | 'messages' | 'style' | null>(null);
  const [chat, setChat] = useState<ChatPrefill | null>(null);
  const load = useCallback(async () => {
    const [map, list] = await Promise.all([api.proximityMap(), api.stories()]);
    setEntries(map);
    setStories(list);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  // Разговор открыли из другого раздела настроек («Источники» — фильтры через агента).
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ask) return;
    setChat(ask);
    top.current?.scrollIntoView({ block: 'start' });
  }, [ask]);

  // Общий разговор при закрытии не удаляется (ADR 0012, дополнение 2026-11-18).
  const closeChat = () => setChat(null);
  const toggle = (next: 'map' | 'stories' | 'conditions' | 'role' | 'rules' | 'messages' | 'style') => setView(view === next ? null : next);

  const count = (level: string) => entries?.filter((e) => e.level === level).length ?? 0;
  const storyCount = stories?.places.reduce((n, p) => n + p.stories.length, 0) ?? 0;
  return (
    <div className="settings" ref={top}>
      <h2>Профиль</h2>
      <div className="wide profile-tiles">
        <div className="profile-tile">
          <strong>Карта близости</strong>
          {entries && entries.length > 0 ? (
            <span className="muted">
              {entries.length} {plural(entries.length, 'запись', 'записи', 'записей')} · есть {count('have')} · близко {count('near')} · далеко {count('far')}
            </span>
          ) : (
            <span className="warn-text">Карта пуста — анализ через Claude не запустится</span>
          )}
        </div>
        <div className="profile-tile">
          <strong>Список историй</strong>
          {storyCount > 0 ? (
            <span className="muted">
              {storyCount} {plural(storyCount, 'история', 'истории', 'историй')} · {stories!.places.length}{' '}
              {plural(stories!.places.length, 'место', 'места', 'мест')} работы
            </span>
          ) : (
            <span className="warn-text">Историй нет — сообщениям для отклика не из чего писать</span>
          )}
        </div>
        <div className="profile-tile">
          <strong>Мои условия</strong>
          <span className="muted">
            языки: {conditionValue(settings.conditions, 'languages')} · стран: в любом формате — {settings.conditions.anyFormat.length}, только удалённо — {settings.conditions.remoteOnly.length}
          </span>
        </div>
        <div className="profile-tile">
          <strong>Роль</strong>
          {settings.role.roles.length ? (
            <span className="muted">
              {settings.role.name || 'без названия'} · ролей в таблице: {settings.role.roles.length} · чужих профессий: {settings.role.foreignProfessions.length}
            </span>
          ) : (
            <span className="warn-text">Таблица ролей и грейдов пустая — роль и грейд вакансий не оцениваются</span>
          )}
        </div>
        <div className="profile-tile">
          <strong>Правила резюме</strong>
          <span className="muted">
            {settings.resumeRules.length
              ? `${settings.resumeRules.length} ${plural(settings.resumeRules.length, 'правило', 'правила', 'правил')}`
              : 'нет — по правилам по умолчанию (19)'}{' '}
            · сводка до {settings.resumeSummaryMaxChars} символов
          </span>
        </div>
        <div className="profile-tile">
          <strong>Оформление резюме</strong>
          <span className="muted">
            {styleName(settings.resumeStyle)}
          </span>
        </div>
        <div className="profile-tile">
          <strong>Правила сообщений</strong>
          <span className="muted">
            {settings.messageRules.length
              ? `${settings.messageRules.length} ${plural(settings.messageRules.length, 'правило', 'правила', 'правил')}`
              : 'нет — вступление и подпись без ваших формулировок'}
          </span>
        </div>
      </div>
      <div className="actions">
        {!chat && (
          <button className="primary" type="button" onClick={() => setChat({ text: '', nonce: Date.now() })}>
            Поговорить с агентом
          </button>
        )}
        <button type="button" className={view === 'map' ? 'active' : undefined} onClick={() => toggle('map')}>
          {view === 'map' ? 'Скрыть карту' : 'Показать карту'}
        </button>
        <button type="button" className={view === 'stories' ? 'active' : undefined} onClick={() => toggle('stories')}>
          {view === 'stories' ? 'Скрыть истории' : 'Показать истории'}
        </button>
        <button type="button" className={view === 'conditions' ? 'active' : undefined} onClick={() => toggle('conditions')}>
          {view === 'conditions' ? 'Скрыть условия' : 'Показать условия'}
        </button>
        <button type="button" className={view === 'role' ? 'active' : undefined} onClick={() => toggle('role')}>
          {view === 'role' ? 'Скрыть роль' : 'Показать роль'}
        </button>
        <button type="button" className={view === 'rules' ? 'active' : undefined} onClick={() => toggle('rules')}>
          {view === 'rules' ? 'Скрыть правила резюме' : 'Показать правила резюме'}
        </button>
        <button type="button" className={view === 'style' ? 'active' : undefined} onClick={() => toggle('style')}>
          {view === 'style' ? 'Скрыть оформление' : 'Показать оформление'}
        </button>
        <button type="button" className={view === 'messages' ? 'active' : undefined} onClick={() => toggle('messages')}>
          {view === 'messages' ? 'Скрыть правила сообщений' : 'Показать правила сообщений'}
        </button>
      </div>
      <p className="wide muted small">
        Правки — только через агента: карта, истории, мои условия, роль, правила резюме и сообщений, общее. Хранятся в приложении; после каждой правки выгружаются в папку данных приложения (profile).
      </p>
      {chat && (
        <div className="wide settings-chat">
          <AgentChat
            vacancyId={null}
            prefill={chat}
            onClose={closeChat}
            onChanged={() => {
              load();
              onChanged();
            }}
          />
        </div>
      )}
      {view === 'map' && entries && <MapView entries={entries} />}
      {view === 'stories' && stories && <StoriesList stories={stories} />}
      {view === 'conditions' && (
        <ConditionsView conditions={settings.conditions} onEdit={() => setChat({ text: 'Хочу поправить мои условия: ', nonce: Date.now() })} />
      )}
      {view === 'style' && <StyleView stored={settings.resumeStyle} onEdit={() => setChat({ text: 'Оформление резюме: ', nonce: Date.now() })} />}
      {view === 'messages' && <MessageRulesView rules={settings.messageRules} onEdit={() => setChat({ text: 'Правила сообщений: ', nonce: Date.now() })} />}
      {view === 'role' && <RoleView role={settings.role} onEdit={() => setChat({ text: 'Хочу поправить роль: ', nonce: Date.now() })} />}
      {view === 'rules' && (
        <ResumeRulesView rules={settings.resumeRules} summaryMax={settings.resumeSummaryMaxChars} onEdit={() => setChat({ text: 'Правила резюме: ', nonce: Date.now() })} />
      )}
    </div>
  );
}

/** «Оформление резюме» (19 RS-19, 08 ON-08): параметры и образец — вымышленный соискатель или своё резюме по банку пунктов. */
function StyleView({ stored, onEdit }: { stored: ResumeStyle | null; onEdit: () => void }) {
  const style = styleOf(stored);
  const [sample, setSample] = useState<'demo' | 'own'>('demo');
  const [own, setOwn] = useState<Awaited<ReturnType<typeof api.resumePreview>> | null>(null);
  useEffect(() => {
    if (sample === 'own') api.resumePreview().then(setOwn, () => setOwn(null));
  }, [sample, stored]);
  const preview = sample === 'demo' ? { doc: SAMPLE_DOC, header: SAMPLE_HEADER, lang: 'en' as const } : own;
  return (
    <div className="wide style-view">
      <table className="requirements">
        <tbody>
          {(Object.keys(STYLE_LABEL) as (keyof ResumeStyle)[]).map((k) => (
            <tr key={k}>
              <td className="muted">{STYLE_LABEL[k]}</td>
              <td>{styleValue(style, k)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row-gap">
        <div className="segmented">
          <button type="button" className={sample === 'demo' ? 'active' : undefined} onClick={() => setSample('demo')}>
            Образец
          </button>
          <button type="button" className={sample === 'own' ? 'active' : undefined} onClick={() => setSample('own')}>
            Моё резюме
          </button>
        </div>
        <button type="button" onClick={onEdit}>
          Изменить через агента
        </button>
      </div>
      <p className="muted small">
        {sample === 'demo' ? 'Вымышленный соискатель в текущем оформлении.' : 'Ваши места работы и первые пункты из банка; под вакансию резюме собирается из самых подходящих пунктов.'} Меняется разговором с агентом: «шрифт крупнее», «заголовки синим», «как в моём резюме».
      </p>
      {sample === 'own' && own && own.doc.places.length === 0 && <p className="muted">Историй с пунктами резюме пока нет — показывать нечего.</p>}
      {preview && preview.doc.places.length > 0 && (
        <div className="resume-preview">
          <ResumeDocument doc={preview.doc} header={preview.header} lang={preview.lang} style={style} />
        </div>
      )}
    </div>
  );
}

/** «Правила сообщений» (16 MS-04): только просмотр; правка — через агента после «Да». */
function MessageRulesView({ rules, onEdit }: { rules: string[]; onEdit: () => void }) {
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
function ResumeRulesView({ rules, summaryMax, onEdit }: { rules: string[]; summaryMax: number; onEdit: () => void }) {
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

/** «Роль» (06 RL-06): только просмотр; правка — через агента после «Да». */
function RoleView({ role, onEdit }: { role: Role; onEdit: () => void }) {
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

/** «Мои условия» (06 CN-06): только просмотр; правка — через агента после «Да». */
function ConditionsView({ conditions, onEdit }: { conditions: Conditions; onEdit: () => void }) {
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


const LEVEL_LABEL: Record<string, string> = { have: 'есть', near: 'близко', far: 'далеко' };
const LEVEL_BADGE: Record<string, string> = { have: 'covered', near: 'near', far: 'far' };

/** Карта близости с поиском по строке: название, раздел, обоснование (08 UI-04). */
function MapView({ entries }: { entries: ProximityEntry[] }) {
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

/** Истории по местам работы; по щелчку — все поля; в конце — «Общее и открытые вопросы» (08 UI-04). */
function StoriesList({ stories }: { stories: StoriesView }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const flip = (key: string) =>
    setOpen((was) => {
      const next = new Set(was);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <div className="wide stories">
      {stories.places.map((place) => (
        <section key={place.heading}>
          <h3 className="place">{place.heading}</h3>
          {place.intro.map((line, i) => (
            <p key={i} className="muted small place-intro">
              {line}
            </p>
          ))}
          {place.stories.map((story) => {
            const expanded = open.has(story.code);
            return (
              <div key={story.code} className={expanded ? 'story open' : 'story'}>
                <button type="button" className="story-head" aria-expanded={expanded} onClick={() => flip(story.code)}>
                  <span className="story-code">{story.code}</span>
                  <span className="story-title">{story.title}</span>
                  <span className="story-chevron">{expanded ? '▴' : '▾'}</span>
                </button>
                {story.short && <p className="muted story-short">{story.short}</p>}
                {expanded && (
                  <dl className="story-fields">
                    {story.fields.map((f, i) => (
                      <Fragment key={i}>
                        <dt>{f.label}</dt>
                        <dd>{f.value}</dd>
                      </Fragment>
                    ))}
                    {story.bullets.length > 0 && (
                      <>
                        <dt>Пункты резюме</dt>
                        <dd>
                          <ol className="story-bullets">
                            {story.bullets.map((b, i) => (
                              <li key={i}>
                                <div>{b.en}</div>
                                <div className="muted">{b.ru}</div>
                                {b.only && <div className="muted small">Только с пунктом {b.only}</div>}
                              </li>
                            ))}
                          </ol>
                        </dd>
                      </>
                    )}
                  </dl>
                )}
              </div>
            );
          })}
        </section>
      ))}
      {stories.general.length > 0 && (
        <div className={open.has('general') ? 'story general open' : 'story general'}>
          <button type="button" className="story-head" aria-expanded={open.has('general')} onClick={() => flip('general')}>
            <span className="story-title">{stories.general.map((g, i) => (i ? g.heading.toLowerCase() : g.heading)).join(' и ')}</span>
            <span className="story-chevron">{open.has('general') ? '▴' : '▾'}</span>
          </button>
          {open.has('general') &&
            stories.general.map((g) => (
              <div key={g.heading} className="general-block">
                <div className="muted small">{g.heading}</div>
                <ul>
                  {g.items.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

/** Верхняя строка, LinkedIn не готов к сбору (08 UX-23). */
/**
 * Источник в верхней строке (05 DS-05): «+N» за последнюю проверку; жёлтый — ошибка проверки или нет доступа.
 * Проверка доступа (при старте и по щелчку на жёлтом) берёт одну вакансию; что новее — проверка или сбор, то и показано.
 */
function SourceChip({ result, probe, run }: { result: SourceResult; probe?: SourceProbe; run: (action: () => Promise<unknown>) => unknown }) {
  const probeNewer = !!probe && (!result.checkedAt || probe.at > result.checkedAt);
  const probing = probeNewer && probe!.ok === null;
  const failed = probeNewer ? probe!.ok === false : !!result.error;
  const reason = probeNewer ? probe!.detail : result.error;
  const text = probing ? 'проверяю…' : failed ? (probeNewer ? 'нет доступа' : 'ошибка') : `+${result.newCount}${result.copies > 0 ? ` (копий ${result.copies})` : ''}`;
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
    <span className={failed ? 'source problem' : 'source'} title={failed ? (reason ?? undefined) : hint || undefined}>
      {result.name}: {text}
    </span>
  );
}

function LinkedinChip({ state, run }: { state: LinkedinState; run: (action: () => Promise<unknown>) => unknown }) {
  if (state === 'collecting') return <span className="source">LinkedIn: собираю…</span>;
  if (state === 'login_window') return <span className="source problem">LinkedIn: войдите в открытом окне</span>;
  return (
    <span className="source problem">
      LinkedIn: нужен вход{' '}
      <button className="quiet" onClick={() => run(api.linkedinLogin)}>
        Открыть окно LinkedIn
      </button>
    </span>
  );
}

/**
 * Фильтры источника в «Настройках» (05 DS-09): включить, выключить, убрать. Добавляет и меняет фильтры агент — по ролям,
 * грейдам и странам; на сайте источника ничего настраивать не нужно.
 */
function FilterList({ settings, source, connected, busy, act, onAgent }: { settings: Settings; source: FilterSource; connected: boolean; busy: boolean; act: (action: () => Promise<unknown>, done?: string) => void; onAgent: () => void }) {
  const list = settings.filters.filter((f) => f.source === source);
  const sources = { linkedin: source === 'linkedin' ? connected : true, hirify: source === 'hirify' ? connected : true };
  // 08 ON-09: выключенные поиски не по ролям свёрнуты в одну строку; включённые остаются на виду.
  const folded = (f: Filter) => noRoleNote(f) !== null && !f.enabled;
  const line = (f: Filter) => {
        const title = filterTitle(settings.role, f);
        const notes = [f.reset?.note, countryMismatch(f, settings.conditions), noRoleNote(f), filterBlocked(f, sources)].filter(Boolean);
        return (
          <div key={f.id} className="row-gap">
            <label className="check">
              <input type="checkbox" checked={f.enabled} disabled={busy} onChange={(e) => act(() => api.toggleFilter(f.id, e.target.checked))} />
              {title}
              {notes.length > 0 && <span className="warn-text small"> · {notes.join(' · ')}</span>}
            </label>
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => window.confirm(`Убрать фильтр «${title}»?${source === 'hirify' ? ' Сохранённый поиск в hirify тоже удалится.' : ''}`) && act(() => api.deleteFilter(f.id))}
            >
              убрать
            </button>
          </div>
        );
  };
  const old = list.filter(folded);
  return (
    <>
      {list.length === 0 && <p className="muted">Фильтров нет — попросите агента: он предложит их по вашим ролям, грейдам и странам.</p>}
      {list.filter((f) => !folded(f)).map(line)}
      {old.length > 0 && (
        <details className="filters-old">
          <summary className="muted">
            {source === 'hirify' ? 'Уже были в вашем hirify' : 'Из прежних настроек'} · не по вашим ролям ({old.length})
          </summary>
          {old.map(line)}
          <p className="muted small">Чтобы поиск заработал, скажите агенту, к какой роли он относится. Ненужный — уберите.</p>
        </details>
      )}
      <button type="button" className="quiet" disabled={busy} onClick={onAgent}>
        Добавить или изменить фильтр — через агента
      </button>
    </>
  );
}

function LinkedinSettings({ settings, linkedin, busy, act, onAgent }: { settings: Settings; linkedin: LinkedinState; busy: boolean; act: (action: () => Promise<unknown>, done?: string) => void; onAgent: () => void }) {
  return (
    <>
      <h2>LinkedIn</h2>
      <div className="wide">
        <p className="muted">
          Правила LinkedIn запрещают автоматический сбор: аккаунт могут ограничить — надёжнее отдельный, не основной. Сбор — без окна, в профиле браузера приложения; вход и проверки LinkedIn — только вами, в окне.{' '}
          {linkedin === 'needs_login' && <strong>Нужен вход. </strong>}
          {linkedin === 'login_window' && <strong>Окно входа открыто — войдите, оно закроется само. </strong>}
          {linkedin === 'collecting' && <strong>Идёт сбор. </strong>}
        </p>
        <button type="button" disabled={busy || linkedin === 'collecting' || linkedin === 'login_window'} onClick={() => act(api.linkedinLogin)}>
          Открыть окно LinkedIn
        </button>
        <p className="muted">Фильтры — за сутки (за неделю, если прошлый сбор был давно):</p>
        <FilterList settings={settings} source="linkedin" connected={settings.linkedinLoggedIn && linkedin !== 'needs_login'} busy={busy} act={act} onAgent={onAgent} />
        <label className="inline-number">
          Не больше новых вакансий за проверку
          <input
            type="number"
            min={1}
            max={200}
            defaultValue={settings.linkedinMaxReads}
            onBlur={(e) => act(() => api.settings({ linkedinMaxReads: Number(e.target.value) || 50 }))}
          />
        </label>
      </div>
    </>
  );
}

function SourcesSettings({ settings, linkedinState, onSaved, onAgent }: { settings: Settings; linkedinState: LinkedinState; onSaved: () => void; onAgent: () => void }) {
  const [sources, setSources] = useState<SourceInfo[] | null>(null);
  const [hirify, setHirify] = useState<HirifyStatus | null>(null);
  const [key, setKey] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setSources(await api.sources());
    setHirify(await api.hirify());
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      if (done) setMessage(done);
      await load();
      onSaved();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const toggleSource = (id: string, on: boolean) => {
    const next = on ? [...settings.enabledSources, id] : settings.enabledSources.filter((s) => s !== id);
    act(() => api.settings({ enabledSources: next }));
  };

  return (
    <div className="settings">
      <h2>Источники</h2>
      <div className="wide sources-list">
        {sources?.map((s) => (
          <label key={s.id} className="check">
            <input type="checkbox" checked={s.enabled} disabled={busy} onChange={(e) => toggleSource(s.id, e.target.checked)} />
            {s.name}
          </label>
        ))}
      </div>

      <label className="wide inline-number">
        Не старше, дней — более старые публикации в анализ не идут
        <input
          type="number"
          min={1}
          max={365}
          defaultValue={settings.maxAgeDays}
          onBlur={(e) => act(() => api.settings({ maxAgeDays: Number(e.target.value) || 14 }))}
        />
      </label>

      <LinkedinSettings settings={settings} linkedin={linkedinState} busy={busy} act={act} onAgent={onAgent} />

      <h2>hirify</h2>
      <p className="wide muted">Необязательно: платный сервис вакансий hirify.me, нужен план с доступом к API. Без ключа приложение собирает только LinkedIn.</p>
      {hirify && !hirify.hasKey && (
        <form
          className="wide inline"
          onSubmit={(e) => {
            e.preventDefault();
            act(async () => {
              await api.saveHirifyKey(key);
              setKey('');
            }, 'Ключ проверен и сохранён зашифрованным.');
          }}
        >
          <label>
            Личный ключ API — hirify.me → MCP/API → API
            <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
          </label>
          <button className="primary" type="submit" disabled={busy || !key.trim()}>
            Проверить и сохранить
          </button>
        </form>
      )}
      {hirify?.hasKey && (
        <div className="wide">
          {hirify.account && (
            <p className="muted">
              Ключ сохранён · план {hirify.account.plan}
              {hirify.account.planExpiresAt && ` до ${new Date(hirify.account.planExpiresAt).toLocaleDateString('ru-RU')}`} ·
              осталось на сегодня: открытий {hirify.account.readsRemaining ?? '—'}, запросов {hirify.account.requestsRemaining ?? '—'}
            </p>
          )}
          {hirify.error && <p className="warn-text">Ошибка hirify: {hirify.error}</p>}
          <p className="muted">Фильтры — сохранённые поиски вашего аккаунта hirify:</p>
          <FilterList settings={settings} source="hirify" connected={!hirify.error} busy={busy} act={act} onAgent={onAgent} />
          <label className="inline-number">
            Не больше новых вакансий за проверку
            <input
              type="number"
              min={1}
              max={1000}
              defaultValue={settings.hirifyMaxReads}
              onBlur={(e) => act(() => api.settings({ hirifyMaxReads: Number(e.target.value) || 50 }))}
            />
          </label>
          <button type="button" className="quiet" disabled={busy} onClick={() => act(api.deleteHirifyKey, 'Ключ удалён.')}>
            Удалить ключ
          </button>
        </div>
      )}
      {message && <p className="wide muted">{message}</p>}
    </div>
  );
}

function SettingsForm({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const [draft, setDraft] = useState(settings);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  // Настройки мог поменять агент (ADR 0012): пока форму не правят, она показывает текущие значения.
  const current = JSON.stringify(settings);
  useEffect(() => {
    if (!dirty) setDraft(settings);
  }, [current]);
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setDraft({ ...draft, [key]: value });
    setSaved(false);
    setDirty(true);
  };
  const save = async () => {
    // Только поля этой формы: источники меняются своими переключателями и не должны затираться черновиком.
    const { enabledSources: _sources, filters: _filters, hirifyMaxReads: _reads, maxAgeDays: _age, linkedinMaxReads: _liReads, ...own } = draft;
    await api.settings(own);
    setSaved(true);
    setDirty(false);
    onSaved();
  };

  return (
    <form
      className="settings"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <h2>Анализ</h2>
      <label>
        Модель Claude
        <input value={draft.claudeModel} onChange={(e) => set('claudeModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.claudeEffort} onChange={(e) => set('claudeEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
      <label>
        Одновременно вакансий
        <input
          type="number"
          min={1}
          max={5}
          value={draft.concurrency}
          onChange={(e) => set('concurrency', Number(e.target.value) || 1)}
        />
      </label>
      <label className="wide">
        Резюме — необязательно: опыт целиком в карте близости; если вставить, уйдёт агенту дополнением
        <textarea rows={6} value={draft.profileText} onChange={(e) => set('profileText', e.target.value)} />
      </label>

      <h2>Поиск контактов</h2>
      <label>
        Модель
        <input value={draft.contactSearchModel} onChange={(e) => set('contactSearchModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.contactSearchEffort} onChange={(e) => set('contactSearchEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>

      <h2>Сообщения для отклика</h2>
      <label>
        Модель
        <input value={draft.messageModel} onChange={(e) => set('messageModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.messageEffort} onChange={(e) => set('messageEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
      <label>
        Письмо — не больше символов
        <input
          type="number"
          min={300}
          value={draft.emailMaxChars}
          onChange={(e) => set('emailMaxChars', Number(e.target.value) || 1500)}
        />
      </label>
      <label>
        Telegram — не больше символов
        <input
          type="number"
          min={100}
          value={draft.telegramMaxChars}
          onChange={(e) => set('telegramMaxChars', Number(e.target.value) || 1000)}
        />
      </label>
      <label>
        LinkedIn — не больше символов
        <input
          type="number"
          min={50}
          value={draft.linkedinMaxChars}
          onChange={(e) => set('linkedinMaxChars', Number(e.target.value) || 300)}
        />
      </label>

      <h2>Резюме под вакансию</h2>
      <label>
        Модель
        <input value={draft.resumeModel} onChange={(e) => set('resumeModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.resumeEffort} onChange={(e) => set('resumeEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>

      <h2>Агент</h2>
      <label>
        Модель
        <input value={draft.agentModel} onChange={(e) => set('agentModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.agentEffort} onChange={(e) => set('agentEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>

      <div className="actions">
        <button className="primary" type="submit">
          Сохранить
        </button>
        {saved && <span className="muted">Сохранено. Изменения действуют для новых вакансий.</span>}
      </div>
    </form>
  );
}

/** Оформление (08 UI-03): тёмная тема по умолчанию, светлая — по выбору. */
function Appearance() {
  const [theme, setTheme] = useState<Theme>(savedTheme());
  const pick = (next: Theme) => {
    applyTheme(next);
    setTheme(next);
  };
  return (
    <div className="settings">
      <h2>Оформление</h2>
      <div className="wide segmented theme-switch">
        <button type="button" className={theme === 'dark' ? 'active' : undefined} onClick={() => pick('dark')}>
          Тёмная
        </button>
        <button type="button" className={theme === 'light' ? 'active' : undefined} onClick={() => pick('light')}>
          Светлая
        </button>
      </div>
    </div>
  );
}

/** «Журнал правок» (ADR 0012): что изменил агент настройки, из какого разговора, с отменой. */
function EditsJournal({ version, onChanged }: { version: string; onChanged: () => void }) {
  const edits = useList<EditRow>(api.edits, version);
  const [error, setError] = useState<string | null>(null);
  if (!edits) return null;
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
                  <td>{e.summary}</td>
                  <td className="muted">{e.vacancyTitle ?? 'настройки'}</td>
                  <td>
                    {e.undoneAt ? (
                      <span className="muted small">отменено</span>
                    ) : (
                      <button className="link" onClick={() => undo(e.id)}>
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
