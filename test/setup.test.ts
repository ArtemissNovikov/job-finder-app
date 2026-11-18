// Первичная настройка профиля (08 TP-0, ON-01…ON-08; 20 — срез 5).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import * as agent from '../src/server/agent.ts';
import { describeSetup, setupState } from '../src/server/setup.ts';
import { getStoriesDoc, listProximityMap, parseStoriesDoc, setStoriesDoc, upsertMapEntry } from '../src/server/profile.ts';
import { DEFAULT_ROLE } from '../src/shared/role.ts';

const HEADER = { name: 'Alex Demin', city: 'Yerevan', email: 'alex.demo@example.com', phone: '', linkedin: '', telegram: '', availability: '', languages: 'English (C1)', education: '' };

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

const state = (db: ReturnType<typeof fresh>, key = false) => setupState(db, repo.getSettings(db), key);
const done = (db: ReturnType<typeof fresh>, key = false) => Object.fromEntries(state(db, key).steps.map((s) => [s.id, s.done]));

test('ON-02: шаги считаются по данным профиля; пустой профиль — ничего не сделано', () => {
  const db = fresh();
  assert.equal(state(db).complete, false);
  assert.deepEqual(done(db), { profile: false, role: false, design: false, conditions: false, header: false, messages: false, sources: false });
  assert.deepEqual(state(db).steps.filter((s) => !s.required).map((s) => s.id), ['design', 'messages'], 'необязательные — оформление и правила сообщений');
  assert.deepEqual(state(db).steps.map((s) => s.id), ['profile', 'role', 'design', 'conditions', 'header', 'messages', 'sources'], 'порядок разговора (08 ON-02)');

  // Опыт — и карта, и истории.
  upsertMapEntry(db, { subject: 'SQL', kind: 'tool', level: 'have', evidence: null, aliases: null, source: 'seeker', section: 'Инструменты' });
  assert.equal(done(db).profile, false, 'одной карты мало');
  setStoriesDoc(db, '## Lumen Pay\n\n### PR-01. Сверка\n\n- **Коротко:** сверка платежей\n');
  assert.equal(done(db).profile, true);

  repo.updateSettings(db, { conditions: { ...repo.getSettings(db).conditions, residence: 'Армения' } });
  repo.updateSettings(db, { role: { ...DEFAULT_ROLE, name: 'Аналитик' } });
  assert.deepEqual([done(db).conditions, done(db).role], [true, true]);

  // Шапка: имя, город, почта и языки хотя бы на одном языке.
  repo.updateSettings(db, { resumeHeaders: { en: { ...HEADER, languages: '' }, ru: null } });
  assert.equal(done(db).header, false, 'без строки языков резюме не собирается (19 RS-14)');
  repo.updateSettings(db, { resumeHeaders: { en: HEADER, ru: null } });
  assert.equal(done(db).header, true);

  // Источники: ключ hirify или включённый поиск LinkedIn.
  assert.equal(done(db).sources, false);
  assert.equal(done(db, true).sources, false, 'у нового профиля источников нет — ключ без включённого hirify не считается (05 DS-10)');
  repo.updateSettings(db, { enabledSources: ['hirify'] });
  assert.equal(done(db, true).sources, true);
  repo.updateSettings(db, { enabledSources: ['linkedin'], linkedinSearches: [{ id: 'a', label: 'Сербия', keywords: 'cook', geoId: '1', enabled: true }] });
  assert.equal(done(db).sources, true);

  assert.equal(state(db).complete, true, 'правила сообщений не обязательны');
  assert.equal(done(db).messages, false);
});

const action = (op: string, type: string, params: unknown, proposal: number | null = null) => ({ op, type, proposal, summary: type, params_json: JSON.stringify(params) });

test('ON-05, ON-06: агент видит шаги настройки, пока профиль не настроен, и собирает профиль с нуля', async () => {
  const db = fresh();
  const dir = mkdtempSync(join(tmpdir(), 'jf-setup-'));
  const calls: { system: string; schema: { properties: { actions: { maxItems: number } } } }[] = [];
  const story = { code: 'PR-01', section: 'Lumen Pay', title: 'Сверка платежей', short: 'Спроектировал сверку платежей', did: 'Собрал требования', result: 'нет данных', bullets: [{ en: 'Designed payment reconciliation with three banks.', ru: 'Спроектировал сверку платежей с тремя банками.', only: null }] };
  const replies: unknown[] = [
    {
      reply: 'Предлагаю.',
      actions: [
        action('propose', 'map_set', { subject: 'SQL', kind: 'tool', level: 'have', evidence: 'Lumen Pay, 3 года', section: 'Инструменты', aliases: null, replaces: null }),
        action('propose', 'story_set', story),
        action('propose', 'conditions_set', { residence: 'Армения', languages: ['ru', 'en'] }),
        action('propose', 'role_set', { name: 'Системный аналитик', targetTitles: ['System Analyst'] }),
      ],
    },
    { reply: 'Записал.', actions: [1, 2, 3, 4].map((n) => action('apply', ['map_set', 'story_set', 'conditions_set', 'role_set'][n - 1], {}, n)) },
    { reply: 'Место.', actions: [action('propose', 'place_set', { company: 'Lumen Pay', official: 'Lumen Pay Ltd', grade: 'Senior', domain_en: 'payments', domain_ru: 'платежи', functions: 'анализ', banned: 'Product Owner' })] },
    { reply: 'Готово.', actions: [action('apply', 'place_set', {}, 5)] },
    { reply: 'Всё настроено.', actions: [] },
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
      calls.push({ system: readFileSync(options.systemPromptFile, 'utf8'), schema: options.schema as never });
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  type Conv = { conversation: { messages: { proposals: unknown[]; applied: unknown[]; errors: string[] }[] } };
  const say = async (text: string) => ((await agent.sendMessage(deps, null, text)) as Conv).conversation.messages.at(-1)!;

  let last = await say('Настроим профиль с нуля. Моё резюме: …');
  assert.match(calls[0].system, /<setup>\n1\. \[не сделано\] Резюме и опыт — загрузите резюме/);
  assert.match(calls[0].system, /5\. \[не сделано\] Шапка резюме — .*\(делает соискатель формой в «Настройках», не ты\)/);
  assert.match(calls[0].system, /6\. \[не сделано, необязательно\] Правила сообщений/);
  assert.equal(calls[0].schema.properties.actions.maxItems, 20, 'резюме разбирается за несколько ответов');
  assert.equal(last.proposals.length, 4);
  assert.equal(listProximityMap(db).length, 0, 'предложения ничего не меняют');

  last = await say('да');
  assert.deepEqual(last.errors, []);
  assert.equal(last.applied.length, 4);
  assert.equal(parseStoriesDoc(getStoriesDoc(db)).places[0].heading, 'Lumen Pay', 'история создала место работы в пустом списке');
  assert.match(calls[2]?.system ?? '', /^$/, 'третьего вызова ещё не было');

  // Описание места — когда история уже применена (ON-06).
  last = await say('опиши место');
  assert.match(calls[2].system, /1\. \[сделано\] Резюме и опыт.*\n2\. \[сделано\] Роль.*\n3\. \[не сделано, необязательно\] Резюме: пункты и оформление.*\n4\. \[сделано\] Мои условия/);
  assert.deepEqual(last.errors, []);
  last = await say('да');
  assert.deepEqual(last.errors, []);
  assert.match(getStoriesDoc(db), /официально:\*\* Lumen Pay Ltd/);

  // Профиль настроен — блока <setup> больше нет.
  repo.updateSettings(db, { resumeHeaders: { en: HEADER, ru: null }, enabledSources: ['linkedin'], linkedinSearches: [{ id: 'a', label: 'Сербия', keywords: 'analyst', geoId: '1', enabled: true }] });
  await say('что дальше?');
  assert.ok(!calls[4].system.includes('<setup>\n'), 'настроенному профилю шаги не показываются');
  assert.match(describeSetup(state(db)), /\[сделано\] Источники вакансий — LinkedIn — поисков: 1/);
});

test('ON-08: в макет и тесты профиль владельца из прежней папки не переносится', () => {
  const main = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'main.ts'), 'utf8');
  assert.match(main, /if \(!process\.env\.JOBFINDER_DATA_DIR\) for \(const name of moveLegacyProfile\(config\)\)/);
});
