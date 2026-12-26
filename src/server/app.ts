import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import type { Db } from './db.ts';
import type { Worker } from './worker.ts';
import type { SourceModule } from './sources/types.ts';
import type { AppState, HirifyStatus, ProximityEntry, SourceInfo, SourceProbe, StoriesView } from '../shared/types.ts';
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
import * as resumeUpload from './resume-upload.ts';
import * as filters from './filters.ts';
import * as resumeDesign from './resume-design.ts';
import type { ResumeContacts } from '../shared/setup.ts';
import { HIRIFY_SECRET, HirifyError, hirifyGet, hirifyReveal } from './sources/hirify.ts';
import { getCompanyPeople, searchForVacancy } from './contacts.ts';
import { deleteSecret, hasSecret, readSecret, saveSecret } from './secrets.ts';
import { getStoriesView, listProximityMap } from './profile.ts';
import * as agent from './agent.ts';
import { readShown } from './approval.ts';
import { termHints, transcribe } from './stt.ts';
import * as applications from './applications.ts';
import * as interviews from './interviews.ts';
import * as review from './interview-review.ts';
import { generateMessage } from './messages.ts';
import * as resume from './resume.ts';
import * as resumePdf from './resume-pdf.ts';
import { readResumeDoc } from '../shared/resume.ts';
import { track } from './tasks.ts';
import { workingCount } from './working.ts';
import { sanitizeSettings } from './settings.ts';
import type { ContactType, VacancyCard } from '../shared/types.ts';
import { CONTACT_TYPES, INTERVIEW_OUTCOMES, INTERVIEW_STAGES, MESSAGE_FORMATS, STATUSES, contactCompany } from '../shared/types.ts';
import { COUNTRY_LISTS } from '../shared/country-lists.ts';
import { numberOrNull, oneOf, orNull, readable, record, text } from '../shared/read.ts';

export interface AppDeps {
  db: Db;
  worker: Worker;
  sources: SourceModule[];
  titleScreen?: TitleScreen;
  runClaude?: agent.AgentDeps['run'];
  webDir: string;
  proximityMapPath: string;
  stylePath: string;
  resumePath: string;
  storiesPath: string;
  profileDir: string;
  sandboxDir: string;
  dataDir: string;
  whisper: { exe: string; model: string; dir: string };
  selfUrl: string;
  onShutdown: () => void;
}

// Тело, адрес и строка запроса — неизвестного вида: каждое поле читается проверкой.
const bodyOf = (request: { body: unknown }) => record(request.body);
const queryOf = (request: { query: unknown }) => record(request.query);
const param = (request: { params: unknown }, name = 'id') => text(record(request.params)[name]);
const id = (request: { params: unknown }) => Number(param(request));

const RESUME_CONTACTS = ['name', 'email', 'phone', 'linkedin', 'telegram'] as const;

const integer = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) ? value : null);
const langOf = (value: unknown) => (value === 'ru' ? 'ru' : 'en');

function readContact(raw: unknown): { type: ContactType; value: string; name: string | null } | null {
  const contact = record(raw);
  const value = text(contact.value);
  return value.trim() ? { type: oneOf(CONTACT_TYPES, contact.type) ?? 'other', value, name: orNull(contact.name) } : null;
}

function contactsFrom(list: unknown) {
  if (!Array.isArray(list ?? [])) throw new applications.ActionError('contacts — не список');
  return readable(list, readContact);
}

function resumeContacts(raw: unknown): ResumeContacts {
  const c = record(raw);
  return { name: text(c.name), email: text(c.email), phone: text(c.phone), linkedin: text(c.linkedin), telegram: text(c.telegram) };
}

function countryAct(raw: unknown): setup.CountryAct | null {
  const act = record(raw);
  const country = text(act.country);
  if (act.op === 'remove' || act.op === 'move') return { op: act.op, country };
  const list = oneOf(COUNTRY_LISTS, act.list);
  if (act.op === 'restore' && list) return { op: act.op, list, country };
  return act.op === 'removeRegion' && list ? { op: act.op, list, region: text(act.region) } : null;
}

function stepOf(request: { body: unknown }): OnbStep {
  const step = oneOf(ONB_STEPS, bodyOf(request).step);
  if (!step) throw new applications.ActionError('нет такого шага настройки');
  return step;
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

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof applications.ActionError) return reply.code(400).send({ error: error.message });
    const message = error instanceof Error ? error.message : String(error);
    // Отказы самого Fastify (тело больше предела, не тот тип, кривой JSON) — ошибка запроса, а не сбой сервера.
    const status = record(error).statusCode;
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

  const linkedin = sources.find((s) => s.id === 'linkedin');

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

  const probes = new Map<string, SourceProbe>();
  async function probeSource(source: SourceModule): Promise<SourceProbe | null> {
    if (!source.probe) return null;
    probes.set(source.id, { ok: null, detail: 'проверяю доступ…', at: new Date().toISOString() });
    let result: SourceProbe;
    try {
      result = { ok: true, detail: await source.probe(), at: new Date().toISOString() };
    } catch (error) {
      result = { ok: false, detail: error instanceof Error ? error.message : String(error), at: new Date().toISOString() };
    }
    probes.set(source.id, result);
    log(result.ok ? 'info' : 'warn', `источник ${source.id}: проверка доступа — ${result.detail}`);
    return result;
  }
  app.addHook('onListen', async () => {
    for (const source of enabledSources(db, sources)) probeSource(source).catch(() => undefined);
  });
  app.post('/api/sources/:id/probe', async (request, reply) => {
    const source = sources.find((s) => s.id === param(request));
    const probe = source ? await probeSource(source) : null;
    return probe ?? reply.code(404).send({ error: 'у этого источника нет проверки доступа' });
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
      counts: { ...repo.counts(db), interviews: upcoming.next.length, interviewsPending: upcoming.pending.length },
      linkedin: linkedin?.state?.() ?? 'idle',
      tasks: {
        working: workingCount(),
        ready: repo.countReady(db),
      },
      settings,
      setupPassed: setup.passed(db),
    };
  });

  app.post('/api/check', async (_request, reply) => {
    if (!enabledSources(db, sources).length) return reply.code(400).send({ error: 'не включён ни один источник — «Настройки → Источники»' });
    if (!startCheck(enabledSources(db, sources))) return reply.code(409).send({ error: 'проверка уже идёт' });
    return reply.code(202).send({ started: true });
  });

  app.post('/api/sources/linkedin/login', async (_request, reply) => {
    if (!linkedin?.openLoginWindow) return reply.code(404).send({ error: 'источник LinkedIn не подключён' });
    const state = linkedin.state?.();
    if (state === 'collecting' || state === 'login_window') return reply.code(409).send({ error: 'LinkedIn занят — дождитесь конца' });
    linkedin
      .openLoginWindow(() => {
        // 25 UC-14: пока идёт настройка, после входа агент предлагает фильтры — обычный сбор не запускается.
        if (!setup.passed(db)) return setup.sourceConnected(setupDeps, 'linkedin');
        if (!startCheck([linkedin])) log('info', 'LinkedIn: проверка уже идёт — сбор LinkedIn в следующую');
      })
      .catch((error) => log('error', 'LinkedIn: окно входа', error));
    return reply.code(202).send({ started: true });
  });

  app.get('/api/vacancies', async (request, reply) => {
    const { list = 'inbox' } = queryOf(request);
    if (list === 'inbox') return repo.listVacancies(db, 'to_decide');
    if (list === 'rejected') return repo.listVacancies(db, 'rejected');
    return reply.code(400).send({ error: 'list: inbox | rejected' });
  });

  app.get('/api/duplicates', async () => repo.listDuplicates(db));

  app.get('/api/usage', async () => [5, 24, 168].map((hours) => repo.usageSummary(db, hours)));

  app.get('/api/vacancies/:id', async (request): Promise<VacancyCard> => applications.getCard(db, id(request)));

  app.post('/api/vacancies/:id/seen', async (request) => {
    applications.markSeen(db, id(request));
    return { ok: true };
  });

  app.get('/api/title-dropped', async () => repo.listTitleDropped(db));

  app.post('/api/title-dropped/restore', async (request, reply) => {
    const { sourceId, externalId } = bodyOf(request);
    if (typeof sourceId !== 'string' || typeof externalId !== 'string') return reply.code(400).send({ error: 'нужны sourceId и externalId' });
    if (!repo.restoreTitleDecision(db, sourceId, externalId)) return reply.code(404).send({ error: 'такой отсеянной карточки нет' });
    return { ok: true };
  });

  app.post('/api/rejected/seen', async (request) => {
    const { ids, seen } = bodyOf(request);
    applications.markRejectedSeen(db, readable(ids, integer), seen !== false);
    return { ok: true };
  });

  app.post('/api/vacancies/:id/skip', async (request) => {
    applications.skip(db, id(request));
    return { ok: true };
  });

  app.post('/api/vacancies/:id/undo', async (request) => {
    applications.undoLastStatus(db, id(request));
    return { ok: true };
  });

  app.post('/api/vacancies/:id/messages', async (request, reply) => {
    const body = bodyOf(request);
    const format = oneOf(MESSAGE_FORMATS, body.format);
    if (!format) throw new applications.ActionError('неизвестный формат сообщения');
    // Свой максимум — только у поля на сайте; у остальных форматов лимит из настроек (16), чужое число его не перекрывает.
    const maxChars = format === 'site' ? integer(body.maxChars) : null;
    const outcome = await track(
      db,
      id(request),
      'message',
      () =>
        generateMessage(
          { db, sandboxDir: deps.sandboxDir, stylePath: deps.stylePath, resumePath: deps.resumePath },
          id(request),
          { format, maxChars, wishes: orNull(body.wishes) },
          repo.getSettings(db),
        ),
      (o) => o.kind === 'ok',
    );
    if (outcome.kind === 'ok') return outcome.message;
    const error = outcome.kind === 'limit' ? `лимит подписки: ${outcome.message}` : outcome.message;
    return reply.code(outcome.kind === 'limit' ? 429 : 400).send({ error });
  });

  app.put('/api/vacancies/:id/messages/:format', async (request) => {
    const body = bodyOf(request);
    const format = oneOf(MESSAGE_FORMATS, param(request, 'format'));
    if (!format || typeof body.text !== 'string') throw new applications.ActionError('пустое сообщение');
    const current = applications.messagesOf(db, id(request)).find((m) => m.format === format);
    return applications.saveMessage(db, id(request), {
      format,
      subject: format === 'email' ? (orNull(body.subject) ?? current?.subject ?? null) : null,
      text: body.text,
      maxChars: current?.maxChars ?? null,
    });
  });

  app.post('/api/vacancies/:id/apply-check', async (request) =>
    applications.applyWarnings(db, id(request), contactsFrom(bodyOf(request).contacts).map((c) => c.value)),
  );

  app.post('/api/vacancies/:id/apply', async (request) => {
    applications.apply(db, id(request), contactsFrom(bodyOf(request).contacts));
    return { ok: true };
  });

  app.get('/api/vacancies/:id/resume', async (request) => resume.getView(db, id(request)));
  app.post('/api/vacancies/:id/resume', async (request, reply) => {
    const vacancyId = id(request);
    const outcome = await track(
      db,
      vacancyId,
      'resume',
      () => resume.buildResume({ db, sandboxDir: deps.sandboxDir, fit: (v) => resumePdf.fitCurrent(db, deps.selfUrl, v) }, vacancyId),
      (o) => o.kind === 'ok',
    );
    if (outcome.kind === 'ok') return resume.getView(db, vacancyId);
    const error = outcome.kind === 'limit' ? `лимит подписки: ${outcome.message}` : outcome.message;
    return reply.code(outcome.kind === 'limit' ? 429 : 400).send({ error });
  });
  app.put('/api/vacancies/:id/resume', async (request) => {
    const doc = readResumeDoc(bodyOf(request).doc);
    if (!doc) throw new applications.ActionError('это не содержимое резюме');
    resume.editDraft(db, id(request), doc);
    return resume.getView(db, id(request));
  });
  app.post('/api/vacancies/:id/resume/pdf', async (request, reply) => {
    try {
      return await resumePdf.savePdf(db, deps.selfUrl, id(request));
    } catch (error) {
      log('warn', 'резюме: PDF не сохранён', error);
      return reply.code(400).send({ error: `PDF не сохранён: ${error instanceof Error ? error.message : String(error)}` });
    }
  });
  app.post('/api/vacancies/:id/resume/undo', async (request) => {
    resume.step(db, id(request), -1);
    return resume.getView(db, id(request));
  });
  app.post('/api/vacancies/:id/resume/redo', async (request) => {
    resume.step(db, id(request), 1);
    return resume.getView(db, id(request));
  });

  app.post('/api/vacancies/:id/contacts', async (request) => {
    const contact = readContact(request.body);
    if (!contact) throw new applications.ActionError('пустой контакт');
    applications.addContact(db, id(request), contact);
    return { ok: true };
  });

  app.put('/api/vacancies/:id/status', async (request) => {
    const body = bodyOf(request);
    if (!body.status) throw new applications.ActionError('укажите статус');
    const status = oneOf(STATUSES, body.status);
    if (!status) throw new applications.ActionError(repo.vacancyHead(db, id(request)) ? 'такой статус вручную не ставится' : 'вакансия не найдена');
    applications.setStatus(db, id(request), status);
    return { ok: true };
  });

  // --- Поиск контактов для отклика (TP-3a, CR-08…CR-12, ADR 0011): только по кнопке (NFR-32) ---

  app.get('/api/vacancies/:id/people', async (request) => {
    const card = applications.getCard(db, id(request));
    return getCompanyPeople(db, contactCompany(card));
  });

  app.post('/api/vacancies/:id/people/search', async (request, reply) => {
    const vacancyId = id(request);
    const reveal = async (vid: number) => {
      const key = await readSecret(db, HIRIFY_SECRET);
      if (!key) throw new Error('нет ключа hirify');
      const externalId = repo.externalIdOf(db, vid, 'hirify');
      if (externalId === null) throw new Error('у вакансии нет публикации hirify');
      return hirifyReveal(key, externalId);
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

  app.get('/api/applications', async (request) => {
    applications.sweepIgnored(db);
    const { filter, q } = queryOf(request);
    return applications.listApplications(db, filter === 'finished' || filter === 'skipped' ? filter : 'active', text(q));
  });

  app.get('/api/profile/map', async (): Promise<ProximityEntry[]> => listProximityMap(db));
  // Список историй для просмотра (08 UI-04); правки — только через агента.
  app.get('/api/profile/stories', async (): Promise<StoriesView> => getStoriesView(db));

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

  const filterCheck = createFilterCheck({ db, sources, titleScreen: deps.titleScreen });
  const setupDeps: setup.SetupDeps = {
    db,
    agent: agentDeps,
    check: filterCheck,
    linkedinState: () => linkedin?.state?.() ?? 'idle',
    startCheck: () => void startCheck(enabledSources(db, sources)),
  };
  const view = (): OnboardingView => setup.viewOf(setupDeps);

  app.get('/api/onboarding', async () => {
    // Открыли экран — агент шага начинает разговор сам, если ещё не начинал (25 FL-02); сбой прошлого обращения не повторяется.
    if (!setup.passed(db) && !filterCheck.state().running) setup.kick(setupDeps, repo.getSettings(db).onboarding.openStep);
    return view();
  });
  app.post('/api/onboarding/step', async (request) => {
    setup.openStep(setupDeps, stepOf(request));
    return view();
  });
  app.post('/api/onboarding/close', async (request) => {
    const { finished } = setup.closeStep(setupDeps, stepOf(request));
    return { ...view(), finished };
  });
  app.post('/api/onboarding/say', async (request) => {
    await setup.say(setupDeps, stepOf(request), text(bodyOf(request).text));
    return view();
  });
  app.post('/api/onboarding/confirm', async (request) => {
    await setup.confirm(setupDeps, stepOf(request), readShown(bodyOf(request).proposals));
    return view();
  });
  app.post('/api/onboarding/retry', async (request) => {
    setup.retry(setupDeps, stepOf(request));
    return view();
  });
  app.post('/api/onboarding/resume/:id/confirm', async (request) => {
    const { contacts, lang } = bodyOf(request);
    setup.confirmResume(setupDeps, param(request), resumeContacts(contacts), langOf(lang));
    return view();
  });
  app.delete('/api/onboarding/resume/:id', async (request) => {
    resumeUpload.discard(param(request));
    return { ok: true };
  });
  app.post('/api/onboarding/grade', async (request) => {
    const body = bodyOf(request);
    const grade = oneOf(GRADES, body.grade);
    if (!grade || typeof body.fits !== 'boolean') throw new applications.ActionError('grade и fits обязательны');
    setup.toggleGrade(setupDeps, text(body.roleId), grade, body.fits);
    return view();
  });
  app.post('/api/onboarding/countries', async (request) => {
    const act = countryAct(request.body);
    if (!act) throw new applications.ActionError('неизвестное действие со страной');
    setup.countryAct(setupDeps, act);
    return view();
  });
  app.post('/api/onboarding/filters/:id/approve', async (request) => {
    setup.approveFilter(setupDeps, param(request), bodyOf(request).approved !== false);
    return view();
  });
  app.delete('/api/onboarding/filters/:id', async (request) => {
    await setup.removeFilter(setupDeps, param(request));
    return view();
  });
  app.post('/api/onboarding/check', async () => {
    setup.startFilterCheck(setupDeps);
    return view();
  });
  const chatTarget = (request: { params: unknown }) => {
    const target = param(request, 'target');
    return target === 'settings' ? null : Number(target);
  };

  app.get('/api/agent/:target', async (request) => agent.getConversation(db, chatTarget(request)));

  app.post('/api/agent/:target', async (request, reply) => {
    const said = text(bodyOf(request).text).trim();
    if (!said) throw new applications.ActionError('пустая реплика');
    const outcome = await agent.sendMessage(agentDeps, chatTarget(request), said);
    if (outcome.kind === 'limit') return reply.code(429).send(outcome.conversation);
    return outcome.conversation;
  });

  app.post('/api/agent/:target/confirm', async (request) =>
    agent.confirmProposals(agentDeps, chatTarget(request), readShown(bodyOf(request).proposals)),
  );

  app.get('/api/resume-preview', async () => resume.bankPreview(db));

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 15 * 1024 * 1024 }, (_request, body, done) => done(null, body));
  app.post('/api/resume-upload', async (request) =>
    resumeUpload.receive(deps.profileDir, Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0), orNull(queryOf(request).name) ?? 'resume', db),
  );
  app.post('/api/resume-upload/:id/confirm', async (request, reply) => {
    const { contacts, lang } = bodyOf(request);
    const { message, upload } = resumeUpload.confirm(db, param(request), resumeContacts(contacts), langOf(lang));
    if (upload.kind === 'pdf') {
      const mask = [upload.confirmed, upload.found].flatMap((c) => RESUME_CONTACTS.map((field) => c?.[field] ?? '')).filter(Boolean);
      resumeDesign.analyzeDesign({ db, sandboxDir: deps.sandboxDir }, { path: upload.path, fileName: upload.fileName, mask }).catch((error) => log('warn', 'оформление резюме: сбой', error));
    }
    const outcome = await agent.sendMessage(agentDeps, null, message);
    if (outcome.kind === 'limit') return reply.code(429).send(outcome.conversation);
    return outcome.conversation;
  });

  app.delete('/api/agent/:target', async (request) => {
    agent.clearConversation(db, chatTarget(request));
    return { ok: true };
  });

  app.get('/api/edits', async () => agent.listEdits(db));

  app.get('/api/interviews', async (request) => {
    const { from, to } = queryOf(request);
    return { interviews: interviews.listInterviews(db, text(from), text(to)), ...interviews.upcoming(db) };
  });

  app.post('/api/interviews/:id/calendar', async (request) => {
    interviews.setInCalendar(db, id(request), bodyOf(request).inCalendar === true);
    return { ok: true };
  });

  app.post('/api/interviews/:id/outcome', async (request) => {
    const interview = interviews.getInterview(db, id(request));
    const outcome = oneOf(INTERVIEW_OUTCOMES, bodyOf(request).outcome);
    if (!outcome) throw new applications.ActionError('неизвестный исход интервью');
    interviews.setOutcome(db, interview.id, outcome);
    return { ok: true };
  });

  app.delete('/api/interviews/:id/outcome', async (request) => {
    interviews.undoOutcome(db, id(request));
    return { ok: true };
  });

  app.get('/api/interviews/:id/ics', async (request, reply) =>
    reply
      .header('content-type', 'text/calendar; charset=utf-8')
      .header('content-disposition', `attachment; filename="interview-${id(request)}.ics"`)
      .send(interviews.icsOf(db, id(request))),
  );

  const startReview = (interviewId: number): void => {
    if (!review.canRun(db, interviewId)) return;
    const vacancyId = interviews.getInterview(db, interviewId).vacancyId;
    void track(db, vacancyId, 'review', () => review.analyze({ db, sandboxDir: deps.sandboxDir }, interviewId), (o) => o.kind === 'ok').catch((error) => log('warn', 'разбор интервью не удался', error));
  };

  app.get('/api/vacancies/:id/reviews', async (request) => review.briefsOf(db, id(request)));
  app.get('/api/interviews/:id/review', async (request) => review.view(db, id(request)));

  // Предел тела — с запасом к 3 МБ файла: в JSON кавычки и переводы строк занимают по два байта.
  app.post('/api/interviews/:id/transcript', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    const body = bodyOf(request);
    if (typeof body.text !== 'string') throw new applications.ActionError('нет текста транскрипта');
    // Тот же транскрипт загружен ещё раз — разбор уже есть, Claude не зовём.
    if (review.upload(db, id(request), text(body.fileName), body.text).state !== 'ready') startReview(id(request));
    return review.brief(db, id(request));
  });

  app.post('/api/interviews/:id/review/me', async (request) => {
    // Вернули прежнего говорящего — прежний разбор снова годен, Claude не зовём.
    if (review.setMe(db, id(request), text(bodyOf(request).speaker)).state !== 'ready') startReview(id(request));
    return review.brief(db, id(request));
  });

  app.post('/api/interviews/:id/review/run', async (request) => {
    if (!review.canRun(db, id(request))) throw new applications.ActionError('разбор сейчас не запустить: нет транскрипта, не выбрано «кто вы» или разбор уже идёт');
    startReview(id(request));
    return review.brief(db, id(request));
  });

  // Прошедшее интервью под транскрипт (IR-03): единственная запись интервью мимо агента.
  app.post('/api/vacancies/:id/interviews/past', async (request) => {
    const body = bodyOf(request);
    const stage = oneOf(INTERVIEW_STAGES, body.stage);
    if (!stage) throw new applications.ActionError('выберите этап');
    const tz = repo.getSettings(db).timeZone;
    const startsAt = interviews.pastStart(text(body.date), orNull(body.time), tz);
    if (!startsAt) throw new applications.ActionError('укажите дату интервью');
    return { interviewId: interviews.addPast(db, { vacancyId: id(request), stage, stageName: text(body.stageName).trim() || null, startsAt, employerTz: tz }) };
  });

  app.post('/api/edits/:id/undo', async (request) => {
    try {
      await agent.undoEdit(agentDeps, id(request));
    } catch (error) {
      if (error instanceof applications.ActionError) throw error;
      throw new applications.ActionError(error instanceof HirifyError ? `hirify: ${error.message}` : String(error));
    }
    return { ok: true };
  });

  app.post('/api/recheck', async (request) => {
    const queued = applications.recheck(db, readable(bodyOf(request).vacancyIds, integer));
    worker.wake();
    return { queued: queued.length };
  });

  // --- Распознавание речи (ADR 0012, NFR-33): WAV 16 кГц моно, до 5 минут; аудио не хранится ---

  app.addContentTypeParser('audio/wav', { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 }, (_request, body, done) => done(null, body));

  app.post('/api/stt', async (request, reply) => {
    const wav = request.body;
    if (!Buffer.isBuffer(wav) || wav.length < 1000) return reply.code(400).send({ error: 'ничего не расслышал — скажите ещё раз' });
    const result = await transcribe(deps.whisper, wav, termHints(...agent.sttSources(db)));
    if (result.kind === 'error') return reply.code(400).send({ error: result.message });
    return { text: result.text };
  });

  app.post('/api/worker/resume', async () => {
    worker.resume();
    return { ok: true };
  });

  app.put('/api/settings', async (request) => {
    const settings = repo.updateSettings(db, sanitizeSettings(bodyOf(request)));
    worker.wake();
    return settings;
  });

  app.get('/api/sources', async (): Promise<SourceInfo[]> => {
    const enabled = repo.getSettings(db).enabledSources;
    return sources.map((s) => ({ id: s.id, name: s.name, enabled: enabled.includes(s.id) }));
  });

  // Ключ hirify принимает только этот локальный сервер и сразу шифрует (secrets.ts); обратно не отдаётся.
  app.put('/api/sources/hirify/key', async (request, reply) => {
    const key = text(bodyOf(request).key).trim();
    if (!key) return reply.code(400).send({ error: 'пустой ключ' });
    try {
      await hirifyGet(key, '/api/agent/me');
    } catch (error) {
      return reply.code(400).send({ error: `hirify не принял ключ: ${error instanceof Error ? error.message : String(error)}` });
    }
    await saveSecret(db, HIRIFY_SECRET, key);
    const settings = repo.getSettings(db);
    if (!settings.enabledSources.includes('hirify')) {
      repo.updateSettings(db, { enabledSources: [...settings.enabledSources, 'hirify'] });
    }
    log('info', 'hirify: ключ сохранён');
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
      const key = await readSecret(db, HIRIFY_SECRET);
      if (!key) throw new Error('нет ключа hirify');
      const me = record((await hirifyGet(key, '/api/agent/me')).data);
      const quota = record(me.quota);
      status.account = {
        plan: orNull(me.plan) ?? '—',
        planExpiresAt: orNull(me.plan_expires_at),
        readsRemaining: numberOrNull(record(quota.read).remaining),
        requestsRemaining: numberOrNull(record(quota.requests).remaining),
      };
      await filters.syncHirify(db, key);
    } catch (error) {
      status.error = error instanceof HirifyError ? `${error.message} (${error.code})` : String(error);
    }
    return status;
  });

  // Фильтры источников в работающем приложении (05 DS-09): включить, выключить, убрать. Добавить и изменить — через агента.
  app.put('/api/filters/:id', async (request, reply) => {
    const { enabled } = bodyOf(request);
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'enabled: true | false' });
    try {
      filters.toggleFilter(db, param(request), enabled);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) });
    }
    return { ok: true };
  });
  app.delete('/api/filters/:id', async (request, reply) => {
    try {
      await filters.deleteFilter(db, param(request), () => readSecret(db, HIRIFY_SECRET));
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
