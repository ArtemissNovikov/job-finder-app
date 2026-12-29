import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest, runCheck } from '../src/server/collector.ts';
import { fingerprint, jaccard, matchKey, shingles } from '../src/server/dedup.ts';
import { Worker } from '../src/server/worker.ts';
import * as repo from '../src/server/repo.ts';
import * as applications from '../src/server/applications.ts';
import type { Analyzer, AnalysisOutcome } from '../src/server/analysis/types.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import { buildArgs, buildSystemPrompt, createClaudeAnalyzer, extractMemo, parseCliOutput, parseResetTime } from '../src/server/analysis/claude.ts';
import { depthFor } from '../src/server/messages.ts';
import { isRecord, readable, text } from '../src/shared/read.ts';
import { DEFAULT_CONDITIONS } from '../src/shared/conditions.ts';
import { DEFAULT_ROLE } from '../src/shared/role.ts';
import { refusalKind } from '../src/shared/types.ts';
import type { VacancyStatus } from '../src/shared/types.ts';
import { parseUsage } from '../src/server/usage.ts';
import { importProximityMap, listProximityMap, renderProximityMap, upsertMapEntry } from '../src/server/profile.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launches } from './fake-claude.ts';

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

const vacancy = (externalId: string, description: string, company = 'Acme', title = 'Аналитик') => ({
  externalId,
  url: `https://example.com/${externalId}`,
  title,
  company,
  description,
  publishedAt: null,
});

const LONG = 'Требования: опыт бизнес-анализа от трёх лет, BPMN, SQL, работа с заказчиком, постановка задач разработке.';

/** Анализатор, отдающий заранее заданные исходы по очереди. */
function scripted(outcomes: AnalysisOutcome[]): Analyzer & { calls: number } {
  const analyzer: Analyzer & { calls: number } = {
    name: 'scripted',
    calls: 0,
    async analyze() {
      analyzer.calls++;
      return outcomes.shift() ?? { kind: 'ok', verdict: 'ok', reasons: [], model: null };
    },
  };
  return analyzer;
}

async function drain(worker: Worker, steps = 10) {
  for (let i = 0; i < steps; i++) {
    worker.step();
    while (worker.inFlight > 0) await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Воркер без собственного таймера: шаги вызывает тест (drain). */
function makeWorker(db: ReturnType<typeof freshDb>, analyzer: Analyzer) {
  const worker = new Worker(db, { analyzer, retryDelayMs: () => 0 });
  worker.stop();
  return worker;
}

test('dedup: ключ кандидатов игнорирует форму собственности и регистр', () => {
  assert.equal(matchKey('ООО «Северный ветер»', 'Бизнес-Аналитик'), matchKey('Северный ветер', 'бизнес аналитик'));
  assert.equal(fingerprint('Текст, вакансии!'), fingerprint('текст вакансии'));
  assert.ok(jaccard(shingles(LONG), shingles(LONG + ' Удалённо.')) > 0.8);
});

test('та же ссылка того же источника — та же строка', () => {
  const db = freshDb();
  assert.equal(ingest(db, 'demo', vacancy('1', LONG)), 'new');
  assert.equal(ingest(db, 'demo', vacancy('1', LONG + ' изменили')), 'known');
  assert.equal(repo.countJobs(db).pending, 1);
});

test('почти буквальная копия уходит в «Дубли», а не в очередь', () => {
  const db = freshDb();
  ingest(db, 'demo', vacancy('1', LONG, 'ООО Acme'));
  assert.equal(ingest(db, 'other', vacancy('x', LONG + '!', 'Acme')), 'copy');
  assert.equal(ingest(db, 'demo', vacancy('2', 'Совсем другая вакансия про Kafka и микросервисы.')), 'new');
  assert.equal(repo.listDuplicates(db).length, 1);
  assert.equal(repo.countJobs(db).pending, 2);
});

test('объявление опубликовали снова: прошлая попытка кончилась давно — новая вакансия, недавно или ещё идёт — «Дубли»', () => {
  const day = 86_400_000;
  const again = (status: VacancyStatus, days: number) => {
    const db = freshDb();
    ingest(db, 'demo', vacancy('1', LONG));
    db.prepare("UPDATE vacancies SET status = ?, status_owner = 'user'").run(status);
    db.prepare("UPDATE status_events SET status = ?, actor = 'user', at = ?").run(status, new Date(Date.now() - days * day).toISOString());
    const kinds = [ingest(db, 'demo', vacancy('2', LONG)), ingest(db, 'other', vacancy('3', LONG))];
    return [...kinds, repo.countJobs(db).pending];
  };
  for (const [status, days] of [['skipped', 30], ['rejected', 30], ['ignored', 30], ['declined', 90]] as const) {
    assert.deepEqual(again(status, days + 1), ['new', 'copy', 2], `${status}: срок прошёл — новая одна, следующая копия уже к ней`);
    assert.deepEqual(again(status, days - 1), ['copy', 'copy', 1], `${status}: срок не прошёл`);
  }
  for (const status of ['to_decide', 'applied', 'reply', 'screen', 'offer'] as const) assert.deepEqual(again(status, 400), ['copy', 'copy', 1], status);
});

test('у вакансии нет текста — она не «копия» другой вакансии без текста', () => {
  const db = freshDb();
  assert.equal(ingest(db, 'demo', vacancy('1', '', 'Acme')), 'new');
  assert.equal(ingest(db, 'demo', { ...vacancy('2', '', 'Lumen Pay'), title: 'Повар' }), 'new');
  assert.equal(repo.listDuplicates(db).length, 0);
});

test('ошибка одного источника не мешает другим', async () => {
  const db = freshDb();
  const results = await runCheck(db, [
    { id: 'ok', name: 'ok', fetch: async () => [vacancy('1', LONG)] },
    { id: 'bad', name: 'bad', fetch: async () => Promise.reject(new Error('сломался')) },
  ]);
  assert.deepEqual(
    results.map((r) => [r.sourceId, r.newCount, r.error]),
    [
      ['ok', 1, null],
      ['bad', 0, 'сломался'],
    ],
  );
});

test('не сохранилась — не виденная: у источника ошибка, следующая проверка берёт её снова', async () => {
  const db = freshDb();
  const offered = [vacancy('1', LONG), vacancy('2', 'Совсем другая вакансия про Kafka и микросервисы.'), { ...vacancy('3', LONG), publishedAt: '2020-01-01T00:00:00.000Z' }];
  const source: SourceModule = { id: 'demo', name: 'demo', fetch: async (context) => offered.filter((v) => !context.isKnown(v.externalId) && !context.isSeen(v.externalId)) };
  db.exec("CREATE TRIGGER disk_full BEFORE INSERT ON publications WHEN NEW.external_id = '2' BEGIN SELECT RAISE(ABORT, 'диск полон'); END");
  const [failed] = await runCheck(db, [source]);
  assert.deepEqual(['1', '2', '3'].map((id) => repo.isSeen(db, 'demo', id)), [true, false, true], 'старая по дате — виденная');
  assert.equal(failed.newCount, 1);
  assert.match(failed.error ?? '', /не сохранено вакансий: 1/);
  assert.equal(repo.lastSourceSuccessStart(db, 'demo'), null, 'следующая проверка не сузит срок выдачи');

  db.exec('DROP TRIGGER disk_full');
  const [next] = await runCheck(db, [source]);
  assert.deepEqual([next.newCount, next.error], [1, null]);
  assert.ok(repo.findPublication(db, 'demo', '2') && repo.isSeen(db, 'demo', '2'));
});

test('раскладка по вердикту: «Подходит» и «Подходит с оговорками» — во «Входящие», «Не подходит» — в «Отсеянные»', async () => {
  const db = freshDb();
  for (const [i, text] of ['a', 'b', 'c', 'd'].entries()) ingest(db, 'demo', vacancy(String(i), `${text} ${LONG}`, `Co${i}`));
  const worker = makeWorker(
    db,
    scripted([
      { kind: 'ok', verdict: 'ok', reasons: [], model: null },
      { kind: 'ok', verdict: 'caveats', reasons: [], model: null },
      { kind: 'ok', verdict: 'no', reasons: [], model: null },
      { kind: 'ok', verdict: 'no', reasons: [], model: null },
    ]),
  );
  await drain(worker);
  assert.deepEqual(repo.counts(db), { inbox: 2, unseen: 2, applications: 0, rejected: 2, rejectedUnseen: 2, duplicates: 0 });
});

test('отсеянные проверяются просмотром — «✓», отмена, «Отсеяно вами» не считается; переход — все непросмотренные', async () => {
  const db = freshDb();
  for (const [i, text] of ['a', 'b', 'c'].entries()) ingest(db, 'demo', vacancy(String(i), `${text} ${LONG}`, `Co${i}`));
  const worker = makeWorker(
    db,
    scripted([
      { kind: 'ok', verdict: 'no', reasons: [], model: null },
      { kind: 'ok', verdict: 'no', reasons: [], model: null },
      { kind: 'ok', verdict: 'ok', reasons: [], model: null },
    ]),
  );
  await drain(worker);
  const rejected = repo.listVacancies(db, 'rejected');
  assert.equal(repo.counts(db).rejectedUnseen, 2);
  applications.markRejectedSeen(db, [rejected[0].id], true);
  assert.equal(repo.counts(db).rejectedUnseen, 1);
  applications.markRejectedSeen(db, [rejected[0].id], false);
  assert.equal(repo.counts(db).rejectedUnseen, 2);
  // Несогласие с «Подходит» → «Отсеяно вами»: не на проверке, бейдж — вердикт соискателя.
  const match = repo.listVacancies(db, 'to_decide')[0];
  applications.disagree(db, match.id, 'no', null);
  const mine = repo.listVacancies(db, 'rejected').find((r) => r.id === match.id)!;
  assert.equal(mine.userVerdict, 'no');
  assert.equal(mine.verdict, 'ok');
  assert.equal(repo.counts(db).rejectedUnseen, 2);
  // Переход (миграция 13): просмотренные раньше отсеянные снова непросмотренные.
  applications.markRejectedSeen(db, rejected.map((r) => r.id), true);
  db.exec('PRAGMA user_version = 12');
  migrate(db, 13);
  db.exec(`PRAGMA user_version = ${migrate(db, 13)}`);
  assert.equal(repo.counts(db).rejectedUnseen, 2);
});

test('роль, грейды, страны, языки или особые правила изменились после разбора — вердикт помечен, кто бы его ни вынес; остальные правки не помечают', async () => {
  const db = freshDb();
  const grade = (fits: boolean, condition = '') => ({ fits, condition });
  const grades = { intern: grade(false), junior: grade(false), middle: grade(true), senior: grade(true), lead: grade(false) };
  const role = { ...DEFAULT_ROLE, roles: [{ id: 'r1', name: 'Line cook', aliases: ['cook', 'chef'], grades }], memoRules: ['ночные смены — не подходит'], foreignProfessions: ['waiter', 'barista'] };
  const conditions = { ...DEFAULT_CONDITIONS, anyFormat: ['RS', 'AM'], remoteOnly: ['DE'], languages: ['ru', 'en'] };
  repo.updateSettings(db, { role, conditions });
  for (const [id, text] of [['claude', LONG], ['prefilter', `Другая вакансия. ${LONG}`], ['language', 'Odgovornosti\n- Prikupljanje i dokumentovanje zahteva za platne proizvode\n- Opisivanje procesa u BPMN notaciji\n\nUslovi\n- Najmanje tri godine iskustva u poslovnoj ili sistemskoj analizi\n- Dobro poznavanje SQL-a\n- Odlično poznavanje engleskog jezika']]) {
    ingest(db, id, vacancy(id, text, `Company ${id}`));
  }
  const worker = new Worker(db, {
    analyzer: scripted([{ kind: 'ok', verdict: 'ok', reasons: [], model: null }]),
    prefilter: { check: async () => ({ kind: 'ok', stop: true, factor: 'banned_country', reason: 'другая страна', quote: null, model: 'haiku', durationMs: 1 }) },
    sourceFlags: { prefilter: { prefilter: true } },
    retryDelayMs: () => 0,
  });
  worker.stop();
  await drain(worker);
  const all = [...repo.listVacancies(db, 'to_decide'), ...repo.listVacancies(db, 'rejected')];
  assert.deepEqual(db.prepare('SELECT analyzer FROM analyses ORDER BY analyzer').all().map((r) => r.analyzer), ['language', 'prefilter', 'scripted']);
  const stale = () => new Set(all.map((row) => applications.getCard(db, row.id).stale.join()));
  assert.deepEqual(stale(), new Set(['']));

  const same = [
    { role: { ...role, name: 'Повар', hiringManagers: 'шеф', skillGroups: ['Кухня'], hiringManagerQueries: ['head chef'] }, concurrency: 1 },
    { role: { ...role, roles: [{ ...role.roles[0], id: 'r9', aliases: ['chef', 'cook'] }], foreignProfessions: ['barista', 'waiter'] }, conditions: { ...conditions, anyFormat: ['AM', 'RS'], languages: ['en', 'ru'] } },
  ];
  for (const patch of same) {
    repo.updateSettings(db, patch);
    assert.deepEqual(stale(), new Set(['']), JSON.stringify(patch).slice(0, 80));
    repo.updateSettings(db, { role, conditions });
  }
  const changed = [
    { role: { ...role, roles: [...role.roles, { id: 'r2', name: 'Baker', aliases: [], grades }] } },
    { role: { ...role, roles: [{ ...role.roles[0], aliases: ['cook'] }] } },
    { role: { ...role, roles: [{ ...role.roles[0], grades: { ...grades, lead: grade(true) } }] } },
    { role: { ...role, roles: [{ ...role.roles[0], grades: { ...grades, senior: grade(true, 'без ночных смен') } }] } },
    { role: { ...role, memoRules: [] } },
    { role: { ...role, foreignProfessions: ['waiter'] } },
    { conditions: { ...conditions, anyFormat: ['RS'] } },
    { conditions: { ...conditions, anyFormat: ['RS'], remoteOnly: ['DE', 'AM'] } },
    { conditions: { ...conditions, languages: ['ru'] } },
  ];
  for (const patch of changed) {
    repo.updateSettings(db, patch);
    assert.deepEqual(stale(), new Set(['terms']), JSON.stringify(patch));
    repo.updateSettings(db, { role, conditions });
    assert.deepEqual(stale(), new Set(['']), 'вернули как было — пометки нет');
  }
  assert.equal(repo.countJobs(db).pending, 0, 'сама перепроверка не запускается');

  db.exec('UPDATE analyses SET terms_hash = NULL');
  repo.updateSettings(db, changed[0]);
  assert.deepEqual(stale(), new Set(['']), 'разобранные до обновления не помечаются');
});

test('после 3 ошибок — во «Входящие» без вердикта с пометкой', async () => {
  const db = freshDb();
  ingest(db, 'demo', vacancy('1', LONG));
  const analyzer = scripted([
    { kind: 'error', message: 'e1' },
    { kind: 'error', message: 'e2' },
    { kind: 'error', message: 'e3' },
  ]);
  await drain(makeWorker(db, analyzer));
  const [row] = repo.listVacancies(db, 'to_decide');
  assert.equal(analyzer.calls, 3);
  assert.equal(row.verdict, null);
  assert.equal(row.analysisError, 'e3');
});

test('лимит ставит паузу без траты попытки; после сброса без дообработки — ждём «Проверить»', async () => {
  const db = freshDb();
  ingest(db, 'demo', vacancy('1', LONG));
  repo.updateSettings(db, { autoContinue: false });
  const analyzer = scripted([{ kind: 'limit', resetAt: new Date(Date.now() - 1), message: 'limit' }]);
  const worker = makeWorker(db, analyzer);

  await drain(worker, 1);
  assert.equal(repo.getWorkerState(db).pause?.reason, 'limit');
  assert.equal(repo.countJobs(db).pending, 1);

  await drain(worker, 3); // сброс прошёл, но дообработка выключена
  assert.equal(repo.getWorkerState(db).waitingForCheck, true);
  assert.equal(analyzer.calls, 1);

  worker.onCheck();
  await drain(worker, 2);
  assert.equal(repo.counts(db).inbox, 1);
});

test('потолок N за окно', async () => {
  const db = freshDb();
  for (let i = 0; i < 3; i++) ingest(db, 'demo', vacancy(String(i), `${i} ${LONG}`, `Co${i}`));
  repo.updateSettings(db, { perWindowCap: 2 });
  await drain(makeWorker(db, scripted([])));
  assert.equal(repo.countJobs(db).pending, 1);
  assert.equal(repo.getWorkerState(db).pause?.reason, 'cap');
});

const failed = (more: object = {}): AnalysisOutcome => ({ kind: 'error', message: 'модель ответила не по схеме', ...more });
const many = (count: number, outcome: () => AnalysisOutcome) => Array.from({ length: count }, outcome);

function queueOf(count: number, cap: number | null) {
  const db = freshDb();
  for (let i = 0; i < count; i++) ingest(db, 'demo', vacancy(String(i), `${i} ${LONG}`, `Co${i}`));
  repo.updateSettings(db, { perWindowCap: cap });
  return db;
}

test('потолок держит и при ошибках — считаются обращения к модели, а не удачные анализы', async () => {
  const db = queueOf(6, 1);
  const analyzer = scripted(many(50, failed));
  const worker = makeWorker(db, analyzer);
  await drain(worker, 40);
  assert.equal(analyzer.calls, 1, 'было 18: шесть вакансий по три попытки');
  assert.equal(repo.getWorkerState(db).pause?.reason, 'cap');
  assert.equal(repo.countJobs(db).pending, 6, 'очередь цела');

  worker.resume();
  worker.stop();
  await drain(worker, 40);
  assert.equal(analyzer.calls, 2, '«Продолжить» разрешает ещё столько же');
  assert.equal(repo.getWorkerState(db).pause?.reason, 'cap');
});

test('несколько анализов сразу потолок не перешагивают', async () => {
  const db = queueOf(8, 3);
  repo.updateSettings(db, { concurrency: 5 });
  const analyzer = scripted(many(50, failed));
  await drain(makeWorker(db, analyzer), 40);
  assert.equal(analyzer.calls, 3);
});

test('вакансия на отсеве уже держит место, законченный анализ его освобождает', async () => {
  const db = queueOf(8, 4);
  repo.updateSettings(db, { concurrency: 2 });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
  const waiting: (() => void)[] = [];
  let calls = 0;
  const worker = new Worker(db, {
    analyzer: { name: 'slow', analyze: () => new Promise((resolve) => { calls++; waiting.push(() => resolve(failed())); }) },
    retryDelayMs: () => 60_000, sourceFlags: { demo: { prefilter: true } },
    prefilter: { check: async () => { await tick(); return { kind: 'ok', stop: false, factor: null, quote: null, reason: '', model: 'haiku', durationMs: 1 }; } },
  });
  worker.stop();
  const pass = async () => { for (let i = 0; i < 5; i++) { worker.step(); await tick(); await tick(); } };
  await pass();
  waiting.shift()?.();
  await pass();
  assert.equal(calls, 3, 'первая — одна, затем две сразу');
  waiting.shift()?.();
  await pass();
  assert.equal(calls, 4, 'вторая ещё идёт, но последнее место потолка свободно');

  const wide = queueOf(8, 3);
  repo.updateSettings(wide, { concurrency: 5 });
  let analyzed = 0;
  const hurried = new Worker(wide, {
    analyzer: { name: 'fast', analyze: async () => { analyzed++; return failed(); } },
    retryDelayMs: () => 60_000, sourceFlags: { demo: { prefilter: true } },
    prefilter: { check: async () => { await tick(); await tick(); return { kind: 'ok', stop: false, factor: null, quote: null, reason: '', model: 'haiku', durationMs: 1 }; } },
  });
  hurried.stop();
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 40; i++) {
      hurried.step();
      await new Promise((resolve) => setImmediate(resolve));
    }
    while (hurried.inFlight) await tick();
  }
  assert.equal(analyzed, 3, 'пока идёт отсев, лишние вакансии не берутся');
});

test('закрытое посреди анализа приложение не забывает отправленное', async () => {
  const db = queueOf(3, 2);
  const worker = makeWorker(db, { name: 'silent', analyze: () => new Promise(() => undefined) });
  worker.step();
  await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(repo.getWorkerState(db).windowCount, 1);
});

test('не считается то, на что лимит не потрачен', async () => {
  for (const [what, outcome] of [
    ['ошибка до обращения к модели', failed({ unspent: true })],
    ['лимит исчерпан', { kind: 'limit', resetAt: null, message: 'limit' }],
  ] satisfies [string, AnalysisOutcome][]) {
    const db = queueOf(1, 5);
    const worker = makeWorker(db, scripted([outcome]));
    await drain(worker, 1);
    assert.equal(repo.getWorkerState(db).windowCount, 0, what);
  }

  const db = queueOf(3, 1);
  const analyzer = scripted([]);
  const worker = new Worker(db, {
    analyzer, retryDelayMs: () => 0, sourceFlags: { demo: { prefilter: true } },
    prefilter: { check: async (input) => ({ kind: 'ok', stop: !input.description.startsWith('2'), factor: 'language', quote: 'BPMN', reason: 'язык', model: 'haiku', durationMs: 1 }) },
  });
  worker.stop();
  await drain(worker, 40);
  assert.deepEqual([analyzer.calls, repo.countJobs(db).pending], [1, 0], 'отсев дешёвой моделью потолок не тратит');
});

test('зависшее задание после перезапуска возвращается в очередь', () => {
  const db = freshDb();
  ingest(db, 'demo', vacancy('1', LONG));
  repo.claimJobs(db, 1);
  assert.equal(repo.countJobs(db).running, 1);
  repo.resetRunningJobs(db); // то же делает Worker.start() при запуске
  assert.deepEqual(repo.countJobs(db), { pending: 1, running: 0 });
});

test('разбор ответа Claude, проверка цитат и лимита', () => {
  const input = { title: 'Аналитик', company: null, description: 'Kafka обязательна.  Удалённо.\nОпыт в страховании.' };
  const requirement = (quote: string, mandatory: boolean, assessment: string) => ({
    quote,
    mandatory,
    assessment,
    map_entry: assessment === 'covered' ? 2 : null,
    rationale: assessment === 'covered' ? '' : 'обоснование',
    needs_caveat: false,
  });
  const ok = parseCliOutput(
    JSON.stringify({
      is_error: false,
      structured_output: {
        verdict: 'ok', // вердикт из ответа не читается: его считает приложение
        summary: 'Оговорка: страхование',
        vacancy: { publisher: 'agency', agency_client: 'Банк', contact: '@hr' },
        requirements: [
          requirement('Kafka обязательна. Удалённо.', true, 'covered'),
          requirement('Опыт в страховании', true, 'near'),
          requirement('выдумано', false, 'far'),
        ],
        map_proposals: [{ subject: 'Страхование', kind: 'domain', level: 'near', evidence: 'Webcraft' }],
        content_part: [],
      },
    }),
    { ...input, hints: { vacancy_language: 'ru' } },
    'opus',
    ['SQL', 'Kafka'],
  );
  assert.equal(ok.kind, 'ok');
  if (ok.kind === 'ok') {
    // Двойной пробел и перенос строки в тексте не мешают найти цитату.
    assert.deepEqual(ok.reasons.map((r) => r.quoteFound), [true, true, false]);
    // Обязательное «близко» — оговорка, желательное «далеко» — тоже оговорка.
    assert.deepEqual(ok.reasons.map((r) => r.level), ['covered', 'caveat', 'caveat']);
    // Вердикт — по худшему уровню причин, а не из ответа модели.
    assert.equal(ok.verdict, 'caveats');
    assert.equal(ok.details?.summary, 'Оговорка: страхование');
    assert.deepEqual([ok.details?.facts?.publisher, ok.details?.facts?.agencyClient, ok.details?.facts?.contact], ['agency', 'Банк', '@hr']);
    assert.equal(ok.details?.mapProposals.length, 1);
    // Запись карты — по номеру; у покрытого требования без обоснования его заменяет запись карты (2026-10-28).
    assert.deepEqual(ok.reasons.map((r) => r.mapEntry), ['Kafka', null, null]);
    assert.deepEqual(ok.reasons.map((r) => r.rationale), ['есть в карте', 'обоснование', 'обоснование']);
    assert.equal(ok.details?.facts?.language, 'ru');
  }

  const broken = parseCliOutput(JSON.stringify({ is_error: false, structured_output: { verdict: 'ok' } }), input, 'opus');
  assert.equal(broken.kind, 'error');

  // Всё покрыто — «Подходит»; обязательное «далеко», другая профессия или отказ по условию — «Не подходит».
  const verdictFor = (...requirements: ReturnType<typeof requirement>[]) => {
    const out = parseCliOutput(
      JSON.stringify({ is_error: false, structured_output: { summary: '', vacancy: {}, requirements, map_proposals: [] } }),
      input,
      'opus',
    );
    return out.kind === 'ok' ? [out.verdict, ...out.reasons.map((r) => `${r.level}:${refusalKind(r) ?? '-'}`)] : out.kind;
  };
  assert.deepEqual(verdictFor(requirement('Kafka обязательна.', true, 'covered')), ['ok', 'covered:-']);
  assert.deepEqual(verdictFor(), ['ok'], 'нет данных — не отказ');
  assert.deepEqual(verdictFor(requirement('Kafka обязательна.', true, 'far'), requirement('Удалённо', true, 'near')), ['no', 'refusal:experience', 'caveat:-']);
  assert.deepEqual(verdictFor(requirement('Опыт в страховании', true, 'other_profession')), ['no', 'refusal:other_profession']);
  assert.deepEqual(verdictFor(requirement('Опыт в страховании', false, 'other_profession')), ['no', 'refusal:other_profession'], 'не та профессия — отказ, даже если модель сочла строку желательной');
  assert.deepEqual(verdictFor(requirement('Удалённо', true, 'condition')), ['no', 'refusal:condition']);
  assert.deepEqual(verdictFor(requirement('Удалённо', false, 'condition')), ['no', 'refusal:condition'], 'отказ по условию — отказ, даже если модель сочла строку желательной');
  assert.equal(verdictFor(requirement('Удалённо', true, 'stop')), 'error', 'оценки вне списка — не по схеме');

  // Отказ по условию без цитаты из текста не засчитывается — причина остаётся оговоркой с пометкой.
  assert.deepEqual(verdictFor(requirement('нет такой фразы', true, 'condition')), ['caveats', 'caveat:-']);
  assert.deepEqual(verdictFor(requirement('нет такой фразы', true, 'condition'), requirement('Kafka обязательна.', true, 'covered')), ['caveats', 'caveat:-', 'covered:-']);
  // У отказа по опыту и другой профессии отсутствие цитаты уровень не меняет: это оценка, а не факт из текста.
  assert.deepEqual(verdictFor(requirement('нет такой фразы', true, 'far')), ['no', 'refusal:experience']);
  assert.deepEqual(verdictFor(requirement('нет такой фразы', true, 'other_profession')), ['no', 'refusal:other_profession']);
  const uncounted = parseCliOutput(
    JSON.stringify({ is_error: false, structured_output: { summary: '', vacancy: {}, requirements: [requirement('нет такой фразы', true, 'condition'), requirement('Удалённо', true, 'condition')], map_proposals: [] } }),
    input,
    'opus',
  );
  assert.ok(uncounted.kind === 'ok');
  if (uncounted.kind === 'ok') {
    assert.deepEqual(uncounted.reasons.map((r) => [r.level, r.uncounted ?? false, r.assessment]), [['caveat', true, 'condition'], ['refusal', false, 'condition']]);
    assert.equal(uncounted.verdict, 'no', 'отказ с цитатой из текста засчитан');
  }

  const limit = parseCliOutput(JSON.stringify({ is_error: true, result: "You've hit your session limit · resets 3:45pm" }), input, 'opus');
  assert.equal(limit.kind, 'limit');

  const reset = parseResetTime('resets 3:45pm', new Date(2026, 9, 24, 10, 0));
  assert.equal(reset?.getHours(), 15);
  assert.equal(reset?.getMinutes(), 45);
});

test('недельный лимит — время сброса с днём недели; непонятный день — время неизвестно', () => {
  const tuesday = new Date(2026, 11, 29, 10, 0);
  const at = (text: string) => parseResetTime(`You've hit your weekly limit · ${text}`, tuesday)?.getTime();
  assert.equal(at('resets Mon 12:00am'), new Date(2027, 0, 4).getTime());
  assert.equal(at('resets Wednesday at 9am'), new Date(2026, 11, 30, 9).getTime());
  assert.equal(at('resets Tue 3:45pm'), new Date(2026, 11, 29, 15, 45).getTime(), 'сегодня, ещё не прошло');
  assert.equal(at('resets Tue 9am'), new Date(2027, 0, 5, 9).getTime(), 'сегодня уже прошло — через неделю');
  assert.equal(at('resets 9am'), new Date(2026, 11, 30, 9).getTime(), 'без дня — завтра');
  for (const text of ['resets Tue 9:59am', 'resets 9:59am', 'resets Tue 10am']) assert.equal(at(text), new Date(2026, 11, 29, 10, 5).getTime(), `${text}: часы спешат — спросить через пять минут, а не через неделю`);
  for (const text of ['resets Xyz 9am', 'resets soon', 'resets Mon 25:00']) assert.equal(at(text), undefined, text);
});

test('миграция 17: четыре вердикта → три; уровни причин и оценка «стоп» — в новых словах', () => {
  const db = openDb(':memory:');
  migrate(db, 16);
  for (const [i, text] of ['a', 'b', 'c', 'd'].entries()) ingest(db, 'demo', vacancy(String(i), `${text} ${LONG}`, `Co${i}`));
  const ids = db.prepare('SELECT id FROM vacancies ORDER BY id').all().map((r) => r.id);
  const at = new Date().toISOString();
  const old = ['match', 'weak_gap', 'strong_gap', 'stop'];
  const reasons = [
    { level: 'stop', requirement: 'язык', quote: 'q1', assessment: 'stop', mandatory: true },
    { level: 'strong_gap', requirement: 'нет SAP', quote: 'q2', assessment: 'far', mandatory: true },
    { level: 'weak_gap', requirement: 'смежное', quote: 'level: stop', assessment: 'near', mandatory: true },
    { level: 'covered', requirement: 'есть', quote: 'q4', assessment: 'covered', mandatory: true },
  ];
  ids.forEach((id, i) => {
    db.prepare('UPDATE vacancies SET verdict = ? WHERE id = ?').run(old[i], id);
    db.prepare('INSERT INTO analyses (vacancy_id, verdict, reasons_json, analyzer, model, duration_ms, created_at) VALUES (?, ?, ?, ?, NULL, 1, ?)').run(id, old[i], JSON.stringify(reasons), 'claude', at);
  });
  db.prepare('INSERT INTO disagreements (vacancy_id, system_verdict, correct_verdict, comment, created_at) VALUES (?, ?, ?, NULL, ?)').run(ids[0], 'match', 'strong_gap', at);
  migrate(db);
  assert.deepEqual(db.prepare('SELECT verdict FROM vacancies ORDER BY id').all().map((r) => r.verdict), ['ok', 'caveats', 'no', 'no']);
  assert.deepEqual(db.prepare('SELECT verdict FROM analyses ORDER BY vacancy_id').all().map((r) => r.verdict), ['ok', 'caveats', 'no', 'no']);
  assert.deepEqual({ ...db.prepare('SELECT system_verdict, correct_verdict FROM disagreements').get() }, { system_verdict: 'ok', correct_verdict: 'no' });
  const migrated = readable(JSON.parse(text(db.prepare('SELECT reasons_json FROM analyses LIMIT 1').get()?.reasons_json)), (r) => (isRecord(r) ? r : null));
  assert.deepEqual(migrated.map((r) => [r.level, r.assessment]), [['refusal', 'condition'], ['refusal', 'far'], ['caveat', 'near'], ['covered', 'covered']]);
  assert.equal(migrated[2].quote, 'level: stop', 'текст цитаты миграция не трогает');
});

test('карта близости: разбор файла карты, импорт и текст для промпта; домен не бывает «далеко»', () => {
  const db = freshDb();
  const markdown = [
    '# Карта близости',
    '| Что | Тип | Уровень | Чем подтверждается |',
    '|---|---|---|---|',
    '## Интеграции и API',
    '| Что | Тип | Уровень | Чем подтверждается |',
    '|---|---|---|---|',
    '| Kafka | инструмент | есть | Shopline и Brightsoft |',
    '| SOAP, XML | инструмент | близко | Разбирал сообщения |',
    '## Домены',
    '| Payroll | домен | близко | HR-данные в Brightsoft |',
    '| Страхование | домен | далеко | — |',
    '| ГОСТ 34 / 19 | навык | далеко | — |',
  ].join('\n');
  assert.equal(importProximityMap(db, markdown), 5);
  const entries = listProximityMap(db);
  assert.deepEqual(
    entries.map((e) => [e.subject, e.kind, e.level, e.section]),
    [
      ['Kafka', 'tool', 'have', 'Интеграции и API'],
      ['SOAP, XML', 'tool', 'near', 'Интеграции и API'],
      ['Payroll', 'domain', 'near', 'Домены'],
      ['Страхование', 'domain', 'near', 'Домены'],
      ['ГОСТ 34 / 19', 'skill', 'far', 'Домены'],
    ],
  );
  assert.equal(entries[4].evidence, null);
  const text = renderProximityMap(entries);
  assert.match(text, /### Интеграции и API\n- Kafka \[инструмент\] — есть: Shopline и Brightsoft/);
  // Для анализа — с номерами: агент ссылается на запись номером.
  assert.match(renderProximityMap(entries, true), /^- \[1\] /m);

  // Повторный импорт заменяет записи соискателя, а не дублирует.
  assert.equal(importProximityMap(db, markdown), 5);
  assert.equal(listProximityMap(db).length, 5);
});

test('вердикт «мог устареть» — только когда карта, роль или условия и правда изменились после разбора', async () => {
  const db = freshDb();
  const entry = (level: 'have' | 'far') => upsertMapEntry(db, { subject: 'SQL', kind: 'tool', level, evidence: 'год', aliases: 'PostgreSQL', source: 'seeker', section: 'Инструменты' });
  entry('have');
  ingest(db, 'demo', vacancy('1', LONG));
  const answer = { is_error: false, structured_output: { summary: '', vacancy: {}, requirements: [{ quote: 'SQL', mandatory: true, assessment: 'covered', map_entry: 1, rationale: '', needs_caveat: false }], map_proposals: [] } };
  await launches(async (sandboxDir) => drain(makeWorker(db, createClaudeAnalyzer({ db, sandboxDir, rulesPath: join(import.meta.dirname, '..', 'rules', 'vacancy.md') })), 1), answer);
  const [{ id, verdict }] = repo.listVacancies(db, 'to_decide');
  const stale = () => applications.getCard(db, id).stale;
  assert.deepEqual([verdict, stale()], ['ok', []], 'ничего не меняли — пометки нет');
  entry('far');
  assert.deepEqual(stale(), ['map']);
  entry('have');
  repo.updateSettings(db, { conditions: { ...DEFAULT_CONDITIONS, languages: ['ru'] } });
  assert.deepEqual(stale(), ['terms']);
});

test('карта демо-профиля импортируется целиком', () => {
  const db = freshDb();
  const path = new URL('../prototype/profile/proximity-map.md', import.meta.url);
  const markdown = readFileSync(path, 'utf8');
  // Каждая строка таблиц, кроме заголовков и разделителей, — запись карты.
  const rows = markdown.split(/\r?\n/).filter((line) => line.startsWith('|') && !/^\|\s*(Что|-{3})/.test(line));
  assert.equal(importProximityMap(db, markdown), rows.length);
});

test('пересмотр: в промпт уходит только памятка из 06, а не документ целиком', () => {
  const rules = readFileSync(new URL('../rules/vacancy.md', import.meta.url), 'utf8');
  const memo = extractMemo(rules);
  assert.ok(memo, 'памятка найдена между маркерами');
  assert.match(memo, /^Оцени, подходит ли вакансия соискателю/);
  assert.ok(memo.length < rules.length, 'в промпт уходит блок памятки, а не файл целиком');
  assert.doesNotMatch(memo, /\b[A-Z]{2}-\d\d/, 'номеров правил в памятке нет');
  assert.equal(extractMemo('без маркеров'), null);
  const prompt = buildSystemPrompt(memo, '- Kafka [инструмент] — есть', null);
  assert.match(prompt, /<memo>[\s\S]*<\/memo>/);
  assert.doesNotMatch(prompt, /<rules>|<resume>/);
});

test('расход из ответа CLI; вызов без MCP-серверов и навыков пользователя', () => {
  const usage = parseUsage(
    JSON.stringify({
      usage: { input_tokens: 2, cache_creation_input_tokens: 835, cache_read_input_tokens: 2441, output_tokens: 4 },
      total_cost_usd: 0.0036,
      num_turns: 1,
    }),
  );
  assert.deepEqual(usage, { inputTokens: 2, outputTokens: 4, cacheReadTokens: 2441, cacheCreationTokens: 835, costUsd: 0.0036, turns: 1 });
  assert.equal(parseUsage('не json').costUsd, null);
  const args = buildArgs({ claudeModel: 'opus', claudeEffort: 'medium' }, 'p.txt');
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--disable-slash-commands'));
});

test('сообщение: глубина по бюджету символов', () => {
  assert.deepEqual([300, 400, 401, 1000, 1200, 1500, null].map(depthFor), ['short', 'short', 'medium', 'medium', 'medium', 'long', 'long']);
});

test('первый разбор после перерыва идёт один — остальные берут общую часть промпта из кеша', async () => {
  const db = queueOf(5, null);
  repo.updateSettings(db, { concurrency: 4 });
  const waiting: (() => void)[] = [];
  const worker = makeWorker(db, { name: 'slow', analyze: () => new Promise((resolve) => waiting.push(() => resolve({ kind: 'ok', verdict: 'ok', reasons: [], model: null }))) });
  const pass = async () => {
    worker.step();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  await pass();
  await pass();
  assert.equal(waiting.length, 1);
  waiting.shift()?.();
  await pass();
  await pass();
  assert.equal(waiting.length, 4);
  for (const finish of waiting) finish();
  await pass();
});
