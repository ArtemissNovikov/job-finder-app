import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest, runCheck } from '../src/server/collector.ts';
import { fingerprint, jaccard, matchKey, shingles } from '../src/server/dedup.ts';
import { Worker } from '../src/server/worker.ts';
import * as repo from '../src/server/repo.ts';
import * as applications from '../src/server/applications.ts';
import type { Analyzer, AnalysisOutcome } from '../src/server/analysis/types.ts';
import { buildArgs, buildSystemPrompt, extractMemo, parseCliOutput, parseResetTime } from '../src/server/analysis/claude.ts';
import { depthFor } from '../src/server/messages.ts';
import { parseUsage } from '../src/server/usage.ts';
import { importProximityMap, listProximityMap, renderProximityMap } from '../src/server/profile.ts';
import { readFileSync } from 'node:fs';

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
  const analyzer = {
    name: 'scripted',
    calls: 0,
    async analyze() {
      analyzer.calls++;
      return outcomes.shift() ?? { kind: 'ok', verdict: 'match', reasons: [], model: null };
    },
  } as Analyzer & { calls: number };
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

test('D-0: та же ссылка того же источника — та же строка', () => {
  const db = freshDb();
  assert.equal(ingest(db, 'demo', vacancy('1', LONG)), 'new');
  assert.equal(ingest(db, 'demo', vacancy('1', LONG + ' изменили')), 'known');
  assert.equal(repo.countJobs(db).pending, 1);
});

test('D-11: почти буквальная копия уходит в «Дубли», а не в очередь', () => {
  const db = freshDb();
  ingest(db, 'demo', vacancy('1', LONG, 'ООО Acme'));
  assert.equal(ingest(db, 'other', vacancy('x', LONG + '!', 'Acme')), 'copy');
  assert.equal(ingest(db, 'demo', vacancy('2', 'Совсем другая вакансия про Kafka и микросервисы.')), 'new');
  assert.equal(repo.listDuplicates(db).length, 1);
  assert.equal(repo.countJobs(db).pending, 2);
});

test('NFR-08: ошибка одного источника не мешает другим', async () => {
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

test('раскладка по вердикту: мэтч и слабый гэп — во «Входящие», сильный гэп и стоп — в «Отсеянные»', async () => {
  const db = freshDb();
  for (const [i, text] of ['a', 'b', 'c', 'd'].entries()) ingest(db, 'demo', vacancy(String(i), `${text} ${LONG}`, `Co${i}`));
  const worker = makeWorker(
    db,
    scripted([
      { kind: 'ok', verdict: 'match', reasons: [], model: null },
      { kind: 'ok', verdict: 'weak_gap', reasons: [], model: null },
      { kind: 'ok', verdict: 'strong_gap', reasons: [], model: null },
      { kind: 'ok', verdict: 'stop', reasons: [], model: null },
    ]),
  );
  await drain(worker);
  assert.deepEqual(repo.counts(db), { inbox: 2, unseen: 2, applications: 0, rejected: 2, rejectedUnseen: 2, duplicates: 0, interviews: 0, interviewsPending: 0 });
});

test('08 BR-06: отсеянные проверяются просмотром — «✓», отмена, «Отсеяно вами» не считается; переход — все непросмотренные', async () => {
  const db = freshDb();
  for (const [i, text] of ['a', 'b', 'c'].entries()) ingest(db, 'demo', vacancy(String(i), `${text} ${LONG}`, `Co${i}`));
  const worker = makeWorker(
    db,
    scripted([
      { kind: 'ok', verdict: 'stop', reasons: [], model: null },
      { kind: 'ok', verdict: 'strong_gap', reasons: [], model: null },
      { kind: 'ok', verdict: 'match', reasons: [], model: null },
    ]),
  );
  await drain(worker);
  const rejected = repo.listVacancies(db, 'rejected');
  assert.equal(repo.counts(db).rejectedUnseen, 2);
  applications.markRejectedSeen(db, [rejected[0].id], true);
  assert.equal(repo.counts(db).rejectedUnseen, 1);
  applications.markRejectedSeen(db, [rejected[0].id], false);
  assert.equal(repo.counts(db).rejectedUnseen, 2);
  // Несогласие с мэтчем → «Отсеяно вами»: не на проверке, бейдж — вердикт соискателя.
  const match = repo.listVacancies(db, 'to_decide')[0];
  applications.disagree(db, match.id, 'strong_gap', null);
  const mine = repo.listVacancies(db, 'rejected').find((r) => r.id === match.id)!;
  assert.equal(mine.userVerdict, 'strong_gap');
  assert.equal(mine.verdict, 'match');
  assert.equal(repo.counts(db).rejectedUnseen, 2);
  // Переход (миграция 13): просмотренные раньше отсеянные снова непросмотренные.
  applications.markRejectedSeen(db, rejected.map((r) => r.id), true);
  db.exec('PRAGMA user_version = 12');
  migrate(db, 13);
  db.exec(`PRAGMA user_version = ${migrate(db, 13)}`);
  assert.equal(repo.counts(db).rejectedUnseen, 2);
});

test('S-10: после 3 ошибок — во «Входящие» без вердикта с пометкой', async () => {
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

test('LM-01…LM-03: лимит ставит паузу без траты попытки; после сброса без дообработки — ждём «Проверить»', async () => {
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

test('LM-04: потолок N за окно', async () => {
  const db = freshDb();
  for (let i = 0; i < 3; i++) ingest(db, 'demo', vacancy(String(i), `${i} ${LONG}`, `Co${i}`));
  repo.updateSettings(db, { perWindowCap: 2 });
  await drain(makeWorker(db, scripted([])));
  assert.equal(repo.countJobs(db).pending, 1);
  assert.equal(repo.getWorkerState(db).pause?.reason, 'cap');
});

test('NFR-06: зависшее задание после перезапуска возвращается в очередь', () => {
  const db = freshDb();
  ingest(db, 'demo', vacancy('1', LONG));
  repo.claimJobs(db, 1);
  assert.equal(repo.countJobs(db).running, 1);
  repo.resetRunningJobs(db); // то же делает Worker.start() при запуске
  assert.deepEqual(repo.countJobs(db), { pending: 1, running: 0 });
});

test('claude: разбор ответа по контракту ADR 0004, проверка цитат и лимита', () => {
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
        verdict: 'weak_gap',
        summary: 'Слабый гэп: страхование',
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
    // Обязательное «близко» — слабый гэп, желательное «далеко» — тоже слабый (06, раздел 2).
    assert.deepEqual(ok.reasons.map((r) => r.level), ['covered', 'weak_gap', 'weak_gap']);
    assert.equal(ok.details?.summary, 'Слабый гэп: страхование');
    assert.deepEqual([ok.details?.facts?.publisher, ok.details?.facts?.agencyClient, ok.details?.facts?.contact], ['agency', 'Банк', '@hr']);
    assert.equal(ok.details?.mapProposals.length, 1);
    // Запись карты — по номеру; у покрытого требования без обоснования его заменяет запись карты (2026-10-28).
    assert.deepEqual(ok.reasons.map((r) => r.mapEntry), ['Kafka', null, null]);
    assert.deepEqual(ok.reasons.map((r) => r.rationale), ['есть в карте', 'обоснование', 'обоснование']);
    assert.equal(ok.details?.facts?.language, 'ru');
  }

  const broken = parseCliOutput(JSON.stringify({ is_error: false, structured_output: { verdict: 'match' } }), input, 'opus');
  assert.equal(broken.kind, 'error');

  const limit = parseCliOutput(JSON.stringify({ is_error: true, result: "You've hit your session limit · resets 3:45pm" }), input, 'opus');
  assert.equal(limit.kind, 'limit');

  const reset = parseResetTime('resets 3:45pm', new Date(2026, 9, 24, 10, 0));
  assert.equal(reset?.getHours(), 15);
  assert.equal(reset?.getMinutes(), 45);
});

test('карта близости: разбор файла карты, импорт и текст для промпта', () => {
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
    '| ГОСТ 34 / 19 | навык | далеко | — |',
  ].join('\n');
  assert.equal(importProximityMap(db, markdown), 4);
  const entries = listProximityMap(db);
  assert.deepEqual(
    entries.map((e) => [e.subject, e.kind, e.level, e.section]),
    [
      ['Kafka', 'tool', 'have', 'Интеграции и API'],
      ['SOAP, XML', 'tool', 'near', 'Интеграции и API'],
      ['Payroll', 'domain', 'near', 'Домены'],
      ['ГОСТ 34 / 19', 'skill', 'far', 'Домены'],
    ],
  );
  assert.equal(entries[3].evidence, null);
  const text = renderProximityMap(entries);
  assert.match(text, /### Интеграции и API\n- Kafka \[инструмент\] — есть: Shopline и Brightsoft/);
  // Для анализа — с номерами: агент ссылается на запись номером (ADR 0004, 2026-10-28).
  assert.match(renderProximityMap(entries, true), /^- \[1\] /m);

  // Повторный импорт заменяет записи соискателя, а не дублирует.
  assert.equal(importProximityMap(db, markdown), 4);
  assert.equal(listProximityMap(db).length, 4);
});

test('карта демо-профиля импортируется целиком', () => {
  const db = freshDb();
  const path = new URL('../prototype/profile/proximity-map.md', import.meta.url);
  const markdown = readFileSync(path, 'utf8');
  // Каждая строка таблиц, кроме заголовков и разделителей, — запись карты.
  const rows = markdown.split(/\r?\n/).filter((line) => line.startsWith('|') && !/^\|\s*(Что|-{3})/.test(line));
  assert.equal(importProximityMap(db, markdown), rows.length);
});

test('ADR 0004, пересмотр: в промпт уходит только памятка из 06, а не документ целиком', () => {
  const rules = readFileSync(new URL('../rules/vacancy.md', import.meta.url), 'utf8');
  const memo = extractMemo(rules);
  assert.ok(memo, 'памятка найдена между маркерами');
  assert.match(memo!, /^Оцени, закрывает ли опыт/);
  assert.ok(memo!.length < rules.length, 'в промпт уходит блок памятки, а не файл целиком');
  assert.doesNotMatch(memo!, /TR-01|SR-0|LR-0/, 'правил фильтров в памятке нет');
  assert.equal(extractMemo('без маркеров'), null);
  const prompt = buildSystemPrompt(memo!, '- Kafka [инструмент] — есть', '');
  assert.match(prompt, /<memo>[\s\S]*<\/memo>/);
  assert.doesNotMatch(prompt, /<rules>|<resume>/);
});

test('П-5: расход из ответа CLI; вызов без MCP-серверов и навыков пользователя', () => {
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

test('сообщение: глубина по бюджету символов (16)', () => {
  assert.deepEqual([300, 400, 401, 1000, 1200, 1500, null].map(depthFor), ['short', 'short', 'medium', 'medium', 'medium', 'long', 'long']);
});
