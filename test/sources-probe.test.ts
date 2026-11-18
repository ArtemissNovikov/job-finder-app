import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import { buildApp } from '../src/server/app.ts';
import type { Worker } from '../src/server/worker.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import type { AppState, SourceProbe } from '../src/shared/types.ts';

// 05 DS-05: проверка доступа к источнику — при старте приложения и по запросу (щелчок на жёлтом источнике).

test('05 DS-05: доступ проверяется при старте и по запросу; у источника без проверки — 404', async () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { enabledSources: ['hirify', 'linkedin'] });
  let calls = 0;
  const hirify: SourceModule = {
    id: 'hirify',
    name: 'hirify',
    fetch: async () => [],
    probe: async () => {
      calls++;
      if (calls === 1) throw new Error('fetch failed');
      return 'доступ есть';
    },
  };
  const linkedin = { id: 'linkedin', name: 'LinkedIn', fetch: async () => [], state: () => 'idle' } as SourceModule;
  const dir = mkdtempSync(join(tmpdir(), 'jf-probe-'));
  const app = buildApp({
    db,
    worker: { wake: () => undefined } as unknown as Worker,
    sources: [hirify, linkedin],
    webDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    stylePath: join(dir, 'style.md'),
    resumePath: join(dir, 'resume.md'),
    storiesPath: join(dir, 'stories.md'),
    profileDir: dir,
    sandboxDir: dir,
    dataDir: dir,
    whisper: { exe: '', model: '', dir },
    selfUrl: 'http://127.0.0.1:0',
    onShutdown: () => undefined,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const state = async () => (await app.inject({ method: 'GET', url: '/api/state' })).json() as AppState;
    for (let i = 0; i < 50 && (await state()).check.probes.hirify?.ok !== false; i++) await new Promise((r) => setTimeout(r, 10));
    let probes = (await state()).check.probes;
    assert.deepEqual([probes.hirify.ok, probes.hirify.detail], [false, 'fetch failed'], 'при старте — нет доступа');
    assert.equal(probes.linkedin, undefined, 'у LinkedIn своя проверка — вход');

    const again = (await app.inject({ method: 'POST', url: '/api/sources/hirify/probe' })).json() as SourceProbe;
    assert.deepEqual([again.ok, again.detail], [true, 'доступ есть']);
    probes = (await state()).check.probes;
    assert.equal(probes.hirify.ok, true, 'по щелчку — доступ есть');

    assert.equal((await app.inject({ method: 'POST', url: '/api/sources/linkedin/probe' })).statusCode, 404);
  } finally {
    await app.close();
  }
});
