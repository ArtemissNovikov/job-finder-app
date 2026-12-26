// Макет (13): настоящее приложение на демо-данных. Временная папка данных, подставной Claude и источники без сети;
// рабочая база соискателя не трогается. Каждый запуск — с чистого листа.
// Запуск: npm run prototype → http://127.0.0.1:47822
import { cpSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as interviews from '../src/server/interviews.ts';
import { zonedParts, zonedToUtc } from '../src/shared/time.ts';
import type { ContactType } from '../src/shared/types.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'jobfinder-prototype-'));
process.env.JOBFINDER_DATA_DIR = dataDir;
process.env.JOBFINDER_PORT = process.env.JOBFINDER_PORT ?? '47822';
process.env.JOBFINDER_CLAUDE = join(import.meta.dirname, 'fake-claude.ts');
process.env.JOBFINDER_SOURCES = join(import.meta.dirname, 'sources.ts');
// Своя сборка интерфейса (npm run prototype): рабочая dist/web собирается при запуске приложения (launcher.ts).
process.env.JOBFINDER_WEB_DIR = join(import.meta.dirname, '..', 'dist', 'web-prototype');

const { loadConfig } = await import('../src/server/config.ts');
const { migrate, openDb } = await import('../src/server/db.ts');
const { ingest } = await import('../src/server/collector.ts');
const repo = await import('../src/server/repo.ts');
const applications = await import('../src/server/applications.ts');
const { seedProfile } = await import('../src/server/profile.ts');
const { seedMessageRules, seedRole } = await import('../src/server/role.ts');
const { Worker } = await import('../src/server/worker.ts');
const { createClaudeAnalyzer } = await import('../src/server/analysis/claude.ts');
const { createPrefilter } = await import('../src/server/analysis/prefilter.ts');
const { DEMO, DEMO_TITLE_DROPPED } = await import('./data.ts');
const { toRaw } = await import('./sources.ts');

const config = loadConfig();
const db = openDb(config.dbPath);
migrate(db);
// Демо-профиль — вымышленный соискатель (prototype/profile): карта и истории; условия, пояс и поиски — как у настроенного профиля.
cpSync(join(import.meta.dirname, 'profile'), config.profileDir, { recursive: true });
seedProfile(db, config);
seedRole(db, config.rolePath);
seedMessageRules(db, config.messageRulesPath);
repo.updateSettings(db, {
  enabledSources: ['hirify', 'linkedin'],
  concurrency: 3,
  timeZone: 'Asia/Yerevan',
  conditions: {
    anyFormat: ['AM', 'CY', 'RS'],
    remoteOnly: ['AE', 'BH', 'KW', 'OM', 'PT', 'QA', 'SA'],
    regions: [{ region: 'gcc', list: 'remoteOnly' }],
    regionEdits: [],
    languages: ['ru', 'en'],
  },
  // 05 DS-09: фильтры строит приложение из роли, грейдов и стран. Польши в списках стран нет — у её фильтра «!».
  linkedinLoggedIn: true,
  filters: [
    { id: 'f1', source: 'linkedin', roleIds: ['r1'], keywords: 'business analyst', place: { kind: 'country', code: 'RS' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: '101855366', feed: null },
    { id: 'f2', source: 'linkedin', roleIds: ['r1'], keywords: 'business analyst', place: { kind: 'country', code: 'CY' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: '106774002', feed: null },
    { id: 'f3', source: 'linkedin', roleIds: ['r1'], keywords: 'business analyst', place: { kind: 'country', code: 'AM' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: '103030111', feed: null },
    { id: 'f4', source: 'linkedin', roleIds: ['r1'], keywords: 'business analyst', place: { kind: 'region', key: 'emea' }, remote: true, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: '91000007', feed: null },
    { id: 'f5', source: 'linkedin', roleIds: ['r1'], keywords: 'system analyst', place: { kind: 'country', code: 'PL' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: '105072130', feed: null },
    { id: 'f6', source: 'hirify', roleIds: ['r1'], keywords: 'Аналитик', place: { kind: 'anywhere' }, remote: true, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: null, feed: { id: 1, name: 'Аналитик · удалённо', criteria: { remote: true } } },
  ],
});

// 1. Сбор: вакансии, отсеянная по названию, копия.
const ids = new Map<string, number>();
const idOf = (key: string): number => {
  const id = ids.get(key);
  if (id === undefined) throw new Error(`макет: вакансии «${key}» нет в базе`);
  return id;
};
for (const d of [...DEMO].reverse()) ingest(db, d.source, toRaw(d));
// Отсеянные по названию — не вакансии: только решения отбора и отметка «виденная» (06 TR-08, TR-09).
for (const source of ['hirify', 'linkedin'] as const) {
  const dropped = DEMO_TITLE_DROPPED.filter((r) => r.source === source);
  repo.saveTitleDecisions(
    db,
    source,
    dropped.map((r) => ({ externalId: r.key, title: r.title, company: r.company, url: toRaw({ ...DEMO[0], key: r.key, source }).url, decision: r.decision, role: r.role, grade: r.grade })),
  );
  repo.markSeen(db, source, dropped.map((r) => r.key));
}
for (const d of DEMO) {
  const id = db.prepare('SELECT vacancy_id AS id FROM publications WHERE source_id = ? AND external_id = ?').get(d.source, d.key)?.id;
  if (typeof id === 'number') ids.set(d.key, id);
  if (d.copyIn) ingest(db, d.copyIn, toRaw(d, `${d.key}-copy`));
}

// 2. Разбор — настоящим воркером с подставным Claude: отсев LinkedIn, пометка грейда, ошибки (S-10).
const worker = new Worker(db, {
  analyzer: createClaudeAnalyzer({ db, sandboxDir: config.sandboxDir, rulesPath: config.rulesPath }),
  prefilter: createPrefilter({ sandboxDir: config.sandboxDir, rulesPath: config.rulesPath }),
  sourceFlags: { linkedin: { prefilter: true } },
  retryDelayMs: () => 0,
});
worker.stop();
for (let i = 0; i < 40 && (repo.countJobs(db).pending > 0 || worker.inFlight > 0); i++) {
  worker.step();
  while (worker.inFlight > 0) await new Promise((r) => setTimeout(r, 20));
}

// 3. Шаги соискателя.
const daysBack = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const contactType = (v: string): ContactType => (v.startsWith('@') ? 'telegram' : v.startsWith('http') ? 'linkedin' : 'email');
for (const d of DEMO) {
  const id = idOf(d.key);
  const step = d.followUp;
  if (!step) continue;
  if (step.do === 'seen') applications.markSeen(db, id);
  if (step.do === 'skip') applications.skip(db, id);
  if (step.do === 'disagree') applications.disagree(db, id, step.verdict, step.comment);
  if (step.do === 'letter') {
    applications.saveMessage(db, id, { format: 'telegram', subject: null, text: 'Здравствуйте! Шесть лет в системном и бизнес-анализе: интеграции, REST API, BPMN. Буду рад обсудить. (демо)', maxChars: 1000 });
    db.prepare("UPDATE vacancies SET ready_result = 'message' WHERE id = ?").run(id);
  }
  if (step.do === 'apply') {
    applications.apply(db, id, [{ type: contactType(step.contact), value: step.contact }]);
    if (step.status && step.status !== 'applied') applications.setStatus(db, id, step.status);
    const at = daysBack(step.daysAgo ?? 1);
    db.prepare('UPDATE vacancies SET last_contact_at = ? WHERE id = ?').run(at, id);
    db.prepare('UPDATE contacts SET created_at = ? WHERE vacancy_id = ?').run(at, id);
  }
}
// Интервью (08 TP-5b): у Kappa первичное прошло — «Как прошло?», техническое — через два дня, уже в календаре.
{
  const tz = 'Asia/Yerevan';
  const dayAt = (days: number, hour: number) => {
    const p = zonedParts(new Date(Date.now() + days * 86_400_000), tz);
    return zonedToUtc(p.year, p.month, p.day, hour, 0, tz);
  };
  const kappa = idOf('kappa');
  interviews.saveInterview(db, { interviewId: null, vacancyId: kappa, stage: 'screen', startsAt: dayAt(-7, 12), durationMin: 30, employerTz: tz, link: null, inCalendar: false });
  interviews.saveInterview(db, { interviewId: null, vacancyId: kappa, stage: 'tech', startsAt: dayAt(2, 13), durationMin: 60, employerTz: 'Europe/Belgrade', link: 'https://zoom.us/j/000000 (демо)', inCalendar: true });
}
// Резюме под вакансию (08 TP-3b, «Состояния блока»): по вакансии на состояние.
{
  const resume = await import('../src/server/resume.ts');
  const { demoResume } = await import('./data.ts');
  const { parseBank } = await import('../src/server/resume-bank.ts');
  const { getStoriesDoc } = await import('../src/server/profile.ts');
  const bank = parseBank(getStoriesDoc(db));
  // Шапка — только английская: у русских вакансий (Альфа, Бета) — «Не хватает данных»; у Лямбды (отклик) — «Собрать резюме».
  repo.updateSettings(db, {
    resumeHeaders: {
      en: { name: 'Alex Demin', city: 'Yerevan, Armenia', email: 'alex.demo@example.com', phone: '+374 55 000 000', linkedin: 'linkedin.com/in/demo-alex', telegram: '@demo_alex', availability: 'Remote / open to relocation', languages: 'English (C1), Russian (Native)', education: 'Applied Computer Science — Demo State University' },
      ru: null,
    },
    // PDF макета — во временную папку, не в «Загрузки» соискателя.
    resumeDir: join(dataDir, 'resumes'),
    // 19 RS-18: одно демо-правило резюме — видно в «Профиле».
    resumeRules: ['В навыках сначала инструменты из вакансии'],
  });
  const doc = (title: string) => resume.withFixed(demoResume(title, 'en', bank), 'en', repo.getSettings(db));
  const at = new Date().toISOString();
  // Nordpay — готово, две версии: стрелки ← → (08 RV-09).
  const nordpay = idOf('nordpay');
  resume.saveDraft(db, nordpay, 'en', doc('Business Systems Analyst (Payments)'));
  resume.saveDraft(db, nordpay, 'en', doc('Senior Business Analyst (Payments)'));
  // Cyfin — правлено вручную, в сводке штамп (19 RS-06 — предупреждение), данные изменились после сборки.
  const cyfin = idOf('cyfin');
  resume.saveDraft(db, cyfin, 'en', doc('System Analyst'));
  resume.editDraft(db, cyfin, { ...doc('System Analyst'), summary: 'Results-driven System Analyst with 6+ years in integration-heavy fintech and e-commerce products. (правлено вручную)' });
  db.prepare("UPDATE resumes SET data_hash = 'old' WHERE vacancy_id = ?").run(cyfin);
  // Гамма (русская вакансия) — ошибка сборки.
  db.prepare("INSERT INTO resumes (vacancy_id, lang, kind, error, created_at, updated_at) VALUES (?, 'ru', 'error', ?, ?, ?)")
    .run(idOf('gamma'), 'лимит Claude, повторите после 18:40', at, at);
}
// Разбор интервью по транскрипту (08 TP-5c, «Состояния строки интервью»): по интервью на состояние.
let slowReview = 0;
{
  const review = await import('../src/server/interview-review.ts');
  const { parseTranscript } = await import('../src/server/transcript.ts');
  const t = await import('./transcript.ts');
  const tz = 'Asia/Yerevan';
  const past = (vacancy: string, stage: 'screen' | 'tech' | 'fit' | 'manager' | 'other', days: number, stageName: string | null = null) => {
    const p = zonedParts(new Date(Date.now() - days * 86_400_000), tz);
    return interviews.addPast(db, { vacancyId: idOf(vacancy), stage, stageName, startsAt: zonedToUtc(p.year, p.month, p.day, 12, 0, tz), employerTz: tz });
  };
  const names = { me: 'Alex Demin', them: 'Мария Соколова' };
  const ready = (interviewId: number, raw: unknown, text: string) => {
    const analysis = review.normalize(raw, parseTranscript(text).turns);
    if (!analysis) throw new Error('макет: разбор не собран');
    review.saveAnalysis(db, interviewId, analysis);
  };
  const stories = [...(await import('../src/server/profile.ts')).getStoriesDoc(db).matchAll(/^### (PR-\d+\. .+)$/gm)].map((m) => m[1].trim());
  const generic = (lines: typeof t.TECH) => t.demoReview(review.renderTurns(parseTranscript(t.asText(lines, names)).turns, names.me), stories);
  const fail = (interviewId: number, error: string, kind: 'limit' | 'error') =>
    db.prepare('UPDATE interview_reviews SET error = ?, error_kind = ? WHERE interview_id = ?').run(error, kind, interviewId);

  // Kappa Games: разбор готов (первичное); готов, говорящие не разделены (с менеджером); устарел (свой этап); техническое — впереди.
  const kappaScreen = interviews.interviewsOf(db, idOf('kappa')).find((i) => i.stage === 'screen')?.id;
  if (kappaScreen === undefined) throw new Error('макет: у Kappa нет первичного интервью');
  review.upload(db, kappaScreen, 'kappa-screen-fireflies.txt', t.asText(t.SCREEN, names));
  ready(kappaScreen, t.SCREEN_REVIEW, t.asText(t.SCREEN, names));
  const kappaManager = past('kappa', 'manager', 5);
  review.upload(db, kappaManager, 'kappa-manager.txt', t.asPlain(t.MANAGER));
  ready(kappaManager, t.MANAGER_REVIEW, t.asPlain(t.MANAGER));
  const kappaOther = past('kappa', 'other', 3, 'Разбор тестового');
  review.upload(db, kappaOther, 'kappa-test-task.txt', t.asText(t.TECH, names));
  ready(kappaOther, generic(t.TECH), t.asText(t.TECH, names));
  db.prepare("UPDATE interview_reviews SET analysis_hash = 'old' WHERE interview_id = ?").run(kappaOther);

  // Йота: транскрипта нет; файл не разобран; «кто из говорящих — вы?».
  past('iota', 'screen', 5);
  review.upload(db, past('iota', 'tech', 3), 'iota-tech.docx', 'PK\u0003\u0004 демо: это не текст');
  review.upload(db, past('iota', 'fit', 2), 'iota-fit-zoom.txt', t.asText(t.MANAGER, { me: 'Speaker 2', them: 'Speaker 1' }));

  // Лямбда: разбор идёт (запускается после старта сервера); лимит Claude; ошибка.
  slowReview = past('lambda', 'screen', 8);
  review.upload(db, slowReview, 'lambda-screen.txt', t.asText(t.SCREEN, names, ` (${t.SLOW_MARK})`));
  const lambdaTech = past('lambda', 'tech', 6);
  review.upload(db, lambdaTech, 'lambda-tech.txt', t.asText(t.TECH, names));
  fail(lambdaTech, 'лимит Claude, повторите после 18:40', 'limit');
  const lambdaManager = past('lambda', 'manager', 3);
  review.upload(db, lambdaManager, 'lambda-manager.txt', t.asText(t.MANAGER, names));
  fail(lambdaManager, 'Claude не ответил за 600 с', 'error');
}
// Часть отсеянных уже просмотрена (08 BR-06).
applications.markRejectedSeen(db, [idOf('mes')], true);

// 4. Последняя проверка: hirify собрал, LinkedIn ждёт входа (08 UX-23).
const run = repo.startCheckRun(db);
repo.finishCheckRun(db, run, [
  { sourceId: 'hirify', name: 'hirify', newCount: DEMO.filter((d) => d.source === 'hirify').length, copies: 0, error: null },
  { sourceId: 'linkedin', name: 'LinkedIn', newCount: 0, copies: 0, error: null, needsLogin: true },
]);
db.close();

console.log(`макет: данные во временной папке ${dataDir}`);
await import('../src/server/main.ts');
// «Разбор идёт» живёт в памяти сервера — запускаем после старта; подставной Claude держит его почти до таймаута.
for (let attempt = 0; attempt < 40; attempt++) {
  const started = await fetch(`http://127.0.0.1:${process.env.JOBFINDER_PORT}/api/interviews/${slowReview}/review/run`, { method: 'POST' }).then((r) => r.ok, () => false);
  if (started) break;
  await new Promise((r) => setTimeout(r, 250));
}
