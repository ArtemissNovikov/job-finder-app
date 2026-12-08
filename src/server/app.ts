import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import type { Db } from './db.ts';
import type { Worker } from './worker.ts';
import type { SourceModule } from './sources/types.ts';
import type { LinkedinSource } from './sources/linkedin.ts';
import type { AppState, HirifyStatus, ProximityEntry, Settings, SourceInfo, SourceProbe, StoriesView } from '../shared/types.ts';
import { runCheck } from './collector.ts';
import type { TitleScreen } from './analysis/title-screen.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';
import { enabledSources } from './sources/registry.ts';
import * as setup from './setup.ts';
import { createFilterCheck } from './filter-check.ts';
import { ONB_STEPS } from '../shared/setup.ts';
import type { OnbStep, OnboardingView } from '../shared/setup.ts';
import { GRADES } from '../shared/role.ts';
import type { Grade } from '../shared/role.ts';
import * as resumeUpload from './resume-upload.ts';
import * as filters from './filters.ts';
import * as resumeDesign from './resume-design.ts';
import type { ResumeContacts } from '../shared/setup.ts';
type IdParamsString = { Params: { id: string } };
import { HIRIFY_SECRET, HirifyError, hirifyGet, hirifyReveal, listFeeds } from './sources/hirify.ts';
import { getCompanyPeople, searchForVacancy } from './contacts.ts';
import { usageSummary } from './usage.ts';
import { deleteSecret, hasSecret, readSecret, saveSecret } from './secrets.ts';
import { getStoriesView, listProximityMap } from './profile.ts';
import * as agent from './agent.ts';
import { termHints, transcribe } from './stt.ts';
import * as applications from './applications.ts';
import * as interviews from './interviews.ts';
import * as review from './interview-review.ts';
import { INTERVIEW_STAGES } from '../shared/types.ts';
import type { InterviewStage } from '../shared/types.ts';
import { generateMessage } from './messages.ts';
import * as resume from './resume.ts';
import * as resumePdf from './resume-pdf.ts';
import type { ResumeDoc } from '../shared/resume.ts';
import { track, workingCount } from './tasks.ts';
import { sanitizeSettings } from './settings.ts';
import type { ContactType, MessageFormat, VacancyCard, VacancyStatus } from '../shared/types.ts';
import { CONTACT_TYPE_LABEL, MESSAGE_FORMAT_LABEL, contactCompany } from '../shared/types.ts';

export interface AppDeps {
  db: Db;
  worker: Worker;
  sources: SourceModule[];
  /** Отбор по названию дешёвой моделью (06 раздел 1); нет — берутся все карточки. */
  titleScreen?: TitleScreen;
  /** Вызов Claude у агента — подменяется в тестах. */
  runClaude?: agent.AgentDeps['run'];
  webDir: string;
  proximityMapPath: string;
  /** Документ 16 — стиль сообщений для генератора (BR-08). */
  stylePath: string;
  resumePath: string;
  storiesPath: string;
  /** Папка профиля в папке данных: сюда сохраняется загруженное резюме (08 ON-04). */
  profileDir: string;
  sandboxDir: string;
  dataDir: string;
  whisper: { exe: string; model: string; dir: string };
  /** Свой адрес — для печатной страницы резюме в Chrome (ADR 0015). */
  selfUrl: string;
  onShutdown: () => void;
}

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Заголовок Host — этот компьютер (порт любой: в тестах и у сервера разработки интерфейса он свой). */
export function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return LOCAL_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/** Заголовок Origin — страница с этого компьютера; `null` (файл, песочница) — нет. */
export function isLocalOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOCAL_HOSTNAMES.has(url.hostname);
  } catch {
    return false;
  }
}

export function buildApp(deps: AppDeps) {
  const { db, worker, sources } = deps;
  const app = Fastify({ logger: false });
  let checkRunning = false;

  // Ошибки действий соискателя — 400 с текстом для интерфейса; остальное — 500 и запись в журнал.
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof applications.ActionError) return reply.code(400).send({ error: error.message });
    const message = error instanceof Error ? error.message : String(error);
    // Отказы самого Fastify (тело больше предела, не тот тип, кривой JSON) — ошибка запроса, а не сбой сервера.
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      log('warn', `API: отказ ${status} ${request.method} ${request.url}`, message);
      return reply.code(status).send({ error: status === 413 ? 'файл или текст слишком большой' : message });
    }
    // Адрес запроса — в журнал: по одному стеку Fastify не видно, что именно упало.
    log('error', `API: сбой ${request.method} ${request.url}`, error);
    return reply.code(500).send({ error: message });
  });

  // NFR-02: только запросы к своему адресу и со своих страниц. Слушать 127.0.0.1 мало: любой сайт в браузере может
  // послать сюда POST (CSRF), а через DNS rebinding — и читать ответы под своим именем хоста.
  app.addHook('onRequest', async (request, reply) => {
    const { host, origin } = request.headers;
    if (isLocalHost(host) && (origin === undefined || isLocalOrigin(origin))) return;
    log('warn', `API: отказ запросу не с этого компьютера: ${request.method} ${request.url}, host ${host ?? '—'}, origin ${origin ?? '—'}`);
    return reply.code(403).send({ error: 'запрос не со страницы приложения' });
  });

  app.get('/api/health', async () => ({ ok: true, app: 'job-finder' }));

  // 22, раздел 5: пока настройка не пройдена, открыт только экран настройки — остальное приложение недоступно.
  const SETUP_OPEN = ['/api/health', '/api/state', '/api/onboarding', '/api/resume-upload', '/api/stt', '/api/sources', '/api/shutdown'];
  app.addHook('preHandler', async (request, reply) => {
    const path = request.url.split('?')[0];
    if (!path.startsWith('/api/') || SETUP_OPEN.some((open) => path === open || path.startsWith(`${open}/`))) return;
    if (setup.passed(db)) return;
    return reply.code(409).send({ error: 'сначала закончите настройку' });
  });

  const linkedin = sources.find((s) => s.id === 'linkedin') as LinkedinSource | undefined;

  /** Проверка в фоне (C-06); интерфейс опрашивает /api/state. */
  function startCheck(list: SourceModule[]): boolean {
    if (checkRunning) return false;
    checkRunning = true;
    worker.onCheck();
    runCheck(db, list, deps.titleScreen)
      .catch((error) => log('error', 'проверка источников: сбой', error))
      .finally(() => {
        checkRunning = false;
        worker.wake();
      });
    return true;
  }

  // 05 DS-05: проверка доступа к источнику — при старте приложения и по щелчку на жёлтом источнике; сбор она не заменяет.
  const probes = new Map<string, SourceProbe>();
  async function probeSource(source: SourceModule): Promise<SourceProbe> {
    probes.set(source.id, { ok: null, detail: 'проверяю доступ…', at: new Date().toISOString() });
    let result: SourceProbe;
    try {
      result = { ok: true, detail: await source.probe!(), at: new Date().toISOString() };
    } catch (error) {
      result = { ok: false, detail: error instanceof Error ? error.message : String(error), at: new Date().toISOString() };
    }
    probes.set(source.id, result);
    log(result.ok ? 'info' : 'warn', `источник ${source.id}: проверка доступа — ${result.detail}`);
    return result;
  }
  app.addHook('onListen', async () => {
    for (const source of enabledSources(db, sources)) if (source.probe) probeSource(source).catch(() => undefined);
  });
  app.post<{ Params: { id: string } }>('/api/sources/:id/probe', async (request, reply) => {
    const source = sources.find((s) => s.id === request.params.id);
    if (!source?.probe) return reply.code(404).send({ error: 'у этого источника нет проверки доступа' });
    return probeSource(source);
  });

  app.get('/api/state', async (): Promise<AppState> => {
    const last = repo.latestSourceResults(db);
    const jobs = repo.countJobs(db);
    const workerState = repo.getWorkerState(db);
    const settings = repo.getSettings(db);
    const upcoming = interviews.upcoming(db);
    return {
      check: {
        running: checkRunning,
        lastCheckAt: last?.finishedAt ?? null,
        sources:
          last?.results ??
          enabledSources(db, sources).map((s) => ({ sourceId: s.id, name: s.name, newCount: 0, copies: 0, error: null })),
        probes: Object.fromEntries(probes),
      },
      queue: {
        pending: jobs.pending,
        running: jobs.running,
        pause: workerState.pause,
        waitingForCheck: workerState.waitingForCheck,
        windowCount: workerState.windowCount,
      },
      // 08 TP-5b, IV-07: число «Календаря» — ещё не закончились; «Как прошло?» — закончились без исхода.
      counts: { ...repo.counts(db), interviews: upcoming.next.length, interviewsPending: upcoming.pending.length },
      linkedin: linkedin?.state() ?? 'idle',
      tasks: {
        working: workingCount(),
        ready: (db.prepare('SELECT COUNT(*) AS n FROM vacancies WHERE ready_result IS NOT NULL').get() as { n: number }).n,
      },
      settings,
      setupPassed: setup.passed(db),
    };
  });

  // «Проверить» (C-06): сбор идёт в фоне, интерфейс опрашивает /api/state.
  app.post('/api/check', async (_request, reply) => {
    if (!enabledSources(db, sources).length) return reply.code(400).send({ error: 'не включён ни один источник — «Настройки → Источники»' });
    if (!startCheck(enabledSources(db, sources))) return reply.code(409).send({ error: 'проверка уже идёт' });
    return reply.code(202).send({ started: true });
  });

  // 08 UX-23: окно входа в LinkedIn; после входа сбор LinkedIn запускается сам.
  app.post('/api/sources/linkedin/login', async (_request, reply) => {
    if (!linkedin) return reply.code(404).send({ error: 'источник LinkedIn не подключён' });
    if (linkedin.state() === 'collecting' || linkedin.state() === 'login_window') return reply.code(409).send({ error: 'LinkedIn занят — дождитесь конца' });
    linkedin
      .openLoginWindow(() => {
        // 25 UC-14: пока идёт настройка, после входа агент предлагает фильтры — обычный сбор не запускается.
        if (!setup.passed(db)) return setup.sourceConnected(setupDeps, 'linkedin');
        if (!startCheck([linkedin])) log('info', 'LinkedIn: проверка уже идёт — сбор LinkedIn в следующую');
      })
      .catch((error) => log('error', 'LinkedIn: окно входа', error));
    return reply.code(202).send({ started: true });
  });

  app.get<{ Querystring: { list?: string } }>('/api/vacancies', async (request, reply) => {
    const list = request.query.list ?? 'inbox';
    if (list === 'inbox') return repo.listVacancies(db, 'to_decide');
    if (list === 'rejected') return repo.listVacancies(db, 'rejected');
    return reply.code(400).send({ error: 'list: inbox | rejected' });
  });

  app.get('/api/duplicates', async () => repo.listDuplicates(db));

  // Расход Claude (П-5): за 5 часов — окно подписки, за сутки и неделю.
  app.get('/api/usage', async () => [5, 24, 168].map((hours) => usageSummary(db, hours)));

  // --- Решение по вакансии и отклик (08 TP-3, TP-5, TP-5a) ---

  type IdParams = { Params: { id: string } };
  const id = (request: { params: { id: string } }) => Number(request.params.id);

  app.get<IdParams>('/api/vacancies/:id', async (request): Promise<VacancyCard> => applications.getCard(db, id(request)));

  app.post<IdParams>('/api/vacancies/:id/seen', async (request) => {
    applications.markSeen(db, id(request));
    return { ok: true };
  });

  // 06 TR-09, 08 UX-25: карточки, отсеянные по названию до чтения текста, и «Всё-таки проверить».
  app.get('/api/title-dropped', async () => repo.listTitleDropped(db));

  app.post<{ Body: { sourceId?: unknown; externalId?: unknown } }>('/api/title-dropped/restore', async (request, reply) => {
    const { sourceId, externalId } = request.body ?? {};
    if (typeof sourceId !== 'string' || typeof externalId !== 'string') return reply.code(400).send({ error: 'нужны sourceId и externalId' });
    if (!repo.restoreTitleDecision(db, sourceId, externalId)) return reply.code(404).send({ error: 'такой отсеянной карточки нет' });
    return { ok: true };
  });

  app.post<{ Body: { ids?: unknown; seen?: unknown } }>('/api/rejected/seen', async (request) => {
    const ids = Array.isArray(request.body?.ids) ? request.body.ids.filter((x): x is number => Number.isInteger(x)) : [];
    applications.markRejectedSeen(db, ids, request.body?.seen !== false);
    return { ok: true };
  });

  app.post<IdParams>('/api/vacancies/:id/skip', async (request) => {
    applications.skip(db, id(request));
    return { ok: true };
  });

  app.post<IdParams>('/api/vacancies/:id/undo', async (request) => {
    applications.undoLastStatus(db, id(request));
    return { ok: true };
  });

  app.post<IdParams & { Body: { format?: MessageFormat; maxChars?: number | null; wishes?: string | null } }>(
    '/api/vacancies/:id/messages',
    async (request, reply) => {
      const format = request.body?.format;
      if (!format || !(format in MESSAGE_FORMAT_LABEL)) throw new applications.ActionError('неизвестный формат сообщения');
      // Свой максимум — только у поля на сайте; у остальных форматов лимит из настроек (16), чужое число его не перекрывает.
      const maxChars = format === 'site' && Number.isInteger(request.body?.maxChars) ? Number(request.body?.maxChars) : null;
      // Пишется в фоне (08 UI-01): соискатель может уйти к другой вакансии — в списке горит огонёк.
      const outcome = await track(
        db,
        id(request),
        'message',
        () =>
          generateMessage(
            { db, sandboxDir: deps.sandboxDir, stylePath: deps.stylePath, resumePath: deps.resumePath },
            id(request),
            { format, maxChars, wishes: request.body?.wishes ?? null },
            repo.getSettings(db),
          ),
        (o) => o.kind === 'ok',
      );
      if (outcome.kind === 'ok') return outcome.message;
      const text = outcome.kind === 'limit' ? `лимит подписки: ${outcome.message}` : outcome.message;
      return reply.code(outcome.kind === 'limit' ? 429 : 400).send({ error: text });
    },
  );

  app.put<{ Params: { id: string; format: string }; Body: { subject?: string | null; text?: string } }>(
    '/api/vacancies/:id/messages/:format',
    async (request) => {
      const format = request.params.format as MessageFormat;
      if (!(format in MESSAGE_FORMAT_LABEL) || typeof request.body?.text !== 'string') throw new applications.ActionError('пустое сообщение');
      const current = applications.messagesOf(db, id(request)).find((m) => m.format === format);
      return applications.saveMessage(db, id(request), {
        format,
        subject: format === 'email' ? (request.body.subject ?? current?.subject ?? null) : null,
        text: request.body.text,
        maxChars: current?.maxChars ?? null,
      });
    },
  );

  type ContactBody = { type?: ContactType; value?: string; name?: string | null };
  const contactsFrom = (list: ContactBody[] | undefined) =>
    (list ?? [])
      .filter((c) => c && typeof c.value === 'string' && c.value.trim())
      .map((c) => ({ type: c.type && c.type in CONTACT_TYPE_LABEL ? c.type : ('other' as ContactType), value: c.value!, name: c.name ?? null }));

  app.post<IdParams & { Body: { contacts?: ContactBody[] } }>('/api/vacancies/:id/apply-check', async (request) =>
    applications.applyWarnings(db, id(request), contactsFrom(request.body?.contacts).map((c) => c.value)),
  );

  app.post<IdParams & { Body: { contacts?: ContactBody[] } }>('/api/vacancies/:id/apply', async (request) => {
    applications.apply(db, id(request), contactsFrom(request.body?.contacts));
    return { ok: true };
  });

  // --- Резюме под вакансию (08 TP-3b, ADR 0015): одно на вакансию; пересборка с пожеланием — через «Агента» ---
  app.get<IdParams>('/api/vacancies/:id/resume', async (request) => resume.getView(db, id(request)));
  app.post<IdParams>('/api/vacancies/:id/resume', async (request, reply) => {
    const vacancyId = id(request);
    // Собирается в фоне (08 RV-06): соискатель может уйти к другой вакансии — в списке горит огонёк.
    const outcome = await track(
      db,
      vacancyId,
      'resume',
      () => resume.buildResume({ db, sandboxDir: deps.sandboxDir, fit: (v) => resumePdf.fitCurrent(db, deps.selfUrl, v) }, vacancyId),
      (o) => o.kind === 'ok',
    );
    if (outcome.kind === 'ok') return resume.getView(db, vacancyId);
    const text = outcome.kind === 'limit' ? `лимит подписки: ${outcome.message}` : outcome.message;
    return reply.code(outcome.kind === 'limit' ? 429 : 400).send({ error: text });
  });
  app.put<IdParams & { Body: { doc?: ResumeDoc } }>('/api/vacancies/:id/resume', async (request) => {
    if (!request.body?.doc) throw new applications.ActionError('нет содержимого резюме');
    resume.editDraft(db, id(request), request.body.doc);
    return resume.getView(db, id(request));
  });
  // 08 RV-10: «Скачать PDF» — вёрстка в Chrome, файл в папку резюме, в буфер обмена файлом.
  app.post<IdParams>('/api/vacancies/:id/resume/pdf', async (request, reply) => {
    try {
      return await resumePdf.savePdf(db, deps.selfUrl, id(request));
    } catch (error) {
      log('warn', 'резюме: PDF не сохранён', error);
      return reply.code(400).send({ error: `PDF не сохранён: ${error instanceof Error ? error.message : String(error)}` });
    }
  });
  // 08 RV-09: шаг по истории версий — стрелки и Ctrl+Z / Ctrl+Y.
  app.post<IdParams>('/api/vacancies/:id/resume/undo', async (request) => {
    resume.step(db, id(request), -1);
    return resume.getView(db, id(request));
  });
  app.post<IdParams>('/api/vacancies/:id/resume/redo', async (request) => {
    resume.step(db, id(request), 1);
    return resume.getView(db, id(request));
  });

  app.post<IdParams & { Body: ContactBody }>('/api/vacancies/:id/contacts', async (request) => {
    const [contact] = contactsFrom([request.body ?? {}]);
    if (!contact) throw new applications.ActionError('пустой контакт');
    applications.addContact(db, id(request), contact);
    return { ok: true };
  });

  app.put<IdParams & { Body: { status?: VacancyStatus } }>('/api/vacancies/:id/status', async (request) => {
    if (!request.body?.status) throw new applications.ActionError('укажите статус');
    applications.setStatus(db, id(request), request.body.status);
    return { ok: true };
  });

  // --- Поиск контактов для отклика (TP-3a, CR-08…CR-12, ADR 0011): только по кнопке (NFR-32) ---

  app.get<IdParams>('/api/vacancies/:id/people', async (request) => {
    const card = applications.getCard(db, id(request));
    return getCompanyPeople(db, contactCompany(card));
  });

  app.post<IdParams>('/api/vacancies/:id/people/search', async (request, reply) => {
    const vacancyId = id(request);
    const reveal = async (vid: number) => {
      const key = await readSecret(db, HIRIFY_SECRET);
      if (!key) throw new Error('нет ключа hirify');
      const pub = db
        .prepare("SELECT external_id FROM publications WHERE vacancy_id = ? AND source_id = 'hirify' AND is_copy = 0")
        .get(vid) as { external_id: string } | undefined;
      if (!pub) throw new Error('у вакансии нет публикации hirify');
      return hirifyReveal(key, pub.external_id);
    };
    let outcome;
    try {
      outcome = await track(
        db,
        vacancyId,
        'contacts',
        () => searchForVacancy({ db, sandboxDir: deps.sandboxDir, reveal }, vacancyId, repo.getSettings(db)),
        (o) => o.kind === 'ok',
      );
    } catch (error) {
      throw new applications.ActionError(error instanceof Error ? error.message : String(error));
    }
    if (outcome.kind === 'limit') return reply.code(429).send({ error: `лимит подписки: ${outcome.message}` });
    if (outcome.kind === 'error') return reply.code(400).send({ error: outcome.message });
    if (outcome.revealError) log('warn', `hirify: показ контакта не удался: ${outcome.revealError}`);
    log('info', `поиск контактов: вакансия ${vacancyId}, людей ${outcome.people.length}, отброшено ${outcome.dropped}, ${Math.round(outcome.durationMs / 1000)} с`);
    const card = applications.getCard(db, vacancyId);
    return { ...getCompanyPeople(db, contactCompany(card)), dropped: outcome.dropped };
  });

  app.get<{ Querystring: { filter?: string; q?: string } }>('/api/applications', async (request) => {
    applications.sweepIgnored(db);
    const filter = request.query.filter === 'finished' || request.query.filter === 'skipped' ? request.query.filter : 'active';
    return applications.listApplications(db, filter, request.query.q ?? '');
  });


  // Карта близости (ADR 0008): мастер — база, правит агент настройки (ADR 0012).
  app.get('/api/profile/map', async (): Promise<ProximityEntry[]> => listProximityMap(db));
  // Список историй для просмотра (08 UI-04); правки — только через агента.
  app.get('/api/profile/stories', async (): Promise<StoriesView> => getStoriesView(db));

  // --- Агент настройки (ADR 0012) ---

  const agentDeps: agent.AgentDeps = {
    db,
    sandboxDir: deps.sandboxDir,
    dataDir: deps.dataDir,
    proximityMapPath: deps.proximityMapPath,
    storiesPath: deps.storiesPath,
    hirifyKey: async () => (hasSecret(db, HIRIFY_SECRET) ? readSecret(db, HIRIFY_SECRET) : null),
    wake: () => worker.wake(),
    resumeFit: (vacancyId) => resumePdf.fitCurrent(db, deps.selfUrl, vacancyId),
    working: () => setup.passed(db),
    run: deps.runClaude,
  };

  // --- Первичная настройка (22, разделы 4–5; 25) ---
  const filterCheck = createFilterCheck({ db, sources, titleScreen: deps.titleScreen });
  const setupDeps: setup.SetupDeps = {
    db,
    agent: agentDeps,
    check: filterCheck,
    linkedinState: () => linkedin?.state() ?? 'idle',
    startCheck: () => void startCheck(enabledSources(db, sources)),
  };
  const stepOf = (value: unknown): OnbStep => {
    if (!ONB_STEPS.includes(value as OnbStep)) throw new applications.ActionError('нет такого шага настройки');
    return value as OnbStep;
  };
  const view = (): OnboardingView => setup.viewOf(setupDeps);

  app.get('/api/onboarding', async () => {
    // Открыли экран — агент шага начинает разговор сам, если ещё не начинал (25 FL-02); сбой прошлого обращения не повторяется.
    if (!setup.passed(db) && !filterCheck.state().running) setup.kick(setupDeps, repo.getSettings(db).onboarding.openStep);
    return view();
  });
  app.post<{ Body: { step?: string } }>('/api/onboarding/step', async (request) => {
    setup.openStep(setupDeps, stepOf(request.body?.step));
    return view();
  });
  app.post<{ Body: { step?: string } }>('/api/onboarding/close', async (request) => {
    const { finished } = setup.closeStep(setupDeps, stepOf(request.body?.step));
    return { ...view(), finished };
  });
  app.post<{ Body: { step?: string; text?: string } }>('/api/onboarding/say', async (request) => {
    setup.say(setupDeps, stepOf(request.body?.step), String(request.body?.text ?? ''));
    return view();
  });
  app.post<{ Body: { step?: string } }>('/api/onboarding/retry', async (request) => {
    setup.retry(setupDeps, stepOf(request.body?.step));
    return view();
  });
  app.post<IdParamsString & { Body: { contacts?: ResumeContacts; lang?: string } }>('/api/onboarding/resume/:id/confirm', async (request) => {
    const lang = request.body?.lang === 'ru' ? 'ru' : 'en';
    const empty = { name: '', email: '', phone: '', linkedin: '', telegram: '' };
    setup.confirmResume(setupDeps, request.params.id, { ...empty, ...(request.body?.contacts ?? {}) }, lang);
    return view();
  });
  app.delete<IdParamsString>('/api/onboarding/resume/:id', async (request) => {
    // 25 UC-06 AF-1: ушёл с шага, не нажав кнопку, — новый файл забывается.
    resumeUpload.discard(request.params.id);
    return { ok: true };
  });
  app.post<{ Body: { roleId?: string; grade?: string; fits?: boolean } }>('/api/onboarding/grade', async (request) => {
    const grade = request.body?.grade as Grade;
    if (!GRADES.includes(grade) || typeof request.body?.fits !== 'boolean') throw new applications.ActionError('grade и fits обязательны');
    setup.toggleGrade(setupDeps, String(request.body.roleId ?? ''), grade, request.body.fits);
    return view();
  });
  app.post<{ Body: setup.CountryAct }>('/api/onboarding/countries', async (request) => {
    const act = request.body;
    if (!act || !['remove', 'move', 'restore', 'removeRegion'].includes(act.op)) throw new applications.ActionError('неизвестное действие со страной');
    setup.countryAct(setupDeps, act);
    return view();
  });
  app.post<IdParamsString & { Body: { approved?: boolean } }>('/api/onboarding/filters/:id/approve', async (request) => {
    setup.approveFilter(setupDeps, request.params.id, request.body?.approved !== false);
    return view();
  });
  app.delete<IdParamsString>('/api/onboarding/filters/:id', async (request) => {
    await setup.removeFilter(setupDeps, request.params.id);
    return view();
  });
  app.post('/api/onboarding/check', async () => {
    setup.startFilterCheck(setupDeps);
    return view();
  });
  /** `vacancy` — номер вакансии или «settings» для чата настроек. */
  const chatTarget = (value: string) => (value === 'settings' ? null : Number(value));

  app.get<{ Params: { target: string } }>('/api/agent/:target', async (request) => {
    const target = chatTarget(request.params.target);
    return agent.getConversation(db, target);
  });

  app.post<{ Params: { target: string }; Body: { text?: string } }>('/api/agent/:target', async (request, reply) => {
    const text = request.body?.text?.trim();
    if (!text) throw new applications.ActionError('пустая реплика');
    const outcome = await agent.sendMessage(agentDeps, chatTarget(request.params.target), text);
    if (outcome.kind === 'limit') return reply.code(429).send(outcome.conversation);
    return outcome.conversation;
  });

  // Образец оформления: резюме по банку пунктов (08 ON-08).
  app.get('/api/resume-preview', async () => resume.bankPreview(db));

  // Резюме файлом в общем разговоре (08 ON-04): контакты — на проверку, агенту — текст без них.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 15 * 1024 * 1024 }, (_request, body, done) => done(null, body));
  app.post<{ Querystring: { name?: string } }>('/api/resume-upload', async (request) =>
    resumeUpload.receive(deps.profileDir, request.body as Buffer, String(request.query.name ?? 'resume'), db),
  );
  app.post<IdParamsString & { Body: { contacts?: ResumeContacts; lang?: string } }>('/api/resume-upload/:id/confirm', async (request, reply) => {
    const lang = request.body?.lang === 'ru' ? 'ru' : 'en';
    const empty = { name: '', email: '', phone: '', linkedin: '', telegram: '' };
    const { message, upload } = resumeUpload.confirm(db, request.params.id, { ...empty, ...(request.body?.contacts ?? {}) }, lang);
    // 08 ON-08: оформление PDF — в фоне, картинка с закрашенными контактами; агент увидит его в следующих ответах.
    if (upload.kind === 'pdf') {
      const mask = [...Object.values(upload.confirmed ?? {}), ...Object.values(upload.found)].filter(Boolean);
      resumeDesign.analyzeDesign({ db, sandboxDir: deps.sandboxDir }, { path: upload.path, fileName: upload.fileName, mask }).catch((error) => log('warn', 'оформление резюме: сбой', error));
    }
    const outcome = await agent.sendMessage(agentDeps, null, message);
    if (outcome.kind === 'limit') return reply.code(429).send(outcome.conversation);
    return outcome.conversation;
  });

  // «Очистить разговор» — общий или вакансии (ADR 0012, дополнение 2026-11-18).
  app.delete<{ Params: { target: string } }>('/api/agent/:target', async (request) => {
    agent.clearConversation(db, chatTarget(request.params.target));
    return { ok: true };
  });

  app.get('/api/edits', async () => agent.listEdits(db));

  // --- Интервью и календарь (08 TP-5b): вносит агент; здесь — просмотр, «в календаре», «Как прошло?», .ics ---

  app.get<{ Querystring: { from?: string; to?: string } }>('/api/interviews', async (request) => ({
    interviews: interviews.listInterviews(db, request.query.from, request.query.to),
    ...interviews.upcoming(db),
  }));

  app.post<IdParams & { Body: { inCalendar?: boolean } }>('/api/interviews/:id/calendar', async (request) => {
    interviews.setInCalendar(db, id(request), request.body?.inCalendar === true);
    return { ok: true };
  });

  app.post<IdParams & { Body: { outcome?: 'next' | 'declined' } }>('/api/interviews/:id/outcome', async (request) => {
    interviews.setOutcome(db, id(request), request.body?.outcome as 'next' | 'declined');
    return { ok: true };
  });

  app.delete<IdParams>('/api/interviews/:id/outcome', async (request) => {
    interviews.undoOutcome(db, id(request));
    return { ok: true };
  });

  app.get<IdParams>('/api/interviews/:id/ics', async (request, reply) =>
    reply
      .header('content-type', 'text/calendar; charset=utf-8')
      .header('content-disposition', `attachment; filename="interview-${id(request)}.ics"`)
      .send(interviews.icsOf(db, id(request))),
  );

  // --- Разбор интервью по транскрипту (08 TP-5c) ---

  /** Разбор идёт в фоне с огоньком в списке (IR-05, UI-01); ответа не ждём. */
  const startReview = (interviewId: number): void => {
    if (!review.canRun(db, interviewId)) return;
    const vacancyId = interviews.getInterview(db, interviewId).vacancyId;
    void track(db, vacancyId, 'review', () => review.analyze({ db, sandboxDir: deps.sandboxDir }, interviewId), (o) => o.kind === 'ok').catch((error) => log('warn', 'разбор интервью не удался', error));
  };

  app.get<IdParams>('/api/vacancies/:id/reviews', async (request) => review.briefsOf(db, id(request)));
  app.get<IdParams>('/api/interviews/:id/review', async (request) => review.view(db, id(request)));

  // Предел тела — с запасом к 3 МБ файла: в JSON кавычки и переводы строк занимают по два байта.
  app.post<IdParams & { Body: { fileName?: string; text?: string } }>('/api/interviews/:id/transcript', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    if (typeof request.body?.text !== 'string') throw new applications.ActionError('нет текста транскрипта');
    // Тот же транскрипт загружен ещё раз — разбор уже есть, Claude не зовём.
    if (review.upload(db, id(request), String(request.body.fileName ?? ''), request.body.text).state !== 'ready') startReview(id(request));
    return review.brief(db, id(request));
  });

  app.post<IdParams & { Body: { speaker?: string } }>('/api/interviews/:id/review/me', async (request) => {
    // Вернули прежнего говорящего — прежний разбор снова годен, Claude не зовём.
    if (review.setMe(db, id(request), String(request.body?.speaker ?? '')).state !== 'ready') startReview(id(request));
    return review.brief(db, id(request));
  });

  app.post<IdParams>('/api/interviews/:id/review/run', async (request) => {
    if (!review.canRun(db, id(request))) throw new applications.ActionError('разбор сейчас не запустить: нет транскрипта, не выбрано «кто вы» или разбор уже идёт');
    startReview(id(request));
    return review.brief(db, id(request));
  });

  // Прошедшее интервью под транскрипт (IR-03): единственная запись интервью мимо агента.
  app.post<IdParams & { Body: { stage?: string; stageName?: string; date?: string; time?: string } }>('/api/vacancies/:id/interviews/past', async (request) => {
    const body = request.body ?? {};
    const stage = body.stage as InterviewStage;
    if (!INTERVIEW_STAGES.includes(stage)) throw new applications.ActionError('выберите этап');
    const tz = repo.getSettings(db).timeZone;
    const startsAt = interviews.pastStart(body.date ?? '', body.time ?? null, tz);
    if (!startsAt) throw new applications.ActionError('укажите дату интервью');
    return { interviewId: interviews.addPast(db, { vacancyId: id(request), stage, stageName: body.stageName?.trim() || null, startsAt, employerTz: tz }) };
  });

  app.post<IdParams>('/api/edits/:id/undo', async (request) => {
    try {
      await agent.undoEdit(agentDeps, id(request));
    } catch (error) {
      if (error instanceof applications.ActionError) throw error;
      throw new applications.ActionError(error instanceof HirifyError ? `hirify: ${error.message}` : String(error));
    }
    return { ok: true };
  });

  app.post<{ Body: { vacancyIds?: number[] } }>('/api/recheck', async (request) => {
    const ids = (request.body?.vacancyIds ?? []).filter(Number.isInteger);
    const queued = applications.recheck(db, ids);
    worker.wake();
    return { queued: queued.length };
  });

  // --- Распознавание речи (ADR 0012, NFR-33): WAV 16 кГц моно, до 5 минут; аудио не хранится ---

  app.addContentTypeParser('audio/wav', { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 }, (_request, body, done) => done(null, body));


  app.post('/api/stt', async (request, reply) => {
    const wav = request.body as Buffer;
    if (!Buffer.isBuffer(wav) || wav.length < 1000) return reply.code(400).send({ error: 'ничего не расслышал — скажите ещё раз' });
    const result = await transcribe(deps.whisper, wav, termHints(...agent.sttSources(db)));
    if (result.kind === 'error') return reply.code(400).send({ error: result.message });
    return { text: result.text };
  });

  app.post('/api/worker/resume', async () => {
    worker.resume();
    return { ok: true };
  });

  app.put<{ Body: Partial<Settings> }>('/api/settings', async (request) => {
    const settings = repo.updateSettings(db, sanitizeSettings(request.body ?? {}));
    worker.wake();
    return settings;
  });

  app.get('/api/sources', async (): Promise<SourceInfo[]> => {
    const enabled = repo.getSettings(db).enabledSources;
    return sources.map((s) => ({ id: s.id, name: s.name, enabled: enabled.includes(s.id) }));
  });

  // Ключ hirify принимает только этот локальный сервер и сразу шифрует (secrets.ts); обратно не отдаётся.
  app.put<{ Body: { key?: string } }>('/api/sources/hirify/key', async (request, reply) => {
    const key = request.body?.key?.trim();
    if (!key) return reply.code(400).send({ error: 'пустой ключ' });
    try {
      await hirifyGet(key, '/api/agent/me');
    } catch (error) {
      return reply.code(400).send({ error: `hirify не принял ключ: ${error instanceof Error ? error.message : error}` });
    }
    await saveSecret(db, HIRIFY_SECRET, key);
    const settings = repo.getSettings(db);
    if (!settings.enabledSources.includes('hirify')) {
      repo.updateSettings(db, { enabledSources: [...settings.enabledSources, 'hirify'] });
    }
    log('info', 'hirify: ключ сохранён');
    // 25 UC-15: сохранённые поиски аккаунта появляются строками сразу; пока идёт настройка, агент предлагает фильтры.
    await filters.syncHirify(db, key).catch((error) => log('warn', 'hirify: сверка поисков не удалась', String(error)));
    setup.sourceConnected(setupDeps, 'hirify');
    return { ok: true };
  });

  app.delete('/api/sources/hirify/key', async () => {
    deleteSecret(db, HIRIFY_SECRET);
    return { ok: true };
  });

  app.get('/api/sources/hirify', async (): Promise<HirifyStatus> => {
    const status: HirifyStatus = { hasKey: hasSecret(db, HIRIFY_SECRET), account: null, error: null };
    if (!status.hasKey) return status;
    try {
      const key = (await readSecret(db, HIRIFY_SECRET))!;
      const { data } = await hirifyGet<{
        plan?: string;
        plan_expires_at?: string | null;
        quota?: { read?: { remaining?: number }; requests?: { remaining?: number } };
      }>(key, '/api/agent/me');
      status.account = {
        plan: data.plan ?? '—',
        planExpiresAt: data.plan_expires_at ?? null,
        readsRemaining: data.quota?.read?.remaining ?? null,
        requestsRemaining: data.quota?.requests?.remaining ?? null,
      };
      // 25 ER-INT-05: фильтры hirify сверяются с сохранёнными поисками аккаунта.
      await filters.syncHirify(db, key);
    } catch (error) {
      status.error = error instanceof HirifyError ? `${error.message} (${error.code})` : String(error);
    }
    return status;
  });

  // Фильтры источников в работающем приложении (05 DS-09): включить, выключить, убрать. Добавить и изменить — через агента.
  app.put<{ Params: { id: string }; Body: { enabled?: boolean } }>('/api/filters/:id', async (request, reply) => {
    if (typeof request.body?.enabled !== 'boolean') return reply.code(400).send({ error: 'enabled: true | false' });
    try {
      filters.toggleFilter(db, request.params.id, request.body.enabled);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) });
    }
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/api/filters/:id', async (request, reply) => {
    try {
      await filters.deleteFilter(db, request.params.id, () => readSecret(db, HIRIFY_SECRET));
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
    return { ok: true };
  });

  app.post('/api/shutdown', async () => {
    setTimeout(deps.onShutdown, 100);
    return { ok: true };
  });

  if (existsSync(deps.webDir)) {
    app.register(fastifyStatic, { root: deps.webDir });
  } else {
    app.get('/', async (_request, reply) =>
      reply.type('text/html; charset=utf-8').send('<p>Интерфейс не собран: выполните <code>npm run build</code>.</p>'),
    );
  }

  return app;
}
