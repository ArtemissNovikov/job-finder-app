// Оформление резюме при первой настройке (08 ON-04; 19 RS-19): разбирается в фоне, предлагается, без «Да» не меняется. Данные вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import * as agent from '../src/server/agent.ts';
import { resetTurns } from '../src/server/agent-setup.ts';
import type { RunResult } from '../src/server/analysis/claude.ts';
import { migrate, openDb } from '../src/server/db.ts';
import { createFilterCheck } from '../src/server/filter-check.ts';
import * as repo from '../src/server/repo.ts';
import { getDesign } from '../src/server/resume-design.ts';
import * as resumeUpload from '../src/server/resume-upload.ts';
import * as setup from '../src/server/setup.ts';
import { STYLE_PRESETS } from '../src/shared/resume-style.ts';
import { pdfOf, readable } from './pdf.ts';

const answer = (output: unknown): RunResult => ({ kind: 'ok', stdout: JSON.stringify({ structured_output: output }) });
const DESIGN = { style: { font: 'calibri', nameColor: '#1f4e79' }, notes: 'Синие заголовки, одна колонка.' };
const LINES = ['Alex Demin', 'alex.demo@example.com', 'Business Analyst, six years in payments', 'Lumen Pay: payment reconciliation'];
const FIRST = pdfOf(LINES);
const OTHER = pdfOf([...LINES, 'Shopline: integrations']);

function world() {
  resetTurns();
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-offer-'));
  const pictures: string[] = [];
  const answers: (() => Promise<RunResult> | RunResult)[] = [];
  const deps: agent.AgentDeps = {
    db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null,
    wake: () => undefined,
    run: async ({ images }) => {
      if (!images) return answer({ reply: 'Хорошо.', actions: [] });
      pictures.push(images[0].base64);
      return answers.shift()?.() ?? answer(DESIGN);
    },
  };
  const w: setup.SetupDeps = { db, agent: deps, check: createFilterCheck({ db, sources: [] }), startCheck: () => undefined };
  const load = async (bytes: Uint8Array, fileName = 'Alex_Demin_CV.pdf') => {
    const brief = await resumeUpload.receive(dir, bytes, fileName, db);
    setup.confirmResume(w, brief.id, brief.found, 'en');
  };
  const chat = () => agent.getConversation(db, null).messages;
  /** Ждёт, пока появится; не появилось — вернётся как есть, и проверка упадёт сама. */
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 1000 && !ready(); i++) await setTimeout(10);
  };
  return { db, deps, pictures, answers, load, chat, until, step: () => repo.getSettings(db).onboarding.openStep };
}

test('RS-19: резюме в настройке — шаг не ждёт разбора оформления; найденное предложено в разговоре с «Агентом» и действует только после «Да»', async () => {
  const { db, deps, pictures, answers, load, chat, until, step } = world();
  let reply = (_result: RunResult) => {};
  answers.push(() => new Promise((resolve) => (reply = resolve)));
  await load(FIRST);
  assert.equal(step(), 'role', 'шаг «Резюме» закрыт, пока оформление разбирается');
  await until(() => pictures.length > 0);
  assert.deepEqual([pictures.length, chat()], [1, []]);
  assert.deepEqual(await readable(Buffer.from(pictures[0], 'base64'), LINES), LINES.slice(2), 'контакты на картинке закрашены');

  reply(answer(DESIGN));
  await until(() => chat().length > 0);
  const [offer] = chat();
  assert.deepEqual([chat().length, offer.role, offer.proposals.map((p) => p.type)], [1, 'agent', ['resume_style_set']]);
  assert.match(offer.text, /оформлено ваше резюме.*Синие заголовки, одна колонка/);
  assert.match(offer.proposals[0].detail, /Шрифт: Georgia — с засечками → Calibri — без засечек/);
  assert.doesNotMatch(JSON.stringify(offer), /Demin/, 'имени файла в разговоре нет');
  assert.equal(repo.getSettings(db).resumeStyle, null, 'без «Да» оформление прежнее');

  await agent.confirmProposals(deps, null, offer.proposals);
  assert.deepEqual([repo.getSettings(db).resumeStyle?.font, repo.getSettings(db).resumeStyle?.nameColor], ['calibri', '#1f4e79']);
});

test('RS-19: тот же файл ещё раз — второго вызова нет, другой файл — новое предложение вместо прежнего', async () => {
  const { db, pictures, load, chat, until } = world();
  await load(FIRST);
  await load(FIRST);
  await until(() => chat().length > 0);
  await load(FIRST);
  await setTimeout(150);
  assert.deepEqual([pictures.length, chat().length], [1, 1], 'ни пока разбирается, ни после');

  await load(OTHER);
  await until(() => chat().length > 1);
  assert.equal(pictures.length, 2);
  assert.deepEqual(agent.getConversation(db, null).awaiting, [chat()[1].proposals[0].id], 'ждёт «Да» только последнее');
});

test('RS-19: файл заменили, пока прежний разбирался, — предложено оформление нового', async () => {
  const { db, pictures, answers, load, chat, until } = world();
  let late = (_result: RunResult) => {};
  answers.push(() => new Promise((resolve) => (late = resolve)), () => answer({ ...DESIGN, notes: 'Новый файл.' }));
  await load(FIRST);
  await until(() => pictures.length > 0);
  await load(OTHER);
  await until(() => chat().length > 0);
  late(answer({ ...DESIGN, notes: 'Прежний файл.' }));
  await setTimeout(100);
  assert.deepEqual([chat().length, getDesign(db)?.notes], [1, 'Новый файл.']);
});

test('RS-19: оформление не разобралось — настройка идёт дальше, в разговоре пусто; тот же файл можно разобрать снова', async () => {
  const { db, pictures, answers, load, chat, until, step } = world();
  answers.push(() => ({ kind: 'error', message: 'модель не ответила' }), () => Promise.reject(new Error('процесс упал')));
  for (const calls of [1, 2]) {
    await load(FIRST);
    assert.equal(step(), 'role');
    await until(() => pictures.length === calls);
    await setTimeout(100);
    assert.deepEqual([pictures.length, chat(), getDesign(db)], [calls, [], null]);
  }
  await load(FIRST);
  await until(() => chat().length > 0);
  assert.equal(chat().length, 1);

  const text = world();
  await text.load(new Uint8Array(Buffer.from(LINES.join('\n'), 'utf8')), 'cv.txt');
  await setTimeout(100);
  assert.deepEqual([text.step(), text.pictures.length, text.chat()], ['role', 0, []], 'не PDF — разбирать нечего');
});

test('RS-19: предлагать нечего или человек уже решает другое предложение — разговор не трогается', async () => {
  const same = world();
  same.answers.push(() => answer({ style: STYLE_PRESETS.classic, notes: 'Как классическое.' }));
  await same.load(FIRST);
  await same.until(() => getDesign(same.db) !== null);
  await setTimeout(50);
  assert.ok(getDesign(same.db));
  assert.deepEqual(same.chat(), [], 'оформление файла такое же, как действует');

  const busy = world();
  const convId = repo.openConversation(busy.db, null);
  const other = { id: 1, type: 'resume_rules_set' as const, summary: 'Правила', detail: 'Правила резюме', params: { rules: ['коротко'] } };
  repo.addMessage(busy.db, convId, 'agent', 'Предлагаю правило.', { proposals: [other] });
  await busy.load(FIRST);
  await busy.until(() => getDesign(busy.db) !== null);
  await setTimeout(50);
  assert.ok(getDesign(busy.db), '«Агент» видит оформление и предложит сам');
  assert.deepEqual(agent.getConversation(busy.db, null).awaiting, [1], 'предложение, которое ждёт «Да», не вытеснено');
});
