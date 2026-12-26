// Отбор по названию дешёвой моделью (06 раздел 1, TR-03…TR-11): инструкция, разбор ответа, общий шаг сборщика.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import { runCheck, screenCards } from '../src/server/collector.ts';
import { TITLE_BATCH, TITLE_SCHEMA, extractTitlePrompt, readTitleVerdicts } from '../src/server/analysis/title-screen.ts';
import type { TitleScreen, TitleScreenOutcome, TitleVerdict } from '../src/server/analysis/title-screen.ts';
import type { SourceModule, TitleCard } from '../src/server/sources/types.ts';
import { planReads, toTitleCard } from '../src/server/sources/hirify.ts';
import { DEFAULT_ROLE, sanitizeRole, withRole } from '../src/shared/role.ts';
import type { Role } from '../src/shared/role.ts';
import { byText } from './support.ts';

const RULES = readFileSync(join(import.meta.dirname, '..', 'rules', 'vacancy.md'), 'utf8');
const ROLE: Role = { ...DEFAULT_ROLE, ...sanitizeRole(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'prototype', 'profile', 'role.json'), 'utf8'))) };

const KEEP: TitleVerdict = { decision: 'keep', role: null, grade: null };
const card = (id: string, title: string): TitleCard => ({ externalId: id, title, company: `Co ${id}`, url: `https://example.com/${id}` });

function freshDb(role: Role | null = ROLE) {
  const db = openDb(':memory:');
  migrate(db);
  if (role) repo.updateSettings(db, { role });
  return db;
}

/** Подставная модель: решение — по словам названия; запоминает, какие названия ей отдали. */
function fakeScreen(decide: (title: string) => TitleVerdict = () => KEEP, fail: TitleScreenOutcome | null = null) {
  const calls: string[][] = [];
  const screen: TitleScreen = {
    async screen(titles) {
      calls.push(titles);
      return fail ?? { kind: 'ok', model: 'haiku', verdicts: titles.map(decide) };
    },
  };
  return { screen, calls };
}

const byWords = (title: string): TitleVerdict =>
  /data|supply/i.test(title)
    ? { decision: 'drop_role', role: null, grade: null }
    : /junior|intern/i.test(title)
      ? { decision: 'drop_grade', role: 'Бизнес- и системный аналитик', grade: 'Junior' }
      : { decision: 'keep', role: 'Бизнес- и системный аналитик', grade: null };

test('06 TR-11: инструкция отбора — блок файла правил с метками роли; о роли одного человека в ней ничего нет', () => {
  const prompt = extractTitlePrompt(RULES)!;
  assert.ok(prompt, 'инструкция найдена между метками');
  assert.equal(extractTitlePrompt('без меток'), null);
  for (const mark of ['{{грейды}}', '{{чужие профессии}}']) assert.ok(prompt.includes(mark), `метка ${mark}`);
  assert.ok(!prompt.includes('{{правила роли}}') && !prompt.includes('{{условия}}'), 'особые правила и условия по названию не оцениваются (TR-05)');
  assert.doesNotMatch(prompt, /аналитик|Product Owner/, 'в тексте нет роли одного человека');
  const filled = withRole(prompt, ROLE);
  assert.ok(!filled.includes('{{'), 'метки заменены');
  assert.match(filled, /- Бизнес- и системный аналитик \(также: fullstack-аналитик, .*\): Intern — не подходит; /);
  assert.match(filled, /соискателю не подходят \(инженер по требованиям, .*\)\./);
  // TR-05: отсекается только явное — ячейка с условием и сомнение карточку не отсекают.
  assert.match(filled, /В ячейке есть условие \(«если…»\) — decision = keep/);
  assert.match(filled, /Сомнение — keep/);
  assert.deepEqual(TITLE_SCHEMA.properties.items.items.properties.decision.enum, ['keep', 'drop_role', 'drop_grade']);
});

test('06 TR-06: нет решения по карточке или оно не из списка — «берём»; ответ не по схеме — ошибка', () => {
  const verdicts = readTitleVerdicts(
    { items: [{ n: 1, decision: 'drop_role', role: null, grade: null }, { n: 3, decision: 'выбросить', role: ' PO ', grade: 'Senior' }, { n: 9, decision: 'drop_grade' }, { decision: 'drop_role' }] },
    3,
  )!;
  assert.deepEqual(verdicts, [{ decision: 'drop_role', role: null, grade: null }, KEEP, { decision: 'keep', role: 'PO', grade: 'Senior' }]);
  assert.equal(readTitleVerdicts({ items: 'нет' }, 2), null);
  assert.equal(readTitleVerdicts(null, 2), null);
});

test('06 TR-04, TR-08, TR-09: один вызов на новые карточки; решения помнятся; отсеянные — виденные и в списке «по названию»', async () => {
  const db = freshDb();
  const { screen, calls } = fakeScreen(byWords);
  const cards = [card('1', 'Business Analyst'), card('2', 'Data Analyst'), card('3', 'Junior Business Analyst')];
  let dropped = 0;
  const kept = await screenCards(db, 'linkedin', cards, 50, screen, (n) => (dropped += n));
  assert.deepEqual(kept.map((c) => c.externalId), ['1']);
  assert.deepEqual(calls, [['Business Analyst', 'Data Analyst', 'Junior Business Analyst']], 'модели уходят только названия, одним вызовом');
  assert.equal(dropped, 2);
  assert.deepEqual([repo.isSeen(db, 'linkedin', '1'), repo.isSeen(db, 'linkedin', '2'), repo.isSeen(db, 'linkedin', '3')], [false, true, true]);
  assert.deepEqual(
    repo.listTitleDropped(db).map((r) => [r.externalId, r.title, r.company, r.url, r.decision, r.role, r.grade]).sort(byText),
    [
      ['2', 'Data Analyst', 'Co 2', 'https://example.com/2', 'drop_role', null, null],
      ['3', 'Junior Business Analyst', 'Co 3', 'https://example.com/3', 'drop_grade', 'Бизнес- и системный аналитик', 'Junior'],
    ],
  );

  // TR-08: взятая карточка ждёт следующей проверки с сохранённым решением — в модель идёт только новая.
  const again = await screenCards(db, 'linkedin', [...cards, card('4', 'Systems Analyst')], 50, screen);
  assert.deepEqual(again.map((c) => c.externalId), ['1', '4']);
  assert.deepEqual(calls[1], ['Systems Analyst']);
  // Решения источников не смешиваются: тот же номер у другого источника — новая карточка.
  await screenCards(db, 'hirify', [card('1', 'Business Analyst')], 50, screen);
  assert.deepEqual(calls[2], ['Business Analyst']);
});

test('06 TR-04: карточек больше 100 — пачками, пока взятых не наберётся на лимит чтений; остальные ждут', async () => {
  const db = freshDb();
  const { screen, calls } = fakeScreen();
  const many = Array.from({ length: 250 }, (_, i) => card(String(i + 1), `Business Analyst ${i + 1}`));
  const kept = await screenCards(db, 'linkedin', many, 50, screen);
  assert.deepEqual(calls.map((c) => c.length), [TITLE_BATCH], 'первой пачки хватило на лимит — вторая не понадобилась');
  assert.equal(kept.length, TITLE_BATCH);
  assert.equal(repo.titleDecisions(db, 'linkedin', ['101']).size, 0, 'до остальных очередь дойдёт в следующую проверку');
  // Половина пачки отсеяна — взятых не хватает на лимит, идёт вторая пачка.
  const db2 = freshDb();
  const half = fakeScreen((title) => (Number(title.split(' ').pop()) % 2 ? KEEP : { decision: 'drop_role', role: null, grade: null }));
  await screenCards(db2, 'linkedin', many, 80, half.screen);
  assert.deepEqual(half.calls.map((c) => c.length), [100, 100]);
});

test('06 TR-06, TR-07: таблица ролей пустая — берутся все, без вызова; вызов не удался — ничего не читается и не помечается', async () => {
  const empty = freshDb(null);
  const { screen, calls } = fakeScreen(byWords);
  const cards = [card('1', 'Business Analyst'), card('2', 'Data Analyst')];
  assert.deepEqual(await screenCards(empty, 'linkedin', cards, 50, screen), cards);
  assert.deepEqual(await screenCards(freshDb(), 'linkedin', cards, 50, undefined), cards, 'нет модели отбора — берутся все');
  assert.equal(calls.length, 0);

  const db = freshDb();
  const limit = fakeScreen(byWords, { kind: 'limit', resetAt: null, message: 'resets 3:45pm' });
  await assert.rejects(screenCards(db, 'linkedin', cards, 50, limit.screen), /отбор по названию не прошёл: лимит подписки Claude — resets 3:45pm/);
  assert.equal(repo.titleDecisions(db, 'linkedin', ['1', '2']).size, 0);
  assert.equal(repo.isSeen(db, 'linkedin', '2'), false);

  // Источник в проверке: сбой отбора — ошибка источника, карточки остаются невиденными и идут в отбор в следующий раз.
  const source: SourceModule = {
    id: 'linkedin',
    name: 'LinkedIn',
    async fetch(context) {
      const kept = await context.screenTitles(cards, 50);
      return kept.map((c) => ({ externalId: c.externalId, url: c.url!, title: c.title, company: c.company, description: 'текст '.repeat(60), publishedAt: null }));
    },
  };
  const failed = fakeScreen(byWords, { kind: 'error', message: 'таймаут' });
  const [bad] = await runCheck(db, [source], failed.screen);
  assert.match(bad.error ?? '', /отбор по названию не прошёл: таймаут/);
  assert.equal(repo.isSeen(db, 'linkedin', '1'), false);
  const [good] = await runCheck(db, [source], screen);
  assert.deepEqual([good.error, good.newCount, good.titleDropped], [null, 1, 1]);
});

test('06 TR-09, TR-10: «Всё-таки проверить» возвращает карточку — она читается в следующую проверку, минуя отбор', async () => {
  const db = freshDb();
  const { screen, calls } = fakeScreen(byWords);
  const cards = [card('1', 'Business Analyst'), card('2', 'Data Analyst')];
  await screenCards(db, 'linkedin', cards, 50, screen);
  assert.equal(repo.restoreTitleDecision(db, 'linkedin', '1'), false, 'взятую карточку возвращать не из чего');
  assert.equal(repo.restoreTitleDecision(db, 'linkedin', '2'), true);
  assert.equal(repo.restoreTitleDecision(db, 'linkedin', '2'), false, 'повторно — нечего');
  assert.deepEqual(repo.listTitleDropped(db), [], 'из списка «по названию» карточка ушла');
  assert.equal(repo.isSeen(db, 'linkedin', '2'), false, 'снова невиденная');
  assert.deepEqual(repo.restoredTitleCards(db, 'linkedin').map((c) => [c.externalId, c.title]), [['2', 'Data Analyst']]);
  // В отборе возвращённая карточка взята без вызова модели.
  const kept = await screenCards(db, 'linkedin', cards, 50, screen);
  assert.deepEqual(kept.map((c) => c.externalId), ['1', '2']);
  assert.equal(calls.length, 1);

  // Источник читает возвращённую карточку, даже если её уже нет в выдаче; прочитанная больше не «возвращённая».
  const source: SourceModule = {
    id: 'linkedin',
    name: 'LinkedIn',
    async fetch(context) {
      return context.restoredCards().map((c) => ({ externalId: c.externalId, url: c.url!, title: c.title, company: c.company, description: 'текст '.repeat(60), publishedAt: null }));
    },
  };
  const [result] = await runCheck(db, [source], screen);
  assert.equal(result.newCount, 1);
  assert.deepEqual(repo.restoredTitleCards(db, 'linkedin'), []);

  // TR-10: правка таблицы ролей уже отсеянные сама не возвращает — сохранённое решение остаётся.
  await screenCards(db, 'linkedin', [card('5', 'Junior Business Analyst')], 50, screen);
  const junior = structuredClone(ROLE);
  junior.roles[0].grades.junior = { fits: true, condition: '' };
  repo.updateSettings(db, { role: junior });
  assert.deepEqual(await screenCards(db, 'linkedin', [card('5', 'Junior Business Analyst')], 50, fakeScreen().screen), []);
  assert.deepEqual(repo.listTitleDropped(db).map((r) => r.externalId), ['5']);
});

test('hirify, 06 раздел 1: после отбора читаются возвращённые и взятые — свежие первыми, не больше лимита', () => {
  const feed = [5, 4, 3, 2, 1].map((id) => ({ vacancy_id: id, title: `Аналитик ${id}`, slug: `analyst-${id}` }));
  assert.deepEqual(toTitleCard(feed[0]), { externalId: '5', title: 'Аналитик 5', company: null, url: 'https://hirify.me/vacancy/analyst-5' });
  // Отбор взял 5, 3 и 1; соискатель вернул карточку 9, которой в ленте уже нет, и карточку 3, которая в ленте есть.
  const restored = [card('9', 'Data Analyst'), card('3', 'Аналитик 3'), card('не число', 'x')];
  const { toRead, rest } = planReads(feed, new Set(['5', '3', '1']), restored, 3);
  assert.deepEqual(toRead.map((c) => c.vacancy_id), [9, 5, 3], 'возвращённая — первой; лимит — на всё вместе');
  assert.deepEqual(rest.map((c) => c.vacancy_id), [4, 2, 1], 'остальное из ленты: отсеянные и взятые сверх лимита');
  assert.deepEqual(planReads(feed, new Set(), [], 3), { toRead: [], rest: feed }, 'ничего не взято — ничего не читается');
});

test('06 TR-09: в списке «по названию» — отсеянные за последние 30 дней', () => {
  const db = freshDb();
  repo.saveTitleDecisions(db, 'hirify', [{ externalId: 'old', title: 'Data Analyst', company: null, url: null, decision: 'drop_role', role: null, grade: null }]);
  db.prepare("UPDATE title_decisions SET decided_at = ? WHERE external_id = 'old'").run(new Date(Date.now() - 31 * 86_400_000).toISOString());
  repo.saveTitleDecisions(db, 'hirify', [{ externalId: 'new', title: 'Data Analyst', company: null, url: null, decision: 'drop_role', role: null, grade: null }]);
  assert.deepEqual(repo.listTitleDropped(db).map((r) => r.externalId), ['new']);
});
