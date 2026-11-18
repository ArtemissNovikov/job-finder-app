// «Роль» — данные профиля, а не код (06 раздел 6b, RL-01…RL-07; 20 — срез 2).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import * as agent from '../src/server/agent.ts';
import { seedMessageRules, seedRole } from '../src/server/role.ts';
import { extractMemo } from '../src/server/analysis/claude.ts';
import { extractPrefilterPrompt } from '../src/server/analysis/prefilter.ts';
import { contactInstructions } from '../src/server/contacts.ts';
import { sanitizeSettings } from '../src/server/settings.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';
import { DEFAULT_ROLE, sanitizeRole, withRole } from '../src/shared/role.ts';
import type { Role } from '../src/shared/role.ts';

const DEMO = join(import.meta.dirname, '..', 'prototype', 'profile', 'role.json');
const ROLE: Role = { ...DEFAULT_ROLE, ...sanitizeRole(JSON.parse(readFileSync(DEMO, 'utf8'))) };
const RULES = readFileSync(join(import.meta.dirname, '..', 'rules', 'vacancy.md'), 'utf8');

test('RL-01: у нового профиля роль пустая; в коде названий роли нет', () => {
  assert.deepEqual(DEFAULT_SETTINGS.role, DEFAULT_ROLE);
  assert.deepEqual(DEFAULT_ROLE.targetTitles, []);
  for (const file of ['src/server/titles.ts', 'src/server/contacts.ts', 'src/web/linkedin.ts']) {
    assert.doesNotMatch(readFileSync(join(import.meta.dirname, '..', file), 'utf8'), /analyst|аналитик/i, file);
  }
});

test('RL-03: роль подставляется в памятку анализа и инструкцию отсева на месте меток', () => {
  const memo = extractMemo(RULES)!;
  const prefilter = extractPrefilterPrompt(RULES)!;
  for (const mark of ['{{другие профессии}}', '{{правила роли}}', '{{грейд}}']) assert.ok(memo.includes(mark), `в памятке — метка ${mark}`);
  assert.doesNotMatch(memo, /аналитик|Product Owner|C1/, 'в памятке нет роли и уровня языка одного человека');

  const filled = withRole(memo, ROLE);
  assert.ok(!filled.replace('{{условия}}', '').includes('{{'), 'метки роли заменены');
  assert.match(filled, /другой профессии по обязанностям \(data- или BI-аналитика со статистикой, .*\) — strong_gap/);
  assert.match(filled, /6\. Особые правила соискателя: обязательное руководство командой — far; /);
  assert.match(filled, /оцени грейд\. Junior или стажировка → stop\. .* Грейд не указан/);

  const empty = withRole(memo, DEFAULT_ROLE);
  assert.match(empty, /другой профессии по обязанностям — strong_gap/);
  assert.match(empty, /6\. Особых правил у соискателя нет\./);
  assert.match(empty, /Целевой грейд соискателя не задан/);

  // Строка грейда в отсеве — только если соискатель не берёт Junior.
  assert.match(withRole(prefilter, ROLE), /^- grade — /m);
  assert.doesNotMatch(withRole(prefilter, { ...ROLE, juniorStop: false }), /grade —|если не берём/);
});

test('RL-05: кто нанимает на роль — из роли; без роли инструкция поиска контактов общая', () => {
  const text = contactInstructions(ROLE);
  assert.match(text, /3 — нанимающий менеджер: руководитель аналитики/);
  assert.match(text, /"HR business partner", "head of analysis" или "lead business analyst" — по ролям выше/);
  const empty = contactInstructions(DEFAULT_ROLE);
  assert.match(empty, /3 — нанимающий менеджер: руководитель команды или направления, куда открыта вакансия;/);
  assert.match(empty, /"HR business partner", руководителя по названию вакансии — по ролям выше/);
});

test('RL-07: роль загружается из файла папки профиля один раз, пока в базе пустая', () => {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-role-'));
  const path = join(dir, 'role.json');
  assert.equal(seedRole(db, path), false, 'файла нет — роль остаётся пустой');
  writeFileSync(path, JSON.stringify({ name: 'Повар', targetTitles: ['Line Cook', 'Sous Chef'], juniorStop: 'да', лишнее: 1 }));
  assert.equal(seedRole(db, path), true);
  assert.deepEqual(repo.getSettings(db).role, { ...DEFAULT_ROLE, name: 'Повар', targetTitles: ['line cook', 'sous chef'] }, 'названия — строчными, неверные поля отброшены');
  writeFileSync(path, JSON.stringify({ name: 'Другая' }));
  assert.equal(seedRole(db, path), false, 'роль в базе уже есть — файл не читается');
});

const action = (op: string, type: string, params: unknown, proposal: number | null = null) => ({ op, type, proposal, summary: type, params_json: JSON.stringify(params) });

test('RL-02: роль меняет только агент — предложение, «да», журнал, отмена; сразу и через settings — нельзя', async () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { role: ROLE });
  const dir = mkdtempSync(join(tmpdir(), 'jf-role-'));
  const prompts: string[] = [];
  const replies: unknown[] = [
    { reply: 'Сразу?', actions: [action('do', 'role_set', { targetTitles: [...ROLE.targetTitles, 'Delivery Manager'], juniorStop: false })] },
    { reply: 'Применяю.', actions: [action('apply', 'role_set', {}, 1)] },
  ];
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
  type Conv = { conversation: { messages: { proposals: { detail: string }[]; applied: { editId: number | null }[] }[] } };
  let conv = (await agent.sendMessage(deps, null, 'Ищу ещё Delivery Manager, джунов тоже беру')) as Conv;
  assert.ok(prompts[0].includes('<role>'), 'агент видит роль');
  let last = conv.conversation.messages.at(-1)!;
  assert.equal(last.proposals.length, 1, '«сразу» стало предложением');
  assert.match(last.proposals[0].detail, /^Роль · Целевые названия: .*full stack analyst → .*full stack analyst, delivery manager · Не брать Junior и стажировки: да → нет$/);
  assert.deepEqual(repo.getSettings(db).role, ROLE, 'предложение ничего не меняет');

  conv = (await agent.sendMessage(deps, null, 'да')) as Conv;
  last = conv.conversation.messages.at(-1)!;
  assert.ok(repo.getSettings(db).role.targetTitles.includes('delivery manager'));
  assert.equal(repo.getSettings(db).role.juniorStop, false);
  await agent.undoEdit(deps, last.applied[0].editId!);
  assert.deepEqual(repo.getSettings(db).role, ROLE);

  assert.equal(sanitizeSettings({ role: { ...ROLE, name: 'x' } }).role, undefined, 'форма настроек роль не меняет');
});

// --- Правила сообщений (16 MS-01…MS-04; 20 — срез 4) ---

test('20, срез 4: тексты для модели лежат в rules/, документы проекта приложение не читает', () => {
  const config = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'config.ts'), 'utf8');
  assert.match(config, /rulesPath: join\(import\.meta\.dirname, '\.\.', '\.\.', 'rules', 'vacancy\.md'\)/);
  assert.match(config, /stylePath: join\(import\.meta\.dirname, '\.\.', '\.\.', 'rules', 'messages\.md'\)/);
  assert.equal([...config.matchAll(/'docs'/g)].length, 1, 'из docs — только прежняя папка профиля для переноса');
  const style = readFileSync(join(import.meta.dirname, '..', 'rules', 'messages.md'), 'utf8');
  assert.match(style, /<seeker_rules>/, 'общие правила отсылают к правилам соискателя');
  assert.doesNotMatch(style, /6\+ лет|С уважением, [А-ЯЁ][а-яё]+ [А-ЯЁ]|Best regards, [A-Z][a-z]+ [A-Z]/, 'вступления и подписи одного человека в общих правилах нет');
});

test('16 MS-03: правила сообщений загружаются из файла папки профиля один раз, пока в базе пусто', () => {
  const db = openDb(':memory:');
  migrate(db);
  const path = join(mkdtempSync(join(tmpdir(), 'jf-msg-')), 'message-rules.json');
  assert.equal(seedMessageRules(db, path), false, 'файла нет');
  writeFileSync(path, JSON.stringify(['Подпись: Алекс Демин', '  ', 'Подпись: Алекс Демин', 7]));
  assert.equal(seedMessageRules(db, path), true);
  assert.deepEqual(repo.getSettings(db).messageRules, ['Подпись: Алекс Демин']);
  assert.equal(seedMessageRules(db, path), false, 'правила в базе уже есть');
});

test('16 MS-02: правила сообщений меняет только агент — предложение, «да», журнал, отмена', async () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { messageRules: ['Подпись: Алекс Демин'] });
  const dir = mkdtempSync(join(tmpdir(), 'jf-msg-'));
  const prompts: string[] = [];
  const replies: unknown[] = [
    { reply: 'Сразу?', actions: [action('do', 'message_rules_set', { rules: ['Подпись: Алекс Демин', 'Не упоминать трекеры задач'] })] },
    { reply: 'Применяю.', actions: [action('apply', 'message_rules_set', {}, 1)] },
  ];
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
  type Conv = { conversation: { messages: { proposals: { detail: string }[]; applied: { editId: number | null }[] }[] } };
  let conv = (await agent.sendMessage(deps, null, 'Не упоминай трекеры задач в письмах')) as Conv;
  assert.ok(prompts[0].includes('<message_rules>'), 'агент видит правила сообщений');
  let last = conv.conversation.messages.at(-1)!;
  assert.equal(last.proposals[0].detail, 'Правила сообщений · + «Не упоминать трекеры задач»', '«сразу» стало предложением');
  assert.equal(repo.getSettings(db).messageRules.length, 1, 'предложение ничего не меняет');

  conv = (await agent.sendMessage(deps, null, 'да')) as Conv;
  last = conv.conversation.messages.at(-1)!;
  assert.equal(repo.getSettings(db).messageRules.length, 2);
  await agent.undoEdit(deps, last.applied[0].editId!);
  assert.deepEqual(repo.getSettings(db).messageRules, ['Подпись: Алекс Демин']);
  assert.equal(sanitizeSettings({ messageRules: ['x'] }).messageRules, undefined, 'форма настроек правила сообщений не меняет');
});
