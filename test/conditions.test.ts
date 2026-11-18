import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import { Worker } from '../src/server/worker.ts';
import * as repo from '../src/server/repo.ts';
import * as agent from '../src/server/agent.ts';
import { detectLanguage, languageStop } from '../src/server/analysis/language.ts';
import { extractMemo } from '../src/server/analysis/claude.ts';
import { extractPrefilterPrompt } from '../src/server/analysis/prefilter.ts';
import { DEFAULT_CONDITIONS as EMPTY_CONDITIONS, renderConditions, withConditions } from '../src/shared/conditions.ts';
import type { Conditions } from '../src/shared/conditions.ts';

// Условия настроенного профиля: у нового профиля они пустые (20).
const DEFAULT_CONDITIONS: Conditions = {
  residence: 'Армения',
  citizenship: 'Казахстан',
  bannedCountries: ['США'],
  relocateSelf: ['Сербия', 'Черногория', 'Грузия'],
  languages: ['ru', 'en'],
  vacancyLanguageStop: true,
  extra: ['нужен допуск к государственной тайне'],
};

test('20: у нового профиля условия пустые — в памятке нет пустых стран, по стране стоп-фактор не ставится', () => {
  const text = renderConditions(EMPTY_CONDITIONS);
  assert.match(text, /не заданы/);
  assert.ok(!/стране\s+[,.]|Языки: \./.test(text), 'пустых значений в тексте нет');
  assert.equal(EMPTY_CONDITIONS.vacancyLanguageStop, false);
});
import { sanitizeSettings } from '../src/server/settings.ts';
import type { Analyzer } from '../src/server/analysis/types.ts';

// «Мои условия» (06 раздел 6a) и язык вакансии (06 MR-13).

const UK = `Ми шукаємо бізнес-аналітика у команду, яка розробляє платіжні сервіси для європейського ринку. Твої обов'язки: збір і аналіз вимог від замовника, опис бізнес-процесів у BPMN, підготовка технічних завдань для розробників, участь у демо. Ми пропонуємо гнучкий графік, віддалену роботу та медичне страхування. Досвід роботи від трьох років, знання SQL та REST API буде перевагою.`;
const RU = `Мы ищем бизнес-аналитика в команду, которая разрабатывает платёжные сервисы для европейского рынка. Обязанности: сбор и анализ требований от заказчика, описание бизнес-процессов в BPMN, подготовка технических заданий для разработчиков, участие в демо. Мы предлагаем гибкий график, удалённую работу и медицинскую страховку. Опыт работы от трёх лет, знание SQL и REST API будет плюсом.`;
const EN = `We are looking for a business analyst to join the team that builds payment services for the European market. You will gather and analyse requirements from the customer, describe business processes in BPMN, prepare specifications for the developers and take part in demos. We offer a flexible schedule, remote work and health insurance. You have at least three years of experience; knowledge of SQL and REST API is a plus.`;
const PL = `Poszukujemy analityka biznesowego do zespołu, który tworzy usługi płatnicze dla rynku europejskiego. Twoje zadania: zbieranie i analiza wymagań od klienta, opis procesów biznesowych w BPMN, przygotowanie specyfikacji dla programistów oraz udział w demo. Oferujemy elastyczny grafik, pracę zdalną i ubezpieczenie zdrowotne. Wymagania: doświadczenie od trzech lat, znajomość SQL oraz REST API będzie atutem.`;

test('06 MR-13: язык вакансии — украинский, польский отличаются от русского и английского; короткий текст — не определяется', () => {
  assert.equal(detectLanguage(UK)?.code, 'uk');
  assert.equal(detectLanguage(RU)?.code, 'ru');
  assert.equal(detectLanguage(EN)?.code, 'en');
  assert.equal(detectLanguage(PL)?.code, 'pl');
  assert.equal(detectLanguage('Ми шукаємо аналітика.'), null, 'меньше ~30 слов — не уверены (MR-04)');
  // Русская вакансия с английскими терминами — всё равно русская.
  assert.equal(detectLanguage(`${RU} Stack: Jira, Confluence, Camunda, Kafka, PostgreSQL, Swagger, Postman, Miro, Figma.`)?.code, 'ru');
  // Пополам русский и английский — не уверены, вакансия проходит.
  assert.equal(languageStop(`${RU}\n\n${EN}`, ['ru', 'en'], true), null);

  const stop = languageStop(UK, ['ru', 'en'], true)!;
  assert.equal(stop.code, 'uk');
  assert.ok(UK.includes(stop.quote), 'цитата — дословно из текста');
  assert.equal(languageStop(UK, ['ru', 'en', 'uk'], true), null, 'язык соискателя — не стоп');
  assert.equal(languageStop(UK, ['ru', 'en'], false), null, 'проверка выключена');
});

test('06 MR-13: вакансия на украинском отсеивается воркером без анализа, со стоп-фактором и цитатой', async () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { conditions: DEFAULT_CONDITIONS });
  let calls = 0;
  const analyzer: Analyzer = { name: 'scripted', analyze: async () => (calls++, { kind: 'ok', verdict: 'match', reasons: [], model: null }) };
  const worker = new Worker(db, { analyzer, retryDelayMs: () => 0 });
  worker.stop();
  ingest(db, 'demo', { externalId: 'uk', url: 'https://example.com/uk', title: 'Бізнес-аналітик', company: 'Acme', description: UK, publishedAt: null });
  ingest(db, 'demo', { externalId: 'en', url: 'https://example.com/en', title: 'Business Analyst', company: 'Beta', description: EN, publishedAt: null });
  for (let i = 0; i < 5; i++) {
    worker.step();
    while (worker.inFlight > 0) await new Promise((r) => setTimeout(r, 1));
  }
  assert.equal(calls, 1, 'анализ — только у английской');
  const [uk] = repo.queryVacancies(db, "v.status = 'rejected'", []);
  assert.equal(uk.verdict, 'stop');
  assert.match(uk.reasons[0].requirement, /Язык вакансии: на украинском/);
  assert.ok(UK.includes(uk.reasons[0].quote));
});

test('06 CN-03: условия подставляются в памятку анализа и инструкцию отсева из настройки', () => {
  const rules = readFileSync(join(import.meta.dirname, '..', 'rules', 'vacancy.md'), 'utf8');
  for (const block of [extractMemo(rules)!, extractPrefilterPrompt(rules)!]) {
    assert.ok(block.includes('{{условия}}'), 'в 06 — метка, а не личные данные');
    const text = withConditions(block, { ...DEFAULT_CONDITIONS, relocateSelf: ['Сербия'], extra: ['нужен допуск'] });
    assert.ok(!text.includes('{{условия}}'), 'метка заменена');
    assert.match(text, /живёт в стране Армения/);
    assert.match(text, /Готов переехать сам: Сербия;/);
    assert.match(text, /Прочие стоп-факторы соискателя: нужен допуск/);
  }
});

function agentSetup(replies: unknown[]) {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { conditions: DEFAULT_CONDITIONS });
  const dir = mkdtempSync(join(tmpdir(), 'jf-cond-'));
  const prompts: string[] = [];
  const deps: agent.AgentDeps = {
    db,
    sandboxDir: dir,
    dataDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null,
    wake: () => undefined,
    run: async (options) => {
      prompts.push(readFileSync(options.systemPromptFile, 'utf8'));
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  return { db, deps, prompts };
}

const action = (op: string, type: string, params: unknown, proposal: number | null = null) => ({ op, type, proposal, summary: type, params_json: JSON.stringify(params) });

test('06 CN-02: условия меняет только агент — предложение, «да», журнал, отмена; сразу и через settings — нельзя', async () => {
  const { db, deps, prompts } = agentSetup([
    { reply: 'Сразу?', actions: [action('do', 'conditions_set', { relocateSelf: [...DEFAULT_CONDITIONS.relocateSelf, 'Польша'] }), action('do', 'settings', { patch: { conditions: { ...DEFAULT_CONDITIONS, languages: ['ru'] } } })] },
    { reply: 'Применяю.', actions: [action('apply', 'conditions_set', {}, 1)] },
  ]);
  type Conv = { conversation: { messages: { proposals: { detail: string }[]; applied: { editId: number | null; summary: string }[]; errors: string[] }[] } };
  let conv = (await agent.sendMessage(deps, null, 'Добавь Польшу в страны переезда')) as Conv;
  assert.ok(prompts[0].includes('<conditions>'), 'агент видит условия');
  let last = conv.conversation.messages.at(-1)!;
  assert.equal(last.proposals.length, 1, '«сразу» стало предложением');
  assert.match(last.proposals[0].detail, /Мои условия · Переезд сам: .*Грузия → .*Грузия, Польша/);
  assert.deepEqual(repo.getSettings(db).conditions.languages, ['ru', 'en'], 'settings условия не меняет');
  assert.ok(!repo.getSettings(db).conditions.relocateSelf.includes('Польша'), 'предложение ничего не меняет');

  conv = (await agent.sendMessage(deps, null, 'да')) as Conv;
  last = conv.conversation.messages.at(-1)!;
  assert.ok(repo.getSettings(db).conditions.relocateSelf.includes('Польша'));
  await agent.undoEdit(deps, last.applied[0].editId!);
  assert.deepEqual(repo.getSettings(db).conditions, DEFAULT_CONDITIONS);

  assert.equal(sanitizeSettings({ conditions: { ...DEFAULT_CONDITIONS, languages: ['ru'] } }).conditions, undefined, 'форма настроек условия не меняет');
});
