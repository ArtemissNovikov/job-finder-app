import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { STYLE_PRESETS, styleCss } from '../shared/resume-style.ts';
import type { ResumeStyle } from '../shared/resume-style.ts';
import type { Settings, VacancyCard } from '../shared/types.ts';
import { HEADER_FIELDS, RESUME_LABEL, RESUME_LANGS, summaryWarnings, trimOne } from '../shared/resume.ts';
import type { ResumeDoc, ResumeHeader, ResumeLang, ResumeView } from '../shared/resume.ts';
import { api } from './api.ts';
import { MOD } from './common.tsx';

// Резюме под вакансию (08 TP-3b, 19, ADR 0015): документ в две страницы — тот же, что уйдёт в PDF;
// блок «Резюме» в шаге отклика и в «Ваш отклик» со всеми состояниями; форма «Шапка резюме».

/** Текст, который в редакторе правится на месте (RV-08). */
function Editable(props: { value: string; editable: boolean; onChange: (v: string) => void; className?: string; tag?: 'span' | 'div' | 'li' }) {
  const Tag = props.tag ?? 'span';
  if (!props.editable) return <Tag className={props.className}>{props.value}</Tag>;
  return (
    <Tag
      className={`${props.className ?? ''} editable`}
      contentEditable
      suppressContentEditableWarning
      onBlur={(e) => {
        const next = (e.currentTarget.textContent ?? '').trim();
        if (next !== props.value) props.onChange(next);
      }}
    >
      {props.value}
    </Tag>
  );
}

/** Документ резюме: первая страница — шапка, сводка, весь опыт; вторая — навыки, языки, образование (19 RS-02, RS-03). */
export function ResumeDocument(props: {
  doc: ResumeDoc;
  header: ResumeHeader | null;
  lang: ResumeLang;
  /** Оформление (19 RS-19); нет — «Классическое». */
  style?: ResumeStyle;
  editable?: boolean;
  onChange?: (doc: ResumeDoc) => void;
  onOverflow?: (overflow: boolean, pages: { first: boolean; second: boolean }) => void;
}) {
  const { doc, header, lang } = props;
  const style = props.style ?? STYLE_PRESETS.classic;
  const flow = style.layout === 'flow';
  const css = styleCss(style);
  const t = RESUME_LABEL[lang];
  const editable = !!props.editable;
  const set = (next: ResumeDoc) => props.onChange?.(next);
  const page1 = useRef<HTMLDivElement>(null);
  const page2 = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const onOverflow = props.onOverflow;
  const contacts = header ? [header.city, header.email, header.phone, header.linkedin, header.telegram && `Telegram: ${header.telegram}`, header.availability].filter(Boolean) : [];

  // Блоки листа по порядку (ADR 0015, дополнение 2026-11-18): заголовок раздела — вместе со следующим блоком, место работы — целиком.
  const blocks = (live: boolean): { key: string; node: ReactNode }[] => {
    const ed = live && editable;
    const list: { key: string; node: ReactNode }[] = [
      {
        key: 'head',
        node: (
          <>
            <div className="r-name">{header?.name || '—'}</div>
            <div className="r-contacts">{contacts.join('  ·  ')}</div>
          </>
        ),
      },
      {
        key: 'summary',
        node: (
          <>
            <div className="r-section">{t.summary}</div>
            <Editable tag="div" className="r-summary" value={doc.summary} editable={ed} onChange={(summary) => set({ ...doc, summary })} />
          </>
        ),
      },
    ];
    doc.places.forEach((p, i) => {
      const place = (patch: Partial<typeof p>) => set({ ...doc, places: doc.places.map((x, k) => (k === i ? { ...x, ...patch } : x)) });
      list.push({
        key: `place-${i}`,
        node: (
          <>
            {i === 0 && <div className="r-section">{t.experience}</div>}
            <div className="r-place">
              <Editable tag="div" className="r-title" value={p.title} editable={ed} onChange={(title) => place({ title })} />
              <div className="r-company">
                <span>
                  {p.company}
                  {p.domain && ' · '}
                  <Editable value={p.domain} editable={ed} onChange={(domain) => place({ domain })} />
                </span>
                <span className="r-dates">{p.dates}</span>
              </div>
              <ul>
                {p.bullets.map((b, k) => (
                  <Editable
                    key={k}
                    tag="li"
                    value={b}
                    editable={ed}
                    onChange={(v) => place({ bullets: v ? p.bullets.map((x, j) => (j === k ? v : x)) : p.bullets.filter((_, j) => j !== k) })}
                  />
                ))}
              </ul>
            </div>
          </>
        ),
      });
    });
    doc.skills.forEach((g, i) =>
      list.push({
        key: `skills-${i}`,
        node: (
          <>
            {i === 0 && <div className="r-section">{t.skills}</div>}
            <div className="r-skills">
              <div className="r-group">{g.group}:</div>
              <Editable
                tag="div"
                value={g.items.join(', ')}
                editable={ed}
                onChange={(v) => set({ ...doc, skills: doc.skills.map((x, k) => (k === i ? { ...x, items: v.split(',').map((s) => s.trim()).filter(Boolean) } : x)) })}
              />
            </div>
          </>
        ),
      }),
    );
    if (doc.languages) list.push({ key: 'languages', node: <><div className="r-section">{t.languages}</div><div>{doc.languages}</div></> });
    if (doc.education) list.push({ key: 'education', node: <><div className="r-section">{t.education}</div><div className="r-education">{doc.education}</div></> });
    return list;
  };
  const live = blocks(true);
  // «Опыт на первой странице» (19 RS-03): первая страница — шапка, сводка и места работы; иначе — сколько поместится.
  const experienceEnd = 2 + doc.places.length;
  const [split, setSplit] = useState(experienceEnd);
  const cut = flow ? Math.min(split, live.length) : experienceEnd;

  useLayoutEffect(() => {
    if (flow && measure.current && page1.current) {
      // Высота блоков — на невидимом листе без ограничения высоты; переносим целыми блоками.
      const pad = getComputedStyle(page1.current);
      const room = page1.current.clientHeight - parseFloat(pad.paddingTop) - parseFloat(pad.paddingBottom);
      const top = parseFloat(getComputedStyle(measure.current).paddingTop);
      const kids = [...measure.current.children] as HTMLElement[];
      let next = kids.length;
      for (let i = 0; i < kids.length; i++) {
        if (kids[i].offsetTop + kids[i].offsetHeight - top > room) {
          next = Math.max(1, i);
          break;
        }
      }
      if (next !== split) return setSplit(next);
    }
    // Помещается ли (RS-03, RS-04): содержимое страницы против её высоты — та же проверка, что сделает вёрстка (ADR 0015).
    const over = (el: HTMLDivElement | null) => !!el && el.scrollHeight > el.clientHeight + 1;
    const first = over(page1.current);
    const second = over(page2.current);
    onOverflow?.(first || second, { first, second });
  });

  return (
    <div className={['resume-doc', ...css.classes].join(' ')} style={css.vars as CSSProperties}>
      <div className="resume-page" ref={page1}>
        {live.slice(0, cut).map((b) => (
          <div className="r-block" key={b.key}>
            {b.node}
          </div>
        ))}
      </div>
      {/* «Сплошным потоком» всё поместилось на первую — второй страницы нет, ни в превью, ни в PDF. */}
      {(!flow || cut < live.length) && (
        <div className="resume-page" ref={page2}>
          {live.slice(cut).map((b) => (
            <div className="r-block" key={b.key}>
              {b.node}
            </div>
          ))}
        </div>
      )}
      {flow && (
        <div className="resume-page resume-measure" ref={measure} aria-hidden>
          {blocks(false).map((b) => (
            <div className="r-block" key={b.key}>
              {b.node}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const date = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
const LANG_NAME: Record<ResumeLang, string> = { en: 'английский', ru: 'русский' };

/** Строка состояния для свёрнутого раздела «Резюме» (08 TP-3b). */
function summaryOf(view: ResumeView | null): string {
  if (!view) return '';
  switch (view.status) {
    case 'not_applicable':
      return 'только для мэтча и слабого гэпа';
    case 'missing':
      return 'не хватает данных';
    case 'none':
      return 'не собрано';
    case 'building':
      return 'собирается…';
    case 'error':
      return 'не собралось';
    case 'ready': {
      const d = view.draft!;
      return [`${LANG_NAME[view.lang]}`, `собрано ${date(d.createdAt)}`, d.edited ? 'правлено вручную' : '', d.stale ? 'данные изменились' : ''].filter(Boolean).join(' · ');
    }
  }
}

/** Названия по местам и требования вакансии — в карточке и в окне правки одинаково (RV-07). */
function ResumeInfo({ doc, summaryMax, onChat }: { doc: ResumeDoc; summaryMax: number; onChat: (prefill: string) => void }) {
  // 19 RS-06: длина и штампы сводки — проверка без модели, только предупреждение; в окне правки — по мере набора.
  const warnings = summaryWarnings(doc.summary, summaryMax);
  return (
    <>
      {warnings.length > 0 && <p className="warn-text small">Сводка: {warnings.join('; ')}</p>}
      <div className="resume-titles small">
        {doc.places.map((p) => (
          <div key={p.company}>
            <span className="muted">{p.company}:</span> {p.title}
          </div>
        ))}
      </div>
      <div className="resume-coverage small">
        {doc.coverage.map((c, i) =>
          c.covered ? (
            <div key={i} className="covered" title={c.covered}>
              ✓ {c.requirement}
            </div>
          ) : (
            <div key={i} className="gap">
              ✕ Нет пункта под: {c.requirement} ·{' '}
              <button className="link" onClick={() => onChat(`Рассказать про этот опыт: ${c.requirement}`)}>
                Рассказать про этот опыт
              </button>
            </div>
          ),
        )}
      </div>
    </>
  );
}

const time = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

/** Ctrl+Z / Ctrl+Y (и Ctrl+Shift+Z) — по физической клавише: работает и в русской раскладке; в полях ввода — их собственная отмена. */
function historyKey(e: KeyboardEvent): -1 | 1 | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const target = e.target as HTMLElement | null;
  if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return null;
  if (e.code === 'KeyZ') return e.shiftKey ? 1 : -1;
  if (e.code === 'KeyY') return 1;
  return null;
}

/** Стрелки по истории версий (08 RV-09): ↶ назад, ↷ вперёд — не путать со стрелками ← → навигации карточки. */
function HistoryArrows({ view, onStep }: { view: ResumeView; onStep: (direction: -1 | 1) => void }) {
  const { history, draft } = view;
  if (!draft || history.total < 2) return null;
  return (
    <span className="resume-history">
      <button title="Отменить изменения — Ctrl+Z" aria-label="Отменить изменения" disabled={!history.canUndo} onClick={() => onStep(-1)}>
        ↶
      </button>
      <button title="Вернуть — Ctrl+Y" aria-label="Вернуть" disabled={!history.canRedo} onClick={() => onStep(1)}>
        ↷
      </button>
      <span className="muted small">
        версия {history.index} из {history.total} · {draft.edited ? 'правка вручную' : 'сборка'} {time(draft.createdAt)}
      </span>
    </span>
  );
}

/**
 * Окно правки поверх приложения (08 RV-08, решение соискателя 2026-11-09): резюме в натуральную величину,
 * справа — названия, требования, кнопки. Карточка под окном не двигается — после правки соискатель там же, где был.
 */
function ResumeEditor(props: {
  initial: ResumeDoc;
  view: ResumeView;
  busy: boolean;
  error: string | null;
  onSave: (doc: ResumeDoc) => void;
  onCancel: () => void;
  onStep: (direction: -1 | 1) => void;
  onChat: (prefill: string) => void;
}) {
  const [doc, setDoc] = useState(props.initial);
  const [overflow, setOverflow] = useState(false);
  const changed = doc !== props.initial;
  const { onCancel, onStep } = props;
  const cancel = useCallback(() => {
    if (changed && !window.confirm('Отменить правки этого резюме?')) return;
    onCancel();
  }, [changed, onCancel]);
  // Шаг по версиям в окне: несохранённые правки пропадут — спросить.
  const stepTo = useCallback(
    (direction: -1 | 1) => {
      if (changed && !window.confirm('Несохранённые правки пропадут. Перейти к другой версии?')) return;
      onStep(direction);
    },
    [changed, onStep],
  );
  useEffect(() => {
    // Пока окно открыто, страница под ним не прокручивается; Esc — «Отменить».
    const before = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return cancel();
      const direction = historyKey(e);
      if (direction) {
        e.preventDefault();
        stepTo(direction);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = before;
      window.removeEventListener('keydown', onKey);
    };
  }, [cancel, stepTo]);
  return createPortal(
    <div className="resume-dialog" role="dialog" aria-label="Правка резюме">
      {/* Щелчок мимо страниц — по просвету вокруг резюме — закрывает окно без правок (решение соискателя 2026-11-09). */}
      <div
        className="resume-dialog-pages"
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest('.resume-page')) onCancel();
        }}
      >
        <ResumeDocument doc={doc} header={props.view.header} lang={props.view.lang} style={props.view.style} editable onChange={setDoc} onOverflow={setOverflow} />
      </div>
      <div className="resume-dialog-side">
        <h3>Правка резюме</h3>
        <HistoryArrows view={props.view} onStep={stepTo} />
        <p className="muted small">Щёлкните по тексту в резюме, чтобы поправить. Пустой пункт исчезнет. Правка меняет только это резюме, не банк пунктов.</p>
        {overflow && <p className="warn-text small">Не помещается на страницу: опыт должен уместиться на первой.</p>}
        {props.error && <p className="warn-text small">{props.error}</p>}
        <div className="resume-actions">
          <button className="primary" disabled={props.busy} onClick={() => props.onSave(doc)}>
            Обновить PDF
          </button>
          <button onClick={cancel}>Отменить</button>
        </div>
        <ResumeInfo doc={doc} summaryMax={props.view.summaryMaxChars} onChat={props.onChat} />
      </div>
    </div>,
    document.body,
  );
}

/**
 * Блок «Резюме» (08 TP-3b, «Состояния блока»): одно резюме на вакансию, на языке вакансии (RV-03).
 * В шаге отклика собирается само по «Откликаться» (RV-02). Пересобрать по-другому — только «Агенту» (RV-09).
 * Правка — в окне поверх приложения (RV-08); в карточке — читаемое превью и колонка справа (RV-07).
 */
export function ResumeBlock(props: { card: VacancyCard; autoStart?: boolean; onChat: (prefill: string) => void; onChanged?: () => void; onSummary?: (text: string) => void }) {
  const { card, onSummary } = props;
  const id = card.row.id;
  const [view, setView] = useState<ResumeView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ResumeDoc | null>(null);
  const [overflow, setOverflow] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const started = useRef(false);

  const load = useCallback(async () => {
    const next = await api.resumeView(id);
    setView(next);
    return next;
  }, [id]);

  const build = useCallback(async () => {
    setBusy(true);
    setError(null);
    setView((v) => (v ? { ...v, status: 'building' } : v));
    try {
      setView(await api.buildResume(id));
      props.onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await load();
    } finally {
      setBusy(false);
    }
  }, [id, load, props]);

  useEffect(() => {
    setEditing(null);
    load().then((v) => {
      // RV-02: «Откликаться» — сборка стартует сама, если резюме ещё нет.
      if (props.autoStart && !started.current && v.status === 'none') {
        started.current = true;
        build();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    onSummary?.(summaryOf(view));
  }, [view, onSummary]);

  // 08 RV-09: шаг по истории версий — стрелки и Ctrl+Z / Ctrl+Y.
  const step = useCallback(
    async (direction: -1 | 1): Promise<ResumeView | null> => {
      setError(null);
      try {
        const next = await (direction < 0 ? api.undoResume(id) : api.redoResume(id));
        setView(next);
        return next;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return null;
      }
    },
    [id],
  );
  const canStep = view?.status === 'ready' && !editing;
  useEffect(() => {
    if (!canStep) return;
    const onKey = (e: KeyboardEvent) => {
      const direction = historyKey(e);
      if (!direction) return;
      e.preventDefault();
      step(direction);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canStep, step]);

  // Сборка идёт на сервере — и после ухода из карточки, и по просьбе «Агенту»: пока «собирается» — опрос;
  // без сборки — редкий опрос, чтобы пересборка из чата появилась сама.
  useEffect(() => {
    if (busy || editing) return;
    const timer = setInterval(load, view?.status === 'building' ? 2000 : 5000);
    return () => clearInterval(timer);
  }, [view?.status, busy, editing, load]);

  if (!view) return <p className="muted small">Резюме…</p>;

  if (view.status === 'not_applicable') return <p className="muted small">Резюме собирается только для мэтча или слабого гэпа.</p>;
  if (view.status === 'missing') {
    return (
      <div className="resume-missing">
        <p className="small">Не хватает данных, чтобы собрать резюме ({LANG_NAME[view.lang]} — язык вакансии):</p>
        <ul className="small">
          {view.missing.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
        <p className="muted small">
          Шапка — «Настройки → Профиль → Шапка резюме». Описание мест работы и пункты резюме — в чате «Агента»:{' '}
          <button className="link" onClick={() => props.onChat('Пункты резюме: ')}>
            Пункты резюме
          </button>
        </p>
      </div>
    );
  }
  if (view.status === 'building') return <p className="resume-building">Собираю резюме… можно писать письмо, говорить с «Агентом» или открыть другую вакансию — сборка идёт в фоне.</p>;
  if (view.status === 'none') {
    return (
      <button className="primary" onClick={build}>
        Собрать резюме
      </button>
    );
  }
  if (view.status === 'error' || !view.draft) {
    return (
      <div>
        <p className="warn-text small">Резюме не собралось: {view.error ?? error}</p>
        <button onClick={build}>Собрать заново</button>
      </div>
    );
  }

  const d = view.draft;
  return (
    <div className="resume-block">
      {d.stale && (
        <p className="banner warn">
          Данные изменились после сборки — пункты, места работы или шапка ·{' '}
          <button className="link" onClick={build}>
            Собрать заново
          </button>
        </p>
      )}
      <div className="resume-layout">
        <div className="resume-preview">
          <ResumeDocument doc={d.doc} header={view.header} lang={view.lang} style={view.style} onOverflow={setOverflow} />
        </div>
        <div className="resume-side">
          <div className="small muted">{summaryOf(view)}</div>
          {overflow && <p className="warn-text small">Не помещается на страницу: опыт должен уместиться на первой.</p>}
          {error && <p className="warn-text small">{error}</p>}
          <div className="resume-actions">
            <button
              className="primary"
              disabled={busy}
              title={`Сохранить PDF в папку резюме и скопировать файл — ${MOD}V в Telegram, почте или форме`}
              onClick={async () => {
                setBusy(true);
                setError(null);
                setSaved(null);
                try {
                  const pdf = await api.resumePdf(id);
                  setSaved(`Сохранено: ${pdf.path}${pdf.copied ? ` · файл в буфере обмена — ${MOD}V` : ''}${pdf.overflow ? ' · не помещается на страницу' : ''}`);
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Сохраняю…' : 'Скачать PDF'}
            </button>
            <button onClick={() => (setError(null), setEditing(d.doc))}>Править</button>
          </div>
          <HistoryArrows view={view} onStep={step} />
          {saved && <p className="small resume-saved">{saved}</p>}
          <p className="muted small">
            Пересобрать по-другому —{' '}
            <button className="link" onClick={() => props.onChat('Поправить резюме: ')}>
              сказать «Агенту»
            </button>
            : «подними Kafka выше», «сделай на русском».
          </p>
          <ResumeInfo doc={d.doc} summaryMax={view.summaryMaxChars} onChat={props.onChat} />
        </div>
      </div>
      {editing && (
        <ResumeEditor
          key={view.draft?.id}
          initial={editing}
          view={view}
          busy={busy}
          error={error}
          onCancel={() => setEditing(null)}
          onStep={async (direction) => {
            const next = await step(direction);
            if (next?.draft) setEditing(next.draft.doc);
          }}
          onChat={(prefill) => (setEditing(null), props.onChat(prefill))}
          onSave={async (doc) => {
            setBusy(true);
            setError(null);
            try {
              setView(await api.editResume(id, doc));
              setEditing(null);
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            } finally {
              setBusy(false);
            }
          }}
        />
      )}
    </div>
  );
}

/**
 * Печатная страница резюме (ADR 0015): её открывает Chrome без окна — для подгонки под страницу и для PDF.
 * Шаблон тот же, что превью в карточке, поэтому PDF совпадает с тем, что видит соискатель.
 */
export function PrintResume({ vacancyId, fit }: { vacancyId: number; fit: boolean }) {
  const [view, setView] = useState<ResumeView | null>(null);
  const [doc, setDoc] = useState<ResumeDoc | null>(null);
  const pages = useRef({ first: false, second: false });
  const done = useRef(false);

  const finish = useCallback((final: ResumeDoc | null) => {
    if (done.current) return;
    done.current = true;
    (window as unknown as { __resumeDoc?: ResumeDoc | null }).__resumeDoc = final;
    document.body.dataset.resumeOverflow = pages.current.first || pages.current.second ? '1' : '0';
    document.body.dataset.resumeReady = '1';
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = 'light';
    document.body.classList.add('print-page');
    api.resumeView(vacancyId).then(
      (v) => {
        setView(v);
        setDoc(v.draft?.doc ?? null);
        if (!v.draft) finish(null);
      },
      () => finish(null),
    );
  }, [vacancyId, finish]);

  // После вёрстки (размеры страниц меряет ResumeDocument): не помещается на первой — убрать пункт и сверстать снова.
  useEffect(() => {
    if (!doc || done.current) return;
    document.fonts.ready.then(() => {
      if (done.current) return;
      // Подгонка (RV-05): в раскладке «опыт на первой странице» — пока не поместится первая, «сплошным потоком» — вторая (19 RS-19).
      if (fit && (view?.style.layout === 'flow' ? pages.current.second : pages.current.first)) {
        const trimmed = trimOne(doc);
        if (trimmed) return setDoc(trimmed);
      }
      finish(doc);
    });
  }, [doc, fit, finish, view]);

  if (!view || !doc) return null;
  return (
    <ResumeDocument
      doc={doc}
      header={view.header}
      lang={view.lang}
      style={view.style}
      onOverflow={(_any, detail) => {
        pages.current = detail;
      }}
    />
  );
}

const HEADER_LABEL: Record<keyof ResumeHeader, string> = {
  name: 'Имя',
  city: 'Город',
  email: 'Почта',
  phone: 'Телефон',
  linkedin: 'LinkedIn (linkedin.com/in/…)',
  telegram: 'Telegram (@…)',
  availability: 'Готовность (Remote / open to relocation)',
  languages: 'Языки — строка в резюме (English (C1), …)',
  education: 'Образование — строка в резюме (можно пусто)',
};

/** «Настройки → Профиль → Шапка резюме» (08 RV-01, 19 RS-05): личные данные — только здесь, агенту и модели не видны. */
export function ResumeHeaderForm({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const empty = Object.fromEntries(HEADER_FIELDS.map((k) => [k, ''])) as unknown as ResumeHeader;
  const [draft, setDraft] = useState({ en: { ...empty, ...(settings.resumeHeaders?.en ?? {}) }, ru: { ...empty, ...(settings.resumeHeaders?.ru ?? {}) } });
  const [saved, setSaved] = useState(false);
  return (
    <div className="settings">
      <h2>Шапка резюме</h2>
      <p className="wide muted small">Для резюме под вакансию. Хранится только в приложении, агенту и модели не передаётся — подставляется при вёрстке. Русская версия — для вакансий «удалённо из России».</p>
      {RESUME_LANGS.map((l) => (
        <div className="wide resume-header-form" key={l}>
          <strong>{l === 'en' ? 'Английская версия' : 'Русская версия'}</strong>
          {HEADER_FIELDS.map((k) => (
            <label key={k}>
              {HEADER_LABEL[k]}
              <input value={draft[l][k]} onChange={(e) => (setSaved(false), setDraft({ ...draft, [l]: { ...draft[l], [k]: e.target.value } }))} />
            </label>
          ))}
        </div>
      ))}
      <div className="actions">
        <button
          className="primary"
          onClick={async () => {
            await api.settings({ resumeHeaders: draft });
            setSaved(true);
            onSaved();
          }}
        >
          Сохранить
        </button>
        {saved && <span className="muted">Сохранено.</span>}
      </div>
    </div>
  );
}
