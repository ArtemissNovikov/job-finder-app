// Подставной hirify: отвечает заданным и записывает каждый запрос. Ключ читается как настоящий, но без PowerShell и Связки ключей.
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import type { Db } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import type { FetchContext } from '../src/server/sources/types.ts';
import { sanitizeFilters } from '../src/shared/filters.ts';
import type { Filter } from '../src/shared/filters.ts';

export const refusal = (code: string, status = 400): Response => new Response(JSON.stringify({ ok: false, error: { code, message: 'отказ' } }), { status });

export function hirify(t: TestContext, answer: (path: string, page: number) => unknown): string[] {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    asked.push(`${init.method} ${input.pathname}`);
    const got = answer(input.pathname, Number(input.searchParams.get('page')));
    return got instanceof Response ? got : new Response(JSON.stringify({ ok: true, data: got, meta: {} }));
  });
  return asked;
}

export function storeKey(t: TestContext, db: Db): void {
  repo.setSetting(db, 'secret:hirify', process.platform === 'darwin' ? 'keychain:v1' : 'demo');
  const { spawn } = child;
  const print = `process.stdout.write('${Buffer.from('demo-key').toString('base64')}')`;
  t.mock.method(child, 'spawn', (command: string, args: string[], options: child.SpawnOptionsWithoutStdio) =>
    command === 'powershell.exe' || command === 'security' ? spawn(process.execPath, ['-e', print], options) : spawn(command, args, options),
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

export const feedFilters = (...feeds: number[]): Filter[] =>
  sanitizeFilters(feeds.map((id) => ({ id: `f${id}`, source: 'hirify', roleIds: [], keywords: 'BA', place: { kind: 'anywhere' }, remote: false, approved: true, enabled: true, feed: { id, name: `BA ${id}`, criteria: {} } })));

export const context = (more: Partial<FetchContext> = {}): FetchContext => ({ isKnown: () => false, isSeen: () => false, markSeen: () => undefined, firstRun: false, screenTitles: async (cards) => cards, restoredCards: () => [], ...more });
