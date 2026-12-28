import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AppState, VacancyRow } from '../shared/types.ts';
import { linkedinNow } from '../shared/types.ts';
import { api } from './api.ts';
import { Applications } from './Applications.tsx';
import { CalendarView } from './Calendar.tsx';
import { Card } from './Card.tsx';
import { AgentChat } from './Chat.tsx';
import type { ChatPrefill } from './Chat.tsx';
import { TabGuard, Toast, disagreeText } from './common.tsx';
import type { ToastData } from './common.tsx';
import { Duplicates } from './Duplicates.tsx';
import { Onboarding } from './Onboarding.tsx';
import { ResumeHeaderForm } from './Resume.tsx';
import { Appearance } from './settings/Appearance.tsx';
import { EditsJournal } from './settings/EditsJournal.tsx';
import { ProfileSettings } from './settings/ProfileSettings.tsx';
import { SettingsForm } from './settings/SettingsForm.tsx';
import { SourcesSettings } from './settings/Sources.tsx';
import { UsageView } from './settings/UsageView.tsx';
import { TitleDropped } from './TitleDropped.tsx';
import { TopBar } from './TopBar.tsx';
import { VacancyList } from './VacancyList.tsx';

type Tab = 'inbox' | 'applications' | 'rejected' | 'calendar' | 'duplicates' | 'settings';

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [tab, setTab] = useState<Tab>('inbox');
  const [misses, setMisses] = useState(0);
  const [selected, setSelected] = useState<{ id: number } | null>(null);
  const [navRows, setNavRows] = useState<VacancyRow[]>([]);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [bump, setBump] = useState(0);
  const [chat, setChat] = useState<ChatPrefill | null>(null);
  const [globalChat, setGlobalChat] = useState<ChatPrefill | null>(null);
  const [settingsAsk, setSettingsAsk] = useState<ChatPrefill | null>(null);

  const missed = useRef(false);
  const refresh = useCallback(async () => {
    try {
      setState(await api.state());
      setMisses(0);
      if (missed.current) {
        missed.current = false;
        setBump((n) => n + 1);
        window.dispatchEvent(new Event('jf-back'));
      }
    } catch {
      setMisses((n) => n + 1);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 1500);
    return () => clearInterval(timer);
  }, [refresh]);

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
    void refresh();
  }, [refresh]);
  useEffect(() => {
    const onLost = () => void (missed.current = true);
    window.addEventListener('jf-lost', onLost);
    return () => window.removeEventListener('jf-lost', onLost);
  }, []);
  const closeToast = useCallback((closed: ToastData) => setToast((now) => (now === closed ? null : now)), []);
  const moves = useRef(0);
  const stay = () => {
    const at = moves.current;
    return () => moves.current === at;
  };

  useEffect(() => {
    const onFail = (e: PromiseRejectionEvent) => {
      e.preventDefault();
      setToast({ text: `Не получилось: ${e.reason instanceof Error ? e.reason.message : String(e.reason)}` });
    };
    window.addEventListener('unhandledrejection', onFail);
    return () => window.removeEventListener('unhandledrejection', onFail);
  }, []);

  if (!state && !misses) return <div className="offline">Загрузка…</div>;
  const offline = misses > (state ? 1 : 0) && (
    <div className="offline">
      Приложение не запущено — откройте ярлык Job Finder на рабочем столе.
      <div className="small">Страница подключится сама, набранное останется.</div>
    </div>
  );
  if (!state) return offline;

  const c = state.counts;
  const version = `${c.inbox}-${c.unseen}-${c.applications}-${c.rejected}-${c.rejectedUnseen}-${c.duplicates}-${c.interviews}-${c.interviewsPending}-${state.queue.pending}-${state.tasks.working}-${state.tasks.ready}-${bump}`;

  const selectTab = (next: Tab) => {
    moves.current++;
    setTab(next);
    setSelected(null);
    setChat(null);
    setGlobalChat(null);
  };
  const open = (id: number | null) => {
    moves.current++;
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
  const openApplication = (vacancyId: number) => {
    moves.current++;
    setTab('applications');
    setGlobalChat(null);
    setChat(null);
    setSelected({ id: vacancyId });
  };
  const reschedule = (vacancyId: number) => {
    openApplication(vacancyId);
    openChat('Перенести интервью на ');
  };
  const disagree = (row: VacancyRow) => {
    open(row.id);
    openChat(disagreeText(row.verdict));
  };

  if (!state.setupPassed) {
    return (
      <>
        <Onboarding onDone={refresh} />
        {offline}
        <Toast toast={toast} onClose={closeToast} />
      </>
    );
  }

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
            <AgentChat key={selected.id} vacancyId={selected.id} prefill={chat} onClose={() => setChat(null)} onChanged={changed} />
          )}
          {agentOpen && <AgentChat vacancyId={null} prefill={globalChat} onClose={() => setGlobalChat(null)} onChanged={changed} />}
          {/* Под чатом список скрыт, но живёт: задаёт порядок навигации в карточке. */}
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
                onToast={setToast}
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
              <SourcesSettings settings={state.settings} linkedinState={linkedinNow(state)} onSaved={refresh} onAgent={() => setSettingsAsk({ text: 'Фильтры источников: ', nonce: Date.now() })} />
              <SettingsForm settings={state.settings} onSaved={refresh} />
            </>
          )}
          </TabGuard>
        </div>
        {split && selected && (
          <Card
            key={selected.id}
            id={selected.id}
            rows={navRows}
            onOpen={open}
            onStay={stay}
            onChanged={changed}
            onToast={setToast}
            version={version}
            chatOpen={chatOpen}
            settings={state.settings}
            onChat={openChat}
          />
        )}
      </main>
      {offline}
      <Toast toast={toast} onClose={closeToast} />
    </div>
  );
}

function TabButton(props: { current: Tab; id: Tab; onSelect: (tab: Tab) => void; children: ReactNode }) {
  return (
    <button className={props.current === props.id ? 'tab active' : 'tab'} onClick={() => props.onSelect(props.id)}>
      {props.children}
    </button>
  );
}
