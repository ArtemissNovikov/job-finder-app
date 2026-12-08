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
import { DEFAULT_ROLE, GRADES, GRADE_RULE_PREFIX, gradeCellText, roleRowText, rolesDiff, sanitizeRole, upgradeRole, withRole, withRoleIds } from '../src/shared/role.ts';
import type { Role } from '../src/shared/role.ts';

const DEMO = join(import.meta.dirname, '..', 'prototype', 'profile', 'role.json');
const RAW: Role = { ...DEFAULT_ROLE, ...sanitizeRole(JSON.parse(readFileSync(DEMO, 'utf8'))) };
// У ролей в базе — постоянные номера (25, раздел 3.3): r1, r2… по порядку.
const ROLE: Role = { ...RAW, roles: withRoleIds(RAW.roles, []) };
const RULES = readFileSync(join(import.meta.dirname, '..', 'rules', 'vacancy.md'), 'utf8').replace(/\r\n/g, '\n'); // git на Windows отдаёт файл с CRLF

test('RL-01: у нового профиля роль пустая; в коде названий роли нет', () => {
  assert.deepEqual(DEFAULT_SETTINGS.role, DEFAULT_ROLE);
  assert.deepEqual([DEFAULT_ROLE.roles, DEFAULT_ROLE.foreignProfessions], [[], []]);
  for (const file of ['src/server/analysis/title-screen.ts', 'src/server/contacts.ts', 'src/web/linkedin.ts']) {
    assert.doesNotMatch(readFileSync(join(import.meta.dirname, '..', file), 'utf8'), /analyst|аналитик/i, file);
  }
});

test('RL-03: роль подставляется в памятку анализа и инструкцию отсева на месте меток', () => {
  const memo = extractMemo(RULES)!;
  const prefilter = extractPrefilterPrompt(RULES)!;
  for (const mark of ['{{чужие профессии}}', '{{правила роли}}', '{{грейды}}']) assert.ok(memo.includes(mark), `в памятке — метка ${mark}`);
  assert.doesNotMatch(memo, /уже отобраны фильтрами|Грейд источником не отобран/, 'памятка не говорит, что роль и грейд отобрал источник (06 раздел 8)');
  assert.doesNotMatch(memo, /аналитик|Product Owner|C1/, 'в памятке нет роли и уровня языка одного человека');

  const filled = withRole(memo, ROLE);
  assert.ok(!filled.replace('{{условия}}', '').includes('{{'), 'метки роли заменены');
  assert.match(filled, /Это чужая профессия \(инженер по требованиям, .*бизнес-консультант\) или роли нет в таблице ролей/);
  assert.match(filled, /6\. Особые правила соискателя: английский до C1 — не дальше near, /);
  assert.match(
    filled,
    /10\. Роли и грейды соискателя:\n- Бизнес- и системный аналитик \(также: fullstack-аналитик, .*\): Intern — не подходит; Junior — не подходит; Middle — подходит; Senior — подходит; Lead и выше — не подходит, если обязательно управление людьми\.\n- Product Owner \(также: владелец продукта\): Intern — подходит; .*Senior — не подходит; Lead и выше — не подходит\.\nГрейд вакансии определи/,
  );

  const empty = withRole(memo, DEFAULT_ROLE);
  assert.match(empty, /Это чужая профессия или роли нет в таблице ролей/);
  assert.match(empty, /6\. Особых правил у соискателя нет\./);
  assert.match(empty, /Таблица ролей соискателя не задана: роль и грейд не оценивай\./);

  // 06 версия 1.18: в отсев роль не подставляется — грейд и особые правила оценивает анализ.
  for (const mark of ['{{чужие профессии}}', '{{правила роли}}', '{{грейды}}']) assert.ok(!prefilter.includes(mark), `в отсеве нет метки ${mark}`);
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
  writeFileSync(path, JSON.stringify({ name: 'Повар', targetTitles: ['Line Cook', 'Sous Chef'], juniorStop: 'да', лишнее: 1 })); // прежнее поле с неверным значением, 06 версия 1.18
  assert.equal(seedRole(db, path), true);
  assert.deepEqual(repo.getSettings(db).role, { ...DEFAULT_ROLE, name: 'Повар' }, 'неверные и прежние поля отброшены; целевые названия в таблицу не переносятся (RL-09)');
  writeFileSync(path, JSON.stringify({ name: 'Другая' }));
  assert.equal(seedRole(db, path), false, 'роль в базе уже есть — файл не читается');

  // role.json в прежнем виде (до 06 версии 1.18) — переводится (RL-09): чужие профессии — отдельным списком, отметка Junior — особым правилом «Грейд: …».
  const legacy = openDb(':memory:');
  migrate(legacy);
  writeFileSync(path, JSON.stringify({ name: 'Повар', stopTitles: ['Pastry'], juniorStop: true, otherProfessions: ['Кондитер'] })); // прежние поля, 06 версия 1.18
  assert.equal(seedRole(legacy, path), true);
  const role = repo.getSettings(legacy).role;
  assert.deepEqual(role.foreignProfessions, ['pastry', 'кондитер']);
  assert.deepEqual(role.memoRules, [`${GRADE_RULE_PREFIX}Junior или стажировка — не подходит.`]);
  assert.deepEqual(role.roles, [], 'таблица сама не заполняется — её заполняет соискатель через агента');
});

test('06 GR-02, RL-09: таблица ролей и грейдов — разбор ячеек, строка словами, перенос прежней роли', () => {
  const { roles } = sanitizeRole({
    roles: [
      { name: ' Повар ', aliases: ['Line Cook', 'Line Cook', ''], grades: { intern: 'нет', junior: false, middle: true, senior: { fits: true, condition: 'если кухня до 20 человек' }, lead: 'не подходит, если обязательно управление людьми' } },
      { name: '', grades: {} },
      { name: 'Шеф' },
      { name: 'повар', grades: { intern: 'подходит' } },
    ],
  });
  assert.deepEqual(roles!.map((r) => r.name), ['повар', 'Шеф'], 'без названия — отброшена; та же роль дважды — последняя');
  assert.deepEqual(roles![1].grades.senior, { fits: true, condition: '' }, 'ячейка, о которой ничего не сказано, — «подходит»');
  const cook = sanitizeRole({ roles: [{ name: 'Повар', aliases: ['Line Cook', 'Line Cook', ''], grades: { intern: 'нет', junior: false, senior: { fits: true, condition: 'если кухня до 20 человек' }, lead: 'не подходит, если обязательно управление людьми' } }] }).roles![0];
  assert.equal(
    roleRowText(cook),
    'Повар (также: Line Cook): Intern — не подходит; Junior — не подходит; Middle — подходит; Senior — подходит, если кухня до 20 человек; Lead и выше — не подходит, если обязательно управление людьми',
  );
  assert.equal(sanitizeRole({ roles: 'повар' }).roles, undefined, 'таблица не списком — поле отброшено');
  assert.equal(rolesDiff([cook], [cook]), null);
  assert.equal(rolesDiff([cook], []), '− Повар');

  // RL-09: «Не мои» → чужие профессии; фраза грейда → особое правило; целевые названия в таблицу не переносятся.
  const old = { name: 'повар', targetTitles: ['cook'], stopTitles: ['pastry'], ['grade' + 'Rule']: 'Senior — подходит.', memoRules: ['ночные смены — far'] };
  const moved = { ...DEFAULT_ROLE, ...sanitizeRole(upgradeRole(old)) };
  assert.deepEqual(moved.foreignProfessions, ['pastry']);
  assert.deepEqual(moved.memoRules, ['ночные смены — far', `${GRADE_RULE_PREFIX}Senior — подходит.`]);
  assert.deepEqual(moved.roles, []);
  assert.ok(!('targetTitles' in moved) && !('stopTitles' in moved), 'списков названий для отбора подстрокой в роли нет');
  // Нынешняя роль проходит перенос без изменений — и повторно тоже.
  assert.deepEqual({ ...DEFAULT_ROLE, ...sanitizeRole(upgradeRole(moved)) }, moved);
  assert.deepEqual({ ...DEFAULT_ROLE, ...sanitizeRole(upgradeRole({ ...moved, foreignProfessions: [] })) }.foreignProfessions, [], 'очищенный список чужих профессий из «Не мои» не возвращается');
});

const action = (op: string, type: string, params: unknown, proposal: number | null = null) => ({ op, type, proposal, summary: type, params_json: JSON.stringify(params) });

test('RL-02: роль меняет только агент — предложение, «да», журнал, отмена; сразу и через settings — нельзя', async () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { role: ROLE });
  const dir = mkdtempSync(join(tmpdir(), 'jf-role-'));
  const prompts: string[] = [];
  // Агент возвращает таблицу целиком, ячейки — словами: у первой роли Junior теперь подходит, добавлена третья роль.
  const table: { name: string; aliases: string[]; grades: Record<string, string> }[] = ROLE.roles.map((r) => ({
    name: r.name,
    aliases: r.aliases,
    grades: Object.fromEntries(GRADES.map((g) => [g, gradeCellText(r.grades[g])])),
  }));
  table[0].grades.junior = 'подходит';
  table.push({ name: 'Delivery Manager', aliases: [], grades: { senior: 'не подходит', lead: 'не подходит, если нет своей команды' } });
  const replies: unknown[] = [
    { reply: 'Сразу?', actions: [action('do', 'role_set', { roles: table })] },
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
      prompts.push(options.systemPrompt!);
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  type Conv = { conversation: { messages: { proposals: { detail: string }[]; applied: { editId: number | null }[] }[] } };
  let conv = (await agent.sendMessage(deps, null, 'Ищу ещё Delivery Manager, джунов тоже беру')) as Conv;
  assert.ok(prompts[0].includes('<role>'), 'агент видит роль');
  assert.match(prompts[0], /"lead":"не подходит, если обязательно управление людьми"/, 'ячейки агент видит словами');
  assert.doesNotMatch(/<role>[\s\S]*<\/role>/.exec(prompts[0])![0], /targetTitles|stopTitles/, 'прежних списков названий агент не видит');
  let last = conv.conversation.messages.at(-1)!;
  assert.equal(last.proposals.length, 1, '«сразу» стало предложением');
  assert.match(
    last.proposals[0].detail,
    /^Роль · Роли и грейды: Бизнес- и системный аналитик .*Junior — не подходит; .* → Бизнес- и системный аналитик .*Junior — подходит; .* \| \+ Delivery Manager: Intern — подходит; Junior — подходит; Middle — подходит; Senior — не подходит; Lead и выше — не подходит, если нет своей команды$/,
  );
  assert.doesNotMatch(last.proposals[0].detail, /Product Owner/, 'неизменённая строка в предложении не показывается (RL-02)');
  assert.deepEqual(repo.getSettings(db).role, ROLE, 'предложение ничего не меняет');

  conv = (await agent.sendMessage(deps, null, 'да')) as Conv;
  last = conv.conversation.messages.at(-1)!;
  const saved = repo.getSettings(db).role;
  assert.deepEqual(saved.roles.map((r) => r.name), ['Бизнес- и системный аналитик', 'Product Owner', 'Delivery Manager']);
  assert.deepEqual(saved.roles[0].grades.junior, { fits: true, condition: '' });
  assert.deepEqual(saved.roles[2].grades.lead, { fits: false, condition: 'если нет своей команды' });
  assert.deepEqual(saved.foreignProfessions, ROLE.foreignProfessions, 'поля, которых нет в правке, не меняются');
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
      prompts.push(options.systemPrompt!);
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
