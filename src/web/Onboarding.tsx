import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api.ts';
import { Recorder } from './voice.ts';
import { COUNTRIES_RULE, CountryListsView } from './Countries.tsx';
import { LANGUAGE_LABEL } from '../shared/conditions.ts';
import { GRADES, GRADE_LABEL } from '../shared/role.ts';
import { FILTER_SOURCES, SOURCE_LABEL } from '../shared/filters.ts';
import type { FilterSource } from '../shared/filters.ts';
import { MAP_SECTIONS, MARK_LABEL, STEP_BUTTON, STEP_HINT, STEP_TITLE, WELCOME, hasAgent } from '../shared/setup.ts';
import type { FilterRow, OnbStep, OnboardingView, ResumeContacts, ResumeUploadBrief } from '../shared/setup.ts';
import type { ChatMessage } from '../shared/types.ts';

// Экран первичной настройки (22, раздел 5; 25 UC-01…UC-19): слева — шаги, справа — объект шага и разговор только этого
// шага. Простое — щелчком, без агента; каждое такое действие попадает в разговор шага серой строкой. Пока настройка
// не пройдена, остальное приложение недоступно.

const CONTACT_FIELDS: { key: keyof ResumeContacts; label: string }[] = [
  { key: 'name', label: 'Имя' },
  { key: 'email', label: 'Почта' },
  { key: 'phone', label: 'Телефон' },
  { key: 'linkedin', label: 'LinkedIn' },
  { key: 'telegram', label: 'Telegram' },
];

export function Onboarding({ onDone }: { onDone: () => void }) {
  const [view, setView] = useState<OnboardingView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api.onboarding().then(setView, (e) => setError(e instanceof Error ? e.message : String(e))), []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 1500);
    return () => window.clearInterval(timer);
  }, [load]);
  useEffect(() => {
    if (view?.passed) onDone();
  }, [view?.passed, onDone]);

  /** Действие соискателя: ответ сервера — экран целиком. Сбой — строкой над объектом шага, ничего не теряется (25 ER-GEN-01). */
  const act = useCallback(async (action: () => Promise<OnboardingView | unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      if (next && typeof next === 'object' && 'steps' in next) setView(next as OnboardingView);
      else await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }, [load]);

  if (!view) return <main className="onb-loading">{error ? <p className="warn-text">{error}</p> : <p className="muted">Загрузка…</p>}</main>;
  const step = view.openStep;
  const locked = busy || view.check.running;
  const info = view.steps.find((s) => s.id === step)!;

  return (
    <div className="onb">
      <nav className="onb-steps" aria-label="Шаги настройки">
        <p className="onb-cap">Этап 1 · поиск и оценка</p>
        {view.steps.map((s, i) => (
          <button
            type="button"
            key={s.id}
            className={`onb-step ${s.id === step ? 'on' : ''} ${s.closed && s.id !== step ? 'done' : ''}`}
            disabled={!s.available || locked}
            aria-current={s.id === step ? 'step' : undefined}
            title={!s.available && !view.check.running ? `Сначала закройте шаг «${STEP_TITLE[view.far]}»` : undefined}
            onClick={() => s.id !== step && act(() => api.onbStep(s.id))}
          >
            <span className="onb-mark">{s.closed && s.id !== step ? '✓' : ''}</span>
            <span>
              {i + 1}. {s.title}
              <small>{s.summary}</small>
            </span>
          </button>
        ))}
        <p className="onb-cap onb-later">Позже</p>
        <div className="onb-step lock">
          <span className="onb-mark" />
          <span>Сообщения для отклика</span>
        </div>
        <div className="onb-step lock">
          <span className="onb-mark" />
          <span>Резюме под вакансию</span>
        </div>
      </nav>

      <section className="onb-pane" key={step}>
        <header className="onb-head">
          <div>
            <h1>{STEP_TITLE[step]}</h1>
            <p className="muted small">
              Шаг {view.steps.findIndex((s) => s.id === step) + 1} из 6 · {STEP_HINT[step]}
            </p>
          </div>
          {step === 'sources' && (
            <button type="button" className={view.check.pending && !view.check.running ? 'primary' : undefined} disabled={!view.check.pending || locked} onClick={() => act(api.onbCheck)}>
              {view.check.running ? 'Проверяю…' : `Проверить фильтры${view.check.pending ? ` · ${view.check.pending}` : ''}`}
            </button>
          )}
        </header>
        {error && (
          <p className="onb-error" role="alert">
            {error}
          </p>
        )}

        {step === 'resume' ? (
          <ResumeStep view={view} busy={locked} act={act} setError={setError} />
        ) : (
          <>
            <div className="onb-object">
              {step === 'role' && <RoleObject view={view} busy={locked} act={act} />}
              {step === 'did' && <RecordsObject view={view} />}
              {step === 'didnt' && <RequirementsObject view={view} />}
              {step === 'conditions' && <ConditionsObject view={view} busy={locked} act={act} />}
              {step === 'sources' && <SourcesObject view={view} busy={locked} act={act} />}
            </div>
            <StepChat view={view} busy={locked} act={act} setError={setError} />
            <footer className="onb-foot">
              <span className="muted small">{footNote(view)}</span>
              <button type="button" className={info.canClose && (step !== 'sources' || allDecided(view)) ? 'primary' : undefined} disabled={!info.canClose || locked} onClick={() => act(() => api.onbClose(step))}>
                {STEP_BUTTON[step]}
              </button>
            </footer>
          </>
        )}
      </section>
    </div>
  );
}

const allDecided = (view: OnboardingView) => view.filters.every((f) => f.state === 'approved');

function footNote(view: OnboardingView): string {
  const info = view.steps.find((s) => s.id === view.openStep)!;
  if (info.blocker) return info.blocker;
  switch (view.openStep) {
    case 'role':
      return 'Грейды — галочками; роли, названия и условия правит агент с ваших слов';
    case 'did':
      return `${view.records.length} · уровень «есть»`;
    case 'didnt':
      return `Отмечено ${view.requirements.filter((r) => r.mark).length} из ${view.requirements.length}`;
    case 'conditions':
      return view.conditions.anyFormat.length + view.conditions.remoteOnly.length
        ? 'Страну можно убрать ✕ или перенести ⇄ в другой список; регион, языки и правила — назвать агенту'
        : 'Списки пусты — подойдёт только удалёнка откуда угодно';
    case 'sources': {
      const ok = view.filters.filter((f) => f.state === 'approved').length;
      const rest = view.filters.length - ok;
      return `Подходит ${ok} из ${view.filters.length}.${rest ? ` Остальные ${rest} останутся выключенными.` : ''} По подходящим начнётся поиск вакансий, откроются «Входящие».`;
    }
    default:
      return '';
  }
}

type Act = (action: () => Promise<OnboardingView | unknown>) => Promise<boolean>;

// --- Шаг 1. Резюме: форма без агента ---

function ResumeStep({ view, busy, act, setError }: { view: OnboardingView; busy: boolean; act: Act; setError: (e: string | null) => void }) {
  const [upload, setUpload] = useState<ResumeUploadBrief | null>(null);
  const [contacts, setContacts] = useState<ResumeContacts>(view.contacts);
  const [reading, setReading] = useState(false);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const pending = useRef<string | null>(null);

  // 25 UC-06 AF-1: ушёл с шага, не нажав кнопку, — новый файл забывается, действует прежнее резюме.
  useEffect(
    () => () => {
      if (pending.current) api.onbDropUpload(pending.current).catch(() => undefined);
    },
    [],
  );

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setReading(true);
    setError(null);
    try {
      const brief = await api.uploadResume(file);
      if (pending.current) api.onbDropUpload(pending.current).catch(() => undefined);
      pending.current = brief.id;
      setUpload(brief);
      // Вписанное руками остаётся в поле; найденное в новом файле показывается рядом (25 UC-06).
      setContacts({ ...brief.found, ...brief.manual });
    } catch (e) {
      // 25 ER-RES-03, ER-RES-04: файл не принят — шаг остаётся как был.
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setReading(false);
      if (input.current) input.current.value = '';
    }
  };

  const file = upload ?? (view.resume ? { fileName: view.resume.fileName, lang: view.resume.lang, pages: view.resume.pages } : null);
  const confirm = async () => {
    if (upload) {
      const ok = await act(() => api.onbResume(upload.id, contacts, upload.lang));
      if (ok) pending.current = null;
    } else await act(() => api.onbClose('resume'));
  };
  const langName = (lang: string) => LANGUAGE_LABEL[lang] ?? lang;

  return (
    <>
      {!file && (
        <div className="onb-hint">
          <b>Здравствуйте.</b> {WELCOME}
        </div>
      )}
      <input ref={input} type="file" hidden accept=".pdf,.docx,.txt,.md" onChange={(e) => pick(e.target.files?.[0])} />
      <button
        type="button"
        className={`onb-drop ${over ? 'over' : ''}`}
        disabled={busy || reading}
        onClick={() => input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          pick(e.dataTransfer.files?.[0]);
        }}
      >
        {reading ? (
          'Читаю файл…'
        ) : file ? (
          <>
            {file.fileName} · язык: {langName(file.lang)}
            {file.pages ? ` · страниц: ${file.pages}` : ''}
            <br />
            <span className="muted">Перетащите другой файл или нажмите, чтобы заменить</span>
          </>
        ) : (
          <>
            Перетащите файл резюме или нажмите, чтобы выбрать
            <br />
            <span className="muted">PDF, DOCX или текст</span>
          </>
        )}
      </button>
      {upload?.warning && <p className="warn-text small">{upload.warning}</p>}
      {file && (
        <>
          <p className="muted onb-form-note">
            {upload ? 'Найденные контакты — проверьте. Чего нет — впишите: приложение уберёт это из текста, модели контакты не уходят.' : 'Контакты из резюме — в шапке резюме; модели они не уходят.'}
          </p>
          <div className="onb-form">
            {CONTACT_FIELDS.map(({ key, label }) => {
              const found = upload?.found[key] ?? '';
              const manual = upload?.manual[key];
              const differs = manual !== undefined && found && found !== manual;
              return (
                <label key={key}>
                  <span>{label}</span>
                  <span className="onb-field">
                    <input
                      type="text"
                      value={contacts[key]}
                      readOnly={!upload}
                      placeholder={upload ? 'не найдено в резюме — впишите, если есть' : ''}
                      onChange={(e) => setContacts({ ...contacts, [key]: e.target.value })}
                    />
                    {differs && (
                      <span className="onb-other small muted">
                        Вписано вами. В новом файле найдено другое: <b>{found}</b>
                        <button type="button" onClick={() => setContacts({ ...contacts, [key]: found })}>
                          Взять это
                        </button>
                        <span>из текста резюме уберутся оба</span>
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        </>
      )}
      <div className="onb-grow" />
      <footer className="onb-foot">
        <span className="muted small">
          {!file ? 'Сначала загрузите резюме' : upload && view.resume ? 'Новый файл заменит прежний; роль, опыт и условия не сбрасываются' : 'Текст резюме без контактов сохранится в приложении'}
        </span>
        <button type="button" className="primary" disabled={!file || busy || reading} onClick={confirm}>
          {STEP_BUTTON.resume}
        </button>
      </footer>
    </>
  );
}

// --- Объекты шагов ---

function RoleObject({ view, busy, act }: { view: OnboardingView; busy: boolean; act: Act }) {
  const { role } = view;
  if (!role.roles.length) return <p className="muted onb-empty">Таблицы ролей пока нет — агент предложит её по резюме.</p>;
  return (
    <table className="onb-table">
      <thead>
        <tr>
          <th>Роль</th>
          <th>Как ещё называют</th>
          {GRADES.map((g) => (
            <th key={g} className="gc">
              {GRADE_LABEL[g]}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {role.roles.map((row) => (
          <tr key={row.id}>
            <td>{row.name}</td>
            <td className="muted">{row.aliases.join(', ')}</td>
            {GRADES.map((g) => (
              <td key={g} className="gc">
                <input
                  type="checkbox"
                  checked={row.grades[g].fits}
                  disabled={busy}
                  aria-label={`${GRADE_LABEL[g]} у роли «${row.name}»: ${row.grades[g].fits ? 'подходит' : 'не подходит'}`}
                  onChange={(e) => act(() => api.onbGrade(row.id, g, e.target.checked))}
                />
                {row.grades[g].condition && <small>{row.grades[g].condition}</small>}
              </td>
            ))}
          </tr>
        ))}
        <tr className="sec">
          <td colSpan={7}>Чужие профессии: {role.foreignProfessions.length ? role.foreignProfessions.join(', ') : 'не названы'}</td>
        </tr>
      </tbody>
    </table>
  );
}

function RecordsObject({ view }: { view: OnboardingView }) {
  if (!view.records.length) return <p className="muted onb-empty">Записей пока нет — агент составит список по резюме.</p>;
  const sections = [...MAP_SECTIONS, ...new Set(view.records.map((r) => r.section).filter((s) => !MAP_SECTIONS.includes(s)))];
  return (
    <table className="onb-table">
      <thead>
        <tr>
          <th className="num">№</th>
          <th>Запись</th>
          <th>Чем подтверждается</th>
        </tr>
      </thead>
      <tbody>
        {sections.map((section) => {
          const rows = view.records.filter((r) => r.section === section);
          if (!rows.length) return null;
          return [
            <tr className="sec" key={section}>
              <td colSpan={3}>{section}</td>
            </tr>,
            ...rows.map((r) => (
              <tr key={r.n}>
                <td className="num">{r.n}</td>
                <td>{r.subject}</td>
                <td className={/только в списке навыков/i.test(r.evidence ?? '') ? 'warn-text' : undefined}>{r.evidence ?? '—'}</td>
              </tr>
            )),
          ];
        })}
      </tbody>
    </table>
  );
}

function RequirementsObject({ view }: { view: OnboardingView }) {
  if (!view.requirements.length) return <p className="muted onb-empty">Списка пока нет — агент составит его по вашим ролям.</p>;
  return (
    <table className="onb-table">
      <thead>
        <tr>
          <th className="num">№</th>
          <th>Требование</th>
          <th>Отметка</th>
        </tr>
      </thead>
      <tbody>
        {view.requirements.map((r) => (
          <tr key={r.n}>
            <td className="num">{r.n}</td>
            <td>{r.text}</td>
            <td className={r.mark === 'did' || r.mark === 'similar' ? 'ok-text' : 'muted'}>{r.mark ? MARK_LABEL[r.mark] : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ConditionsObject({ view, busy, act }: { view: OnboardingView; busy: boolean; act: Act }) {
  const { conditions } = view;
  return (
    <div className="onb-conditions">
      <p>
        <span className="muted">Языки: </span>
        {conditions.languages.length ? conditions.languages.map((l) => LANGUAGE_LABEL[l] ?? l).join(', ') : 'не заданы'}
      </p>
      <p>
        <span className="muted">Особые правила: </span>
        {view.rules.length ? view.rules.join('; ') : 'нет'}
      </p>
      <div className="onb-hint">
        <b>Страны.</b> {COUNTRIES_RULE}
      </div>
      <CountryListsView lists={conditions} busy={busy} onAct={(a) => act(() => api.onbCountry(a))} />
    </div>
  );
}

function SourcesObject({ view, busy, act }: { view: OnboardingView; busy: boolean; act: Act }) {
  const [open, setOpen] = useState<Record<FilterSource, boolean>>({ linkedin: true, hirify: true });
  // 08 ON-09: поиски не по ролям свёрнуты в одну строку группы.
  const [openOld, setOpenOld] = useState<Record<FilterSource, boolean>>({ linkedin: false, hirify: false });
  const [key, setKey] = useState('');
  const [keyOpen, setKeyOpen] = useState(false);
  return (
    <>
      <div className="onb-hint">
        <b>Что сейчас:</b> {view.now}
      </div>
      <table className="onb-table onb-filters">
        <thead>
          <tr>
            <th />
            <th>Фильтр</th>
            <th className="n">Найдено</th>
            <th className="n">Взято</th>
            <th className="n">Не роль</th>
            <th className="n">Не грейд</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {FILTER_SOURCES.map((source) => {
            const all = view.filters.filter((r) => r.filter.source === source);
            const rows = all.filter((r) => r.noRole === null);
            const old = all.filter((r) => r.noRole !== null);
            const oldTitle = source === 'hirify' ? 'Уже были в вашем hirify · не по вашим ролям' : 'Из прежних настроек · не по вашим ролям';
            const count = (state: FilterRow['state']) => rows.filter((r) => r.state === state).length;
            const connected = view.sources[source];
            return [
              <tr className="g" key={source}>
                <td>
                  <button type="button" className="chip-x" aria-expanded={open[source]} aria-label={`${open[source] ? 'Свернуть' : 'Развернуть'} ${SOURCE_LABEL[source]}`} onClick={() => setOpen({ ...open, [source]: !open[source] })}>
                    {open[source] ? '▾' : '▸'}
                  </button>
                </td>
                <td colSpan={4}>
                  {SOURCE_LABEL[source]}{' '}
                  <span className="muted">
                    · подходит {count('approved')} · ждут решения {count('checked')} · не проверено {count('new') + count('checking')}
                  </span>
                </td>
                <td colSpan={2} className="act">
                  {source === 'linkedin' ? (
                    <>
                      <span className="muted">{view.linkedinWindow ? 'окно входа открыто — войдите, оно закроется само' : connected ? 'вход выполнен' : 'вход не выполнен'}</span>
                      <button type="button" className={connected ? undefined : 'primary'} disabled={busy || view.linkedinWindow} onClick={() => act(api.linkedinLogin)}>
                        {connected ? 'Войти заново' : 'Войти в LinkedIn'}
                      </button>
                    </>
                  ) : keyOpen ? (
                    <form
                      className="onb-key"
                      onSubmit={(e) => {
                        e.preventDefault();
                        act(async () => {
                          await api.saveHirifyKey(key);
                          setKey('');
                          setKeyOpen(false);
                        });
                      }}
                    >
                      <input type="password" autoComplete="off" aria-label="Ключ API hirify" placeholder="ключ API — hirify.me → MCP/API → API" value={key} onChange={(e) => setKey(e.target.value)} />
                      <button type="submit" className="primary" disabled={busy || !key.trim()}>
                        Проверить ключ
                      </button>
                      <button type="button" onClick={() => setKeyOpen(false)}>
                        Отмена
                      </button>
                    </form>
                  ) : (
                    <>
                      <span className="muted">{connected ? 'ключ задан' : 'ключ не задан'}</span>
                      <button type="button" className={connected ? undefined : 'primary'} disabled={busy} onClick={() => setKeyOpen(true)}>
                        {connected ? 'Изменить ключ' : 'Ввести ключ'}
                      </button>
                    </>
                  )}
                </td>
              </tr>,
              open[source] && !all.length && (
                <tr key={`${source}-empty`}>
                  <td />
                  <td colSpan={6} className="muted">
                    {source === 'linkedin' ? 'Фильтров нет. Войдите в LinkedIn — агент предложит фильтры' : 'Фильтров нет. Введите ключ — агент предложит поиски; уже сохранённые в hirify появятся сами'}
                  </td>
                </tr>
              ),
              ...(open[source] ? rows.map((row) => <FilterLine key={row.filter.id} row={row} busy={busy} act={act} />) : []),
              open[source] && old.length > 0 && (
                <tr className="onb-old" key={`${source}-old`}>
                  <td>
                    <button
                      type="button"
                      className="chip-x"
                      aria-expanded={openOld[source]}
                      aria-label={`${openOld[source] ? 'Свернуть' : 'Развернуть'} поиски не по вашим ролям: ${SOURCE_LABEL[source]}`}
                      onClick={() => setOpenOld({ ...openOld, [source]: !openOld[source] })}
                    >
                      {openOld[source] ? '▾' : '▸'}
                    </button>
                  </td>
                  <td colSpan={4} className="muted">
                    {oldTitle} ({old.length})
                  </td>
                  <td colSpan={2} className="act muted small">
                    не проверяются
                  </td>
                </tr>
              ),
              ...(open[source] && openOld[source] ? old.map((row) => <FilterLine key={row.filter.id} row={row} busy={busy} act={act} folded />) : []),
              open[source] && openOld[source] && old.length > 0 && (
                <tr className="onb-old" key={`${source}-old-hint`}>
                  <td />
                  <td colSpan={6} className="muted small">
                    Чтобы поиск заработал, скажите агенту, к какой роли он относится. Ненужный — удалите крестиком{source === 'hirify' ? ': он удалится и в hirify' : ''}.
                  </td>
                </tr>
              ),
            ];
          })}
        </tbody>
      </table>
    </>
  );
}

function FilterLine({ row, busy, act, folded }: { row: FilterRow; busy: boolean; act: Act; folded?: boolean }) {
  const n = row.state === 'checking' ? null : row.numbers;
  const cell = (value: number | undefined) => (value === undefined ? '—' : value);
  // «!» — причина сброса, расхождение со странами, поиск без роли; у каждой — подпись словами, не голый значок.
  // В свёрнутой строке «не по вашим ролям» причина названа в её заголовке — у каждого поиска её не повторяем.
  const bang = row.state === 'checking' ? null : (row.reset ?? row.mismatch ?? (folded ? null : row.noRole));
  const why =
    row.reset !== null
      ? `${row.reset} — проверьте фильтр заново`
      : row.mismatch !== null
        ? `${row.mismatch}. Добавьте страну в список на шаге «Условия», удалите фильтр или всё равно отметьте «Подходит»`
        : row.noRole !== null
          ? 'Поиск не отнесён ни к одной вашей роли — скажите агенту, к какой он относится, или удалите его'
          : '';
  return (
    <tr className={folded ? 'onb-old' : row.state === 'approved' ? 'fz' : undefined}>
      <td />
      <td>
        {row.title}
        {n?.truncated && <div className="muted small">найдено больше, чем просмотрено</div>}
        {n?.stale && <div className="warn-text small">числа посчитаны до правки чужих профессий</div>}
      </td>
      <td className="n">{cell(n?.found)}</td>
      <td className={`n ${n && n.found > 20 && n.kept < 6 ? 'warn-text' : ''}`}>{cell(n?.kept)}</td>
      <td className="n">{cell(n?.notRole)}</td>
      <td className="n">{cell(n?.notGrade)}</td>
      <td className="act">
        {bang && (
          <span className="bang" title={why} aria-label={why}>
            !
          </span>
        )}
        {bang && <span className="warn-text small">{bang}</span>}
        {row.state === 'approved' ? (
          <button type="button" className="onb-ok" disabled={busy} title="Нажмите, чтобы вернуть в работу" onClick={() => act(() => api.onbApprove(row.filter.id, false))}>
            ✓ Подходит
          </button>
        ) : row.state === 'checked' ? (
          <button type="button" disabled={busy} onClick={() => act(() => api.onbApprove(row.filter.id, true))}>
            Подходит
          </button>
        ) : (
          <span className="muted small">{row.state === 'checking' ? 'проверяется…' : (folded ? '' : (row.blocked ?? row.error ?? (bang ? '' : 'не проверен')))}</span>
        )}
        <button
          type="button"
          className="chip-x"
          disabled={busy}
          title={row.filter.source === 'hirify' ? 'Удалить поиск в hirify' : 'Удалить фильтр'}
          aria-label={`Удалить фильтр «${row.title}»`}
          onClick={() => act(() => api.onbRemoveFilter(row.filter.id))}
        >
          ✕
        </button>
      </td>
    </tr>
  );
}

// --- Разговор шага ---

function StepChat({ view, busy, act, setError }: { view: OnboardingView; busy: boolean; act: Act; setError: (e: string | null) => void }) {
  const step = view.openStep;
  const [input, setInput] = useState('');
  const [mic, setMic] = useState<'idle' | 'rec' | 'stt'>('idle');
  const recorder = useRef<Recorder | null>(null);
  const bottom = useRef<HTMLDivElement | null>(null);
  const messages = view.conversation?.messages ?? [];

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, view.thinking]);
  useEffect(() => () => recorder.current?.cancel(), []);

  if (!hasAgent(step)) return null;

  const send = async (text = input) => {
    const clean = text.trim();
    if (!clean || busy || view.thinking) return;
    setInput('');
    // 25 ER-MOD-01: реплика не теряется — при сбое она возвращается в поле.
    const ok = await act(() => api.onbSay(step, clean));
    if (!ok && text === input) setInput(clean);
  };

  const toggleMic = async () => {
    if (mic === 'stt') return;
    if (mic === 'rec') {
      const r = recorder.current;
      recorder.current = null;
      if (!r) return setMic('idle');
      setMic('stt');
      try {
        const { text } = await api.transcribe(await r.stop());
        setInput((current) => (current.trim() ? `${current.trimEnd()} ${text}` : text));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setMic('idle');
      }
      return;
    }
    const r = new Recorder();
    try {
      await r.start();
      recorder.current = r;
      setMic('rec');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const last = messages[messages.length - 1];
  const canConfirm = !view.thinking && last?.role === 'agent' && last.proposals.length > 0;

  return (
    <>
      <div className="onb-chat" aria-live="polite">
        {messages.map((m) => (
          <ChatLine key={m.id} message={m} />
        ))}
        {canConfirm && (
          <div className="onb-confirm">
            <button type="button" className="primary" disabled={busy} onClick={() => send('да')}>
              Да
            </button>
          </div>
        )}
        {view.thinking && <p className="muted small">Агент отвечает…</p>}
        {view.agentFailed && !view.thinking && (
          <div className="onb-confirm">
            <button type="button" disabled={busy} onClick={() => act(() => api.onbRetry(step))}>
              Повторить
            </button>
          </div>
        )}
        <div ref={bottom} />
      </div>
      <div className="onb-input">
        <textarea
          rows={2}
          value={input}
          disabled={busy}
          aria-label="Ответ агенту"
          placeholder={mic === 'rec' ? 'Идёт запись — нажмите «Стоп»' : 'Ответ агенту — напишите или наговорите'}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <button type="button" className={mic === 'rec' ? 'mic recording' : 'mic'} disabled={busy || mic === 'stt'} onClick={toggleMic} title={mic === 'rec' ? 'Остановить запись' : 'Записать голос'}>
          {mic === 'rec' ? '■ Стоп' : mic === 'stt' ? 'Распознаю…' : '🎤'}
        </button>
        <button type="button" disabled={busy || view.thinking || !input.trim()} onClick={() => send()}>
          Ответить
        </button>
      </div>
    </>
  );
}

function ChatLine({ message }: { message: ChatMessage }): ReactNode {
  if (message.role === 'event') return <p className="onb-event">{message.text}</p>;
  if (message.role === 'app') return <p className="onb-app warn-text small">{message.text}</p>;
  return (
    <div className={message.role === 'user' ? 'onb-msg me' : 'onb-msg ag'}>
      <div className="onb-text">{message.text}</div>
      {message.proposals.map((p) => (
        <div key={p.id} className="onb-proposal small">
          <span className="muted">Предложение {p.id}:</span> {p.detail}
        </div>
      ))}
      {message.applied.map((a, i) => (
        <div key={i} className="onb-applied small">
          ✓ {a.summary}
        </div>
      ))}
      {message.errors.map((e, i) => (
        <div key={i} className="warn-text small">
          Не выполнено: {e}
        </div>
      ))}
    </div>
  );
}
