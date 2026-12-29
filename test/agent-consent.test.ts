// Что агент записывает сам, а что — только после «Да». Смотрим на базу целиком, а не на поле mode.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as agent from '../src/server/agent.ts';
import { resetTurns, stepTurn } from '../src/server/agent-setup.ts';
import * as applications from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import { setStoriesDoc, upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import type { ResumeHeader } from '../src/shared/resume.ts';
import { TURN_REASONS } from '../src/shared/setup.ts';
import type { OnbStep } from '../src/shared/setup.ts';
import { AGENT_ACTIONS } from '../src/shared/types.ts';
import type { AgentActionType } from '../src/shared/types.ts';
import { launches } from './fake-claude.ts';

type Sqlite = ReturnType<typeof openDb>;
const HEADER: ResumeHeader = { name: 'Alex Demin', city: 'Yerevan', email: 'alex.demo@example.com', phone: '', linkedin: '', telegram: '', availability: '', languages: 'English (C1)', education: '' };
type Rule = { when: 'сразу' | 'после «Да»' | 'только на экране настройки'; params: (id: number) => unknown };
/** Новое действие агента без строки здесь не скомпилируется. */
const RULES: Record<AgentActionType, Rule> = {
  settings: { when: 'сразу', params: () => ({ patch: { emailMaxChars: 777 } }) },
  disagree: { when: 'сразу', params: () => ({ verdict: 'no', comment: 'не то' }) },
  recheck: { when: 'сразу', params: (id) => ({ vacancy_ids: [id] }) },
  filter_approve: { when: 'сразу', params: () => ({ ids: ['f1'], approved: false }) },
  map_set: { when: 'после «Да»', params: () => ({ subject: 'Kafka', kind: 'tool', level: 'have', evidence: 'два года' }) },
  map_delete: { when: 'после «Да»', params: () => ({ subject: 'SQL' }) },
  story_set: { when: 'после «Да»', params: () => ({ code: 'PR-01', title: 'Новое название' }) },
  place_set: { when: 'после «Да»', params: () => ({ company: 'Lumen Pay', period: 'март 2024 — сейчас', official: 'Аналитик', grade: 'Senior', domain_en: 'Payments', domain_ru: 'Платежи', functions: 'анализ', banned: 'Product Owner' }) },
  resume_style_set: { when: 'после «Да»', params: () => ({ preset: 'modern' }) },
  resume_rules_set: { when: 'после «Да»', params: () => ({ rules: ['Коротко'] }) },
  message_rules_set: { when: 'после «Да»', params: () => ({ rules: ['Коротко'] }) },
  role_set: { when: 'после «Да»', params: () => ({ name: 'повар' }) },
  conditions_set: { when: 'после «Да»', params: () => ({ anyFormat: { add: ['Сербия'], remove: [] } }) },
  region_edit: { when: 'после «Да»', params: () => ({ region: 'Страны Персидского залива', country: 'Ирак', op: 'add' }) },
  filters_set: { when: 'после «Да»', params: () => ({ filters: [{ source: 'linkedin', roles: ['Line cook'], keywords: 'cook', place: 'Сербия', remote: false }] }) },
  interview_set: { when: 'после «Да»', params: (id) => ({ vacancy_id: id, interview_id: null, stage: 'screen', stage_name: null, local: '2027-02-01T12:00', tz: 'Europe/Belgrade', duration_min: 60, link: null, in_calendar: false }) },
  resume_build: { when: 'сразу', params: () => ({ wish: 'короче', lang: null }) },
  map_fill: { when: 'только на экране настройки', params: () => ({ entries: [{ subject: 'Kafka', section: 'Инструменты', evidence: 'два года' }] }) },
  requirements_set: { when: 'только на экране настройки', params: () => ({ items: ['Kafka', 'BPMN', 'Scrum', 'Figma', 'Jira'] }) },
  requirements_mark: { when: 'только на экране настройки', params: () => ({ rest: 'didnt' }) },
};
// Разговор и расход меняются при любом ответе, resumes — фоновая сборка; 'messages' — письма для отклика, они остаются под проверкой.
const TALK = ['conversations', 'conversation_messages', 'llm_calls', 'resumes'];

function world(type: AgentActionType) {
  const db = openDb(':memory:');
  migrate(db);
  setStoriesDoc(db, readFileSync(join(import.meta.dirname, '..', 'prototype', 'profile', 'stories.md'), 'utf8'));
  upsertMapEntry(db, { subject: 'SQL', kind: 'tool', level: 'have', evidence: 'год', aliases: null, source: 'seeker', section: 'Навыки' });
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'BA', company: 'Acme', description: 'Business analyst with SQL. '.repeat(20), publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  if (type === 'interview_set') applications.apply(db, job.vacancyId, []);
  const settings = repo.getSettings(db);
  const fits = { fits: true, condition: '' };
  repo.updateSettings(db, {
    linkedinLoggedIn: true, role: { ...settings.role, roles: [{ id: 'r1', name: 'Line cook', aliases: [], grades: { intern: fits, junior: fits, middle: fits, senior: fits, lead: fits } }] },
    filters: [{ id: 'f1', source: 'linkedin', roleIds: ['r1'], keywords: 'chef', place: { kind: 'country', code: 'RS' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: '101855366', feed: null }],
    conditions: { ...settings.conditions, anyFormat: ['AM'] },
    onboarding: { ...settings.onboarding, done: true, requirements: type === 'requirements_mark' ? [{ n: 1, text: 'BPMN', mark: null }] : [] },
    resumeHeaders: { en: HEADER, ru: HEADER },
  });
  // Запись ставит поля в свой порядок: без этой строки за правку сошла бы одна перестановка.
  repo.updateSettings(db, {});
  return { db, id: job.vacancyId };
}
const tables = (db: Sqlite) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)).filter((n) => !TALK.includes(n) && !n.startsWith('sqlite_'));
const snapshot = (db: Sqlite) => JSON.stringify(tables(db).map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]));
const deps = (db: Sqlite) => (sandboxDir: string): agent.AgentDeps => ({ db, sandboxDir, dataDir: sandboxDir, proximityMapPath: join(sandboxDir, 'map.md'), storiesPath: join(sandboxDir, 'stories.md'), hirifyKey: async () => null, wake: () => undefined });
const folder = () => mkdtempSync(join(tmpdir(), 'jf-yes-'));
const allowedIn = (args: string[], type: string) => args[args.indexOf('--json-schema') + 1].includes(`"${type}"`);
const doing = (op: string, type: string, params: unknown) => ({ op, type, proposal: null, summary: type, params_json: JSON.stringify(params) });
const answer = (...actions: ReturnType<typeof doing>[]) => ({ is_error: false, result: '', usage: {}, structured_output: { reply: 'Готово.', actions } });
const proposed = (db: Sqlite, target: number | null) => agent.getConversation(db, target).messages.flatMap((m) => m.proposals);

for (const type of AGENT_ACTIONS) {
  const rule = RULES[type];
  test(`${type} — ${rule.when}`, async () => {
    const { db, id } = world(type);
    const target = type === 'disagree' ? id : null;
    const params = rule.params(id);
    const before = snapshot(db);
    const { calls } = await launches((dir) => agent.sendMessage(deps(db)(dir), target, 'сделай'), answer(doing('do', type, params)));
    assert.equal(allowedIn(calls[0].args, type), rule.when !== 'только на экране настройки', 'что агенту разрешено назвать');
    if (type === 'resume_build') return; // без вакансии отклоняется; сама сборка — отдельным тестом ниже
    assert.equal(snapshot(db) !== before, rule.when === 'сразу', 'записано без «Да»');
    if (rule.when === 'сразу') return;
    if (rule.when === 'только на экране настройки') {
      await launches((dir) => agent.sendMessage(deps(db)(dir), target, 'предложи'), answer(doing('propose', type, params)));
      assert.deepEqual(proposed(db, target), [], 'общему «Агенту» действие неизвестно');
      return assert.equal(snapshot(db), before);
    }
    await launches((dir) => agent.sendMessage(deps(db)(dir), target, 'предложи'), answer(doing('propose', type, params)));
    assert.equal(snapshot(db), before, 'предложение ничего не меняет');
    const { messages, awaiting } = agent.getConversation(db, target);
    const shown = messages.flatMap((m) => m.proposals).filter((p) => awaiting.includes(p.id));
    assert.equal(shown.length, 1, JSON.stringify(messages.at(-1)));
    await agent.confirmProposals(deps(db)(folder()), target, shown);
    assert.notEqual(snapshot(db), before, 'после «Да» записано');
  });
}

test('что искать и по какому резюме оценивать — агент меняет только после «Да», даже вместе с мелочью; велено сделать — предлагает', async () => {
  for (const patch of [{ profileText: 'Повар, 5 лет' }, { maxAgeDays: 3 }, { enabledSources: ['hirify'] }, { emailMaxChars: 777, maxAgeDays: 3 }]) {
    const { db } = world('settings');
    const before = snapshot(db);
    await launches((dir) => agent.sendMessage(deps(db)(dir), null, 'сделай'), answer(doing('do', 'settings', { patch })));
    assert.equal(snapshot(db), before, JSON.stringify(patch));
    const { messages, awaiting } = agent.getConversation(db, null);
    await agent.confirmProposals(deps(db)(folder()), null, messages.flatMap((m) => m.proposals).filter((p) => awaiting.includes(p.id)));
    const now: Record<string, unknown> = { ...repo.getSettings(db) };
    assert.deepEqual(Object.fromEntries(Object.keys(patch).map((key) => [key, now[key]])), patch);
  }
});

/** Агент шага настройки называет только действия своего шага; новый шаг без строки здесь не скомпилируется. */
const STEPS: Record<Exclude<OnbStep, 'resume'>, AgentActionType[]> = {
  role: ['role_set'],
  did: ['map_fill', 'map_set', 'map_delete'],
  didnt: ['requirements_set', 'requirements_mark'],
  conditions: ['conditions_set', 'region_edit', 'role_set'],
  sources: ['filters_set', 'filter_approve', 'role_set'],
};
for (const step of ['role', 'did', 'didnt', 'conditions', 'sources'] as const) {
  const own = STEPS[step];
  test(`шаг «${step}» — только свои действия, чужое не записывается`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => new Response('{"ok":true,"data":[],"meta":{}}'));
    resetTurns();
    const { db, id } = world('requirements_mark');
    const foreign = AGENT_ACTIONS.filter((type) => !own.includes(type)).flatMap((type) => ['do', 'propose'].map((op) => doing(op, type, RULES[type].params(id))));
    const { onboarding } = repo.getSettings(db);
    repo.updateSettings(db, { onboarding: { ...onboarding, steps: { ...onboarding.steps, [step]: { ...onboarding.steps[step], greeted: true, stale: false } } } });
    const before = snapshot(db);
    const { calls } = await launches((dir) => stepTurn(deps(db)(dir), step, 'reply'), answer(...foreign));
    assert.deepEqual(AGENT_ACTIONS.filter((type) => allowedIn(calls[0].args, type)).sort(), [...own].sort());
    assert.equal(snapshot(db), before);
    assert.deepEqual(repo.storedMessages(db, repo.openConversation(db, null, repo.stepScope(step))).flatMap((m) => m.data.proposals ?? []), [], 'и не предлагается');
  });
}

test('агент шага заговорил сам, без реплики человека, — сразу записывает только новые записи карты и список частых требований, остальное предлагает', async () => {
  resetTurns();
  const dir = folder();
  for (const step of ['role', 'did', 'didnt', 'conditions', 'sources'] as const) {
    for (const type of STEPS[step]) {
      for (const reason of TURN_REASONS) {
        if (reason === 'reply') continue;
        const { db, id } = world(type);
        const { onboarding } = repo.getSettings(db);
        repo.updateSettings(db, { onboarding: { ...onboarding, steps: { ...onboarding.steps, [step]: { ...onboarding.steps[step], greeted: true, stale: false } } } });
        const before = snapshot(db);
        const run: agent.AgentDeps['run'] = async () => ({ kind: 'ok', stdout: JSON.stringify(answer(doing('do', type, RULES[type].params(id)))) });
        assert.ok(await stepTurn({ ...deps(db)(dir), run }, step, reason));
        const [{ applied = [], proposals = [], errors = [] }] = repo.storedMessages(db, repo.openConversation(db, null, repo.stepScope(step))).map((m) => m.data);
        const atOnce = type === 'map_fill' || type === 'requirements_set';
        const what = `${step}, ${type}, ${reason}`;
        assert.deepEqual([applied.map((a) => a.type), proposals.map((p) => p.type), errors], atOnce ? [[type], [], []] : [[], [type], []], what);
        assert.equal(snapshot(db) !== before, atOnce, what);
      }
    }
  }
});

test('resume_build — запускает сборку сразу и больше ничего не меняет', async () => {
  const { db, id } = world('resume_build');
  const before = snapshot(db);
  const asked: string[] = [];
  const run: agent.AgentDeps['run'] = async ({ label }) => {
    asked.push(label.kind);
    return label.kind === 'agent' ? { kind: 'ok', stdout: JSON.stringify(answer(doing('do', 'resume_build', RULES.resume_build.params(id)))) } : { kind: 'error', message: 'сборки в этом тесте нет' };
  };
  await agent.sendMessage({ ...deps(db)(folder()), run }, id, 'короче');
  for (let i = 0; i < 100 && asked.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(asked, ['agent', 'resume']);
  assert.equal(snapshot(db), before);
  assert.deepEqual(proposed(db, id), []);
});
