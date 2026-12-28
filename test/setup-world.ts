// Мир для тестов настройки: настоящая база, подставные Claude, LinkedIn и hirify. Данные вымышленные.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import * as agent from '../src/server/agent.ts';
import { resetTurns } from '../src/server/agent-setup.ts';
import { migrate, openDb } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import { createFilterCheck } from '../src/server/filter-check.ts';
import * as repo from '../src/server/repo.ts';
import type * as setup from '../src/server/setup.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import type { Filter } from '../src/shared/filters.ts';
import { record, text } from '../src/shared/read.ts';
import { DEFAULT_ROLE, sanitizeRole, withRoleIds } from '../src/shared/role.ts';
import type { OnbStep } from '../src/shared/setup.ts';
import type { AgentActionType } from '../src/shared/types.ts';
import { editIdOf } from './support.ts';

export const act = (type: AgentActionType, params: unknown, op = 'do') => ({ op, type, proposal: null, summary: type, params_json: JSON.stringify(params) });
export const filter = (more: Partial<Filter> = {}): Filter => {
  const base = { id: 'f1', source: 'linkedin', roleIds: ['r1'], keywords: 'line cook', place: { kind: 'country', code: 'RS' }, remote: false, level: null, approved: false, enabled: false, reset: null, countryFlagged: false, geoId: '101855366', feed: null } satisfies Filter;
  return Object.assign(base, more);
};
const source = (id: 'linkedin' | 'hirify'): SourceModule => ({
  id, name: id, fetch: async () => [],
  preview: async (filters, emit) => filters.forEach((f) => emit(f.id, f.keywords === 'сбой' ? { error: 'страница не открылась' } : { cards: [{ externalId: '1', title: 'Line Cook', company: 'Acme', url: null }], truncated: false })),
});
export type Account = ReturnType<typeof hirifyAccount>;
/** Подставной аккаунт hirify: поиски — в памяти, `refuse` — отказ на любое изменение. */
export function hirifyAccount(t: TestContext, ...names: string[]) {
  const account = { feeds: names.map((name, i) => ({ id: i + 1, name, criteria: record({ q: 'cook' }) })), refuse: false };
  let last = names.length;
  t.mock.method(globalThis, 'fetch', async (_: unknown, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') {
      if (account.refuse) return Response.json({ ok: false, error: { code: 'forbidden', message: 'аккаунт только для чтения' } }, { status: 403 });
      const { name, state, filters } = record(JSON.parse(init.body ?? '{}'));
      account.feeds = account.feeds.filter((f) => f.name !== name);
      if (state === 'present') account.feeds.push({ id: ++last, name: text(name), criteria: record(filters) });
    }
    return Response.json({ ok: true, data: account.feeds });
  });
  return account;
}
export const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

export function world(replies: { reply: string; actions: unknown[] }[] = []) {
  resetTurns();
  const dir = mkdtempSync(join(tmpdir(), 'jf-agent-'));
  const path = join(dir, 'jobfinder.db');
  const db = openDb(path);
  migrate(db);
  const heard: { system: string; prompt: string }[] = [];
  let hang = false;
  const depsOf = (at: Db): agent.AgentDeps => ({
    db: at, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'), hirifyKey: async () => null, wake: () => undefined,
    run: async ({ systemPrompt = '', prompt }) => {
      heard.push({ system: systemPrompt, prompt });
      if (hang) return new Promise(() => undefined);
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() ?? { reply: 'Хорошо.', actions: [] } }) };
    },
  });
  const setupOf = (at: Db): setup.SetupDeps => ({ db: at, agent: depsOf(at), check: createFilterCheck({ db: at, sources: [source('linkedin'), source('hirify')] }), startCheck: () => undefined });
  const role = { ...DEFAULT_ROLE, ...sanitizeRole({ name: 'повар', roles: [{ name: 'Line cook', aliases: ['Grill cook'], grades: {} }], foreignProfessions: ['pastry chef'] }) };
  repo.updateSettings(db, { role: { ...role, roles: withRoleIds(role.roles, []) } });
  const at = (openStep: OnbStep, closed: OnbStep[]) => {
    const { onboarding } = repo.getSettings(db);
    const steps = { ...onboarding.steps };
    for (const step of closed) steps[step] = { closed: true, stale: false, greeted: true };
    steps[openStep] = { ...steps[openStep], greeted: true };
    repo.updateSettings(db, { resumeFile: { fileName: 'cv.txt', lang: 'en', pages: null, uploadedAt: 'x' }, profileText: 'Line cook.', onboarding: { ...onboarding, started: true, steps, openStep } });
  };
  /** Приложение закрыли и открыли снова: база та же, память процесса пуста. */
  const restart = () => {
    resetTurns();
    hang = false;
    return openDb(path);
  };
  const edit = async (type: AgentActionType, params: unknown) => {
    const done = await agent.handleActions(depsOf(db), { convId: repo.openConversation(db, null), vacancyId: null }, [act(type, params)], { allowed: [type], immediate: [type] });
    assert.deepEqual(done.errors, []);
    return editIdOf({ undone: false, ...done.applied![0] });
  };
  return { db, deps: setupOf(db), agent: depsOf(db), depsOf, setupOf, heard, at, restart, edit, undo: (id: number) => agent.undoEdit(depsOf(db), id), hang: () => (hang = true) };
}
