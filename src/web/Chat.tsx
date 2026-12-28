import { Fragment, useEffect, useRef, useState } from 'react';
import type { AgentProposal, ChatMessage, Conversation, VacancyStatus, Verdict } from '../shared/types.ts';
import { RESUME_SAID } from '../shared/setup.ts';
import type { ResumeContacts, ResumeUploadBrief } from '../shared/setup.ts';
import { oneOf } from '../shared/read.ts';
import { RESUME_LANGS } from '../shared/resume.ts';
import { FoundInFile, disagreeText, keysOf, useBack, useFailure, useOnce } from './common.tsx';
import { ACTIVE_STATUSES, isPositiveVerdict, standingVerdict } from '../shared/types.ts';
import { Applied, ProposalList, awaitingOf, lastShown } from './Proposals.tsx';
import { api } from './api.ts';
import { WAVE_BARS, clock, useDictation } from './dictation.ts';
import { addToDraft, readDraft, sendDraft, settleSent, useDraft, writeDraft } from './drafts.ts';

export interface ChatPrefill {
  text: string;
  nonce: number;
}

interface ChatProps {
  vacancyId: number | null;
  prefill: ChatPrefill | null;
  onClose: () => void;
  onChanged: () => void;
}

const answering = new Map<string, Promise<Conversation>>();

function awaited(vacancyId: number | null, coming: Promise<Conversation>): Promise<Conversation> {
  const draft = draftOf(vacancyId);
  const answer = coming.finally(() => answering.delete(draft));
  answering.set(draft, answer);
  return answer;
}

async function answered(vacancyId: number | null): Promise<Conversation> {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const next = await api.conversation(vacancyId).catch(() => null);
    if (next && !next.answering) return next;
  }
}

let usedHint = 0;
const onScreen = new Set<string>();

const draftOf = (vacancyId: number | null) => `chat.${vacancyId ?? 'settings'}`;

export function AgentChat({ vacancyId, prefill, onClose, onChanged }: ChatProps) {
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const draft = draftOf(vacancyId);
  const typed = useDraft(draft);
  const [suggested, setSuggested] = useState('');
  const hint = useRef('');
  hint.current = suggested;
  const input = typed.trim() ? typed : suggested || typed;
  const type = (value: string) => {
    setSuggested('');
    writeDraft(draft, value);
  };
  const suggest = (value: string) => {
    const now = readDraft(draft);
    if (!now.trim()) setSuggested(value);
    else if (value && !now.endsWith(value)) addToDraft(draft, value, '\n');
    field.current?.focus();
  };
  const [unloaded, setUnloaded] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [saving, setSaving] = useState(false);
  const title = useRef('Агент');
  const { error, setError, fail, alive } = useFailure(title.current);
  const mic = useDictation(draft, (said) => {
    if (!readDraft(draft).trim() && hint.current) writeDraft(draft, hint.current);
    setSuggested('');
    addToDraft(draft, said);
    field.current?.focus();
  }, setError);
  const bottom = useRef<HTMLDivElement | null>(null);
  const field = useRef<HTMLTextAreaElement | null>(null);

  const [upload, setUpload] = useState<ResumeUploadBrief | null>(null);
  const resumeAfter = useRef(Infinity);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const [context, setContext] = useState<HintContext | null>(null);

  useEffect(() => {
    const running = answering.get(draft);
    if (running) void follow(running);
    void load();
    onScreen.add(draft);
    return () => void onScreen.delete(draft);
  }, []);
  useBack(() => load());

  useEffect(() => {
    if (!prefill || prefill.nonce <= usedHint) return;
    usedHint = prefill.nonce;
    suggest(prefill.text);
  }, [prefill?.nonce]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [conversation?.messages.length, waiting]);

  const asked = useRef(0);
  const show = (next: Conversation) => {
    asked.current++;
    setConversation(next);
    settleSent(draft, next.messages);
    if (!next.messages.some((m) => m.id > resumeAfter.current && m.text.startsWith(RESUME_SAID))) return;
    resumeAfter.current = Infinity;
    setUpload(null);
    onChanged();
  };
  const load = async () => {
    const turn = asked.current;
    if (vacancyId !== null) {
      api.card(vacancyId).then(
        (card) => {
          title.current = `«${card.row.title}»`;
          setContext({ status: card.row.status, verdict: standingVerdict(card.row), interviews: card.interviews.filter((i) => i.outcome === null).length });
        },
        () => undefined,
      );
    }
    try {
      const next = await api.conversation(vacancyId);
      if (turn === asked.current) show(next);
      setUnloaded(null);
      if (next.answering && !answering.has(draft)) void follow(awaited(vacancyId, answered(vacancyId)));
    } catch (e) {
      setUnloaded(e instanceof Error ? e.message : String(e));
    }
  };

  const follow = async (answer: Promise<Conversation>): Promise<void> => {
    setWaiting(true);
    setError(null);
    try {
      const next = await answer;
      show(next);
      const last = next.messages[next.messages.length - 1];
      if (last?.applied.length) onChanged();
    } catch (e) {
      if (alive.current || !onScreen.has(draft)) fail(e);
      const now = await api.conversation(vacancyId).catch(() => null);
      if (now) show(now);
    } finally {
      setWaiting(false);
    }
  };

  const send = async () => {
    const said = input.trim();
    if (!said || waiting || saving) return;
    setConversation((c) => (c ? { ...c, messages: [...c.messages, localMessage(said)] } : c));
    setSuggested('');
    await follow(awaited(vacancyId, sendDraft(draft, said, () => api.say(vacancyId, said, lastShown(conversation)))));
  };

  const sayYes = async (agreed: AgentProposal[]) => {
    setSaving(true);
    await refresh(() => api.sayYes(vacancyId, agreed)).finally(() => setSaving(false));
  };

  const pickResume = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      setUpload(await api.uploadResume(file));
    } catch (e) {
      fail(e);
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const sendResume = async (contacts: ResumeContacts, lang: 'en' | 'ru') => {
    if (!upload || waiting) return;
    resumeAfter.current = lastShown(conversation);
    await follow(awaited(vacancyId, api.confirmResume(upload.id, contacts, lang)));
  };

  const clear = async () => {
    if (!window.confirm('Очистить разговор? Сообщения удалятся; правки останутся в «Журнале правок», отменить их можно там.')) return;
    setError(null);
    try {
      await api.clearChat(vacancyId);
      show(await api.conversation(vacancyId));
    } catch (e) {
      fail(e);
    }
  };

  const [, once] = useOnce();
  const refresh = (action: () => Promise<unknown>) =>
    once(async () => {
      setError(null);
      try {
        await action();
        show(await api.conversation(vacancyId));
        onChanged();
      } catch (e) {
        fail(e);
        api.conversation(vacancyId).then(show, () => undefined);
      }
    });

  const sees =
    vacancyId === null
      ? 'Видит: отклики и интервью, карту, истории и пункты резюме, места работы, мои условия, роль, правила и оформление резюме, правила сообщений, настройки, поиски hirify · Меняет: то же'
      : 'Видит: вакансию, разбор, резюме вакансии, отклики, карту, истории, мои условия, правила резюме, настройки, поиски hirify · Меняет: интервью, резюме, карту, истории, мои условия, правила резюме, несогласия, настройки, поиски hirify';

  const awaiting = awaitingOf(conversation);
  const hints = chatHints(vacancyId, context);
  return (
    <section className="chat">
      <header className="chat-head">
        <div className="row-gap">
          <b>Агент</b>
          <span className="spacer" />
          <button className="quiet" onClick={onClose} title={vacancyId === null ? 'Закрыть — разговор сохранится' : 'Вернуть список; разговор сохранится'}>
            ✕ {vacancyId === null ? 'закрыть' : 'к списку'}
          </button>
        </div>
        <div className="muted small">{sees}</div>
        {conversation && conversation.messages.length > 0 && <HistoryMeter conversation={conversation} onClear={clear} />}
      </header>

      <div className="chat-log">
        {!conversation && !(error ?? unloaded) && <p className="muted">Загрузка…</p>}
        {conversation && !conversation.messages.some((m) => m.role === 'user') && (
          <>
            <p className="muted small">
              {vacancyId === null
                ? 'Расскажите, что поправить: карту близости, истории, мои условия, роль, настройки или фильтры источников.'
                : 'Расскажите, с чем не согласны, какой опыт добавить, или вставьте сообщение HR об интервью. Правки агент сначала предложит — применит после «да».'}
            </p>
            <p className="small">
              Свои контакты и личные данные писать не нужно: текст из чата уходит в Claude как есть.
              {vacancyId === null && ' Резюме добавьте файлом — «📎 Резюме»: из него контакты приложение уберёт само.'}
            </p>
          </>
        )}
        {conversation?.messages.map((m, i) => (
          <Fragment key={m.id}>
            {i > 0 && i === conversation.messages.length - conversation.historyLimit && <div className="history-cut small">выше — сообщения, которые агент уже не видит</div>}
            <Message message={m} awaiting={awaiting} busy={waiting || saving} onYes={sayYes} onUndo={(id) => refresh(() => api.undoEdit(id))} onRecheck={(ids) => refresh(() => api.recheck(ids))} />
          </Fragment>
        ))}
        {waiting && <p className="muted chat-wait">Агент отвечает…</p>}
        {conversation?.interrupted && !waiting && !saving && (
          <p className="warn-text small">
            Ответ агента прервался. Реплика сохранена.{' '}
            <button type="button" onClick={() => void follow(awaited(vacancyId, api.retryAnswer(vacancyId)))}>
              Повторить
            </button>
          </p>
        )}
        <div ref={bottom} />
      </div>

      <div className="chat-input">
        {hints.length > 0 && (
          <div className="chat-hints">
            {hints.map((h) => (
              <button key={h.label} className="chip" onClick={() => suggest(h.text)}>
                {h.label}
              </button>
            ))}
          </div>
        )}
        {upload && <ResumeContactsForm upload={upload} busy={waiting} onSend={sendResume} onCancel={() => setUpload(null)} />}
        {mic.state === 'rec' ? (
          <Wave levels={mic.levels} />
        ) : (
          <textarea
            ref={field}
            rows={4}
            value={input}
            placeholder="Наговорите или напишите…"
            onChange={(e) => type(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
        )}
        <div className="row-gap">
          <button
            className={mic.state === 'rec' ? 'mic recording' : 'mic'}
            disabled={mic.state === 'stt'}
            onClick={mic.toggle}
            title={mic.state === 'rec' ? 'Остановить запись' : 'Записать голос — нажмите ещё раз, чтобы остановить'}
          >
            {mic.state === 'rec' ? '■ Стоп' : mic.state === 'stt' ? 'Распознаю…' : '🎤'}
          </button>
          {mic.retry && (
            <button type="button" onClick={mic.retry}>
              Распознать ещё раз
            </button>
          )}
          {mic.state === 'rec' && <span className="rec-time">{clock(mic.elapsed)} · нажмите ещё раз — стоп</span>}
          {vacancyId === null && mic.state === 'idle' && (
            <>
              <input ref={fileInput} type="file" hidden accept=".pdf,.docx,.txt,.md" onChange={(e) => pickResume(e.target.files?.[0])} />
              <button type="button" disabled={waiting || !!upload} onClick={() => fileInput.current?.click()} title="PDF, DOCX или текст: контакты приложение уберёт само, агенту уйдёт текст без них">
                📎 Резюме
              </button>
            </>
          )}
          <span className="spacer" />
          <button className="primary" disabled={!input.trim() || waiting || saving || mic.state !== 'idle'} onClick={() => send()}>
            Отправить
          </button>
        </div>
        {(error ?? unloaded) && <p className="warn-text small">{error ?? unloaded}</p>}
      </div>
    </section>
  );
}

interface MessageProps {
  message: ChatMessage;
  awaiting: AgentProposal[];
  busy: boolean;
  onYes: (agreed: AgentProposal[]) => void;
  onUndo: (editId: number) => void;
  onRecheck: (ids: number[]) => void;
}

function Message({ message: m, awaiting, busy, onYes, onUndo, onRecheck }: MessageProps) {
  if (m.role === 'user') return <div className="msg user">{m.text}</div>;
  if (m.role === 'app') return <div className="msg app warn-text small">{m.text}</div>;
  const { recheck } = m;
  return (
    <div className="msg agent">
      <div className="msg-text">{m.text}</div>
      {m.proposals.length > 0 && (
        <div className="proposal">
          <div className="muted small">Предлагаю:</div>
          <ProposalList proposals={m.proposals} awaiting={awaiting} busy={busy} onYes={onYes} />
        </div>
      )}
      {m.applied.map(({ editId, summary, undone }, i) => (
        <div key={i} className={undone ? 'applied undone' : 'applied'}>
          {undone ? 'Отменено: ' : '✓ Применено: '}
          <Applied detail={summary} />
          {editId !== null && !undone && (
            <>
              {' · '}
              <button className="link" onClick={() => onUndo(editId)}>
                Отменить
              </button>
            </>
          )}
        </div>
      ))}
      {m.errors.map((e, i) => (
        <div key={i} className="warn-text small">
          Не выполнено: {e}
        </div>
      ))}
      {recheck && (
        <div className="recheck small">
          {recheck.text}.{' '}
          <button className="link" onClick={() => onRecheck(recheck.vacancyIds)}>
            Перепроверить ({recheck.vacancyIds.length})
          </button>
        </div>
      )}
    </div>
  );
}

const CONTACT_LABEL: Record<keyof ResumeContacts, string> = { name: 'Имя', email: 'Почта', phone: 'Телефон', linkedin: 'LinkedIn', telegram: 'Telegram' };

function ResumeContactsForm({ upload, busy, onSend, onCancel }: { upload: ResumeUploadBrief; busy: boolean; onSend: (contacts: ResumeContacts, lang: 'en' | 'ru') => void; onCancel: () => void }) {
  const [edits, setEdits] = useState<Partial<ResumeContacts>>({});
  const [lang, setLang] = useState(upload.lang);
  const kept = upload.kept[lang];
  const contacts = { ...upload.found, ...kept, ...edits };
  return (
    <form
      className="resume-contacts"
      onSubmit={(e) => {
        e.preventDefault();
        onSend(contacts, lang);
      }}
    >
      <div className="small">
        <b>{upload.fileName}</b> — {upload.chars} символов. Контакты из резюме пойдут в шапку резюме, а агенту текст уйдёт без них. Проверьте, что нашлось, и допишите, если чего-то нет. Пустое поле сотрёт контакт и в шапке:
      </div>
      {keysOf(CONTACT_LABEL).map((key) => (
        <label key={key} className="small">
          {CONTACT_LABEL[key]}
          <input value={contacts[key]} placeholder="не нашлось" onChange={(e) => setEdits({ ...edits, [key]: e.target.value })} />
          <FoundInFile kept={kept[key]} found={upload.found[key]} onTake={() => setEdits({ ...edits, [key]: upload.found[key] })} />
        </label>
      ))}
      <label className="small">
        Язык резюме
        <select value={lang} onChange={(e) => setLang(oneOf(RESUME_LANGS, e.target.value) ?? lang)}>
          <option value="en">английский</option>
          <option value="ru">русский</option>
        </select>
      </label>
      <div className="row-gap">
        <button type="submit" className="primary" disabled={busy}>
          Отправить агенту
        </button>
        <button type="button" className="quiet" disabled={busy} onClick={onCancel}>
          Отмена
        </button>
      </div>
    </form>
  );
}

function HistoryMeter({ conversation, onClear }: { conversation: Conversation; onClear: () => void }) {
  const total = conversation.messages.length;
  const limit = conversation.historyLimit;
  const over = total > limit;
  const near = !over && total >= Math.ceil(limit * 0.8);
  return (
    <div className={`history-meter small${over || near ? ' warn-text' : ' muted'}`}>
      <span>
        Агент видит последние {limit} сообщений · в разговоре {total}
        {near && ' — скоро ранние выпадут из его памяти'}
        {over && ` — первые ${total - limit} он уже не видит`}
      </span>
      <button type="button" className="link" onClick={onClear} title="Удалить сообщения этого разговора; правки останутся в «Журнале правок»">
        Очистить разговор
      </button>
    </div>
  );
}

function Wave({ levels }: { levels: number[] }) {
  const bars = [...Array.from({ length: Math.max(0, WAVE_BARS - levels.length) }, () => 0), ...levels];
  return (
    <div className="wave" aria-label="Громкость записи">
      {bars.map((v, i) => (
        <i key={i} className={v < 0.06 ? 'quiet' : undefined} style={v < 0.06 ? undefined : { height: `${Math.round(4 + v * 26)}px` }} />
      ))}
    </div>
  );
}

interface HintContext {
  status: VacancyStatus;
  verdict: Verdict | null;
  interviews: number;
}

function chatHints(vacancyId: number | null, context: HintContext | null): { label: string; text: string }[] {
  const interview = { label: 'Назначить интервью', text: 'Назначить интервью: ' };
  const conditions = { label: 'Мои условия', text: 'Поправить мои условия: ' };
  if (vacancyId === null) return [interview, conditions, { label: 'Роль', text: 'Поправить роль: ' }, { label: 'Пункты резюме', text: 'Пункты резюме: ' }, { label: 'Правила резюме', text: 'Правила резюме: ' }, { label: 'Правила сообщений', text: 'Правила сообщений: ' }];
  if (!context) return [];
  const disagree = { label: 'Не согласен с вердиктом', text: disagreeText(context.verdict) };
  const resume = isPositiveVerdict(context.verdict) ? [{ label: 'Поправить резюме', text: 'Поправить резюме: ' }] : [];
  if (ACTIVE_STATUSES.includes(context.status)) {
    return [interview, ...(context.interviews ? [{ label: 'Перенести интервью', text: 'Перенести интервью на ' }] : []), ...resume, disagree];
  }
  return [...resume, disagree, { label: 'Это мне не подходит', text: 'Это мне не подходит: ' }, { label: 'Добавить опыт', text: 'Добавить опыт: ' }];
}

function localMessage(text: string): ChatMessage {
  return { id: -Date.now(), role: 'user', text, proposals: [], applied: [], errors: [], recheck: null, createdAt: new Date().toISOString() };
}
