import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import type { Interview, InterviewStage, Settings, VacancyCard } from '../shared/types.ts';
import { INTERVIEW_STAGES, INTERVIEW_STAGE_LABEL, interviewTitle } from '../shared/types.ts';
import type { ReviewBrief, ReviewNote, ReviewView, Turn } from '../shared/review.ts';
import { GRADE_LABEL, dateFromName, decodeText } from '../shared/review.ts';
import { zonedParts } from '../shared/time.ts';
import { api } from './api.ts';
import { CalendarActions, when } from './Calendar.tsx';

// Блок «Интервью» карточки отклика и экран разбора по транскрипту (08 TP-5b IV-02, TP-5c IR-01…IR-12).
// Разбор открывается на месте карточки; слева — только чат агента (IR-08).

const MAX_FILE = 3 * 1024 * 1024;

function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const h = n % 100;
  return `${n} ${d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many}`;
}

/** Файл транскрипта → текст; большой файл не читаем (IR-02). */
async function readFile(file: File): Promise<{ fileName: string; text: string }> {
  if (file.size > MAX_FILE) throw new Error(`${file.name}: файл больше 3 МБ — это не текстовый транскрипт`);
  return { fileName: file.name, text: decodeText(new Uint8Array(await file.arrayBuffer())) };
}

/** Откуда взять транскрипт: файл, перетаскивание или вставка текста (IR-02). */
function TranscriptInput({ label, busy, onText }: { label: string; busy: boolean; onText: (fileName: string, text: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [paste, setPaste] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const take = async (file: File | undefined) => {
    if (!file) return;
    try {
      const read = await readFile(file);
      setError(null);
      onText(read.fileName, read.text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <>
      <div className="row-gap small">
        <input ref={input} type="file" accept=".txt,.vtt,.srt,.json,.md,text/plain" hidden onChange={(e) => (take(e.target.files?.[0]), (e.target.value = ''))} />
        <button disabled={busy} onClick={() => input.current?.click()}>
          {label}
        </button>
        <button className="link" disabled={busy} onClick={() => setPaste(paste === null ? '' : null)}>
          {paste === null ? 'или вставить текст' : 'не вставлять'}
        </button>
        {paste === null && <span className="faint">файл можно перетащить сюда</span>}
      </div>
      {paste !== null && (
        <div className="transcript-paste">
          <textarea rows={5} value={paste} placeholder="Текст транскрипта: «Имя: реплика» или сплошной текст" onChange={(e) => setPaste(e.target.value)} />
          <button disabled={busy || !paste.trim()} onClick={() => (onText('вставленный текст', paste), setPaste(null))}>
            Загрузить
          </button>
        </div>
      )}
      {error && <p className="warn-text small">{error}</p>}
    </>
  );
}

interface RowProps {
  interview: Interview;
  brief: ReviewBrief | undefined;
  tz: string;
  onChanged: () => void;
  onOpenReview: (interviewId: number) => void;
}

/** Строка прошедшего интервью: состояние разбора и действие (IR-10). */
function PastRow({ interview: i, brief, tz, onChanged, onOpenReview }: RowProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [replace, setReplace] = useState(false);
  const state = brief?.state ?? 'none';

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setReplace(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const upload = (fileName: string, text: string) => run(() => api.uploadTranscript(i.id, fileName, text));
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const file = e.dataTransfer.files[0];
    if (!file || state === 'running') return;
    run(async () => {
      const read = await readFile(file);
      await api.uploadTranscript(i.id, read.fileName, read.text);
    });
  };
  const loose = brief && !brief.diarized && state !== 'none' && state !== 'unparsed' ? ' · говорящие не разделены — точность ниже' : '';

  return (
    <div
      className={`interview-box past ${i.stage}${over ? ' over' : ''}`}
      data-review={state}
      onDragOver={(e) => (e.preventDefault(), setOver(true))}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
    >
      <div className="interview-head">
        <b>{interviewTitle(i)}</b> · {when(i, tz).mine}
        {i.outcome && <span className="muted small"> · {i.outcome === 'next' ? 'прошли дальше' : 'отказ'}</span>}
      </div>

      {state === 'none' && (
        <>
          <div className="muted small">транскрипта нет</div>
          <TranscriptInput label="Загрузить транскрипт" busy={busy} onText={upload} />
        </>
      )}
      {state === 'unparsed' && (
        <>
          <div className="warn-text small">
            {brief?.fileName}: {brief?.message}
          </div>
          <TranscriptInput label="Загрузить другой" busy={busy} onText={upload} />
        </>
      )}
      {state === 'who' && (
        <>
          <div className="small">
            {brief?.fileName} · <b>Кто из говорящих — вы?</b>
          </div>
          <div className="row-gap small">
            {brief?.speakers.map((s) => (
              <button key={s.name} disabled={busy} onClick={() => run(() => api.reviewMe(i.id, s.name))}>
                {s.name} · {plural(s.turns, 'реплика', 'реплики', 'реплик')}
              </button>
            ))}
          </div>
        </>
      )}
      {state === 'loaded' && (
        <>
          <div className="muted small">
            {brief?.fileName} · разбора нет{loose}
          </div>
          <div className="row-gap small">
            <button disabled={busy} onClick={() => run(() => api.reviewRun(i.id))}>
              Разобрать
            </button>
            <button className="link" onClick={() => onOpenReview(i.id)}>
              Открыть разговор
            </button>
          </div>
        </>
      )}
      {state === 'running' && (
        <div className="small">
          <span className="review-running">разбирается…</span>
          <span className="muted">
            {' '}
            {brief?.fileName}
            {loose}
          </span>
          {brief?.hasAnalysis && (
            <>
              {' '}
              <button className="link" onClick={() => onOpenReview(i.id)}>
                Открыть прежний разбор
              </button>
            </>
          )}
        </div>
      )}
      {(state === 'limit' || state === 'error') && (
        <>
          <div className="warn-text small">
            {state === 'limit' ? brief?.message : `разбор не удался: ${brief?.message}`}
          </div>
          <div className="row-gap small">
            <button disabled={busy} onClick={() => run(() => api.reviewRun(i.id))}>
              Повторить
            </button>
            {brief?.hasAnalysis && (
              <button className="link" onClick={() => onOpenReview(i.id)}>
                Открыть прежний разбор
              </button>
            )}
            {state === 'error' && !replace && (
              <button className="link" onClick={() => setReplace(true)}>
                Загрузить другой
              </button>
            )}
          </div>
        </>
      )}
      {state === 'ready' && (
        <>
          <div className="small">
            {plural(brief!.questions, 'вопрос', 'вопроса', 'вопросов')} ·{' '}
            {brief!.weak ? <span className="grade-text weak">{plural(brief!.weak, 'слабый ответ', 'слабых ответа', 'слабых ответов')}</span> : 'слабых ответов нет'}
            <span className="muted">{loose}</span>
          </div>
          <div className="row-gap small">
            <button className="primary" onClick={() => onOpenReview(i.id)}>
              Открыть разбор
            </button>
            {!replace && (
              <button className="link" onClick={() => setReplace(true)}>
                заменить транскрипт
              </button>
            )}
          </div>
        </>
      )}
      {state === 'stale' && (
        <>
          <div className="warn-text small">разбор устарел: транскрипт или «кто вы» сменились{loose}</div>
          <div className="row-gap small">
            <button disabled={busy} onClick={() => run(() => api.reviewRun(i.id))}>
              Разобрать заново
            </button>
            <button className="link" onClick={() => onOpenReview(i.id)}>
              Открыть
            </button>
          </div>
        </>
      )}
      {replace && <TranscriptInput label="Выбрать файл" busy={busy} onText={upload} />}
      {error && <p className="warn-text small">{error}</p>}
    </div>
  );
}

/** «Загрузить транскрипт» для интервью, которого нет в приложении (IR-03). */
function UnrecordedForm({ vacancyId, tz, onDone, onCancel }: { vacancyId: number; tz: string; onDone: (problem: string | null) => void; onCancel: () => void }) {
  const today = useMemo(() => {
    const p = zonedParts(new Date(), tz);
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  }, [tz]);
  const [stage, setStage] = useState<InterviewStage>('screen');
  const [stageName, setStageName] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [source, setSource] = useState<{ fileName: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const take = (fileName: string, text: string) => {
    setSource({ fileName, text });
    // Дата — из имени файла, если она там есть (IR-03).
    const found = dateFromName(fileName);
    if (found && !date) setDate(found);
  };
  const ready = !!source && !!date && (stage !== 'other' || !!stageName.trim());
  const submit = async () => {
    if (!source) return;
    setBusy(true);
    setError(null);
    try {
      const { interviewId } = await api.addPastInterview(vacancyId, { stage, stageName: stage === 'other' ? stageName.trim() : null, date, time: time || null });
      // Интервью уже записано: нечитаемый файл виден в его строке, другой сбой загрузки — сообщением под списком.
      const failed = await api.uploadTranscript(interviewId, source.fileName, source.text).then(
        () => null,
        (e) => (e instanceof Error ? e.message : String(e)),
      );
      onDone(failed && `Интервью записано, но транскрипт не загружен: ${failed}. Загрузите его в строке интервью.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div
      className="interview-box unrecorded"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer.files[0];
        if (file) readFile(file).then((r) => take(r.fileName, r.text), (err) => setError(String(err instanceof Error ? err.message : err)));
      }}
    >
      <div className="interview-head">
        <b>Интервью, которого здесь нет</b> <span className="muted small">— запишется прошедшим, статус отклика не изменится</span>
      </div>
      <div className="row-gap small">
        <label>
          Этап{' '}
          <select value={stage} onChange={(e) => setStage(e.target.value as InterviewStage)}>
            {INTERVIEW_STAGES.map((s) => (
              <option key={s} value={s}>
                {INTERVIEW_STAGE_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        {stage === 'other' && <input value={stageName} placeholder="Название: тестовое, с командой, с CEO…" onChange={(e) => setStageName(e.target.value)} />}
        <label>
          Когда <input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
        </label>
        <input type="time" value={time} title="Время — необязательно" onChange={(e) => setTime(e.target.value)} />
      </div>
      {source ? (
        <div className="small">
          {source.fileName}{' '}
          <button className="link" onClick={() => setSource(null)}>
            другой
          </button>
        </div>
      ) : (
        <TranscriptInput label="Выбрать файл" busy={busy} onText={take} />
      )}
      <div className="row-gap small">
        <button className="primary" disabled={!ready || busy} onClick={submit}>
          Записать и разобрать
        </button>
        <button className="link" onClick={onCancel}>
          Отмена
        </button>
      </div>
      {error && <p className="warn-text small">{error}</p>}
    </div>
  );
}

interface CardInterviewsProps {
  card: VacancyCard;
  settings: Settings;
  version: string;
  onChanged: () => void;
  onOpenReview: (interviewId: number) => void;
}

/** Блок «Интервью» карточки отклика: все интервью, прошедшие и предстоящие (IV-02, IR-01). */
export function CardInterviews({ card, settings, version, onChanged, onOpenReview }: CardInterviewsProps) {
  const [briefs, setBriefs] = useState<ReviewBrief[]>([]);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const vacancyId = card.row.id;
  // Ответ по прежнему отклику мог прийти позже ответа по новому — его не берём.
  const shown = useRef(vacancyId);
  shown.current = vacancyId;
  const load = () => api.reviews(vacancyId).then((list) => shown.current === vacancyId && setBriefs(list), () => undefined);
  useEffect(() => {
    load();
  }, [vacancyId, version, card.interviews.length]);
  useEffect(() => setProblem(null), [vacancyId]);

  const now = Date.now();
  const list = [...card.interviews].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const changed = () => (load(), onChanged());
  return (
    <section className="card-interviews">
      {list.length > 0 && <h3>Интервью</h3>}
      {list.map((i) => {
        if (Date.parse(i.startsAt) <= now) return <PastRow key={i.id} interview={i} brief={briefs.find((b) => b.interviewId === i.id)} tz={settings.timeZone} onChanged={changed} onOpenReview={onOpenReview} />;
        const w = when(i, settings.timeZone);
        return (
          <div key={i.id} className={`interview-box ${i.stage}`}>
            <div className="interview-head">
              <b>{interviewTitle(i)}</b> · {w.mine} <span className="muted small">· предстоит</span>
            </div>
            <div className="muted small">
              {w.theirs ? `${w.theirs} · ` : ''}
              {i.link ? (
                <a href={i.link} target="_blank" rel="noreferrer">
                  ссылка на созвон
                </a>
              ) : (
                'ссылки пока нет'
              )}
            </div>
            <CalendarActions interview={i} onChanged={onChanged} />
          </div>
        );
      })}
      {adding ? (
        <UnrecordedForm vacancyId={vacancyId} tz={settings.timeZone} onCancel={() => setAdding(false)} onDone={(failed) => (setAdding(false), setProblem(failed), changed())} />
      ) : (
        <div>
          <button className="link small" onClick={() => setAdding(true)}>
            + Загрузить транскрипт интервью, которого здесь нет
          </button>
        </div>
      )}
      {problem && <p className="warn-text small">{problem}</p>}
    </section>
  );
}

// --- Экран разбора (IR-08) ---

function clock(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`;
}

function jump(id: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash');
  // Перезапуск анимации подсветки.
  void el.offsetWidth;
  el.classList.add('flash');
}

interface ReviewProps {
  interview: Interview;
  settings: Settings;
  version: string;
  onBack: () => void;
  onChanged: () => void;
  onChat: (prefill: string) => void;
}

export function InterviewReview({ interview: i, settings, version, onBack, onChanged, onChat }: ReviewProps) {
  const [view, setView] = useState<ReviewView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [only, setOnly] = useState(false);
  const [opened, setOpened] = useState<Set<number>>(new Set());
  // Ответ по прежнему интервью мог прийти позже ответа по новому — его не берём.
  const shown = useRef(i.id);
  shown.current = i.id;
  const load = () =>
    api.review(i.id).then(
      (v) => shown.current === i.id && (setView(v), setError(null)),
      (e) => shown.current === i.id && setError(e instanceof Error ? e.message : String(e)),
    );
  useEffect(() => {
    load();
  }, [i.id, version]);

  const title = interviewTitle(i);
  const analysis = view?.analysis ?? null;
  const questions = analysis?.questions ?? [];

  /** Реплики, которые остаются в «Только разобранное»: вопросы, ответы и места, на которые ведут пункты блоков. */
  const kept = useMemo(() => {
    const set = new Set<number>();
    if (!analysis) return set;
    for (const q of analysis.questions) for (let n = q.qTurn ?? q.aFrom; n <= q.aTo; n++) set.add(n);
    for (const list of [analysis.mismatches, analysis.learned, analysis.nextSteps, analysis.proposals]) for (const note of list) if (note.turn) set.add(note.turn);
    return set;
  }, [analysis]);

  /** «↓ к месту»: свёрнутая реплика сначала раскрывается. */
  const toTurn = (n: number) => {
    if (only && !kept.has(n)) setOnly(false);
    setTimeout(() => jump(`turn-${n}`), 0);
  };

  const act = async (action: () => Promise<unknown>) => {
    try {
      await action();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    load();
    onChanged();
  };

  const notes = (heading: string, list: ReviewNote[], agent = false) =>
    list.length > 0 && (
      <section className="review-notes">
        <h3>{heading}</h3>
        <ul>
          {list.map((note, k) => (
            <li key={k}>
              {note.text}{' '}
              {note.turn && (
                <button className="link small" onClick={() => toTurn(note.turn!)}>
                  ↓ к месту
                </button>
              )}{' '}
              {agent && (
                <button className="link small" onClick={() => onChat(`Из интервью (${title}) — в профиль: ${note.text} `)}>
                  Агенту
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>
    );

  const turnClass = (t: Turn): string => {
    const who = t.speaker === null ? 'plain' : t.speaker === view?.me ? 'me' : 'them';
    const asked = questions.some((q) => q.qTurn === t.n) ? ' asked' : '';
    const answer = questions.find((q) => t.n >= q.aFrom && t.n <= q.aTo);
    return `turn ${who}${asked}${answer ? ` answer ${answer.grade}` : ''}`;
  };

  const conversation = (): ReactNode[] => {
    if (!view) return [];
    const out: ReactNode[] = [];
    let hidden: Turn[] = [];
    const flush = () => {
      if (!hidden.length) return;
      const first = hidden[0].n;
      out.push(
        <button key={`gap-${first}`} className="turn-gap" onClick={() => setOpened(new Set(opened).add(first))}>
          … ещё {plural(hidden.length, 'реплика', 'реплики', 'реплик')}
        </button>,
      );
      hidden = [];
    };
    let gapStart: number | null = null;
    for (const t of view.turns) {
      const visible = !only || !analysis || kept.has(t.n);
      if (!visible) {
        if (gapStart === null) gapStart = t.n;
        if (!opened.has(gapStart)) {
          hidden.push(t);
          continue;
        }
      } else {
        gapStart = null;
        flush();
      }
      out.push(
        <div key={t.n} id={`turn-${t.n}`} className={turnClass(t)}>
          <div className="turn-meta">
            {t.speaker && <b>{t.speaker === view.me ? 'Вы' : t.speaker}</b>}
            {t.t !== null && <span className="faint"> {clock(t.t)}</span>}
            <span className="faint"> #{t.n}</span>
          </div>
          <div className="turn-text">{t.text}</div>
        </div>,
      );
      questions.forEach((q, k) => {
        if (q.aTo !== t.n) return;
        out.push(
          <div key={`q-${k}`} id={`remark-${k + 1}`} className={`remark ${q.grade}`}>
            <div className="remark-head">
              <span className={`grade ${q.grade}`}>
                {k + 1} · {GRADE_LABEL[q.grade]}
              </span>{' '}
              <b>{q.question}</b>
            </div>
            {q.good && (
              <p>
                <span className="remark-label">Хорошо:</span> {q.good}
              </p>
            )}
            {q.improve && (
              <p>
                <span className="remark-label">Изменить:</span> {q.improve}
              </p>
            )}
            {q.story && (
              <p>
                <span className="remark-label">История:</span> {q.story}
              </p>
            )}
            <div className="row-gap small">
              <button onClick={() => onChat(`По разбору интервью (${title}), вопрос ${k + 1} «${q.question}»: как ответить сильнее? `)}>Спросить агента</button>
              <button className="link" onClick={() => onChat(`Не согласен с замечанием к вопросу ${k + 1} «${q.question}» (${title}): `)}>
                Не согласен
              </button>
              {q.qTurn && (
                <button className="link" onClick={() => toTurn(q.qTurn!)}>
                  ↑ к вопросу
                </button>
              )}
            </div>
          </div>,
        );
      });
    }
    flush();
    return out;
  };

  const meta = view
    ? [
        when(i, settings.timeZone).mine.split(' · ')[0],
        view.durationSec ? `запись ${clock(view.durationSec)}` : null,
        view.myShare !== null ? `вы говорили ${view.myShare}% времени` : null,
        view.fileName,
        plural(view.turns.length, 'реплика', 'реплики', 'реплик'),
      ].filter(Boolean)
    : [];

  return (
    <div className="review" data-review={view?.state}>
      <header className="card-head review-head">
        <div className="card-nav">
          <button className="link" onClick={onBack}>
            ← к отклику
          </button>
          <span className="spacer" />
          {view?.state === 'ready' && (
            <button className="link small" onClick={() => act(() => api.reviewRun(i.id))}>
              Разобрать заново
            </button>
          )}
        </div>
        <h2>
          {title} <span className="muted">· {i.company ?? i.title}</span>
        </h2>
        <p className="muted small">{meta.join(' · ')}</p>
        {view?.diarized && view.speakers.length > 0 && (
          <p className="small">
            Вы —{' '}
            <select value={view.me ?? ''} disabled={view.state === 'running'} onChange={(e) => act(() => api.reviewMe(i.id, e.target.value))}>
              {!view.me && <option value="">выберите</option>}
              {view.speakers.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
          </p>
        )}
        {error && <p className="warn-text">{error}</p>}
      </header>

      <div className="card-body">
        {!view && !error && <p className="muted">Загрузка…</p>}
        {view && !view.diarized && view.turns.length > 0 && <p className="banner warn">Говорящие в транскрипте не разделены — разбор менее точен: где вопрос, а где ответ, определяется по смыслу.</p>}
        {view?.state === 'running' && <p className="banner review-running">{analysis ? 'Разбор идёт заново — ниже прежний, новый появится здесь сам.' : 'Разбор идёт — замечания появятся здесь сами.'}</p>}
        {view?.state === 'stale' && (
          <p className="banner warn">
            Разбор устарел: транскрипт или «кто вы» сменились ·{' '}
            <button className="link" onClick={() => act(() => api.reviewRun(i.id))}>
              Разобрать заново
            </button>
          </p>
        )}
        {view?.state === 'loaded' && (
          <p className="banner">
            Разбора нет ·{' '}
            <button className="link" onClick={() => act(() => api.reviewRun(i.id))}>
              Разобрать
            </button>
          </p>
        )}
        {(view?.state === 'limit' || view?.state === 'error') && (
          <p className="banner warn">
            {view.state === 'limit' ? view.message : `Разбор не удался: ${view.message}`} ·{' '}
            <button className="link" onClick={() => act(() => api.reviewRun(i.id))}>
              Повторить
            </button>
          </p>
        )}
        {view?.state === 'who' && <p className="banner warn">Выберите выше, кто из говорящих — вы: разбор начнётся сразу.</p>}

        {analysis && (
          <>
            <p className="review-summary">{analysis.summary}</p>
            {notes('Расхождения с резюме', analysis.mismatches)}
            {notes('Что узнали о вакансии', analysis.learned)}
            {notes('Договорённости и следующие шаги', analysis.nextSteps)}
            {notes('Предложения в профиль', analysis.proposals, true)}
          </>
        )}

        {view && view.turns.length > 0 && (
          <>
            <div className="review-strip">
              {questions.map((q, k) => (
                <button key={k} className={`grade ${q.grade}`} title={q.question} onClick={() => jump(`remark-${k + 1}`)}>
                  {k + 1} · {GRADE_LABEL[q.grade]}
                </button>
              ))}
              <span className="spacer" />
              {analysis && (
                <span className="segmented">
                  <button className={only ? undefined : 'active'} onClick={() => setOnly(false)}>
                    Весь разговор
                  </button>
                  <button className={only ? 'active' : undefined} onClick={() => (setOnly(true), setOpened(new Set()))}>
                    Только разобранное
                  </button>
                </span>
              )}
            </div>
            <div className="conversation">
              {conversation().map((node, k) => (
                <Fragment key={k}>{node}</Fragment>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
