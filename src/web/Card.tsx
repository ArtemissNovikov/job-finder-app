import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  ApplicationMessage,
  ApplyWarning,
  CompanyPeople,
  ContactCandidate,
  ContactType,
  MessageFormat,
  Reason,
  VacancyCard,
  VacancyRow,
  VacancyStatus,
} from '../shared/types.ts';
import {
  AFTER_APPLY_STATUSES,
  ASSESSMENT_LABEL,
  CHANNEL_LABEL,
  CONTACT_TYPE_LABEL,
  MESSAGE_FORMAT_LABEL,
  STATUS_LABEL,
  contactCompany,
  isPositiveVerdict,
} from '../shared/types.ts';
import { daysSince } from '../shared/time.ts';
import type { ContactInput } from './api.ts';
import { api } from './api.ts';
import { highlight } from './highlight.ts';
import { linkedinSearchLinks } from './linkedin.ts';
import type { ToastData } from './common.tsx';
import { StatusBadge, VerdictBadge, formatTime, levelToAssessment, sourceLabel } from './common.tsx';
import { CardInterviews, InterviewReview } from './Interviews.tsx';
import { ResumeBlock } from './Resume.tsx';
import type { Settings } from '../shared/types.ts';

// Карточка вакансии (08, раздел 3): закреплённая шапка с навигацией и действиями, пошаговый отклик (TP-3),
// блок «Ваш отклик» (CR-05, TP-5a), полный текст с подсветкой требований (MR-08), история и ручная правка (ST-02, ST-03).

interface CardProps {
  id: number;
  /** Текущий список — для «← k из n →» и перехода к следующей после решения. */
  rows: VacancyRow[];
  onOpen: (id: number | null) => void;
  onChanged: () => void;
  onToast: (toast: ToastData) => void;
  /** Меняется после действий и анализа — карточка перечитывается (агент мог поправить вакансию). */
  version: string;
  /** Открыт чат агента настройки на месте списка (ADR 0012). */
  chatOpen: boolean;
  settings: Settings;
  /** Открыть чат вакансии с вписанной первой строкой. */
  onChat: (prefill: string) => void;
}

export function Card({ id, rows, onOpen, onChanged, onToast, version, chatOpen, settings, onChat }: CardProps) {
  const [card, setCard] = useState<VacancyCard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'apply'>('view');
  /** Кандидаты из поиска контактов, добавленные в шаг «Кому написали» до отклика (CR-08). */
  const [picked, setPicked] = useState<ContactInput[]>([]);
  /** Открытый разбор интервью — на месте карточки (08 IR-08). */
  const [reviewOf, setReviewOf] = useState<number | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  /** «Откликаться»: шаг отклика открывается над разбором — карточку наверх, к нему (08). */
  const scrollToApply = useRef(false);
  const toggleApply = () => {
    if (mode === 'apply') return setMode('view');
    scrollToApply.current = true;
    setMode('apply');
  };
  // Прокрутка — после отрисовки шага: иначе браузер подвинет страницу, удерживая текст на месте.
  useEffect(() => {
    if (mode !== 'apply' || !scrollToApply.current) return;
    scrollToApply.current = false;
    cardRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [mode]);

  /** `first` — карточку только что открыли: отметить просмотренной и открыть шаг отклика, если письмо пишется или готово. */
  const load = useCallback(
    async (first = false) => {
      try {
        const next = await api.card(id);
        setCard(next);
        setError(null);
        // После отклика шага отклика нет — сообщения пишутся в «Вашем отклике» (CR-05).
        const waiting = next.row.working.includes('message') || next.row.ready === 'message';
        if (first && waiting && !AFTER_APPLY_STATUSES.includes(next.row.status)) setMode('apply');
        // Огонёк «готово» гаснет, когда вакансия открыта (08 UI-01) — в том числе если задача закончилась при открытой карточке.
        if (first || next.row.ready) api.seen(id).then(onChanged, () => undefined);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [id],
  );

  useEffect(() => {
    setMode('view');
    setPicked([]);
    setReviewOf(null);
    setCard(null);
    load(true);
  }, [id]);

  useEffect(() => {
    if (card) load();
  }, [version]);

  const index = rows.findIndex((r) => r.id === id);
  /** После решения — следующая непросмотренная, иначе следующая по списку (08, раздел 3). */
  const goNext = () => {
    const rest = rows.filter((r) => r.id !== id);
    const after = rest.slice(Math.max(0, index));
    const next = after.find((r) => !r.seen) ?? rest.find((r) => !r.seen) ?? after[0] ?? null;
    onOpen(next ? next.id : null);
  };

  const act = async (action: () => Promise<unknown>, text: string, undoable = true) => {
    try {
      await action();
      onChanged();
      onToast({
        text,
        undo: undoable
          ? async () => {
              await api.undo(id);
              onChanged();
              onOpen(id);
            }
          : undefined,
      });
      goNext();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (error && !card) return <aside className="card"><p className="warn-text">{error}</p></aside>;
  if (!card) return <aside className="card"><p className="muted">Загрузка…</p></aside>;

  const { row } = card;
  const canMessage = isPositiveVerdict(row.verdict);
  const applied = AFTER_APPLY_STATUSES.includes(row.status);
  const reviewed = reviewOf === null ? undefined : card.interviews.find((i) => i.id === reviewOf);

  if (reviewed) {
    return (
      <aside className="card" ref={cardRef}>
        <InterviewReview interview={reviewed} settings={settings} version={version} onBack={() => setReviewOf(null)} onChanged={onChanged} onChat={onChat} />
      </aside>
    );
  }

  return (
    <aside className="card" ref={cardRef}>
      <header className="card-head">
        <div className="card-nav">
          <button className="quiet" disabled={index <= 0} onClick={() => onOpen(rows[index - 1].id)} title="Предыдущая">
            ←
          </button>
          <span className="muted">{index >= 0 ? `${index + 1} из ${rows.length}` : ''}</span>
          <button
            className="quiet"
            disabled={index < 0 || index >= rows.length - 1}
            onClick={() => onOpen(rows[index + 1].id)}
            title="Следующая"
          >
            →
          </button>
          <span className="spacer" />
          <button className="quiet" onClick={() => onOpen(null)} title="Закрыть карточку">
            ✕
          </button>
        </div>
        <h2>
          {row.title} <VerdictBadge verdict={row.verdict} error={row.analysisError} />
        </h2>
        <p className="muted">
          {row.company ?? 'Компания неизвестна'} · {sourceLabel(row.sourceId)} · <StatusBadge status={row.status} />
          {row.statusOwner === 'user' && row.status === 'rejected' && ' · отсеяно вами'}
        </p>
        <div className="card-actions">
          {row.status === 'to_decide' && (
            <>
              <button className="primary" onClick={toggleApply}>
                Откликаться
              </button>
              <button onClick={() => act(() => api.skip(id), `Пропущено: ${row.title}`)}>Пропустить</button>
            </>
          )}
          {row.status === 'skipped' && (
            <>
              <button className="primary" onClick={toggleApply}>
                Всё-таки откликаться
              </button>
              <button onClick={() => act(() => api.setStatus(id, 'to_decide'), 'Возвращено во «Входящие»')}>Вернуть во «Входящие»</button>
            </>
          )}
          {/* 08, 2026-11-07: «Агент» вместо «Не согласен» — чат по вакансии с подсказками по статусу; несогласие — одна из них (BR-09). */}
          {row.status !== 'new' && (
            <button className={chatOpen ? 'active' : undefined} onClick={() => onChat('')}>
              Агент
            </button>
          )}
          <a className="button" href={row.url} target="_blank" rel="noreferrer">
            Открыть в источнике
          </a>
        </div>
        {error && <p className="warn-text">{error}</p>}
      </header>

      <div className="card-body">
        {card.rechecking && <p className="banner">Вакансия в очереди на перепроверку — вердикт обновится после анализа.</p>}
        {card.mapChanged && (
          <p className="banner warn">
            Карта изменилась после разбора — вердикт мог устареть ·{' '}
            <button className="link" onClick={() => api.recheck([id]).then(() => (load(), onChanged()))}>
              Перепроверить
            </button>
          </p>
        )}

        {mode === 'apply' && (
          <ApplyFlow
            key={`apply-${id}`}
            card={card}
            canMessage={canMessage}
            picked={picked}
            onReload={() => load()}
            onChat={onChat}
            onApplied={() => act(() => Promise.resolve(), 'Отклик отмечен')}
          />
        )}

        {applied && (
          <CardInterviews
            card={card}
            settings={settings}
            version={version}
            onChanged={() => (load(), onChanged())}
            onOpenReview={(interviewId) => {
              setReviewOf(interviewId);
              cardRef.current?.scrollTo({ top: 0 });
            }}
          />
        )}

        {applied && <YourApplication card={card} onReload={() => load()} onChanged={onChanged} onChat={onChat} />}

        {(row.status === 'to_decide' || row.status === 'skipped' || applied) && (
          <People
            key={`people-${id}`}
            card={card}
            applied={applied}
            managerQueries={settings.role.hiringManagerQueries}
            onPick={async (contact) => {
              if (applied) {
                // TP-5a, CR-07: написали ещё одному — контакт сразу в отклик, счётчики заново.
                await api.addContact(id, contact);
                await load();
                onChanged();
                onToast({ text: `Добавлен контакт: ${contact.value}` });
              } else {
                setPicked((list) => [...list, contact]);
                setMode('apply');
              }
            }}
          />
        )}

        <Analysis card={card} expanded={chatOpen} />

        <section>
          <h3>Текст вакансии</h3>
          <Legend />
          <HighlightedText text={card.description} reasons={row.reasons} />
        </section>

        <History card={card} onChanged={() => (load(), onChanged())} />
      </div>
    </aside>
  );
}

/** Контакт из текста вакансии (CR-02): тип угадываем по виду. */
function guessContactType(value: string): ContactType {
  const v = value.toLowerCase();
  if (v.includes('linkedin')) return 'linkedin';
  if (v.startsWith('@') || v.includes('t.me/') || v.includes('telegram')) return 'telegram';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return 'email';
  if (/^\+?[\d\s()-]{7,}$/.test(v)) return 'phone';
  return 'other';
}

function ApplyFlow(props: {
  card: VacancyCard;
  canMessage: boolean;
  picked: ContactInput[];
  onReload: () => Promise<void>;
  onChat: (prefill: string) => void;
  onApplied: () => void;
}) {
  const { card } = props;
  const factsContact = card.details?.facts?.contact ?? null;
  const [contacts, setContacts] = useState<ContactInput[]>(
    factsContact ? [{ type: guessContactType(factsContact), value: factsContact, name: '' }] : [{ type: 'telegram', value: '', name: '' }],
  );

  // Кандидаты из поиска контактов дописываются в шаг «Кому написали» (CR-08); пустая строка-заготовка уходит.
  useEffect(() => {
    if (props.picked.length === 0) return;
    setContacts((list) => {
      const filled = list.filter((c) => c.value.trim());
      const fresh = props.picked.filter((p) => !filled.some((c) => c.value === p.value));
      return [...filled, ...fresh];
    });
  }, [props.picked]);
  const [warnings, setWarnings] = useState<ApplyWarning[]>(card.warnings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Предупреждения D-9 и CR-04 — заново при каждой правке контактов.
  useEffect(() => {
    const timer = setTimeout(() => {
      api.applyCheck(card.row.id, contacts).then(setWarnings, () => undefined);
    }, 400);
    return () => clearTimeout(timer);
  }, [contacts, card.row.id]);

  const defaultFormat: MessageFormat = factsContact && guessContactType(factsContact) === 'telegram' ? 'telegram' : 'email';
  const [resumeSummary, setResumeSummary] = useState('');

  return (
    <section className="panel apply">
      <h3>Отклик</h3>
      <ol className="steps">
        <li>
          <Fold id="message" title="Сообщение" summary={messageSummary(card)}>
            {props.canMessage ? (
              <Messages card={card} initial={defaultFormat} onReload={props.onReload} onChat={props.onChat} />
            ) : (
              <p className="muted small">Сообщение пишется только для подходящих вакансий.</p>
            )}
          </Fold>
        </li>
        <li>
          <Fold id="resume" title="Резюме" summary={resumeSummary}>
            {/* 08 RV-02: «Откликаться» — резюме собирается само, пока пишется письмо. */}
            <ResumeBlock card={card} autoStart onChat={props.onChat} onSummary={setResumeSummary} />
          </Fold>
        </li>
        <li>
          <strong>Кому написали</strong>
          <ContactsEditor contacts={contacts} onChange={setContacts} />
          {/* Канал не спрашиваем — он по публикатору (D-10, 2026-11-03); предупреждения D-9 и CR-04 — здесь. */}
          {warnings.map((w, i) => (
            <p key={i} className="warn-text small">
              ⚠ {w.text}
            </p>
          ))}
        </li>
      </ol>
      {error && <p className="warn-text">{error}</p>}
      <button
        className="primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await api.apply(card.row.id, contacts.filter((c) => c.value.trim()));
            props.onApplied();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        Я откликнулся
      </button>
    </section>
  );
}

/** Сворачиваемый раздел шага отклика (08, 2026-11-09): по умолчанию раскрыт, выбор запоминается в браузере; содержимое не выгружается. */
function Fold({ id, title, summary, closed = false, children }: { id: string; title: string; summary?: string; closed?: boolean; children: ReactNode }) {
  const key = `jf.fold.${id}`;
  const [open, setOpen] = useState(() => {
    try {
      const saved = localStorage.getItem(key);
      return saved ? saved !== 'closed' : !closed;
    } catch {
      return !closed;
    }
  });
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(key, next ? 'open' : 'closed');
    } catch {
      // Хранилище недоступно — выбор живёт до перезагрузки.
    }
  };
  return (
    <>
      <button type="button" className="fold" onClick={toggle} aria-expanded={open}>
        <span className="fold-mark">{open ? '▾' : '▸'}</span>
        <strong>{title}</strong>
        {!open && summary && <span className="muted small"> · {summary}</span>}
      </button>
      <div hidden={!open}>{children}</div>
    </>
  );
}

function messageSummary(card: VacancyCard): string {
  return card.messages.length ? `сохранено: ${card.messages.map((m) => MESSAGE_FORMAT_LABEL[m.format]).join(', ')}` : 'ещё не написано';
}

/** «Кому написать» (TP-3a): поиск контактов по кнопке, кеш по компании (CR-10), кандидаты — не контакты (CR-08). */
function People(props: { card: VacancyCard; applied: boolean; managerQueries: string[]; onPick: (contact: ContactInput) => void }) {
  const { card } = props;
  const [people, setPeople] = useState<CompanyPeople | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const company = contactCompany(card);

  // Поиск идёт на сервере (08 UI-01): вернулись к вакансии, пока он идёт, — кнопка занята; закончился — список перечитывается.
  const searching = busy || card.row.working.includes('contacts');
  useEffect(() => {
    api.people(card.row.id).then(setPeople, () => setPeople(null));
  }, [card.row.id, card.row.working.includes('contacts')]);

  const search = async () => {
    setBusy(true);
    setError(null);
    try {
      setPeople(await api.searchPeople(card.row.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel people">
      <div className="row-gap">
        <h3>Кому написать</h3>
        <span className="spacer" />
        {company ? (
          <button
            className={people ? '' : 'primary'}
            disabled={searching}
            onClick={search}
            title={people ? 'Новый поиск дополнит список: найденные раньше останутся' : undefined}
          >
            {searching ? 'Ищу… (до минуты) — можно открыть другую вакансию' : people ? 'Искать ещё' : 'Найти контакты'}
          </button>
        ) : (
          <span className="muted small">Компания неизвестна — искать некого</span>
        )}
      </div>
      {!people && company && !searching && (
        <p className="muted small">
          Агент поищет рекрутеров и тех, кто нанимает на эту позицию в {company}: LinkedIn, рабочая почта. Поиск дорогой — только по кнопке;
          найденные сохранятся для всех вакансий компании.
        </p>
      )}
      {company && (
        <div className="linkedin-links small">
          <span className="muted">Искать самому в LinkedIn{people?.companyLinkedinUrl ? ' — среди сотрудников компании' : ''}:</span>
          {linkedinSearchLinks(company, people?.companyLinkedinUrl ?? null, props.managerQueries).map((link) => (
            <a key={link.label} href={link.url} target="_blank" rel="noreferrer">
              {link.label}
            </a>
          ))}
        </div>
      )}
      {error && <p className="warn-text">{error}</p>}
      {people && (
        <>
          <p className="muted small">
            {people.company} · искали {formatTime(people.searchedAt)}
            {people.notes && ` · ${people.notes}`}
          </p>

          {people.people.length === 0 && <p className="muted">Никого не нашли.</p>}
          <ul className="candidates">
            {people.people.map((p) => (
              <Candidate key={p.id} person={p} applied={props.applied} onPick={props.onPick} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const PRIORITY_LABEL: Record<number, string> = {
  1: 'рекрутер вакансии',
  2: 'IT-рекрутер компании',
  3: 'нанимающий менеджер',
  4: 'HR Business Partner',
};
const CONFIDENCE_LABEL: Record<string, string> = { high: 'уверенно', medium: 'вероятно', low: 'не уверен' };

function Candidate({ person: p, applied, onPick }: { person: ContactCandidate; applied: boolean; onPick: (c: ContactInput) => void }) {
  const pick = (type: ContactType, value: string) => onPick({ type, value, name: p.name });
  const verb = applied ? 'Написал — добавить' : 'В «Кому написали»';
  return (
    <li>
      <div>
        <strong>{p.name}</strong>
        {p.role && ` — ${p.role}`}
        <span className="muted small">
          {' · '}
          {p.priority ? PRIORITY_LABEL[p.priority] : 'роль не определена'}
          {p.confidence && ` · ${CONFIDENCE_LABEL[p.confidence]}`}
          {` · найден ${formatTime(p.foundAt)}`}
        </span>
      </div>
      {p.why && <div className="muted small">{p.why}</div>}
      <div className="row-gap small">
        {p.linkedinUrl && (
          <a href={p.linkedinUrl} target="_blank" rel="noreferrer">
            LinkedIn
          </a>
        )}
        {p.email && (
          <span title={p.emailEvidenceUrl ?? undefined}>
            {p.email}
            {p.emailKind === 'guessed' ? (
              <span className="warn-text"> — предположение по шаблону {p.emailPattern}</span>
            ) : (
              <span className="muted"> — опубликована</span>
            )}
            {p.emailEvidenceUrl && (
              <>
                {' '}
                <a href={p.emailEvidenceUrl} target="_blank" rel="noreferrer">
                  где
                </a>
              </>
            )}
          </span>
        )}
        {p.telegram && <span>Telegram {p.telegram}</span>}
        <a className="muted" href={p.sourceUrl} target="_blank" rel="noreferrer">
          источник
        </a>
      </div>
      <div className="row-gap small">
        {p.linkedinUrl && <button onClick={() => pick('linkedin', p.linkedinUrl!)}>{verb}: LinkedIn</button>}
        {p.email && <button onClick={() => pick('email', p.email!)}>{verb}: почта</button>}
        {p.telegram && <button onClick={() => pick('telegram', p.telegram!)}>{verb}: Telegram</button>}
      </div>
    </li>
  );
}

function ContactsEditor({ contacts, onChange }: { contacts: ContactInput[]; onChange: (c: ContactInput[]) => void }) {
  const update = (i: number, patch: Partial<ContactInput>) => onChange(contacts.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="contacts-editor">
      {contacts.map((c, i) => (
        <div key={i} className="row-gap">
          <select value={c.type} onChange={(e) => update(i, { type: e.target.value as ContactType })}>
            {(Object.keys(CONTACT_TYPE_LABEL) as ContactType[]).map((t) => (
              <option key={t} value={t}>
                {CONTACT_TYPE_LABEL[t]}
              </option>
            ))}
          </select>
          <input placeholder="@ник, почта или ссылка" value={c.value} onChange={(e) => update(i, { value: e.target.value })} />
          <input placeholder="Имя — необязательно" value={c.name ?? ''} onChange={(e) => update(i, { name: e.target.value })} />
          {contacts.length > 1 && (
            <button className="quiet" onClick={() => onChange(contacts.filter((_, j) => j !== i))} aria-label="Убрать контакт">
              ✕
            </button>
          )}
        </div>
      ))}
      <button className="quiet" onClick={() => onChange([...contacts, { type: 'telegram', value: '', name: '' }])}>
        + ещё контакт
      </button>
    </div>
  );
}

/** Сообщение одного из четырёх форматов (BR-08, 16): генерируется по кнопке, правится, сохраняется. */
function Messages({
  card,
  initial,
  onReload,
  onChat,
}: {
  card: VacancyCard;
  initial: MessageFormat;
  onReload: () => Promise<void>;
  onChat: (prefill: string) => void;
}) {
  const [format, setFormat] = useState<MessageFormat>(initial);
  const saved = card.messages.find((m) => m.format === format) ?? null;
  const [wishes, setWishes] = useState('');
  const [maxChars, setMaxChars] = useState('');
  const [draft, setDraft] = useState<ApplicationMessage | null>(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Письмо пишется на сервере (08 UI-01): ушли к другой вакансии — ответ этой карточке уже не нужен.
  const alive = useRef(true);
  useEffect(() => {
    // Включать при монтировании: React в режиме разработки монтирует компонент дважды (StrictMode).
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  const writing = busy || card.row.working.includes('message');
  // Формат на экране сейчас: письмо, заказанное для другого формата, в чужую вкладку не попадает.
  const onScreen = useRef(format);
  onScreen.current = format;

  useEffect(() => {
    const shown = card.messages.find((m) => m.format === format) ?? null;
    setDraft(shown);
    setCopied(false);
    setError(null);
    // Поле на сайте: прежний максимум этой формы подставляется, чтобы перегенерировать без повторного ввода.
    if (format === 'site' && shown?.maxChars) setMaxChars((current) => current || String(shown.maxChars));
  }, [format, card.messages]);

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      // Максимум вводится только для поля на сайте; у почты, Telegram и LinkedIn лимит — из настроек (16).
      const limit = format === 'site' && maxChars ? Number(maxChars) : null;
      const message = await api.generateMessage(card.row.id, format, limit, wishes);
      if (!alive.current) return;
      if (onScreen.current === format) setDraft(message);
      await onReload();
    } catch (e) {
      if (alive.current && onScreen.current === format) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const fullText = draft ? (draft.subject ? `${draft.subject}\n\n${draft.text}` : draft.text) : '';

  return (
    <div className="messages">
      <div className="segmented">
        {(Object.keys(MESSAGE_FORMAT_LABEL) as MessageFormat[]).map((f) => (
          <button key={f} className={f === format ? 'active' : ''} onClick={() => setFormat(f)}>
            {MESSAGE_FORMAT_LABEL[f]}
            {card.messages.some((m) => m.format === f) && ' ✓'}
          </button>
        ))}
      </div>
      <textarea
        rows={2}
        placeholder="Пожелания — необязательно: акценты, что опустить, оговорка о пробеле. Ваши слова важнее анализа."
        value={wishes}
        onChange={(e) => setWishes(e.target.value)}
      />
      <div className="row-gap">
        {format === 'site' && (
          <label className="inline-number">
            Максимум символов
            <input value={maxChars} inputMode="numeric" onChange={(e) => setMaxChars(e.target.value.replace(/\D/g, ''))} />
          </label>
        )}
        <button className="primary" disabled={writing || (format === 'site' && !maxChars)} onClick={generate}>
          {writing ? 'Пишется письмо…' : draft ? 'Перегенерировать' : 'Сгенерировать'}
        </button>
      </div>
      {writing && <p className="muted small">Можно открыть следующую вакансию — в списке загорится огонёк, когда письмо будет готово.</p>}
      {error && <p className="warn-text">{error}</p>}
      {draft && (
        <div className="message-draft">
          {format === 'email' && (
            <input
              className="subject"
              value={draft.subject ?? ''}
              placeholder="Тема"
              onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
              onBlur={() => api.saveMessage(card.row.id, format, draft.text, draft.subject).then(onReload)}
            />
          )}
          <textarea
            rows={12}
            value={draft.text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            onBlur={() => api.saveMessage(card.row.id, format, draft.text, draft.subject).then(onReload)}
          />
          {draft.stories.length > 0 && (
            <p className="muted small" title="Истории из списка историй; другой выбор — пожеланием: «возьми PR-08 вместо PR-01»">
              Истории: {draft.stories.join(' · ')}
            </p>
          )}
          {draft.gaps.length > 0 && (
            <p className="warn-text small" title="Опыта нет — или история не записана: тогда расскажите о ней агенту">
              Нет истории под: {draft.gaps.join(' · ')} ·{' '}
              <button className="link" onClick={() => onChat(`Расскажу про опыт под «${draft.gaps.join('», «')}»: `)}>
                Рассказать про этот опыт
              </button>
            </p>
          )}
          <div className="row-gap">
            <span className={draft.maxChars && draft.text.length > draft.maxChars ? 'warn-text small' : 'muted small'}>
              {draft.text.length}
              {draft.maxChars ? ` / ${draft.maxChars}` : ''} символов
            </span>
            <span className="spacer" />
            <button
              onClick={async () => {
                await navigator.clipboard.writeText(fullText);
                setCopied(true);
              }}
            >
              {copied ? 'Скопировано' : 'Скопировать'}
            </button>
            <button
              onClick={async () => {
                await navigator.clipboard.writeText(fullText);
                setCopied(true);
                window.open(card.row.url, '_blank', 'noreferrer');
              }}
            >
              Скопировать и открыть вакансию
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** «Ваш отклик» (CR-05): без ответа, канал, контакты, «написать ещё одному рекрутеру» (TP-5a), сохранённые сообщения. */
function YourApplication({ card, onReload, onChanged, onChat }: { card: VacancyCard; onReload: () => Promise<void>; onChanged: () => void; onChat: (prefill: string) => void }) {
  const { row } = card;
  const [adding, setAdding] = useState(false);
  const [contact, setContact] = useState<ContactInput>({ type: 'telegram', value: '', name: '' });
  const [error, setError] = useState<string | null>(null);
  const days = row.lastContactAt ? daysSince(row.lastContactAt) : null;
  const [resumeSummary, setResumeSummary] = useState('');
  const canMessage = isPositiveVerdict(row.verdict);
  // Открыта вкладка последнего сохранённого сообщения — скорее всего, того, что ушло с откликом.
  const lastFormat: MessageFormat = [...card.messages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.format ?? 'email';

  return (
    <section className="panel">
      <h3>Ваш отклик</h3>
      <div className="row-gap">
        <label>
          Статус{' '}
          <select
            value={row.status}
            onChange={async (e) => {
              await api.setStatus(row.id, e.target.value as VacancyStatus);
              await onReload();
              onChanged();
            }}
          >
            {AFTER_APPLY_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        {row.status === 'applied' && days !== null && (
          <span className={days >= 7 ? 'warn-text' : 'muted'}>
            без ответа {days} дн.{days >= 7 && ' — пора написать ещё раз'}
          </span>
        )}
        {row.channel && <span className="muted">публикатор: {CHANNEL_LABEL[row.channel]}</span>}
      </div>
      <ul className="contact-list">
        {card.contacts.map((c) => (
          <li key={c.id}>
            {CONTACT_TYPE_LABEL[c.type]}: {c.value}
            {c.name && ` (${c.name})`} <span className="muted small">· {formatTime(c.createdAt)}</span>
          </li>
        ))}
      </ul>
      {adding ? (
        <div>
          <ContactsEditor contacts={[contact]} onChange={([c]) => setContact(c)} />
          <div className="row-gap">
            <button
              className="primary"
              disabled={!contact.value.trim()}
              onClick={async () => {
                try {
                  await api.addContact(row.id, contact);
                  setAdding(false);
                  setContact({ type: 'telegram', value: '', name: '' });
                  await onReload();
                  onChanged();
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              Добавить — написал ещё одному рекрутеру
            </button>
            <button className="quiet" onClick={() => setAdding(false)}>
              Отмена
            </button>
          </div>
        </div>
      ) : (
        <button onClick={() => setAdding(true)}>Написать ещё одному рекрутеру</button>
      )}
      {error && <p className="warn-text">{error}</p>}
      {canMessage ? (
        // После отклика — те же вкладки, что до него: сохранённое на месте, можно перегенерировать (CR-05).
        <Fold id="sent-messages" title="Сообщения" summary={messageSummary(card)} closed>
          <Messages key={`messages-${row.id}`} card={card} initial={lastFormat} onReload={onReload} onChat={onChat} />
        </Fold>
      ) : card.messages.length > 0 && (
        <details>
          <summary>Сохранённые сообщения ({card.messages.length})</summary>
          {card.messages.map((m) => (
            <div key={m.format} className="saved-message">
              <div className="row-gap">
                <strong>{MESSAGE_FORMAT_LABEL[m.format]}</strong>
                <span className="spacer" />
                <button className="quiet" onClick={() => navigator.clipboard.writeText(m.subject ? `${m.subject}\n\n${m.text}` : m.text)}>
                  Скопировать
                </button>
              </div>
              {m.subject && <p className="muted">Тема: {m.subject}</p>}
              <pre>{m.text}</pre>
            </div>
          ))}
        </details>
      )}
      <Fold id="resume" title="Резюме" summary={resumeSummary}>
        <ResumeBlock key={`resume-${row.id}`} card={card} onChat={onChat} onSummary={setResumeSummary} />
      </Fold>
    </section>
  );
}

const ASSESSMENT_ORDER = ['condition', 'other_profession', 'far', 'near', 'covered'];

function Analysis({ card, expanded }: { card: VacancyCard; expanded: boolean }) {
  const { row, details } = card;
  if (row.analysisError) return <p className="warn-text">Ошибка анализа: {row.analysisError}</p>;
  const assessmentOf = (r: Reason) => r.assessment ?? levelToAssessment(r);
  const reasons = [...row.reasons].sort((a, b) => ASSESSMENT_ORDER.indexOf(assessmentOf(a)) - ASSESSMENT_ORDER.indexOf(assessmentOf(b)));
  const facts = details?.facts;
  return (
    <section>
      {details?.summary && <p className="summary">{details.summary}</p>}
      <HintFacts hints={card.hints} />
      {facts && (
        <dl className="facts">
          <Fact label="Формат" value={FACT_LABEL[facts.workFormat ?? ''] ?? facts.workFormat} />
          <Fact label="Страна" value={facts.country} />
          <Fact label="Удалёнка только из" value={facts.remoteRestriction} />
          <Fact label="Релокация" value={FACT_LABEL[facts.relocation ?? ''] ?? facts.relocation} />
          <Fact label="Грейд" value={FACT_LABEL[facts.grade ?? ''] ?? facts.grade} />
          <Fact label="Зарплата" value={facts.salary} />
          <Fact label="Роль" value={FACT_LABEL[facts.roleType ?? ''] ?? facts.roleType} />
          <Fact label="Публикатор" value={FACT_LABEL[facts.publisher ?? ''] ?? facts.publisher} />
          <Fact label="Клиент агентства" value={facts.agencyClient} />
          <Fact label="Контакт" value={facts.contact} />
        </dl>
      )}
      {reasons.length > 0 && (
        // Пока открыт чат — раскрыто: соискатель говорит про конкретные строки (ADR 0012).
        <details open={expanded || undefined}>
          <summary>Требования и оценка ({reasons.length})</summary>
          <table className="requirements">
            <tbody>
              {reasons.map((r, i) => (
                <tr key={i}>
                  <td>
                    {/* 06 MR-14, 08 UX-15: отказ по условию без цитаты из текста показан как оговорка с пометкой. */}
                    <span className={`badge ${r.uncounted ? 'near' : assessmentOf(r)}`}>{ASSESSMENT_LABEL[assessmentOf(r)]}</span>
                    {r.uncounted && <div className="warn-text small">без цитаты — не засчитано</div>}
                    {r.mandatory === false && <div className="muted small">желательно</div>}
                    {r.needsCaveat && <div className="warn-text small">нужна оговорка</div>}
                  </td>
                  <td>«{r.quote}»</td>
                  <td>
                    {r.rationale ?? r.requirement}
                    {r.assessment && <div className="muted small">{r.mapEntry ? `карта: ${r.mapEntry}` : 'оценено агентом'}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      {details && details.mapProposals.length > 0 && (
        <details>
          <summary>Предложения в карту близости ({details.mapProposals.length})</summary>
          <ul>
            {details.mapProposals.map((p, i) => (
              <li key={i}>
                {p.subject} [{p.kind}] — {FACT_LABEL[p.level] ?? p.level}: {p.evidence}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** Подсказки hirify — как есть, по-русски где знаем значение (ADR 0004, пересмотр: агент их не извлекает). */
function HintFacts({ hints }: { hints: Record<string, unknown> | null }) {
  if (!hints) return null;
  const list = (value: unknown) => (Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : null);
  const salary = (value: unknown) => {
    if (!value || typeof value !== 'object') return null;
    const s = value as Record<string, unknown>;
    const from = s.from ?? s.min ?? s.salary_from;
    const to = s.to ?? s.max ?? s.salary_to;
    const range = [from, to].filter((x) => x !== null && x !== undefined).join('–');
    return range ? `${range} ${s.currency ?? ''}${s.period ? ` / ${s.period}` : ''}${s.gross === true ? ', до налогов' : ''}`.trim() : JSON.stringify(value);
  };
  return (
    <dl className="facts">
      <Fact label="Формат" value={list(hints.work_format)} />
      <Fact label="Удалёнка" value={list(hints.remote_type)} />
      <Fact label="Регионы" value={list(hints.regions)} />
      <Fact label="Города" value={list(hints.cities)} />
      <Fact label="Грейд" value={list(hints.grades)} />
      <Fact label="Зарплата" value={salary(hints.salary)} />
      <Fact label="Язык вакансии" value={list(hints.vacancy_language)} />
      <Fact label="Английский" value={list(hints.english_level)} />
    </dl>
  );
}

/** Значения полей разбора — по-русски. */
const FACT_LABEL: Record<string, string> = {
  remote: 'удалёнка',
  hybrid: 'гибрид',
  office: 'офис',
  relocation: 'релокация',
  yes: 'да',
  no: 'нет',
  junior: 'Junior',
  middle: 'Middle',
  senior: 'Senior',
  lead: 'Lead',
  other_profession: 'другая профессия',
  employer: 'работодатель',
  agency: 'агентство',
  have: 'есть',
  near: 'близко',
  far: 'далеко',
};

function Fact({ label, value }: { label: string; value: string | null }) {
  if (!value || value === 'unknown') return null;
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}

const MARK: Record<string, { cls: string; icon: string }> = {
  covered: { cls: 'hl-covered', icon: '✓' },
  caveat: { cls: 'hl-weak', icon: '!' },
  refusal: { cls: 'hl-strong', icon: '✕' },
};

function Legend() {
  return (
    <p className="legend small">
      <span className="hl-covered">✓ покрыто</span> <span className="hl-weak">! оговорка</span>{' '}
      <span className="hl-strong">✕ отказ</span>
      <span className="muted"> · обоснование — при наведении</span>
    </p>
  );
}

/** Полный текст вакансии с подсветкой требований из анализа (08 раздел 3, MR-08, UX-15). */
function HighlightedText({ text, reasons }: { text: string; reasons: Reason[] }) {
  const segments = useMemo(() => highlight(text, reasons), [text, reasons]);
  return (
    <div className="vacancy-text">
      {segments.map((s, i) => {
        if (!s.reason) return <span key={i}>{s.text}</span>;
        const mark = MARK[s.reason.level];
        const title = `${ASSESSMENT_LABEL[s.reason.assessment ?? levelToAssessment(s.reason)]}${
          s.reason.mandatory === false ? ' (желательно)' : ''
        }: ${s.reason.rationale ?? s.reason.requirement}`;
        return (
          <mark key={i} className={mark.cls} title={title}>
            <span className="hl-icon">{mark.icon}</span>
            {s.text}
          </mark>
        );
      })}
    </div>
  );
}

/** История статусов и контактов (ST-02); ручная правка — в «Ваш отклик» или здесь для решений до отклика (ST-03). */
function History({ card, onChanged }: { card: VacancyCard; onChanged: () => void }) {
  return (
    <details className="history">
      <summary>История ({card.history.length})</summary>
      <ul>
        {card.history.map((h, i) => (
          <li key={i}>
            <span className="muted small">{formatTime(h.at)}</span> {STATUS_LABEL[h.status]}
            {h.note && ` — ${h.note}`}
            <span className="muted small"> · {h.actor === 'system' ? 'система' : 'вы'}</span>
          </li>
        ))}
      </ul>
      {!AFTER_APPLY_STATUSES.includes(card.row.status) && (
        <label className="small">
          Поставить статус вручную{' '}
          <select
            value=""
            onChange={async (e) => {
              if (!e.target.value) return;
              await api.setStatus(card.row.id, e.target.value as VacancyStatus);
              onChanged();
            }}
          >
            <option value="">—</option>
            {(['to_decide', 'skipped', ...AFTER_APPLY_STATUSES] as VacancyStatus[])
              .filter((s) => s !== card.row.status)
              .map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
          </select>
        </label>
      )}
    </details>
  );
}
