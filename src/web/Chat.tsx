import { Fragment, useEffect, useRef, useState } from 'react';
import type { ChatMessage, Conversation, VacancyStatus, Verdict } from '../shared/types.ts';
import type { ResumeContacts, ResumeUploadBrief } from '../shared/setup.ts';
import { disagreeText } from './common.tsx';
import { ACTIVE_STATUSES } from '../shared/types.ts';
import { api } from './api.ts';
import { MAX_RECORD_MS, Recorder, micError } from './voice.ts';

// Чат агента (ADR 0012, дополнение 2026-11-07): на месте списка вакансий (разговор вакансии) или в «Настройки → Профиль»
// (чат настроек, живёт до закрытия). Одна кнопка микрофона на одном месте: запись → «Стоп» → «Распознаю…» →
// текст дописывается в поле; Enter — отправить. Ответ агента появляется целиком.

export interface ChatPrefill {
  text: string;
  /** Новое значение — вписать текст заново, даже если он тот же. */
  nonce: number;
}

interface ChatProps {
  /** null — чат настроек, без вакансии. */
  vacancyId: number | null;
  prefill: ChatPrefill | null;
  /** Профиль настроен не полностью — подсказка пустого чата про первичную настройку (08 ON-03). */
  setup?: boolean;
  onClose: () => void;
  /** Агент что-то применил — обновить списки и карточку. */
  onChanged: () => void;
}

type MicState = 'idle' | 'rec' | 'stt';

export function AgentChat({ vacancyId, prefill, setup, onClose, onChanged }: ChatProps) {
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [input, setInput] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mic, setMic] = useState<MicState>('idle');
  const [elapsed, setElapsed] = useState(0);
  /** Волна громкости (08 UI-02): последние ~2,5 с, по столбику на 80 мс. */
  const [levels, setLevels] = useState<number[]>([]);
  const recorder = useRef<Recorder | null>(null);
  const timer = useRef<number | null>(null);
  const bottom = useRef<HTMLDivElement | null>(null);
  const field = useRef<HTMLTextAreaElement | null>(null);

  /** Загруженное резюме — контакты на проверке (08 ON-04). */
  const [upload, setUpload] = useState<ResumeUploadBrief | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  /** Статус вакансии и есть ли интервью — для подсказок над полем (08, «Чат агента»). */
  const [context, setContext] = useState<HintContext | null>(null);

  useEffect(() => {
    setConversation(null);
    setError(null);
    setContext(null);
    api.conversation(vacancyId).then(setConversation, (e) => setError(String(e)));
    if (vacancyId !== null) {
      api.card(vacancyId).then(
        (card) => setContext({ status: card.row.status, verdict: card.row.userVerdict ?? card.row.verdict, interviews: card.interviews.filter((i) => i.outcome === null).length }),
        () => undefined,
      );
    }
  }, [vacancyId]);

  useEffect(() => {
    if (!prefill) return;
    setInput(prefill.text);
    field.current?.focus();
  }, [prefill?.nonce]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [conversation?.messages.length, waiting]);

  // Ушли с вакансии посреди записи — запись выбрасывается, не распознаётся.
  useEffect(
    () => () => {
      recorder.current?.cancel();
      if (timer.current) window.clearInterval(timer.current);
    },
    [vacancyId],
  );

  const send = async (override?: string) => {
    const text = (override ?? input).trim();
    if (!text || waiting) return;
    setWaiting(true);
    setError(null);
    // Реплика видна сразу, до ответа агента.
    setConversation((c) => (c ? { ...c, messages: [...c.messages, localMessage(text)] } : c));
    setInput('');
    try {
      const next = await api.say(vacancyId, text);
      setConversation(next);
      const last = next.messages[next.messages.length - 1];
      if (last?.applied.length) onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      if (override === undefined) setInput(text);
      api.conversation(vacancyId).then(setConversation, () => undefined);
    } finally {
      setWaiting(false);
    }
  };

  const stopRecording = async () => {
    if (timer.current) window.clearInterval(timer.current);
    timer.current = null;
    const r = recorder.current;
    recorder.current = null;
    if (!r) return;
    setMic('stt');
    try {
      const wav = await r.stop();
      const { text } = await api.transcribe(wav);
      setInput((current) => (current.trim() ? `${current.trimEnd()} ${text}` : text));
      field.current?.focus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMic('idle');
    }
  };

  const toggleMic = async () => {
    if (mic === 'rec') return stopRecording();
    if (mic === 'stt') return;
    setError(null);
    const r = new Recorder();
    try {
      await r.start();
    } catch (e) {
      setError(micError(e));
      return;
    }
    recorder.current = r;
    setMic('rec');
    setElapsed(0);
    setLevels([]);
    const started = Date.now();
    timer.current = window.setInterval(() => {
      const ms = Date.now() - started;
      setElapsed(ms);
      setLevels((list) => [...list.slice(-(WAVE_BARS - 1)), r.level()]);
      // Запись — до 5 минут (ADR 0012): дальше останавливается сама и распознаётся.
      if (ms >= MAX_RECORD_MS) stopRecording();
    }, 80);
  };

  const pickResume = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      setUpload(await api.uploadResume(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const sendResume = async (contacts: ResumeContacts, lang: 'en' | 'ru') => {
    if (!upload || waiting) return;
    setWaiting(true);
    setError(null);
    try {
      setConversation(await api.confirmResume(upload.id, contacts, lang));
      setUpload(null);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWaiting(false);
    }
  };

  const clear = async () => {
    if (!window.confirm('Очистить разговор? Сообщения удалятся; правки останутся в «Журнале правок», отменить их можно там.')) return;
    setError(null);
    try {
      await api.clearChat(vacancyId);
      setConversation(await api.conversation(vacancyId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const refresh = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      setConversation(await api.conversation(vacancyId));
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const sees =
    vacancyId === null
      ? 'Видит: отклики и интервью, карту, истории и пункты резюме, места работы, мои условия, роль, правила и оформление резюме, правила сообщений, настройки, поиски hirify · Меняет: то же'
      : 'Видит: вакансию, разбор, резюме вакансии, отклики, карту, истории, мои условия, правила резюме, настройки, поиски hirify · Меняет: интервью, резюме, карту, истории, мои условия, правила резюме, несогласия, настройки, поиски hirify';

  // Подсказки по статусу (08, «Чат агента»): щелчок кладёт начало фразы в поле.
  const hints = chatHints(vacancyId, context);
  const hint = (text: string) => {
    setInput(text);
    field.current?.focus();
  };
  const lastAgent = conversation?.messages.at(-1);
  const canConfirm = !waiting && lastAgent?.role === 'agent' && lastAgent.proposals.length > 0;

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
        {!conversation && !error && <p className="muted">Загрузка…</p>}
        {conversation?.messages.length === 0 && (
          <p className="muted small">
            {vacancyId === null && setup
              ? 'Первичная настройка: загрузите резюме кнопкой «📎 Резюме» — приложение уберёт из него контакты, агент предложит роль, истории и карту близости. Если вставить резюме текстом в поле, имя, почта и телефон уйдут модели — лучше файлом.'
              : vacancyId === null
              ? 'Расскажите, что поправить: карту близости, истории, мои условия (стоп-факторы), настройки или поиски hirify.'
              : 'Расскажите, с чем не согласны, какой опыт добавить, или вставьте сообщение HR об интервью. Правки агент сначала предложит — применит после «да».'}
          </p>
        )}
        {conversation?.messages.map((m, i) => (
          <Fragment key={m.id}>
            {/* Черта окна истории: выше неё агент сообщения уже не видит (ADR 0012, дополнение 2026-11-18). */}
            {i > 0 && i === conversation.messages.length - conversation.historyLimit && <div className="history-cut small">выше — сообщения, которые агент уже не видит</div>}
            <Message message={m} onUndo={(id) => refresh(() => api.undoEdit(id))} onRecheck={(ids) => refresh(() => api.recheck(ids))} />
          </Fragment>
        ))}
        {canConfirm && (
          <div className="chat-confirm">
            <button className="primary" onClick={() => send('да')}>
              Да
            </button>
          </div>
        )}
        {waiting && <p className="muted chat-wait">Агент отвечает…</p>}
        <div ref={bottom} />
      </div>

      <div className="chat-input">
        {hints.length > 0 && (
          <div className="chat-hints">
            {hints.map((h) => (
              <button key={h.label} className="chip" onClick={() => hint(h.text)}>
                {h.label}
              </button>
            ))}
          </div>
        )}
        {upload && <ResumeContactsForm upload={upload} busy={waiting} onSend={sendResume} onCancel={() => setUpload(null)} />}
        {/* Пока идёт запись — на месте поля волна громкости (08 UI-02); текст поля сохраняется. */}
        {mic === 'rec' ? (
          <Wave levels={levels} />
        ) : (
          <textarea
            ref={field}
            rows={4}
            value={input}
            placeholder="Наговорите или напишите…"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
        )}
        <div className="row-gap">
          <button
            className={mic === 'rec' ? 'mic recording' : 'mic'}
            disabled={mic === 'stt'}
            onClick={toggleMic}
            title={mic === 'rec' ? 'Остановить запись' : 'Записать голос — нажмите ещё раз, чтобы остановить'}
          >
            {mic === 'rec' ? '■ Стоп' : mic === 'stt' ? 'Распознаю…' : '🎤'}
          </button>
          {mic === 'rec' && <span className="rec-time">{clock(elapsed)} · нажмите ещё раз — стоп</span>}
          {vacancyId === null && mic === 'idle' && (
            <>
              <input ref={fileInput} type="file" hidden accept=".pdf,.docx,.txt,.md" onChange={(e) => pickResume(e.target.files?.[0])} />
              <button type="button" disabled={waiting || !!upload} onClick={() => fileInput.current?.click()} title="PDF, DOCX или текст: контакты приложение уберёт само, агенту уйдёт текст без них">
                📎 Резюме
              </button>
            </>
          )}
          <span className="spacer" />
          <button className="primary" disabled={!input.trim() || waiting || mic !== 'idle'} onClick={() => send()}>
            Отправить
          </button>
        </div>
        {error && <p className="warn-text small">{error}</p>}
      </div>
    </section>
  );
}

function Message({ message: m, onUndo, onRecheck }: { message: ChatMessage; onUndo: (editId: number) => void; onRecheck: (ids: number[]) => void }) {
  if (m.role === 'user') return <div className="msg user">{m.text}</div>;
  if (m.role === 'app') return <div className="msg app warn-text small">{m.text}</div>;
  return (
    <div className="msg agent">
      <div className="msg-text">{m.text}</div>
      {m.proposals.length > 0 && (
        <div className="proposal">
          <div className="muted small">Предлагаю:</div>
          {m.proposals.map((p) => (
            <div key={p.id}>
              {/* Номер — чтобы поправить словами: «седьмое убери» (08 ON-10). */}
              <span className="proposal-no">{p.id}.</span> {p.detail}
            </div>
          ))}
        </div>
      )}
      {m.applied.map((a, i) => (
        <div key={i} className={a.undone ? 'applied undone' : 'applied'}>
          {a.undone ? 'Отменено: ' : '✓ Применено: '}
          {a.summary}
          {a.diff.length > 0 && <span className="diff"> · иначе, чем в предложении: {a.diff.join('; ')}</span>}
          {a.editId !== null && !a.undone && (
            <>
              {' · '}
              <button className="link" onClick={() => onUndo(a.editId!)}>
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
      {m.recheck && (
        <div className="recheck small">
          {m.recheck.text}.{' '}
          <button className="link" onClick={() => onRecheck(m.recheck!.vacancyIds)}>
            Перепроверить ({m.recheck.vacancyIds.length})
          </button>
        </div>
      )}
    </div>
  );
}

const CONTACT_LABEL: Record<keyof ResumeContacts, string> = { name: 'Имя', email: 'Почта', phone: 'Телефон', linkedin: 'LinkedIn', telegram: 'Telegram' };

/** Найденные контакты на проверку (08 ON-04): подтверждённое — в шапку резюме, из текста для агента вырезается. */
function ResumeContactsForm({ upload, busy, onSend, onCancel }: { upload: ResumeUploadBrief; busy: boolean; onSend: (contacts: ResumeContacts, lang: 'en' | 'ru') => void; onCancel: () => void }) {
  const [contacts, setContacts] = useState<ResumeContacts>(upload.found);
  const [lang, setLang] = useState(upload.lang);
  return (
    <form
      className="resume-contacts"
      onSubmit={(e) => {
        e.preventDefault();
        onSend(contacts, lang);
      }}
    >
      <div className="small">
        <b>{upload.fileName}</b> — {upload.chars} символов. Контакты из резюме пойдут в шапку резюме, а агенту текст уйдёт без них. Проверьте, что нашлось, и допишите, если чего-то нет:
      </div>
      {(Object.keys(CONTACT_LABEL) as (keyof ResumeContacts)[]).map((key) => (
        <label key={key} className="small">
          {CONTACT_LABEL[key]}
          <input value={contacts[key]} placeholder="не нашлось" onChange={(e) => setContacts({ ...contacts, [key]: e.target.value })} />
        </label>
      ))}
      <label className="small">
        Язык резюме
        <select value={lang} onChange={(e) => setLang(e.target.value as 'en' | 'ru')}>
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

/** Индикатор окна истории (ADR 0012, дополнение 2026-11-18): сколько сообщений видит агент, предупреждение от 80 %, очистка. */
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

const WAVE_BARS = 60;

/** Тишина — точки, голос — столбики тем выше, чем громче (08 UI-02); новые справа. */
function Wave({ levels }: { levels: number[] }) {
  const bars = [...Array(Math.max(0, WAVE_BARS - levels.length)).fill(0), ...levels];
  return (
    <div className="wave" aria-label="Громкость записи">
      {bars.map((v, i) => (
        <i key={i} className={v < 0.06 ? 'quiet' : undefined} style={v < 0.06 ? undefined : { height: `${Math.round(4 + v * 26)}px` }} />
      ))}
    </div>
  );
}

/** Подсказки над полем по статусу вакансии (08, «Чат агента»). */
interface HintContext {
  status: VacancyStatus;
  verdict: Verdict | null;
  interviews: number;
}

function chatHints(vacancyId: number | null, context: HintContext | null): { label: string; text: string }[] {
  const interview = { label: 'Назначить интервью', text: 'Назначить интервью: ' };
  const conditions = { label: 'Мои условия', text: 'Поправить мои условия: ' };
  // ADR 0012, дополнение 2026-11-09: банк пунктов резюме пополняется разговором (19 RS-17).
  if (vacancyId === null) return [interview, conditions, { label: 'Роль', text: 'Поправить роль: ' }, { label: 'Пункты резюме', text: 'Пункты резюме: ' }, { label: 'Правила резюме', text: 'Правила резюме: ' }, { label: 'Правила сообщений', text: 'Правила сообщений: ' }];
  if (!context) return [];
  const disagree = { label: 'Не согласен с вердиктом', text: disagreeText(context.verdict) };
  // 08 RV-09: резюме правится разговором — агент вызывает сборщик (resume_build, ADR 0012).
  const resume = context.verdict === 'match' || context.verdict === 'weak_gap' ? [{ label: 'Поправить резюме', text: 'Поправить резюме: ' }] : [];
  if (ACTIVE_STATUSES.includes(context.status)) {
    return [interview, ...(context.interviews ? [{ label: 'Перенести интервью', text: 'Перенести интервью на ' }] : []), ...resume, disagree];
  }
  return [...resume, disagree, { label: 'Это стоп-фактор', text: 'Это стоп-фактор: ' }, { label: 'Добавить опыт', text: 'Добавить опыт: ' }];
}

function localMessage(text: string): ChatMessage {
  return { id: -Date.now(), role: 'user', text, proposals: [], applied: [], errors: [], recheck: null, createdAt: new Date().toISOString() };
}

function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
