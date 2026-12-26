import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as agent from '../src/server/agent.ts';
import { ActionError } from '../src/server/applications.ts';
import { migrate, openDb } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import { findMapEntry, listProximityMap, upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import { isYes } from '../src/server/approval.ts';
import type { ChatMessage, Conversation } from '../src/shared/types.ts';

const skill = (subject: string, evidence: string) => ({ subject, kind: 'skill', level: 'have', evidence, section: 'Навыки', aliases: null, replaces: null });
const action = (op: string, type: string, params: unknown, proposal: number | null = null) => ({ op, type, proposal, summary: type, params_json: JSON.stringify(params) });
const propose = (...entries: ReturnType<typeof skill>[]) => ({ reply: 'Предлагаю.', actions: entries.map((e) => action('propose', 'map_set', e)) });

function setup(replies: { reply: string; actions: unknown[] }[]) {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-confirm-'));
  let calls = 0;
  const deps: agent.AgentDeps = {
    db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null, wake: () => undefined,
    run: async () => {
      calls++;
      const next = replies.shift();
      assert.ok(next, 'модель вызвана лишний раз');
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: next }) };
    },
  };
  const say = async (text: string): Promise<Conversation> => (await agent.sendMessage(deps, null, text)).conversation;
  const yes = (conversation: Conversation, ids = conversation.awaiting) => agent.confirmProposals(deps, null, shownOf(conversation, ids));
  return { db, deps, say, yes, calls: () => calls };
}

const lastOf = (c: Conversation): ChatMessage => {
  const last = c.messages.at(-1);
  assert.ok(last);
  return last;
};
const shownOf = (c: Conversation, ids: number[]) => c.messages.flatMap((m) => m.proposals).filter((p) => ids.includes(p.id)).map(({ id, detail }) => ({ id, detail }));
const evidence = (db: Db, subject: string) => findMapEntry(db, subject)?.evidence ?? null;
const refused = (pattern: RegExp) => (error: unknown) => error instanceof ActionError && pattern.test(error.message);

test('ADR 0012, «Да» — без модели: кнопка записывает показанное предложение сразу, даже когда лимит исчерпан', async () => {
  const { db, say, yes, calls } = setup([propose(skill('Kafka', '2 года'))]);
  const proposed = await say('Есть Kafka');
  assert.deepEqual(proposed.awaiting, [1]);
  assert.equal(evidence(db, 'Kafka'), null, 'предложение ничего не записывает');

  repo.setWorkerState(db, { ...repo.getWorkerState(db), pause: { reason: 'limit', resetAt: null } });
  const done = await yes(proposed);
  assert.equal(calls(), 1, 'модель на «Да» не вызывается');
  assert.equal(evidence(db, 'Kafka'), '2 года');
  assert.deepEqual([lastOf(done).applied.map((a) => a.summary), lastOf(done).errors, done.awaiting], [shownOf(proposed, [1]).map((p) => p.detail), [], []]);
  assert.equal(agent.listEdits(db).length, 1);

  await assert.rejects(yes(proposed, [1]), refused(/больше не ждёт/));
  assert.equal(agent.listEdits(db).length, 1, 'второй раз не записывается');
});

test('ADR 0012, «Да» — без модели: модель защищённую правку не записывает ни одной операцией', async () => {
  for (const op of ['apply', 'DO', 'Apply', '', 'do']) {
    const { db, say } = setup([propose(skill('Kafka', '2 года')), { reply: 'Готово.', actions: [action(op, 'map_set', skill('Kafka', 'подменено'), 1)] }]);
    await say('Есть Kafka');
    const answer = lastOf(await say('нет, не надо'));
    assert.deepEqual([listProximityMap(db).length, agent.listEdits(db).length, answer.applied.length], [0, 0, 0], `op: «${op}»`);
    if (op !== 'do') assert.match(answer.errors[0] ?? '', /неизвестная операция/, `op: «${op}»`);
  }
});

test('ADR 0012, «Да» — без модели: незнакомая операция не записывает и то, что можно без «Да»', async () => {
  const { db, say } = setup([{ reply: 'Готово.', actions: [action('DO', 'settings', { patch: { concurrency: 4 } })] }]);
  const before = repo.getSettings(db).concurrency;
  assert.match(lastOf(await say('четыре потока')).errors[0] ?? '', /неизвестная операция/);
  assert.equal(repo.getSettings(db).concurrency, before);
});

test('ADR 0012, «Да» — без модели: с тех пор изменилось — ничего не записано, предложение показано заново', async () => {
  const { db, say, yes } = setup([propose(skill('Kafka', '2 года'), skill('Camunda', 'год'))]);
  const proposed = await say('Есть Kafka и Camunda');
  upsertMapEntry(db, { subject: 'Kafka', kind: 'skill', level: 'far', evidence: null, aliases: null, source: 'seeker', section: 'Навыки' });

  const again = await yes(proposed);
  assert.deepEqual([evidence(db, 'Kafka'), evidence(db, 'Camunda')], [null, 'год'], 'записано только то, что не изменилось');
  assert.deepEqual([lastOf(again).applied.length, lastOf(again).proposals.length, again.awaiting], [1, 1, [3]]);
  assert.match(lastOf(again).proposals[0]?.detail ?? '', /Kafka: далеко → есть/);

  await yes(again);
  assert.equal(evidence(db, 'Kafka'), '2 года');
});

test('ADR 0012, «Да» — без модели: подтверждается текст с экрана — другой текст под тем же номером не принимается', async () => {
  const { db, deps, say } = setup([propose(skill('Kafka', '2 года')), propose(skill('Camunda', 'год'))]);
  const old = shownOf(await say('Есть Kafka'), [1]);
  agent.clearConversation(db, null);
  await say('Есть Camunda');
  await assert.rejects(agent.confirmProposals(deps, null, old), refused(/больше не ждёт/));
  await assert.rejects(agent.confirmProposals(deps, null, []), refused(/больше не ждёт/));
  assert.equal(listProximityMap(db).length, 0);
});

test('ADR 0012, «Да» — без модели: «да, только полтора года» — предложение заново, прежнее закрыто, остальные ждут', async () => {
  const { db, say, yes } = setup([
    propose(skill('Kafka', '2 года'), skill('Camunda', 'год')),
    { reply: 'Поправил, проверьте.', actions: [action('propose', 'map_set', skill('Kafka', 'полтора года'), 1)] },
  ]);
  const first = await say('Есть Kafka и Camunda');
  const corrected = await say('да, первое — только полтора года');
  assert.equal(listProximityMap(db).length, 0, 'до нового «Да» ничего не записано');
  assert.deepEqual(corrected.awaiting, [2, 3]);
  await assert.rejects(yes(first, [1]), refused(/больше не ждёт/));
  await yes(corrected);
  assert.deepEqual([evidence(db, 'Kafka'), evidence(db, 'Camunda')], ['полтора года', 'год']);
});

test('ADR 0012, «Да» — без модели: несколько предложений подтверждаются по одному; новый набор закрывает прежний', async () => {
  const { db, say, yes } = setup([propose(skill('Kafka', '2 года'), skill('Camunda', 'год')), propose(skill('BPMN', '6 лет'))]);
  const proposed = await say('Есть Kafka и Camunda');
  const one = await yes(proposed, [2]);
  assert.deepEqual([evidence(db, 'Kafka'), evidence(db, 'Camunda'), one.awaiting], [null, 'год', [1]]);
  const next = await say('И BPMN');
  assert.deepEqual(next.awaiting, [3]);
  await assert.rejects(yes(next, [1, 3]), refused(/больше не ждёт/));
  assert.equal(evidence(db, 'BPMN'), null, 'одно из предложений закрыто — не записано ничего');
});

test('ADR 0012, «Да» — без модели: «второе убери, остальное да» — снятое не записывается, «да» относится ко всем ждущим', async () => {
  const { db, say } = setup([
    propose(skill('Kafka', '2 года'), skill('Camunda', 'год'), skill('BPMN', '6 лет')),
    { reply: 'Camunda убрал, BPMN поправил.', actions: [action('withdraw', 'map_set', {}, 2), action('propose', 'map_set', skill('BPMN', '7 лет'), 3), action('withdraw', 'map_set', {}, 9)] },
  ]);
  await say('Есть Kafka, Camunda и BPMN');
  const corrected = await say('второе убери, в третьем — 7 лет, остальное да');
  assert.deepEqual([listProximityMap(db).length, corrected.awaiting], [0, [1, 4]]);
  assert.match(lastOf(corrected).errors[0] ?? '', /снять нечего: предложение 9/);
  assert.deepEqual((await say('да')).awaiting, []);
  assert.deepEqual([evidence(db, 'Kafka'), evidence(db, 'Camunda'), evidence(db, 'BPMN')], ['2 года', null, '7 лет']);
});

test('ADR 0012, «Да» — без модели: согласие словами — только короткое и только на последний ответ', async () => {
  for (const text of ['да', 'Да.', ' ДА! ', 'да, давай', 'ок', 'Окей', 'согласна', 'давай, применяй', 'да, спасибо']) assert.equal(isYes(text), true, text);
  for (const text of ['нет', 'да нет', 'да, только полтора года', 'да, первое', 'не надо', 'спасибо', 'верно?', 'да?', '', '1', 'да 2']) assert.equal(isYes(text), false, text);

  const { db, say, calls } = setup([propose(skill('Kafka', '2 года')), { reply: 'Потому что её часто просят. Рассказать подробнее?', actions: [] }, { reply: 'Рассказываю.', actions: [] }, propose(skill('Kafka', '2 года'))]);
  await say('Есть Kafka');
  assert.deepEqual((await say('Зачем она в карте?')).awaiting, [1], 'вопрос предложение не закрывает — кнопка остаётся');
  await say('да');
  assert.deepEqual([calls(), evidence(db, 'Kafka')], [3, null], '«да» отвечало на вопрос агента, а не на предложение');
  await say('Запиши Kafka');
  await say('да');
  assert.deepEqual([calls(), evidence(db, 'Kafka')], [4, '2 года']);
});

test('ADR 0012, «Да» — без модели: два щелчка подряд — одна запись', async () => {
  const { db, deps, say, yes } = setup([{ reply: 'Предлагаю.', actions: [action('propose', 'filters_set', { filters: [{ source: 'linkedin', role: 'Baker', keywords: 'baker', place: '', remote: true }] })] }]);
  repo.updateSettings(db, { role: repo.readRole({ name: 'Baker', roles: [{ name: 'Baker', aliases: [], grades: { middle: true } }] }) });
  let release = (): void => undefined;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  deps.hirifyKey = async () => {
    await waiting;
    return null;
  };
  const talk = say('Какие фильтры нужны?');
  release();
  const proposed = await talk;
  const results = await Promise.allSettled([yes(proposed), yes(proposed)]);
  assert.deepEqual(results.map((r) => r.status).sort((a, b) => a.localeCompare(b)), ['fulfilled', 'rejected']);
  assert.deepEqual([repo.getSettings(db).filters.length, agent.listEdits(db).length], [1, 1]);
});
