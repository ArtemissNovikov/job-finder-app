import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  ApplyWarning,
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
  RECHECK_STATUSES,
  STATUS_LABEL,
  companyLabel,
  contactCompany,
  isPositiveVerdict,
  staleText,
  standingVerdict,
} from '../shared/types.ts';
import { daysSince } from '../shared/time.ts';
import { oneOf, record } from '../shared/read.ts';
import type { ContactInput, Done } from './api.ts';
import { api } from './api.ts';
import { highlight } from './highlight.ts';
import { linkedinSearchLinks } from './linkedin.ts';
import type { ToastData } from './common.tsx';
import { Interrupted, StatusBadge, VerdictBadge, formatTime, keysOf, levelToAssessment, sourceLabel, statusSet, useBack, useFailure, useLoaded, useOnce } from './common.tsx';
import { useMessageEdit } from './drafts.ts';
import { CardInterviews, InterviewReview } from './Interviews.tsx';
import { ResumeBlock } from './Resume.tsx';
import type { Settings } from '../shared/types.ts';

interface CardProps {
  id: number;
  rows: VacancyRow[];
  onOpen: (id: number | null) => void;
  onStay: () => () => boolean;
  onChanged: () => void;
  onToast: (toast: ToastData) => void;
  version: string;
  chatOpen: boolean;
  settings: Settings;
  onChat: (prefill: string) => void;
}

export function Card({ id, rows, onOpen, onStay, onChanged, onToast, version, chatOpen, settings, onChat }: CardProps) {
  const [card, setCard] = useState<VacancyCard | null>(null);
  const { error, setError, fail, alive } = useFailure(`«${card?.row.title ?? ''}»`);
  const [unloaded, setUnloaded] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'apply'>('view');
  const [picked, setPicked] = useState<ContactInput[]>([]);
  const [reviewOf, setReviewOf] = useState<number | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const scrollToApply = useRef(false);
  const toggleApply = () => {
    if (mode === 'apply') return setMode('view');
    scrollToApply.current = true;
    setMode('apply');
  };
  // Прокрутка — после отрисовки: иначе браузер подвинет страницу, удерживая текст на месте.
  useEffect(() => {
    if (mode !== 'apply' || !scrollToApply.current) return;
    scrollToApply.current = false;
    cardRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [mode]);

  const load = useCallback(
    async (first = false) => {
      try {
        const next = await api.card(id);
        setCard(next);
        setUnloaded(null);
        const waiting = next.row.working.includes('message') || next.row.ready === 'message';
        if (first && waiting && !AFTER_APPLY_STATUSES.includes(next.row.status)) setMode('apply');
        if (first || next.row.ready) api.seen(id).then(onChanged, () => undefined);
      } catch (e) {
        setUnloaded(e instanceof Error ? e.message : String(e));
      }
    },
    [id],
  );

  useEffect(() => {
    void load(!card);
  }, [version]);

  const index = rows.findIndex((r) => r.id === id);
  const goNext = () => {
    const rest = rows.filter((r) => r.id !== id);
    const after = rest.slice(Math.max(0, index));
    const next = after.find((r) => !r.seen) ?? rest.find((r) => !r.seen) ?? after[0] ?? null;
    onOpen(next ? next.id : null);
  };

  const [, once] = useOnce();
  const decided = ({ event }: Done, text: string) => {
    onChanged();
    onToast({
      text,
      undo: async () => {
        const still = onStay();
        await api.undo(id, event);
        onChanged();
        if (still()) onOpen(id);
      },
    });
    if (alive.current) goNext();
  };
  const act = (action: () => Promise<Done>, text: string) =>
    once(async () => {
      setError(null);
      try {
        decided(await action(), text);
      } catch (e) {
        fail(e);
      }
    });

  const undoable = (text: string, { event }: Done) => onToast({ text, undo: () => api.undo(id, event).then(onChanged) });

  if (unloaded && !card) return <aside className="card"><p className="warn-text">{unloaded}</p></aside>;
  if (!card) return <aside className="card"><p className="muted">Загрузка…</p></aside>;

  const { row } = card;
  const canMessage = isPositiveVerdict(standingVerdict(row));
  const applied = AFTER_APPLY_STATUSES.includes(row.status);
  const failed = row.analysisError && !card.rechecking && RECHECK_STATUSES.includes(row.status);
  const again = failed ? 'Оценки нет: анализ не прошёл' : card.stale.length > 0 && staleText(card.stale);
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
          {companyLabel(row) ?? 'Компания неизвестна'} · {sourceLabel(row.sourceId)} · <StatusBadge status={row.status} />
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
          {row.status !== 'new' && (
            <button className={chatOpen ? 'active' : undefined} onClick={() => onChat('')}>
              Агент
            </button>
          )}
          <a className="button" href={row.url} target="_blank" rel="noreferrer">
            Открыть в источнике
          </a>
        </div>
        {(error ?? unloaded) && <p className="warn-text">{error ?? unloaded}</p>}
      </header>

      <div className="card-body">
        {card.rechecking && <p className="banner">Вакансия в очереди на перепроверку — вердикт обновится после анализа.</p>}
        <Interrupted row={row} onForget={() => (load(), onChanged())} />
        {again && (
          <p className="banner warn">
            {again} ·{' '}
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
            onApplied={(done) => decided(done, 'Отклик отмечен')}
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

        {applied && <YourApplication card={card} onReload={() => load()} onChanged={onChanged} onDone={undoable} onChat={onChat} />}

        {(row.status === 'to_decide' || row.status === 'skipped' || applied) && (
          <People
            key={`people-${id}`}
            card={card}
            applied={applied}
            managerQueries={settings.role.hiringManagerQueries}
            onPick={async (contact) => {
              if (applied) {
                await once(async () => {
                  const warnings = await api.applyCheck(id, [contact]).then(
                    (list) => list.filter((w) => w.kind === 'contact').map((w) => w.text),
                    (e: unknown) => [notChecked(e)],
                  );
                  const done = await api.addContact(id, contact);
                  await load();
                  onChanged();
                  undoable([`Добавлен контакт: ${contact.value}.`, ...warnings.map((text) => `⚠ ${text}`)].join(' '), done);
                });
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

        <History card={card} onChanged={() => (load(), onChanged())} onDone={undoable} />
      </div>
    </aside>
  );
}

function guessContactType(value: string): ContactType {
  const v = value.toLowerCase();
  if (v.includes('linkedin')) return 'linkedin';
  if (v.startsWith('@') || v.includes('t.me/') || v.includes('telegram')) return 'telegram';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return 'email';
  if (/^\+?[\d\s()-]{7,}$/.test(v)) return 'phone';
  return 'other';
}

const notChecked = (e: unknown) => `Не проверено, писали ли вы этому контакту и в эту компанию раньше: ${e instanceof Error ? e.message : String(e)}`;

function useApplyCheck(id: number, contacts: ContactInput[], known: ApplyWarning[]) {
  const [warnings, setWarnings] = useState(known);
  const [why, setWhy] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  const recheck = () => setAgain((n) => n + 1);
  useBack(recheck);
  useEffect(() => {
    let latest = true;
    const timer = setTimeout(() => {
      api.applyCheck(id, contacts).then(
        (next) => latest && (setWarnings(next), setWhy(null)),
        (e: unknown) => latest && setWhy(notChecked(e)),
      );
    }, 400);
    return () => {
      latest = false;
      clearTimeout(timer);
    };
  }, [contacts, id, again]);
  const unchecked = why !== null && (
    <p className="warn-text small">
      {why}.{' '}
      <button className="link" onClick={recheck}>
        Повторить
      </button>
    </p>
  );
  return { warnings, unchecked };
}

function ApplyFlow(props: {
  card: VacancyCard;
  canMessage: boolean;
  picked: ContactInput[];
  onReload: () => Promise<void>;
  onChat: (prefill: string) => void;
  onApplied: (done: Done) => void;
}) {
  const { card } = props;
  const factsContact = card.details?.facts?.contact ?? null;
  const [contacts, setContacts] = useState<ContactInput[]>(
    factsContact ? [{ type: guessContactType(factsContact), value: factsContact, name: '' }] : [{ type: 'telegram', value: '', name: '' }],
  );

  useEffect(() => {
    if (props.picked.length === 0) return;
    setContacts((list) => {
      const filled = list.filter((c) => c.value.trim());
      const fresh = props.picked.filter((p) => !filled.some((c) => c.value === p.value));
      return [...filled, ...fresh];
    });
  }, [props.picked]);
  const { warnings, unchecked } = useApplyCheck(card.row.id, contacts, card.warnings);
  const [busy, once] = useOnce();
  const { error, setError, fail } = useFailure(`Отклик не отмечен: «${card.row.title}»`);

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
            <ResumeBlock card={card} autoStart onChat={props.onChat} onSummary={setResumeSummary} />
          </Fold>
        </li>
        <li>
          <strong>Кому написали</strong>
          <ContactsEditor contacts={contacts} onChange={setContacts} />
          {warnings.map((w, i) => (
            <p key={i} className="warn-text small">
              ⚠ {w.text}
            </p>
          ))}
          {unchecked}
        </li>
      </ol>
      {error && <p className="warn-text">{error}</p>}
      <button
        className="primary"
        disabled={busy}
        onClick={() =>
          once(async () => {
            setError(null);
            try {
              props.onApplied(await api.apply(card.row.id, contacts.filter((c) => c.value.trim())));
            } catch (e) {
              fail(e);
            }
          })
        }
      >
        Я откликнулся
      </button>
    </section>
  );
}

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
    } catch {}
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

function People(props: { card: VacancyCard; applied: boolean; managerQueries: string[]; onPick: (contact: ContactInput) => void }) {
  const { card } = props;
  const [busy, setBusy] = useState(false);
  const { error, setError, fail } = useFailure(`Поиск контактов: «${card.row.title}»`);
  const company = contactCompany(card);

  const searching = busy || card.row.working.includes('contacts');
  const { data: people, setData: setPeople, failed } = useLoaded('Кому написать', () => api.people(card.row.id), `${card.row.id}-${card.row.working.includes('contacts')}`);

  const search = async () => {
    setBusy(true);
    setError(null);
    try {
      setPeople(await api.searchPeople(card.row.id));
    } catch (e) {
      fail(e);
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
      {failed}
      {!people && !failed && company && !searching && (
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
  const { linkedinUrl, email, telegram } = p;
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
        {linkedinUrl && <button onClick={() => pick('linkedin', linkedinUrl)}>{verb}: LinkedIn</button>}
        {email && <button onClick={() => pick('email', email)}>{verb}: почта</button>}
        {telegram && <button onClick={() => pick('telegram', telegram)}>{verb}: Telegram</button>}
      </div>
    </li>
  );
}

const CONTACT_TYPES = keysOf(CONTACT_TYPE_LABEL);

function ContactsEditor({ contacts, onChange }: { contacts: ContactInput[]; onChange: (c: ContactInput[]) => void }) {
  const update = (i: number, patch: Partial<ContactInput>) => onChange(contacts.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="contacts-editor">
      {contacts.map((c, i) => (
        <div key={i} className="row-gap">
          <select value={c.type} onChange={(e) => update(i, { type: oneOf(CONTACT_TYPES, e.target.value) ?? c.type })}>
            {CONTACT_TYPES.map((t) => (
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

const generating = new Map<number, MessageFormat>();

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
  const written = useMessageEdit(card.row.id, saved, format, onReload);
  const draft = written.message;
  const [busy, setBusy] = useState(false);
  const { error, setError, fail, alive } = useFailure(`Письмо не написано: «${card.row.title}»`);
  const [copied, setCopied] = useState(false);
  const writing = busy || card.row.working.includes('message');
  const locked = writing && (generating.get(card.row.id) ?? format) === format;

  useEffect(() => {
    setCopied(false);
    setError(null);
    if (format === 'site' && saved?.maxChars) setMaxChars((current) => current || String(saved.maxChars));
  }, [format, saved?.updatedAt]);

  const generate = async () => {
    setBusy(true);
    setError(null);
    generating.set(card.row.id, format);
    try {
      const limit = format === 'site' && maxChars ? Number(maxChars) : null;
      await api.generateMessage(card.row.id, format, limit, wishes);
      if (alive.current) await onReload();
    } catch (e) {
      fail(e);
    } finally {
      generating.delete(card.row.id);
      if (alive.current) setBusy(false);
    }
  };

  const fullText = draft ? (draft.subject ? `${draft.subject}\n\n${draft.text}` : draft.text) : '';

  return (
    <div className="messages">
      <div className="segmented">
        {keysOf(MESSAGE_FORMAT_LABEL).map((f) => (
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
              readOnly={locked}
              onChange={(e) => written.change({ subject: e.target.value })}
              onFocus={written.onFocus}
              onBlur={written.onBlur}
            />
          )}
          <textarea
            rows={12}
            value={draft.text}
            readOnly={locked}
            onChange={(e) => written.change({ text: e.target.value })}
            onFocus={written.onFocus}
            onBlur={written.onBlur}
          />
          {written.failed && (
            <p className="warn-text small">
              Правка не сохранена ·{' '}
              <button className="link" onClick={written.save}>
                Сохранить ещё раз
              </button>
            </p>
          )}
          {written.lost && (
            <p className="warn-text small" title={written.lost.text}>
              Письмо написано заново, а ваша прежняя правка не сохранилась ·{' '}
              <button className="link" onClick={written.restore}>
                Вернуть мою правку
              </button>{' '}
              ·{' '}
              <button className="link" onClick={written.forget}>
                Забыть её
              </button>
            </p>
          )}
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

function YourApplication({ card, onReload, onChanged, onDone, onChat }: { card: VacancyCard; onReload: () => Promise<void>; onChanged: () => void; onDone: (text: string, done: Done) => void; onChat: (prefill: string) => void }) {
  const { row } = card;
  const [adding, setAdding] = useState(false);
  const [contact, setContact] = useState<ContactInput>({ type: 'telegram', value: '', name: '' });
  const written = useMemo(() => [contact], [contact]);
  const { warnings, unchecked } = useApplyCheck(row.id, written, []);
  const repeated = warnings.filter((w) => w.kind === 'contact');
  const { error, setError, fail } = useFailure(`Контакт не добавлен: «${row.title}»`);
  const [saving, once] = useOnce();
  const days = row.lastContactAt ? daysSince(row.lastContactAt) : null;
  const [resumeSummary, setResumeSummary] = useState('');
  const canMessage = isPositiveVerdict(standingVerdict(row));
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
              const status = oneOf(AFTER_APPLY_STATUSES, e.target.value);
              if (!status) return;
              const done = await api.setStatus(row.id, status);
              await onReload();
              onChanged();
              onDone(statusSet(row, status), done);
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
          {repeated.map((w, i) => (
            <p key={i} className="warn-text small">
              ⚠ {w.text}
            </p>
          ))}
          {unchecked}
          <div className="row-gap">
            <button
              className="primary"
              disabled={!contact.value.trim() || saving}
              onClick={() =>
                once(async () => {
                  setError(null);
                  try {
                    const done = await api.addContact(row.id, contact);
                    setAdding(false);
                    setContact({ type: 'telegram', value: '', name: '' });
                    await onReload();
                    onChanged();
                    onDone(`Добавлен контакт: ${contact.value}`, done);
                  } catch (e) {
                    fail(e);
                  }
                })
              }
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
        <details open={expanded || undefined}>
          <summary>Требования и оценка ({reasons.length})</summary>
          <table className="requirements">
            <tbody>
              {reasons.map((r, i) => (
                <tr key={i}>
                  <td>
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

const scalar = (value: unknown): string | number | null => (typeof value === 'string' || typeof value === 'number' ? value : null);

function HintFacts({ hints }: { hints: Record<string, unknown> | null }) {
  if (!hints) return null;
  const list = (value: unknown) => (Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : null);
  const salary = (value: unknown) => {
    if (!value || typeof value !== 'object') return null;
    const s = record(value);
    const from = scalar(s.from ?? s.min ?? s.salary_from);
    const to = scalar(s.to ?? s.max ?? s.salary_to);
    const period = scalar(s.period);
    const range = [from, to].filter((x) => x !== null).join('–');
    return range ? `${range} ${scalar(s.currency) ?? ''}${period ? ` / ${period}` : ''}${s.gross === true ? ', до налогов' : ''}`.trim() : JSON.stringify(value);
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

const MANUAL_STATUSES: VacancyStatus[] = ['to_decide', 'skipped', ...AFTER_APPLY_STATUSES];

function History({ card, onChanged, onDone }: { card: VacancyCard; onChanged: () => void; onDone: (text: string, done: Done) => void }) {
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
              const status = oneOf(MANUAL_STATUSES, e.target.value);
              if (!status) return;
              const done = await api.setStatus(card.row.id, status);
              onChanged();
              onDone(statusSet(card.row, status), done);
            }}
          >
            <option value="">—</option>
            {MANUAL_STATUSES.filter((s) => s !== card.row.status).map((s) => (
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
