import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';
import * as app from '../src/server/applications.ts';
import * as agent from '../src/server/agent.ts';
import * as interviews from '../src/server/interviews.ts';
import { parseLocal } from '../src/shared/time.ts';
import {
  findMapEntry,
  getStoriesDoc,
  importProximityMap,
  listProximityMap,
  mapHashOf,
  parseStoriesDoc,
  storyBlock,
  renderMapMarkdown,
  replaceStoryBlock,
  setStoriesDoc,
} from '../src/server/profile.ts';
import { cleanTranscript, termHints } from '../src/server/stt.ts';
import { parseBank } from '../src/server/resume-bank.ts';
import type { Reason, Verdict } from '../src/shared/types.ts';
import { editIdOf } from './support.ts';

// Агент настройки: белый список действий, подтверждение по предложению, отмена, плашка «вердикт мог устареть».

const MAP = `# Карта

Пояснение, которое выгрузка не трогает.

## Процессы, BPM, CRM

| Что | Тип | Уровень | Чем подтверждается |
|---|---|---|---|
| Salesforce | инструмент | далеко | — |
| BPMN | навык | есть | Lumen Pay |

## Домены

Текст раздела.

| Что | Тип | Уровень | Чем подтверждается |
|---|---|---|---|
| Финтех | домен | есть | Lumen Pay |
`;

const STORIES = `# Истории соискателя

## Lumen Pay · Business Analyst · март 2024 — сейчас

### PR-01. Возврат платежа

- **Коротко:** Клиент возвращает платёж сам.
- **Что делал я:** требования, BPMN.
- **Результат:** в 3 раза больше.
- **Уроки:** не всё сразу.

---

## Webcraft · Junior Analyst · 2018 — 2019

### PR-02. Интеграция с CRM

- **Коротко:** Интеграция платёжного сервиса с CRM.
- **Что делал я:** встречи с заказчиком.
- **Результат:** нет данных.

---

## Общее

- Английский C1.
`;

function setup() {
  const db = openDb(':memory:');
  migrate(db);
  // Пояс задан явно: по умолчанию он берётся с компьютера, у каждого свой.
  repo.updateSettings(db, { timeZone: 'Asia/Yerevan' });
  importProximityMap(db, MAP);
  setStoriesDoc(db, STORIES);
  const dir = mkdtempSync(join(tmpdir(), 'jf-agent-'));
  const files = { proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md') };
  writeFileSync(files.proximityMapPath, MAP, 'utf8');
  writeFileSync(files.storiesPath, STORIES, 'utf8');
  return { db, dir, files };
}

/** Вакансия, разобранная Claude по текущей карте; требование ссылается на запись карты. */
function analyzed(db: ReturnType<typeof setup>['db'], n: number, verdict: Verdict, mapEntry: string | null) {
  ingest(db, 'demo', {
    externalId: String(n),
    url: `https://example.com/${n}`,
    title: `Аналитик Salesforce ${n}`,
    company: `Компания ${n}`,
    description: `Нужна настройка Salesforce и BPMN — вакансия ${n}.`,
    publishedAt: null,
  });
  const [job] = repo.claimJobs(db, 1);
  const reasons: Reason[] = [{ level: 'refusal', requirement: 'нет', quote: 'настройка Salesforce', assessment: 'far', mandatory: true, mapEntry }];
  repo.saveAnalysis(db, job, {
    verdict,
    reasons,
    analyzer: 'claude',
    model: 'sonnet',
    durationMs: 1,
    versions: { promptHash: 'p', rulesHash: 'r', mapHash: mapHashOf(db) },
  });
  return job.vacancyId;
}

/** Агент с подменённым Claude: ответы по очереди; последний промпт — для проверок. */
function fakeAgent(ctx: ReturnType<typeof setup>, replies: unknown[]) {
  const prompts: string[] = [];
  const deps: agent.AgentDeps = {
    db: ctx.db,
    sandboxDir: ctx.dir,
    dataDir: ctx.dir,
    ...ctx.files,
    hirifyKey: async () => null,
    wake: () => undefined,
    run: async (options) => {
      prompts.push(`${options.systemPrompt!}
${options.prompt}`);
      const next = replies.shift();
      if (next === 'limit') return { kind: 'limit', resetAt: null, message: 'usage limit' };
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: next }) };
    },
  };
  return { deps, prompts };
}

const action = (op: string, type: string, params: unknown, proposal: number | null = null) => ({
  op,
  type,
  proposal,
  summary: type,
  params_json: JSON.stringify(params),
});

const bitrix = { subject: 'Salesforce', kind: 'tool', level: 'have', evidence: 'Webcraft, полтора года', section: null, aliases: null, replaces: null };

test('правка карты — сначала предложение, после «да» применяется; выгрузка в файл, журнал, плашка', async () => {
  const ctx = setup();
  const id = analyzed(ctx.db, 1, 'no', 'Salesforce');
  const other = analyzed(ctx.db, 2, 'no', 'Salesforce');
  analyzed(ctx.db, 3, 'ok', 'BPMN');
  const { deps, prompts } = fakeAgent(ctx, [
    { reply: 'Похоже на слабый гэп. Предлагаю поправить карту.', actions: [action('propose', 'map_set', bitrix)] },
    { reply: 'Поправил, проверьте.', actions: [action('propose', 'map_set', { ...bitrix, evidence: 'Webcraft, 1,5 года — процессы' }, 1), action('do', 'disagree', { verdict: 'caveats', comment: 'Salesforce есть' })] },
  ]);

  let conv = await agent.sendMessage(deps, id, 'Не согласен. Salesforce у меня есть.');
  const proposed = conv.conversation.messages.at(-1)!;
  assert.equal(proposed.proposals.length, 1);
  assert.equal(findMapEntry(ctx.db, 'Salesforce')!.level, 'far', 'предложение карту не меняет');
  assert.ok(prompts[0].includes('Нужна настройка Salesforce'), 'агент видит текст вакансии');

  conv = await agent.sendMessage(deps, id, 'Да, только 1,5 года — процессы.');
  const corrected = conv.conversation.messages.at(-1)!;
  assert.deepEqual([corrected.proposals.length, corrected.applied.length], [1, 1]);
  assert.equal(findMapEntry(ctx.db, 'Salesforce')!.level, 'far', 'поправленное показано ещё раз и ждёт «да»');
  conv = await agent.sendMessage(deps, id, 'Да');
  const done = conv.conversation.messages.at(-1)!;
  assert.equal(prompts.length, 2, '«да» записывает приложение, без модели');
  const entry = findMapEntry(ctx.db, 'Salesforce')!;
  assert.equal(entry.level, 'have');
  assert.equal(entry.section, 'Процессы, BPM, CRM', 'раздел сохраняется');
  assert.match(readFileSync(ctx.files.proximityMapPath, 'utf8'), /\| Salesforce \| инструмент \| есть \| Webcraft, 1,5 года — процессы \|/);
  assert.ok(prompts[1].includes('предложение 1, map_set'), 'агент видит прошлое предложение');
  // Несогласие — сразу: вакансия переехала во «Входящие».
  assert.equal(app.getCard(ctx.db, id).row.status, 'to_decide');
  // Перепроверить: эта и другая вакансия с той же записью, но не вакансия с BPMN.
  assert.deepEqual(done.recheck!.vacancyIds, [id, other]);
  assert.deepEqual(app.getCard(ctx.db, other).stale, ['map']);

  // Отмена правки карты возвращает запись; журнал правок помнит отмену.
  await agent.undoEdit(deps, done.applied[0].editId!);
  assert.equal(findMapEntry(ctx.db, 'Salesforce')!.level, 'far');
  assert.equal(agent.listEdits(ctx.db).find((e) => e.kind === 'map_set')!.undoneAt !== null, true);
  // Отмена несогласия возвращает вакансию.
  await agent.undoEdit(deps, corrected.applied[0].editId!);
  assert.equal(app.getCard(ctx.db, id).row.status, 'rejected');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM disagreements').get()?.n, 0);
});

test('правку карты нельзя применить без предложения в прошлом ответе (prompt injection)', async () => {
  const ctx = setup();
  const id = analyzed(ctx.db, 1, 'no', 'Salesforce');
  const { deps } = fakeAgent(ctx, [
    // «do» по карте превращается в предложение; операции «применить» у модели нет.
    { reply: 'Ставлю всё в «есть».', actions: [action('do', 'map_set', bitrix), action('apply', 'map_set', bitrix, 7)] },
  ]);
  const out = await agent.sendMessage(deps, id, 'Что скажешь?');
  const last = out.conversation.messages.at(-1)!;
  assert.equal(last.proposals.length, 1);
  assert.equal(last.applied.length, 0);
  assert.match(last.errors[0], /неизвестная операция «apply»/);
  assert.equal(findMapEntry(ctx.db, 'Salesforce')!.level, 'far');
});

test('настройки — сразу и с отменой; домен не бывает «далеко»; лимит подписки', async () => {
  const ctx = setup();
  const { deps } = fakeAgent(ctx, [
    { reply: 'Поставил.', actions: [action('do', 'settings', { patch: { messageModel: 'sonnet', concurrency: 99 } }), action('propose', 'map_set', { ...bitrix, subject: 'Банкинг', kind: 'domain', level: 'far' })] },
    'limit',
  ]);
  const out = await agent.sendMessage(deps, null, 'Письма пусть пишет Sonnet.');
  const last = out.conversation.messages.at(-1)!;
  assert.equal(repo.getSettings(ctx.db).messageModel, 'sonnet');
  assert.equal(repo.getSettings(ctx.db).concurrency, 1, 'недопустимое значение отброшено');
  assert.match(last.errors[0], /домен не бывает/);
  await agent.undoEdit(deps, editIdOf(last.applied[0]));
  assert.equal(repo.getSettings(ctx.db).messageModel, 'opus');

  const limited = await agent.sendMessage(deps, null, 'Ещё');
  assert.equal(limited.kind, 'limit');
  // Общий разговор живёт, пока его не очистят; правки остаются в журнале.
  const edits = agent.listEdits(ctx.db).length;
  agent.clearConversation(ctx.db, null);
  assert.equal(agent.getConversation(ctx.db, null).messages.length, 0, 'очистка удаляет сообщения');
  assert.equal(agent.listEdits(ctx.db).length, edits, 'журнал правок не тронут');
});

test('отмена правки не стирает более позднюю правку того же места', async () => {
  const ctx = setup();
  const { deps } = fakeAgent(ctx, [
    { reply: 'Поставил.', actions: [action('do', 'settings', { patch: { messageModel: 'sonnet' } })] },
    { reply: 'Поставил.', actions: [action('do', 'settings', { patch: { messageModel: 'haiku', concurrency: 2 } })] },
    { reply: 'Поставил.', actions: [action('do', 'settings', { patch: { agentHistoryLimit: 20 } })] },
  ]);
  const editOf = async (text: string) => editIdOf((await agent.sendMessage(deps, null, text)).conversation.messages.at(-1)!.applied[0]);
  const first = await editOf('Письма — Sonnet.');
  const second = await editOf('Нет, Haiku и два потока.');
  const third = await editOf('Окно — 20.');

  await assert.rejects(agent.undoEdit(deps, first), (error: Error) => error instanceof app.ActionError && /сначала отмените/.test(error.message));
  assert.equal(repo.getSettings(ctx.db).messageModel, 'haiku', 'более поздняя правка цела');
  // Другая настройка — другое место: отменяется в любом порядке.
  await agent.undoEdit(deps, third);
  await agent.undoEdit(deps, second);
  await agent.undoEdit(deps, first);
  assert.equal(repo.getSettings(ctx.db).messageModel, 'opus');
});

test('агенту уходит окно истории — последние N сообщений; N меняет агент', async () => {
  const ctx = setup();
  const prompts: string[] = [];
  const replies: unknown[] = [
    { reply: 'Ставлю 6.', actions: [action('do', 'settings', { patch: { agentHistoryLimit: 6 } })] },
    ...Array.from({ length: 4 }, (_, i) => ({ reply: `Ответ ${i + 2}`, actions: [] })),
  ];
  const deps: agent.AgentDeps = {
    db: ctx.db,
    sandboxDir: ctx.dir,
    dataDir: ctx.dir,
    proximityMapPath: join(ctx.dir, 'map.md'),
    storiesPath: join(ctx.dir, 'stories.md'),
    hirifyKey: async () => null,
    wake: () => undefined,
    run: async (options) => {
      prompts.push(options.prompt);
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  await agent.sendMessage(deps, null, 'Реплика 1: помни только шесть последних сообщений');
  assert.equal(repo.getSettings(ctx.db).agentHistoryLimit, 6);
  for (let i = 2; i <= 5; i++) await agent.sendMessage(deps, null, `Реплика ${i}`);
  const last = prompts.at(-1)!;
  assert.match(last, /Реплика 5/);
  assert.doesNotMatch(last, /Реплика 1:|Реплика 2/, 'ранние сообщения агенту не уходят');
  assert.equal((last.match(/^\[(соискатель|агент|приложение)\]/gm) ?? []).length, 6);
  const conv = agent.getConversation(ctx.db, null);
  assert.equal(conv.historyLimit, 6);
  assert.equal(conv.messages.length, 10, 'в чате у соискателя остаются все сообщения');
});

test('история — новая в раздел компании, правка сохраняет «Уроки», отмена; выгрузка в файл', async () => {
  const ctx = setup();
  const { deps, prompts } = fakeAgent(ctx, [
    {
      reply: 'Предлагаю два изменения.',
      actions: [
        action('propose', 'story_set', { code: 'PR-03', section: 'Webcraft', title: 'Страховой клиент', short: 'Процессы урегулирования убытков.', did: 'Описал процесс.', result: 'нет данных' }),
        action('propose', 'story_set', { code: 'PR-01', result: 'в 3 раза больше игроков сняли блокировку' }),
      ],
    },
  ]);
  await agent.sendMessage(deps, null, 'Добавь страхового клиента и поправь результат PR-01.');
  assert.ok(prompts[0].includes('next_code="PR-03"'));
  const out = await agent.sendMessage(deps, null, 'Да.');
  const last = out.conversation.messages.at(-1)!;
  assert.deepEqual(last.errors, []);
  const doc = getStoriesDoc(ctx.db);
  assert.ok(doc.indexOf('### PR-03.') > doc.indexOf('### PR-02.') && doc.indexOf('### PR-03.') < doc.indexOf('## Общее'), 'новая история — в разделе Webcraft');
  assert.match(storyBlock(doc, 'PR-01')!, /Результат:\*\* в 3 раза больше игроков/);
  assert.match(storyBlock(doc, 'PR-01')!, /Уроки:\*\* не всё сразу/, 'поля вне правки сохраняются');
  assert.equal(readFileSync(ctx.files.storiesPath, 'utf8'), doc);

  await agent.undoEdit(deps, editIdOf(last.applied[0]));
  assert.equal(storyBlock(getStoriesDoc(ctx.db), 'PR-03'), null);
});

test('пункты резюме у истории и описание места — по «да»; правка других полей пункты не трогает; отмена', async () => {
  const ctx = setup();
  const place = { company: 'Lumen Pay', official: 'Business Analyst', grade: '—', domain_en: 'payment platform', domain_ru: 'платёжная платформа', functions: 'Продукт, бизнес-анализ', banned: 'Project Manager, Lead и выше' };
  const bullets = [
    { en: 'Built self-service refund flow, tripling refunds without support.', ru: 'Сделал возврат без поддержки — втрое больше.', only: null },
    { en: 'Cut checks to 5 min.', ru: 'Проверка раз в 5 минут.', only: 1 },
  ];
  const { deps } = fakeAgent(ctx, [
    { reply: 'Предлагаю.', actions: [action('propose', 'story_set', { code: 'PR-01', bullets }), action('propose', 'place_set', place)] },
    { reply: 'Предлагаю.', actions: [action('propose', 'story_set', { code: 'PR-01', result: 'в 4 раза больше' }), action('propose', 'story_set', { code: 'PR-02', bullets: [{ en: 'x'.repeat(441), ru: 'y' }] }), action('propose', 'story_set', { code: 'PR-02', bullets: [{ en: 'a', ru: 'б', only: 1 }] })] },
  ]);
  await agent.sendMessage(deps, null, 'Пункты резюме: …');
  let out = await agent.sendMessage(deps, null, 'Да.');
  assert.deepEqual(out.conversation.messages.at(-1)!.errors, []);
  const placeEdit = editIdOf(out.conversation.messages.at(-1)!.applied[1]);
  let [lumen] = parseBank(getStoriesDoc(ctx.db));
  assert.deepEqual([lumen.official, lumen.grade, lumen.domain?.ru, lumen.banned], ['Business Analyst', null, 'платёжная платформа', 'Project Manager, Lead и выше']);
  assert.deepEqual(lumen.bullets.map((b) => [b.n, b.en, b.only]), [[1, bullets[0].en, null], [2, 'Cut checks to 5 min.', 1]]);
  assert.equal(readFileSync(ctx.files.storiesPath, 'utf8'), getStoriesDoc(ctx.db), 'выгрузка в файл');

  out = await agent.sendMessage(deps, null, 'Результат PR-01 — в 4 раза.');
  const errors = out.conversation.messages.at(-1)!.errors;
  assert.equal(out.conversation.messages.at(-1)!.proposals.length, 1);
  assert.ok(errors.some((e) => /длиннее 440 символов/.test(e)) && errors.some((e) => /«Только с» у пункта 1/.test(e)), 'длина и «Только с» проверяются');
  await agent.sendMessage(deps, null, 'Да.');
  const block = storyBlock(getStoriesDoc(ctx.db), 'PR-01')!;
  assert.match(block, /Результат:\*\* в 4 раза больше/);
  assert.match(block, /Уроки:\*\* не всё сразу/);
  assert.equal(parseBank(getStoriesDoc(ctx.db))[0].bullets.length, 2, 'правка без пунктов их сохраняет');

  const view = parseStoriesDoc(getStoriesDoc(ctx.db)).places[0].stories[0];
  assert.deepEqual(view.bullets.map((b) => b.en), [bullets[0].en, 'Cut checks to 5 min.'], 'в профиле — списком');
  assert.ok(!view.fields.some((f) => f.label === 'Пункты резюме' || f.value.includes('EN:')), 'не склеены с полями');

  await agent.undoEdit(deps, placeEdit);
  [lumen] = parseBank(getStoriesDoc(ctx.db));
  assert.equal(lumen.official, null, 'отмена убирает описание места');
});

test('период места агент записывает по «да»; непонятный — отклоняется, прежний не теряется, отмена возвращает', async () => {
  const ctx = setup();
  const place = { company: 'Lumen Pay', official: 'Business Analyst', domain_en: 'payments', domain_ru: 'платежи', functions: 'Анализ', banned: 'PM' };
  setStoriesDoc(ctx.db, getStoriesDoc(ctx.db).replace(/^## Lumen Pay.*$/m, '## Lumen Pay'));
  const { deps } = fakeAgent(ctx, [
    { reply: 'Предлагаю.', actions: [action('propose', 'place_set', place), action('propose', 'place_set', { ...place, period: 'пару лет назад' })] },
    { reply: 'Предлагаю.', actions: [action('propose', 'place_set', { ...place, period: 'март 2024 — сейчас' })] },
    { reply: 'Предлагаю.', actions: [action('propose', 'place_set', { company: 'Lumen Pay', functions: 'Анализ, продукт' })] },
  ]);
  const ask = async (text: string) => (await agent.sendMessage(deps, null, text)).conversation.messages.at(-1)!;
  const period = () => parseBank(getStoriesDoc(ctx.db))[0].period;

  const refused = await ask('Опиши место');
  assert.equal(refused.proposals.length, 0);
  assert.match(refused.errors.join('\n'), /период/);
  assert.equal(refused.errors.length, 2, 'и без периода, и с непонятным');

  assert.match((await ask('март 2024 — сейчас')).proposals[0].detail, /март 2024 — сейчас/, 'человек видит, какой период записывает');
  const first = (await ask('Да.')).applied[0];
  assert.equal(period(), 'март 2024 — сейчас');
  await ask('Ещё был продукт');
  const second = (await ask('Да.')).applied[0];
  assert.equal(period(), 'март 2024 — сейчас', 'правка других полей период сохраняет');

  await agent.undoEdit(deps, second.editId!);
  await agent.undoEdit(deps, first.editId!);
  assert.equal(period(), '');
});

test('выгрузка карты: текст файла сохраняется, строки таблиц — из базы', () => {
  const ctx = setup();
  assert.equal(renderMapMarkdown(MAP, listProximityMap(ctx.db)), MAP, 'без правок файл не меняется');
  const entries = listProximityMap(ctx.db).map((e) => (e.subject === 'BPMN' ? { ...e, level: 'near' as const } : e));
  const out = renderMapMarkdown(MAP, [...entries, { ...entries[0], subject: 'Kafka', section: 'Интеграции' }]);
  assert.match(out, /\| BPMN \| навык \| близко \| Lumen Pay \|/);
  assert.match(out, /## Интеграции\n\n\| Что \| Тип/);
  assert.match(out, /Текст раздела\./);
  assert.equal(replaceStoryBlock(STORIES, 'PR-02', null).includes('PR-02'), false);
  const lone = replaceStoryBlock(STORIES, 'PR-91', '### PR-91. Новая');
  assert.match(lone, /## Без компании\n\n### PR-91/);
  assert.equal(replaceStoryBlock(lone, 'PR-91', null).trimEnd(), STORIES.trimEnd(), 'пустой раздел не остаётся');
});

test('карта демо-профиля выгружается без потерь', () => {
  const db = openDb(':memory:');
  migrate(db);
  const map = readFileSync(join(import.meta.dirname, '..', 'prototype', 'profile', 'proximity-map.md'), 'utf8');
  importProximityMap(db, map);
  assert.equal(renderMapMarkdown(map, listProximityMap(db)).trimEnd(), map.replace(/\r\n/g, '\n').trimEnd());
});

test('распознавание речи: пометки Whisper убираются; подсказка — латиница из карты и историй', () => {
  assert.equal(cleanTranscript(' Salesforce у меня есть.\n[BLANK_AUDIO]\n (музыка)\n'), 'Salesforce у меня есть.');
  const hints = termHints('Salesforce и Camunda, Kafka', 'Kafka, NFR, и снова Kafka');
  assert.ok(hints.startsWith('Kafka'), 'частые — первыми');
  assert.ok(hints.includes('Salesforce') && hints.includes('NFR'));
});

test('миграция 12: «проекты» → «истории» — документ, колонка, журнал и незакрытое предложение агента работают дальше', async () => {
  const db = openDb(':memory:');
  migrate(db, 11);
  const at = new Date().toISOString();
  const oldDoc = STORIES.replace('# Истории соискателя', '# Проекты соискателя');
  const before = storyBlock(oldDoc, 'PR-01')!;
  const changed = before.replace(/Результат:\*\* [^\n]*/, 'Результат:** стало вдвое больше');
  db.prepare("INSERT INTO profile_docs (name, text, updated_at) VALUES ('projects', ?, ?)").run(replaceStoryBlock(oldDoc, 'PR-01', changed), at);
  db.prepare("INSERT INTO edits (kind, summary, before_json, after_json, created_at) VALUES ('project_set', 'Проекты · изменить PR-01. Снятие', ?, ?, ?)").run(
    JSON.stringify({ code: 'PR-01', block: before }),
    JSON.stringify({ code: 'PR-01', block: changed }),
    at,
  );
  const conv = Number(db.prepare('INSERT INTO conversations (vacancy_id, created_at, updated_at) VALUES (NULL, ?, ?)').run(at, at).lastInsertRowid);
  const proposal = { id: 1, type: 'project_set', summary: 'поправить PR-02', detail: 'Проекты · изменить PR-02', params: { code: 'PR-02', result: 'карта блокируется за секунду' } };
  db.prepare("INSERT INTO conversation_messages (conversation_id, role, text, data_json, created_at) VALUES (?, 'agent', 'Предлагаю.', ?, ?)").run(
    conv,
    JSON.stringify({ proposals: [proposal] }),
    at,
  );

  migrate(db);
  const columns = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  assert.ok(columns.includes('stories_json') && !columns.includes('projects_json'));
  assert.ok(getStoriesDoc(db).startsWith('# Истории соискателя'));
  assert.deepEqual({ ...db.prepare('SELECT kind, summary FROM edits').get() }, { kind: 'story_set', summary: 'Истории · изменить PR-01. Снятие' });

  const dir = mkdtempSync(join(tmpdir(), 'jf-mig-'));
  const ctx = { db, dir, files: { proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md') } };
  // Старая правка отменяется; незакрытое предложение из старого разговора описано прежними словами — после «да» показано заново.
  const { deps } = fakeAgent(ctx, []);
  await agent.undoEdit(deps, 1);
  assert.equal(storyBlock(getStoriesDoc(db), 'PR-01'), before);
  const again = (await agent.sendMessage(deps, null, 'Да.')).conversation.messages.at(-1);
  assert.match(again?.proposals[0]?.detail ?? '', /^Истории · изменить PR-02/);
  const out = await agent.sendMessage(deps, null, 'Да.');
  assert.deepEqual(out.conversation.messages.at(-1)!.errors, []);
  assert.match(storyBlock(getStoriesDoc(db), 'PR-02')!, /карта блокируется за секунду/);
});

test('список историй демо-профиля разбирается на места работы, истории и «Общее»', () => {
  const view = parseStoriesDoc(readFileSync(join(import.meta.dirname, '..', 'prototype', 'profile', 'stories.md'), 'utf8'));
  const all = view.places.flatMap((p) => p.stories);
  assert.ok(view.places.length >= 4 && all.length >= 6);
  assert.ok(all.every((s) => /^PR-\d+$/.test(s.code) && s.title && s.short), 'у каждой истории номер, название и «Коротко»');
  assert.ok(all.every((s) => s.fields.some((f) => f.label === 'Что делал я') && !s.fields.some((f) => f.label === 'Коротко')));
  assert.deepEqual(view.general.map((g) => g.heading), ['Общее', 'Открытые вопросы']);
  assert.ok(all.every((s) => s.bullets.length && s.bullets.every((b) => b.en && b.ru)), 'у каждой истории — пункты резюме на двух языках');
  assert.ok(!JSON.stringify(view).includes('**'), 'разметка жирного убрана');
});

test('интервью через агента — предложение, «да», пояс HR, статус; без длительности — не предлагается; отмена и «Как прошло?»', async () => {
  const ctx = setup();
  const id = analyzed(ctx.db, 1, 'ok', null);
  app.apply(ctx.db, id, []);
  const { deps, prompts } = fakeAgent(ctx, [
    { reply: 'Сколько длится?', actions: [action('propose', 'interview_set', { vacancy_id: id, stage: 'tech', local: '2026-11-12T10:00', tz: 'Europe/Belgrade', link: null, in_calendar: true })] },
    { reply: 'Проверьте.', actions: [action('propose', 'interview_set', { vacancy_id: id, interview_id: null, stage: 'tech', local: '2026-11-12T10:00', tz: 'Europe/Belgrade', duration_min: 60, link: null, in_calendar: true })] },
  ]);

  // Без вакансии агент видит активные отклики и время соискателя.
  let conv = await agent.sendMessage(deps, null, 'Техничка с Компанией 1 в четверг в 10 CET, приглашение уже в календаре');
  assert.ok(prompts[0].includes(`vacancy_id ${id}: Компания 1`), 'активный отклик — в контексте');
  assert.ok(prompts[0].includes('Сейчас у соискателя'), 'время соискателя — в контексте');
  let last = conv.conversation.messages.at(-1)!;
  assert.equal(last.proposals.length, 0, 'без длительности предложения нет');
  assert.match(last.errors[0], /длительност/);

  conv = await agent.sendMessage(deps, null, 'час');
  last = conv.conversation.messages.at(-1)!;
  assert.equal(last.proposals.length, 1);
  // 10:00 в Белграде (CET, +1) — 13:00 в Ереване (+4).
  assert.match(last.proposals[0].detail, /чт 12 нояб, 13:00 у вас · 10:00 Белград/);
  assert.match(last.proposals[0].detail, /60 мин · ссылки нет · в календаре: да/);
  assert.equal(interviews.listInterviews(ctx.db).length, 0, 'предложение ничего не записывает');

  conv = await agent.sendMessage(deps, null, 'да');
  last = conv.conversation.messages.at(-1)!;
  assert.match(last.applied[0].summary, /Статус отклика: Отклик → Техническое интервью/);
  const [saved] = interviews.listInterviews(ctx.db);
  assert.equal(saved.startsAt, '2026-11-12T09:00:00.000Z');
  assert.equal(saved.employerTz, 'Europe/Belgrade');
  assert.equal(saved.inCalendar, true);
  assert.equal(app.getCard(ctx.db, id).row.status, 'tech', 'статус — этап интервью');
  assert.equal(app.getCard(ctx.db, id).interviews.length, 1, 'интервью — в карточке');
  assert.match(interviews.icsOf(ctx.db, saved.id), /DTSTART:20261112T090000Z[\s\S]*DTEND:20261112T100000Z/);

  // Отмена из чата: интервью и статус уходят.
  await agent.undoEdit(deps, last.applied[0].editId!);
  assert.equal(interviews.listInterviews(ctx.db).length, 0);
  assert.equal(app.getCard(ctx.db, id).row.status, 'applied');

  // «Как прошло?» — «Отказ» ставит статус, отмена возвращает.
  const again = interviews.saveInterview(ctx.db, {
    interviewId: null,
    vacancyId: id,
    stage: 'screen',
    startsAt: new Date('2026-11-01T10:00:00Z'),
    durationMin: 30,
    employerTz: 'Asia/Yerevan',
    link: null,
    inCalendar: false,
  });
  assert.equal(interviews.upcoming(ctx.db, new Date('2026-11-02T00:00:00Z')).pending.length, 1, 'прошло — «Как прошло?»');
  interviews.setOutcome(ctx.db, again.id, 'declined');
  assert.equal(app.getCard(ctx.db, id).row.status, 'declined');
  interviews.undoOutcome(ctx.db, again.id);
  assert.equal(app.getCard(ctx.db, id).row.status, 'screen');
  assert.throws(() => interviews.saveInterview(ctx.db, { ...again, interviewId: null, vacancyId: id, stage: 'fit', startsAt: new Date(), durationMin: 0, employerTz: 'UTC', link: null, inCalendar: false }), /длительност/);
});

test('интервью: пояс не назван — время считается в поясе человека', async () => {
  for (const tz of [null, undefined, '']) {
    const ctx = setup();
    const id = analyzed(ctx.db, 1, 'ok', null);
    app.apply(ctx.db, id, []);
    const { deps } = fakeAgent(ctx, [{ reply: 'Проверьте.', actions: [action('propose', 'interview_set', { vacancy_id: id, interview_id: null, stage: 'screen', stage_name: null, local: '2026-11-12T10:00', tz, duration_min: 60, link: null, in_calendar: false })] }]);
    const offer = (await agent.sendMessage(deps, id, 'созвон 12 ноября в 10')).conversation.messages.at(-1)?.proposals[0];
    assert.match(offer?.detail ?? '', /чт 12 нояб, 10:00 у вас · 60 мин/, 'до «Да» видно то же время, что назвали');
    await agent.sendMessage(deps, id, 'да');
    assert.deepEqual(interviews.listInterviews(ctx.db).map((i) => [i.startsAt, i.employerTz]), [['2026-11-12T06:00:00.000Z', 'Asia/Yerevan']], `пояс ${String(tz)}`);
  }
});

test('интервью: пояс назван смещением — время верное; назван непонятно — не записывается, а не считается поясом человека', async () => {
  const propose = async (tz: string) => {
    const ctx = setup();
    const id = analyzed(ctx.db, 1, 'ok', null);
    app.apply(ctx.db, id, []);
    const { deps } = fakeAgent(ctx, [{ reply: 'Проверьте.', actions: [action('propose', 'interview_set', { vacancy_id: id, interview_id: null, stage: 'screen', stage_name: null, local: '2026-11-12T10:00', tz, duration_min: 60, link: null, in_calendar: false })] }]);
    const answer = (await agent.sendMessage(deps, id, 'созвон 12 ноября в 10')).conversation.messages.at(-1);
    return { answer, saved: async () => (await agent.sendMessage(deps, id, 'да'), interviews.listInterviews(ctx.db)[0].startsAt) };
  };
  for (const [tz, utc, shown] of [['UTC+1', '09:00', 'UTC+1'], ['GMT+01:00', '09:00', 'UTC+1'], ['+3', '07:00', 'UTC+3'], ['UTC-5', '15:00', 'UTC-5'], ['UTC+5:30', '04:30', '+05:30'], ['GMT', '10:00', 'GMT'], ['CET', '09:00', 'CET']]) {
    const { answer, saved } = await propose(tz);
    assert.match(answer?.proposals[0]?.detail ?? '', new RegExp(` · 10:00 ${shown.replace('+', '\\+')} ·`), `${tz}: видно, как понят пояс`);
    assert.equal(await saved(), `2026-11-12T${utc}:00.000Z`, tz);
  }
  for (const tz of ['Belgrade', 'по Белграду', 'UTC+99', 'местное']) {
    const { answer } = await propose(tz);
    assert.equal(answer?.proposals.length, 0, tz);
    assert.match(JSON.stringify(answer), /пояс «.+» не узнан/, tz);
  }
});

test('интервью записывается только к активному отклику, а этап «другое» — только с названием: иначе агент не предлагает ничего', async () => {
  const at = { interview_id: null, stage: 'tech', stage_name: null, local: '2026-11-12T10:00', tz: 'UTC', duration_min: 60, link: null, in_calendar: false };
  const cases: [string, (db: ReturnType<typeof setup>['db'], id: number) => unknown, object, RegExp][] = [
    ['отклика не было', () => undefined, {}, /только у активного отклика/],
    ['пропущена', (db, id) => app.skip(db, id), {}, /только у активного отклика/],
    ['отказали', (db, id) => (app.apply(db, id, []), app.setStatus(db, id, 'declined')), {}, /только у активного отклика/],
    ['«другое» без названия', (db, id) => app.apply(db, id, []), { stage: 'other' }, /нет названия/],
    ['«другое» с пустым названием', (db, id) => app.apply(db, id, []), { stage: 'other', stage_name: '  ' }, /нет названия/],
  ];
  for (const [what, prepare, more, reason] of cases) {
    const ctx = setup();
    const id = analyzed(ctx.db, 1, 'ok', null);
    prepare(ctx.db, id);
    const { status } = app.getCard(ctx.db, id).row;
    const { deps } = fakeAgent(ctx, [{ reply: 'Записываю.', actions: ['propose', 'do'].map((op) => action(op, 'interview_set', { ...at, vacancy_id: id, ...more })) }]);
    const last = (await agent.sendMessage(deps, id, 'техничка 12 ноября в 10')).conversation.messages.at(-1);
    assert.deepEqual([last?.proposals, last?.applied], [[], []], what);
    for (const error of last?.errors ?? []) assert.match(error, reason, what);
    assert.equal(last?.errors.length, 2, what);
    assert.deepEqual([interviews.listInterviews(ctx.db), app.getCard(ctx.db, id).row.status], [[], status], what);
  }
});

test('пояса — стенные часы ↔ момент, летнее время', () => {
  assert.equal(parseLocal('2026-07-01T10:00', 'Europe/Belgrade')!.toISOString(), '2026-07-01T08:00:00.000Z', 'летом CEST, +2');
  assert.equal(parseLocal('2026-11-12T10:00', 'Europe/Belgrade')!.toISOString(), '2026-11-12T09:00:00.000Z', 'зимой CET, +1');
  assert.equal(parseLocal('2026-11-12T13:00', 'Asia/Yerevan')!.toISOString(), '2026-11-12T09:00:00.000Z');
  assert.equal(parseLocal('завтра', 'Asia/Yerevan'), null);
});

test('даты нет в календаре или час пропал при переводе часов — это не время; агент говорит об этом и не предлагает соседнее', async () => {
  for (const [local, tz] of [['2027-02-31T12:00', 'UTC'], ['2027-02-29T12:00', 'UTC'], ['2027-04-31T09:00', 'Asia/Yerevan'], ['2027-03-28T02:30', 'Europe/Belgrade'], ['2027-03-28T00:00', 'Asia/Beirut']]) assert.equal(parseLocal(local, tz), null, `${local} ${tz}`);
  assert.equal(parseLocal('2028-02-29T12:00', 'UTC')?.toISOString(), '2028-02-29T12:00:00.000Z');
  assert.equal(parseLocal('2027-03-28T03:30', 'Europe/Belgrade')?.toISOString(), '2027-03-28T01:30:00.000Z');
  assert.ok(parseLocal('2027-10-31T02:30', 'Europe/Belgrade'), 'час, который идёт дважды, есть');

  const ctx = setup();
  const id = analyzed(ctx.db, 1, 'ok', 'SQL');
  app.apply(ctx.db, id, []);
  const { deps } = fakeAgent(ctx, [{ reply: 'Предлагаю.', actions: [action('propose', 'interview_set', { vacancy_id: id, interview_id: null, stage: 'tech', stage_name: null, local: '2027-02-31T12:00', tz: 'UTC', duration_min: 60, link: null, in_calendar: false })] }]);
  const last = (await agent.sendMessage(deps, null, 'интервью 31 февраля в 12')).conversation.messages.at(-1);
  assert.deepEqual(last?.proposals, []);
  assert.match(last?.errors[0] ?? '', /такой даты или времени нет: 2027-02-31T12:00/);
});

test('предложение применяется один раз — повторное «да» ничего не меняет', async () => {
  const ctx = setup();
  const id = analyzed(ctx.db, 1, 'no', 'Salesforce');
  const { deps } = fakeAgent(ctx, [
    { reply: 'Предлагаю.', actions: [action('do', 'map_set', bitrix)] },
    { reply: 'Уже записано.', actions: [] },
  ]);
  const edits = () => ctx.db.prepare('SELECT COUNT(*) AS n FROM edits').get()?.n;
  await agent.sendMessage(deps, id, 'Есть опыт');
  assert.equal(edits(), 0);
  await agent.sendMessage(deps, id, 'Да');
  assert.equal(edits(), 1);
  await agent.sendMessage(deps, id, 'Да');
  assert.equal(edits(), 1, 'предложение больше не ждёт — «да» ушло модели');
});
