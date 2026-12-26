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
import { DEFAULT_CONDITIONS as EMPTY_CONDITIONS, extractConditionsBlock, renderConditions, withConditions } from '../src/shared/conditions.ts';
import type { Conditions } from '../src/shared/conditions.ts';
import { isRecord } from '../src/shared/read.ts';

// Условия настроенного профиля: у нового профиля они пустые (20).
const DEFAULT_CONDITIONS: Conditions = {
  anyFormat: ['RS'],
  remoteOnly: ['PT'],
  regions: [],
  regionEdits: [],
  languages: ['ru', 'en'],
};

test('20: у нового профиля условия пустые — в памятке нет пустых значений, по языку отказа нет', () => {
  const rules = readFileSync(join(import.meta.dirname, '..', 'rules', 'vacancy.md'), 'utf8');
  const text = renderConditions(EMPTY_CONDITIONS, extractConditionsBlock(rules)!);
  assert.match(text, /в любом формате — в офисе, гибридно или удалённо: нет\./);
  assert.match(text, /работать только удалённо: нет\./, 'оба списка пусты — подходит только удалёнка без привязки к стране (06 LR-03)');
  assert.match(text, /Языки, которыми соискатель владеет: не заданы — по языку не отказывай\./);
  assert.ok(!text.includes('{{'), 'меток в тексте не осталось');
  assert.ok(!/: \./.test(text), 'пустых значений в тексте нет');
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
  assert.equal(languageStop(`${RU}\n\n${EN}`, ['ru', 'en']), null);

  const stop = languageStop(UK, ['ru', 'en'])!;
  assert.equal(stop.code, 'uk');
  assert.ok(UK.includes(stop.quote), 'цитата — дословно из текста');
  assert.equal(languageStop(UK, ['ru', 'en', 'uk']), null, 'язык соискателя — не стоп');
  assert.equal(languageStop(UK, []), null, 'языки не заданы — проверки нет');

  // 06 MR-13: приложение отказывает, только когда весь текст на чужом языке; смешанные тексты решает модель.
  const SR = `Odgovornosti\n- Prikupljanje i dokumentovanje zahteva za platne proizvode\n- Projektovanje REST API integracija sa partnerskim bankama\n- Opisivanje procesa u BPMN notaciji\n\nUslovi\n- Najmanje tri godine iskustva u poslovnoj ili sistemskoj analizi\n- Dobro poznavanje SQL-a\n- Odlično poznavanje engleskog jezika`;
  const EN_JOB = `Responsibilities\n- Gather and document requirements for payment products\n- Design REST API integrations with partner banks\n- Describe processes in BPMN\n\nRequirements\n- 3+ years in business or systems analysis\n- SQL\n- Fluent English`;
  const SR_NOTE = 'Kandidati koji uđu u uži izbor biće kontaktirani. Vaši podaci se obrađuju u skladu sa zakonom o zaštiti podataka o ličnosti.';
  assert.equal(languageStop(SR, ['ru', 'en'])?.code, 'sr', 'весь текст на сербском — отказ без модели');
  assert.equal(languageStop(`${EN_JOB}\n\n${SR_NOTE}`, ['ru', 'en']), null, 'английская вакансия с припиской на сербском — не отказ');
  assert.equal(languageStop(`${SR}\n\n---\nEnglish version\n\n${EN_JOB}`, ['ru', 'en']), null, 'текст продублирован на языке соискателя — приложение не решает');
  assert.equal(languageStop(`${EN}\n\n${SR}`, ['ru', 'en']), null, '«о компании» на английском, описание на сербском — решает модель, а не приложение');
  assert.equal(languageStop(`${SR}\n\n${SR_NOTE}`, ['ru', 'en'])?.code, 'sr');
});

test('06 MR-13: языки на кириллице считаются по строкам — дубль на языке соискателя не отсеивается', () => {
  const lines = (text: string) => text.replace(/([.:]) /g, '$1\n');
  assert.equal(languageStop(`${UK}\n\n${RU}`, ['ru', 'en']), null, 'украинский текст с полным русским дублем');
  assert.equal(languageStop(`${lines(RU)}\n\n${lines(UK)}`, ['ru', 'en']), null, 'русский сверху, короткими строками');
  assert.equal(languageStop(`${UK}\n\n${RU}`, ['en'])?.code ?? null, null, 'поровну — язык не определился, решает модель');
  assert.equal(languageStop(`${lines(UK)}\nКонтакты: отдел кадров`, ['ru', 'en'])?.code, 'uk', 'одна русская строка отказ не отменяет');

  const note = 'Компанія є роботодавцем рівних можливостей і не допускає дискримінації за будь-якою ознакою, її політика доступна на сайті, її можна прочитати українською.';
  assert.equal(languageStop(`${RU}\n\n${RU}\n\n${note}`, ['ru', 'en']), null, 'русская вакансия с украинской припиской');
  const KK = 'Біз төлем қызметтерін жасайтын топқа бизнес-аналитик іздейміз.\nМіндеттері: тапсырыс берушіден талаптарды жинау және талдау, бизнес-процестерді сипаттау, әзірлеушілерге арналған техникалық тапсырмаларды дайындау.\nТалаптар: кемінде үш жыл жұмыс тәжірибесі, SQL және REST білімі, қазақ тілін еркін меңгеру, үлкен көлемдегі ақпаратпен жұмыс істеу.';
  assert.equal(languageStop(KK, ['ru', 'en'])?.code, 'kk', 'казахская «ы» — не признак русского');
});

test('06 MR-13: вакансия на украинском отсеивается воркером без анализа, с отказом по условию и цитатой', async () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { conditions: DEFAULT_CONDITIONS });
  let calls = 0;
  const analyzer: Analyzer = { name: 'scripted', analyze: async () => (calls++, { kind: 'ok', verdict: 'ok', reasons: [], model: null }) };
  const worker = new Worker(db, { analyzer, retryDelayMs: () => 0 });
  worker.stop();
  ingest(db, 'demo', { externalId: 'uk', url: 'https://example.com/uk', title: 'Бізнес-аналітик', company: 'Acme', description: UK, publishedAt: null });
  ingest(db, 'demo', { externalId: 'en', url: 'https://example.com/en', title: 'Business Analyst', company: 'Beta', description: EN, publishedAt: null });
  for (let i = 0; i < 5; i++) {
    worker.step();
    while (worker.inFlight > 0) await new Promise((r) => setTimeout(r, 1));
  }
  assert.equal(calls, 1, 'анализ — только у английской');
  const [uk] = repo.listVacancies(db, 'rejected');
  assert.equal(uk.verdict, 'no');
  assert.match(uk.reasons[0].requirement, /Язык текста: вакансия написана на украинском/);
  assert.ok(UK.includes(uk.reasons[0].quote));
});

test('06 CN-03: блок условий — один текст для памятки анализа и инструкции отсева, значения — из настройки', () => {
  const rules = readFileSync(join(import.meta.dirname, '..', 'rules', 'vacancy.md'), 'utf8');
  const conditions = extractConditionsBlock(rules)!;
  assert.ok(conditions, 'блок условий найден между метками');
  assert.equal(extractConditionsBlock('без меток'), null);
  const rendered = renderConditions(DEFAULT_CONDITIONS, conditions);
  // Три основания отказа (06 CN-03, PF-02): страна, требуемый язык, язык текста — и общее правило про сомнение.
  for (const basis of [/- страна — вакансия привязана к месту, а соискателю оно не подходит/, /- требуемый язык — обязательный рабочий язык/, /- язык текста — обязанности и требования вакансии написаны на языке/, /Сомнение или нет прямой формулировки — не отказ\./]) {
    assert.match(rendered, basis);
  }
  assert.match(rendered, /описание работы на сербском с английским блоком «о компании» — отказ/, 'смешанная вакансия (MR-13)');
  for (const block of [extractMemo(rules)!, extractPrefilterPrompt(rules)!]) {
    assert.ok(block.includes('{{условия}}'), 'в правилах — метка, а не личные данные');
    assert.doesNotMatch(block, /- страна —|- требуемый язык —|- язык текста —/, 'основания описаны один раз — в блоке условий, а не в памятке и не в отсеве');
    const text = withConditions(block, DEFAULT_CONDITIONS, conditions);
    assert.ok(!text.includes('{{условия}}') && !text.includes('{{страны') && !text.includes('{{языки}}'), 'метки заменены');
    assert.ok(text.includes(rendered), 'в обоих текстах — один и тот же блок');
    assert.match(text, /в любом формате — в офисе, гибридно или удалённо: Сербия\./);
    assert.match(text, /работать только удалённо: Португалия\./);
    assert.match(text, /Удалёнка без привязки к месту — «anywhere», «worldwide», «fully remote» — подходит всегда/);
    assert.match(text, /Языки, которыми соискатель владеет: русский и английский\./);
    assert.doesNotMatch(text, /гражданин|живёт в стране|переехать сам/, 'где живёт, гражданство и переезд не настраиваем (06 раздел 6, версия 1.18)');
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
      prompts.push(options.systemPrompt!);
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  return { db, deps, prompts };
}

const action = (op: string, type: string, params: unknown, proposal: number | null = null) => ({ op, type, proposal, summary: type, params_json: JSON.stringify(params) });

test('06 CN-02: условия меняет только агент — предложение, «да», журнал, отмена; сразу и через settings — нельзя', async () => {
  const { db, deps, prompts } = agentSetup([
    { reply: 'Сразу?', actions: [action('do', 'conditions_set', { anyFormat: { add: ['Польша'] } }), action('do', 'settings', { patch: { conditions: { ...DEFAULT_CONDITIONS, languages: ['ru'] } } })] },
  ]);
  type Conv = { conversation: { messages: { proposals: { detail: string }[]; applied: { editId: number | null; summary: string }[]; errors: string[] }[] } };
  let conv = (await agent.sendMessage(deps, null, 'Готов работать в Польше в любом формате')) as Conv;
  assert.ok(prompts[0].includes('<conditions>'), 'агент видит условия');
  let last = conv.conversation.messages.at(-1)!;
  assert.equal(last.proposals.length, 1, '«сразу» стало предложением');
  assert.match(last.proposals[0].detail, /Мои условия · Страны: в любом формате: Сербия → Польша, Сербия/);
  assert.deepEqual(repo.getSettings(db).conditions.languages, ['ru', 'en'], 'settings условия не меняет');
  assert.ok(!repo.getSettings(db).conditions.anyFormat.includes('PL'), 'предложение ничего не меняет');

  conv = (await agent.sendMessage(deps, null, 'да')) as Conv;
  last = conv.conversation.messages.at(-1)!;
  assert.ok(repo.getSettings(db).conditions.anyFormat.includes('PL'));
  await agent.undoEdit(deps, last.applied[0].editId!);
  assert.deepEqual(repo.getSettings(db).conditions, DEFAULT_CONDITIONS);

  assert.equal(sanitizeSettings({ conditions: { ...DEFAULT_CONDITIONS, languages: ['ru'] } }).conditions, undefined, 'форма настроек условия не меняет');
});

test('06 версия 1.18: роль и условия в прежнем виде переводятся в нынешний — ничего не теряется, прежние поля уходят из базы', () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.setSetting(db, 'settings', {
    conditions: {
      residence: 'Армения', citizenship: 'Казахстан', relocateSelf: ['Сербия'], vacancyLanguageStop: true, // прежние поля, 06 версия 1.18
      bannedCountries: ['США'], languages: ['ru', 'en'], extra: ['нужен допуск к государственной тайне'],
    },
    role: {
      name: 'повар', targetTitles: ['cook'], stopTitles: ['pastry'], juniorStop: true, otherProfessions: ['Кондитер'], // прежние поля, 06 версия 1.18
      gradeRule: 'Senior — без гэпа.', memoRules: ['ночные смены — far'],
    },
  });
  const s = repo.getSettings(db);
  assert.deepEqual(s.conditions, { ...EMPTY_CONDITIONS, languages: ['ru', 'en'] }, 'прежние недопустимые страны не переносятся — списки пусты (22, решение соискателя 2026-12-03)');
  assert.deepEqual(s.role.foreignProfessions, ['pastry', 'кондитер'], '«Не мои» и прежние чужие профессии — одним списком чужих профессий (06 RL-09)');
  assert.ok(!('stopTitles' in s.role) && !('targetTitles' in s.role), 'списков названий для отбора подстрокой в роли нет');
  assert.deepEqual(
    s.role.memoRules,
    ['ночные смены — far', 'нужен допуск к государственной тайне — не подходит', 'Грейд: Junior или стажировка — не подходит. Senior — без гэпа.'],
    'прочие условия отказа и прежняя фраза грейда с отметкой Junior — в особых правилах',
  );
  assert.ok(!('juniorStop' in s.role) && !('otherProfessions' in s.role)); // прежние поля, 06 версия 1.18

  repo.updateSettings(db, { timeZone: 'Asia/Yerevan' });
  const stored = repo.getSetting(db, 'settings');
  assert.ok(isRecord(stored) && isRecord(stored.conditions) && isRecord(stored.role));
  assert.deepEqual(Object.keys(stored.conditions).sort(), ['anyFormat', 'languages', 'regionEdits', 'regions', 'remoteOnly'], 'после записи прежних полей условий в базе нет');
  assert.ok(!('juniorStop' in stored.role) && !('otherProfessions' in stored.role), 'после записи прежних полей роли в базе нет'); // 06 версия 1.18
  assert.deepEqual(repo.getSettings(db).role, s.role, 'повторное чтение ничего не дублирует');

  repo.setSetting(db, 'settings', { role: { juniorStop: true, gradeRule: 'Junior → stop.' } }); // прежнее поле, 06 версия 1.18
  assert.deepEqual(repo.getSettings(db).role.memoRules, ['Грейд: Junior → stop.'], 'Junior уже в правиле грейда — строка не добавляется');
});

test('06 LR-03, 25 UC-11…UC-13: агент называет страны и регионы словами — приложение разворачивает регион и держит страну в одном списке', async () => {
  const { db, deps } = agentSetup([
    { reply: 'Записываю.', actions: [action('propose', 'conditions_set', { anyFormat: { add: ['ЕС', 'Сербия'], remove: ['Франция'] }, remoteOnly: { add: ['Португалия', 'страны Залива'] } })] },
    { reply: 'Не знаю.', actions: [action('propose', 'conditions_set', { anyFormat: { add: ['Атлантида'] } })] },
    { reply: 'Добавить?', actions: [action('propose', 'region_edit', { region: 'страны Залива', country: 'Ирак', op: 'add' })] },
  ]);
  repo.updateSettings(db, { conditions: { ...EMPTY_CONDITIONS, languages: ['ru', 'en'] } });
  type Conv = { conversation: { messages: { proposals: { detail: string }[]; applied: { editId: number | null }[]; errors: string[] }[] } };
  let conv = (await agent.sendMessage(deps, null, 'ЕС и Сербия, без Франции; удалённо — Португалия и Залив')) as Conv;
  assert.match(conv.conversation.messages.at(-1)!.proposals[0].detail, /в любом формате: — → ЕС \(25 из 27\), Сербия/);
  await agent.sendMessage(deps, null, 'да');
  let c = repo.getSettings(db).conditions;
  assert.equal(c.anyFormat.length, 26, '27 стран ЕС без Франции и Португалии плюс Сербия');
  assert.ok(!c.anyFormat.includes('FR') && !c.anyFormat.includes('PT') && c.anyFormat.includes('RS'));
  assert.deepEqual(c.remoteOnly.length, 7, 'Португалия и шесть стран Залива');
  assert.deepEqual(c.regions, [{ region: 'gcc', list: 'remoteOnly' }, { region: 'eu', list: 'anyFormat' }]);

  conv = (await agent.sendMessage(deps, null, 'и Атлантида')) as Conv;
  assert.match(conv.conversation.messages.at(-1)!.errors[0], /не знаю такой страны или региона: Атлантида/);

  conv = (await agent.sendMessage(deps, null, 'почему в Заливе нет Ирака?')) as Conv;
  assert.match(conv.conversation.messages.at(-1)!.proposals[0].detail, /Регион «Страны Персидского залива» · \+ Ирак/);
  conv = (await agent.sendMessage(deps, null, 'да')) as Conv;
  c = repo.getSettings(db).conditions;
  assert.deepEqual(c.regionEdits, [{ region: 'gcc', country: 'IQ', op: 'add' }]);
  assert.ok(c.remoteOnly.includes('IQ'), 'добавленная в регион страна появилась в списке, где стоит его метка');
  await agent.undoEdit(deps, conv.conversation.messages.at(-1)!.applied[0].editId!);
  assert.ok(!repo.getSettings(db).conditions.remoteOnly.includes('IQ'), 'правка состава отменяется из журнала');
});
