import type { Db } from './db.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';
import { ActionError } from './applications.ts';
import { getConversation, stepScope } from './agent.ts';
import type { AgentDeps } from './agent.ts';
import { addEvent, addUserMessage, failedTurn, isThinking, stepTurn } from './agent-setup.ts';
import type { TurnReason } from './agent-setup.ts';
import { connectedSources, deleteFilter, saveFilters } from './filters.ts';
import type { FilterCheck } from './filter-check.ts';
import { listProximityMap } from './profile.ts';
import * as resumeUpload from './resume-upload.ts';
import { GRADES, GRADE_LABEL } from '../shared/role.ts';
import type { Grade, Role } from '../shared/role.ts';
import { countryName } from '../shared/countries.ts';
import { LIST_LABEL, addCountry, listOf, moveCountry, otherList, regionName, removeCountry, removeRegion } from '../shared/country-lists.ts';
import type { CountryList } from '../shared/country-lists.ts';
import { countryMismatch, filterBlocked, filterState, filterTitle, noRoleNote, resetByRoleChange } from '../shared/filters.ts';
import type { Filter } from '../shared/filters.ts';
import {
  ONB_STEPS, STEP_TITLE, canClose, closeBlocker, farStep, hasAgent, haveList, setupPassed, stepAvailable, stepSummary,
} from '../shared/setup.ts';
import type { FilterRow, OnbStep, Onboarding, OnboardingView, ResumeContacts, StepFacts } from '../shared/setup.ts';
import type { ResumeLang } from '../shared/resume.ts';

// Первичная настройка на сервере (22, разделы 4–5; 25 UC-01…UC-19, FL-01…FL-08): шаги и их закрытие, события, правки
// щелчком, конец настройки. Правила — в src/shared/setup.ts; разговор шага — в agent-setup.ts.

export interface SetupDeps {
  db: Db;
  /** Зависимости агента — те же, что у «Агента»; числа проверки и события подставляются здесь. */
  agent: AgentDeps;
  check: FilterCheck;
  /** Состояние окна входа LinkedIn — для заголовка группы. */
  linkedinState?: () => string;
  /** Обычная проверка по включённым фильтрам — после «Закончить настройку». */
  startCheck: () => void;
}

/** Пройдена ли настройка (25 FL-07). */
export const passed = (db: Db): boolean => setupPassed(repo.getSettings(db).onboarding, repo.hasVacancies(db));

export function factsOf(db: Db): StepFacts {
  const s = repo.getSettings(db);
  const rows = s.role.roles;
  return {
    hasResume: s.resumeFile !== null,
    roles: rows.length,
    rolesWithGrade: rows.filter((r) => GRADES.some((g) => r.grades[g].fits)).length,
    foreign: s.role.foreignProfessions.length,
    have: haveList(listProximityMap(db)).length,
    requirements: s.onboarding.requirements.length,
    marked: s.onboarding.requirements.filter((r) => r.mark).length,
    languages: s.conditions.languages.length,
    anyFormat: s.conditions.anyFormat.length,
    remoteOnly: s.conditions.remoteOnly.length,
    rules: s.role.memoRules.length,
    filters: s.filters.length,
    approved: s.filters.filter((f) => f.approved).length,
  };
}

const save = (db: Db, onboarding: Onboarding) => repo.updateSettings(db, { onboarding });
const patchStep = (o: Onboarding, step: OnbStep, patch: Partial<Onboarding['steps'][OnbStep]>): Onboarding => ({ ...o, steps: { ...o.steps, [step]: { ...o.steps[step], ...patch } } });

/**
 * После любой правки: шаг, у которого обязательное перестало выполняться, снова не закрыт и становится дальним — шаги
 * после него сохраняют данные, но не открываются (25 UC-03 AF-3).
 */
export function recheckSteps(db: Db): void {
  let o = repo.getSettings(db).onboarding;
  if (o.done) return;
  const facts = factsOf(db);
  let changed = false;
  for (const step of ONB_STEPS) {
    // Шаг «Источники» закрывает только «Закончить настройку».
    if (step !== 'sources' && o.steps[step].closed && !canClose(step, facts)) {
      o = patchStep(o, step, { closed: false });
      changed = true;
    }
  }
  const far = farStep(o);
  if (ONB_STEPS.indexOf(o.openStep) > ONB_STEPS.indexOf(far)) {
    o = { ...o, openStep: far };
    changed = true;
  }
  if (changed) save(db, o);
}

/** Пометить более поздние закрытые шаги: агент скажет о сверке, когда их откроют (25 FL-02). */
function markStale(db: Db, steps: OnbStep[]): void {
  let o = repo.getSettings(db).onboarding;
  for (const step of steps) if (o.steps[step].closed || o.steps[step].greeted) o = patchStep(o, step, { stale: true });
  save(db, o);
}

// --- Агент шага ---

/** Зависимости агента для шагов: числа проверки и события о сбросах — в ленты шагов (25 FL-02, FL-05). */
function agentDeps(deps: SetupDeps): AgentDeps {
  const { db, check } = deps;
  return {
    ...deps.agent,
    working: () => false,
    filterNumbers: (id) => check.numbers(id),
    onFilters: () => check.sync(),
    onRole: (before, after, reset) => afterRoleChange(deps, 'sources', before, after, reset),
    onCountries: (unapproved) => noteUnapproved(db, 'conditions', unapproved),
  };
}

function turn(deps: SetupDeps, step: OnbStep, reason: TurnReason): void {
  if (!hasAgent(step)) return;
  stepTurn(agentDeps(deps), step, reason, () => recheckSteps(deps.db)).catch((error) => log('error', 'агент шага: сбой', error));
}

/** Фильтры, сброшенные правкой роли или грейда, — событием в ленту шага, где сделана правка, и шага «Источники» (25 UC-08 AF-3). */
function afterRoleChange(deps: SetupDeps, from: OnbStep, before: Role, after: Role, reset: Filter[]): void {
  const { db, check } = deps;
  check.sync();
  if (reset.length) {
    const text = `Проверка сброшена у фильтров: ${reset.length} — ${[...new Set(reset.map((f) => f.reset?.note))].join('; ')}. На шаге «Источники» у них «!»`;
    addEvent(db, from, text);
    if (from !== 'sources') addEvent(db, 'sources', text);
  }
  // 25 FL-05: чужие профессии фильтры не задевают — уже собранные карточки отбираются по названию заново.
  if (JSON.stringify(before.foreignProfessions) !== JSON.stringify(after.foreignProfessions)) {
    const started = check.rescreen((ok) => addEvent(db, 'sources', ok ? 'Чужие профессии изменились — числа у проверенных фильтров пересчитаны' : 'Чужие профессии изменились, но пересчитать числа не удалось: у проверенных фильтров они посчитаны до правки'));
    if (started) addEvent(db, 'sources', 'Чужие профессии изменились — пересчитываю числа у проверенных фильтров');
  }
  if (from !== 'sources') markStale(db, ['sources']);
}

function noteUnapproved(db: Db, from: OnbStep, unapproved: Filter[]): void {
  if (!unapproved.length) return;
  const s = repo.getSettings(db);
  for (const f of unapproved) {
    const text = `${countryMismatch(f, s.conditions) ?? 'Фильтр не сходится со странами'}: с фильтра «${filterTitle(s.role, f)}» снята отметка «Подходит»`;
    addEvent(db, from, text);
    if (from !== 'sources') addEvent(db, 'sources', text);
  }
}

const guardCheck = (deps: SetupDeps) => {
  // 25 UC-16, FL-05: пока идёт проверка, фильтры не правятся и другие шаги не открываются.
  if (deps.check.state().running) throw new ActionError('идёт проверка фильтров — дождитесь её конца');
};
const guardOpen = (db: Db) => {
  if (passed(db)) throw new ActionError('настройка уже пройдена');
};

// --- Шаги ---

/** Открыть шаг (25 UC-02, UC-03): только не дальше дальнего. Агент начинает разговор шага сам — впервые или после правки раннего шага. */
export function openStep(deps: SetupDeps, step: OnbStep): void {
  const { db } = deps;
  guardOpen(db);
  guardCheck(deps);
  const o = repo.getSettings(db).onboarding;
  if (!stepAvailable(o, step)) throw new ActionError(`сначала закройте шаг «${STEP_TITLE[farStep(o)]}»`);
  if (o.openStep !== step) save(db, { ...o, openStep: step });
  kick(deps, step);
}

/** Агент шага говорит сам, если ещё не начинал разговор или шаг задет правкой раннего (25 FL-02). */
export function kick(deps: SetupDeps, step: OnbStep): void {
  if (!hasAgent(step) || isThinking(step) || failedTurn(step)) return;
  const st = repo.getSettings(deps.db).onboarding.steps[step];
  if (!st.greeted) turn(deps, step, 'open');
  else if (st.stale) turn(deps, step, 'stale');
}

/** Закрыть шаг кнопкой (25 FL-01). На уже закрытом шаге кнопка открывает следующий по порядку. */
export function closeStep(deps: SetupDeps, step: OnbStep): { finished: boolean } {
  const { db } = deps;
  guardOpen(db);
  guardCheck(deps);
  const o = repo.getSettings(db).onboarding;
  if (!stepAvailable(o, step)) throw new ActionError(`сначала закройте шаг «${STEP_TITLE[farStep(o)]}»`);
  const blocker = closeBlocker(step, factsOf(db));
  if (blocker) throw new ActionError(blocker);
  if (step === 'sources') {
    finish(deps);
    return { finished: true };
  }
  const next = ONB_STEPS[ONB_STEPS.indexOf(step) + 1];
  save(db, { ...patchStep(o, step, { closed: true }), started: o.started || step === 'resume', openStep: next });
  kick(deps, next);
  return { finished: false };
}

/**
 * Закончить настройку (25 UC-19): подходящие фильтры включаются, остальные остаются выключенными; источники с включёнными
 * фильтрами — включены; настройка отмечается пройденной. Одной записью: промежуточного состояния нет (ER-INT-04).
 * Затем — обычная проверка; её сбой настройку не отменяет (ER-INT-07).
 */
function finish(deps: SetupDeps): void {
  const { db, check } = deps;
  const s = repo.getSettings(db);
  const filters = s.filters.map((f) => ({ ...f, enabled: f.approved }));
  const sources = [...new Set(filters.filter((f) => f.enabled).map((f) => f.source))];
  repo.updateSettings(db, {
    filters,
    enabledSources: [...new Set([...s.enabledSources, ...sources])],
    onboarding: { ...patchStep(s.onboarding, 'sources', { closed: true }), done: true, doneAt: new Date().toISOString() },
  });
  check.clear();
  log('info', `настройка закончена: включено фильтров ${filters.filter((f) => f.enabled).length} из ${filters.length}`);
  try {
    deps.startCheck();
  } catch (error) {
    log('warn', 'первая проверка после настройки не запустилась', error);
  }
}

// --- Разговор шага ---

export function say(deps: SetupDeps, step: OnbStep, text: string): void {
  const { db } = deps;
  guardOpen(db);
  guardCheck(deps);
  if (!hasAgent(step)) throw new ActionError('на шаге «Резюме» разговора с агентом нет');
  if (!stepAvailable(repo.getSettings(db).onboarding, step)) throw new ActionError('шаг ещё не открыт');
  if (isThinking(step)) throw new ActionError('агент ещё отвечает — дождитесь ответа');
  const clean = text.trim();
  if (!clean) throw new ActionError('пустая реплика');
  addUserMessage(db, step, clean);
  turn(deps, step, 'reply');
}

/** «Повторить» — то же обращение к агенту, что не удалось (25 ER-MOD-01, ER-MOD-03). */
export function retry(deps: SetupDeps, step: OnbStep): void {
  guardOpen(deps.db);
  guardCheck(deps);
  if (isThinking(step)) return;
  turn(deps, step, failedTurn(step) ?? 'reply');
}

// --- Шаг «Резюме» ---

/**
 * Подтвердить контакты загруженного файла (25 UC-05, UC-06). Первая загрузка — шаг закрывается, открывается «Роль».
 * Замена — шаги «Роль» и «Опыт» не сбрасываются: их агент получит новый текст и предложит сверить, когда шаг откроют.
 */
export function confirmResume(deps: SetupDeps, uploadId: string, contacts: ResumeContacts, lang: ResumeLang): { finished: boolean } {
  const { db } = deps;
  guardOpen(db);
  guardCheck(deps);
  const replaced = repo.getSettings(db).resumeFile !== null;
  resumeUpload.confirm(db, uploadId, contacts, lang);
  resumeUpload.discard(uploadId);
  if (replaced) markStale(db, ['role', 'did', 'didnt']);
  return closeStep(deps, 'resume');
}

// --- Правки щелчком ---

/** Галочка грейда (25 UC-08): сразу, без агента; действие — в ленту шага; фильтры роли сбрасываются. */
export function toggleGrade(deps: SetupDeps, roleId: string, grade: Grade, fits: boolean): void {
  const { db, check } = deps;
  guardOpen(db);
  guardCheck(deps);
  const s = repo.getSettings(db);
  const row = s.role.roles.find((r) => r.id === roleId);
  if (!row || !GRADES.includes(grade)) throw new ActionError('нет такой роли или грейда');
  if (row.grades[grade].fits === fits) return;
  const after: Role = { ...s.role, roles: s.role.roles.map((r) => (r.id === roleId ? { ...r, grades: { ...r.grades, [grade]: { ...r.grades[grade], fits } } } : r)) };
  const { filters, reset } = resetByRoleChange(s.filters, s.role, after, (id) => check.numbers(id) !== null);
  repo.updateSettings(db, { role: after, filters });
  addEvent(db, 'role', `Вы ${fits ? 'включили' : 'выключили'} ${GRADE_LABEL[grade]} у роли «${row.name}»`);
  afterRoleChange(deps, 'role', s.role, after, reset);
  recheckSteps(db);
}

export type CountryAct =
  | { op: 'remove'; country: string }
  | { op: 'move'; country: string }
  | { op: 'restore'; list: CountryList; country: string }
  | { op: 'removeRegion'; list: CountryList; region: string };

/** Убрать, перенести, вернуть страну; убрать регион (25 UC-12): сразу, без агента; фильтр, который перестал сходиться, получает «!». */
export function countryAct(deps: SetupDeps, act: CountryAct): void {
  const { db } = deps;
  guardOpen(db);
  guardCheck(deps);
  const s = repo.getSettings(db);
  const c = s.conditions;
  let lists = c;
  let text = '';
  if (act.op === 'remove') {
    const from = listOf(c, act.country);
    if (!from) return;
    lists = { ...c, ...removeCountry(c, act.country) };
    text = `Вы убрали ${countryName(act.country)} из «${LIST_LABEL[from]}»`;
  } else if (act.op === 'move') {
    const from = listOf(c, act.country);
    if (!from) return;
    lists = { ...c, ...moveCountry(c, act.country) };
    text = `Вы перенесли ${countryName(act.country)} в «${LIST_LABEL[otherList(from)]}»`;
  } else if (act.op === 'restore') {
    const was = listOf(c, act.country);
    lists = { ...c, ...addCountry(c, act.list, act.country) };
    text = was ? `Вы перенесли ${countryName(act.country)} в «${LIST_LABEL[act.list]}»` : `Вы вернули ${countryName(act.country)} в «${LIST_LABEL[act.list]}»`;
  } else {
    lists = { ...c, ...removeRegion(c, act.list, act.region) };
    text = `Вы убрали регион «${regionName(act.region)}» из «${LIST_LABEL[act.list]}»`;
  }
  if (JSON.stringify(lists) === JSON.stringify(c)) return;
  repo.updateSettings(db, { conditions: lists });
  addEvent(db, 'conditions', text);
  const { unapproved } = saveFilters(db, repo.getSettings(db).filters);
  noteUnapproved(db, 'conditions', unapproved);
  if (repo.getSettings(db).filters.length) markStale(db, ['sources']);
}

/** «Подходит» и возврат в работу (25 UC-17). Отметить можно проверенный фильтр; с «!» по стране — тоже. */
export function approveFilter(deps: SetupDeps, id: string, approved: boolean): void {
  const { db, check } = deps;
  guardOpen(db);
  guardCheck(deps);
  const s = repo.getSettings(db);
  const f = s.filters.find((x) => x.id === id);
  if (!f) throw new ActionError('такого фильтра нет');
  if (f.approved === approved) return;
  if (approved && (check.numbers(id) === null || f.reset)) throw new ActionError('фильтр ещё не проверен — сначала «Проверить фильтры»');
  repo.updateSettings(db, { filters: s.filters.map((x) => (x.id === id ? { ...x, approved } : x)) });
  addEvent(db, 'sources', `${approved ? 'Вы отметили подходящим' : 'Вы вернули в работу'}: «${filterTitle(s.role, f)}»`);
}

/** Удалить фильтр «✕» — в любом состоянии; у фильтра hirify удаляется и поиск в hirify (25 UC-17 AF-2). */
export async function removeFilter(deps: SetupDeps, id: string): Promise<void> {
  const { db, check } = deps;
  guardOpen(db);
  guardCheck(deps);
  const role = repo.getSettings(db).role;
  let removed: Filter;
  try {
    removed = await deleteFilter(db, id, deps.agent.hirifyKey);
  } catch (error) {
    // 25 ER-HIR-07: поиск в hirify не удалился — строка остаётся.
    throw new ActionError(error instanceof Error ? error.message : String(error));
  }
  check.sync();
  addEvent(db, 'sources', `Вы удалили фильтр: «${filterTitle(role, removed)}»`);
}

/** «Проверить фильтры» (25 UC-16): в фоне; по концу — событие с итогом и агент сам разбирает числа. */
export function startFilterCheck(deps: SetupDeps): number {
  const { db, check } = deps;
  guardOpen(db);
  const todo = check.pending();
  if (!todo.length) throw new ActionError('проверять нечего: непроверенных фильтров, которые можно проверить сейчас, нет');
  const started = check.start((summary) => {
    const role = repo.getSettings(db).role;
    // 25 ER-CHK-03: сколько проверено и сколько нет, и почему.
    const failed = summary.failed.length ? `; не проверено: ${summary.failed.length} — ${summary.failed.map((x) => `«${filterTitle(role, x.filter)}»: ${x.reason}`).join('; ')}` : '';
    addEvent(db, 'sources', `Проверены новые фильтры: ${summary.checked.length}${failed}. Отмеченные «Подходит» не трогались`);
    if (summary.checked.length) turn(deps, 'sources', 'checked');
  });
  if (!started) throw new ActionError('проверка уже идёт');
  return todo.length;
}

/** Источник подключён — вход в LinkedIn или ключ hirify: событие в ленту, агент сам предлагает фильтры (25 FL-02, FL-08). */
export function sourceConnected(deps: SetupDeps, source: 'linkedin' | 'hirify'): void {
  const { db } = deps;
  if (passed(db)) return;
  addEvent(db, 'sources', source === 'linkedin' ? 'Вы вошли в LinkedIn' : 'Вы ввели ключ hirify');
  const o = repo.getSettings(db).onboarding;
  // Шаг ещё не открывали — агент предложит фильтры сразу при открытии шага.
  if (o.steps.sources.greeted && o.openStep === 'sources') turn(deps, 'sources', 'connected');
}

// --- Что видит экран ---

function nowLine(view: { running: boolean; rows: FilterRow[]; connected: boolean; thinking: boolean }): string {
  const { rows } = view;
  if (view.running) return 'Идёт проверка: приложение смотрит, что приходит по фильтрам. Отменить нельзя.';
  if (!rows.length) {
    return view.connected
      ? 'Фильтров пока нет. Агент предлагает фильтры ниже — ответьте ему: согласитесь или поправьте словами.'
      : 'Фильтров пока нет. Подключите источник: войдите в LinkedIn или введите ключ hirify — агент предложит фильтры.';
  }
  const pending = rows.filter((r) => r.state === 'new' && !r.blocked).length;
  const waiting = rows.filter((r) => r.state === 'checked').length;
  if (pending) return `Не проверено: ${pending}. Нажмите «Проверить фильтры» — посмотрим, сколько вакансий по ним приходит.`;
  if (waiting) return `Посмотрите числа у фильтров без отметки (${waiting}). Устраивает — нажмите «Подходит». Не устраивает — скажите агенту, что поменять, или удалите фильтр.`;
  if (rows.some((r) => r.state === 'approved')) return 'Подходящие фильтры отмечены. Нажмите «Закончить настройку».';
  return 'Эти фильтры сейчас проверить нельзя — причина указана в строке. Подключите источник или скажите агенту, что поменять.';
}

export function viewOf(deps: SetupDeps): OnboardingView {
  const { db, check } = deps;
  const s = repo.getSettings(db);
  const o = s.onboarding;
  const facts = factsOf(db);
  const state = check.state();
  const connected = connectedSources(db);
  const empty: ResumeContacts = { name: '', email: '', phone: '', linkedin: '', telegram: '' };
  const header = s.resumeFile ? s.resumeHeaders[s.resumeFile.lang] : null;
  const filters: FilterRow[] = s.filters.map((f) => {
    const numbers = state.rows[f.id] ?? null;
    return {
      filter: f,
      title: filterTitle(s.role, f),
      state: filterState(f, { checking: state.checking.includes(f.id), hasNumbers: numbers !== null }),
      numbers: f.reset ? null : numbers,
      reset: f.reset?.note ?? null,
      mismatch: countryMismatch(f, s.conditions),
      noRole: noRoleNote(f),
      blocked: filterBlocked(f, connected),
      error: state.errors[f.id] ?? null,
    };
  });
  const step = o.openStep;
  return {
    passed: setupPassed(o, repo.hasVacancies(db)),
    openStep: step,
    far: farStep(o),
    steps: ONB_STEPS.map((id) => ({
      id,
      title: STEP_TITLE[id],
      closed: o.steps[id].closed,
      available: stepAvailable(o, id) && !state.running,
      summary: stepSummary(id, facts),
      canClose: canClose(id, facts) && !state.running,
      blocker: closeBlocker(id, facts),
    })),
    conversation: hasAgent(step) ? getConversation(db, null, stepScope(step)) : null,
    thinking: isThinking(step),
    agentFailed: failedTurn(step) !== null,
    resume: s.resumeFile,
    contacts: header ? { name: header.name, email: header.email, phone: header.phone, linkedin: header.linkedin, telegram: header.telegram } : empty,
    role: s.role,
    records: haveList(listProximityMap(db)).map((r) => ({ n: r.n, section: r.section, subject: r.entry.subject, evidence: r.entry.evidence })),
    requirements: o.requirements,
    conditions: s.conditions,
    rules: s.role.memoRules,
    check: { running: state.running, pending: check.pending().length },
    sources: connected,
    linkedinWindow: deps.linkedinState?.() === 'login_window',
    filters,
    now: nowLine({ running: state.running, rows: filters, connected: connected.linkedin || connected.hirify, thinking: isThinking('sources') }),
  };
}
