import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { undoStatus } from '../src/server/applications.ts';
import { buildApp } from '../src/server/app.ts';
import type { Db } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import type { AgentDeps } from '../src/server/agent.ts';
import type { SourceModule } from '../src/server/sources/types.ts';
import { Worker } from '../src/server/worker.ts';
import type { AgentApplied } from '../src/shared/types.ts';

/** Воркер для сервера в тестах, где анализ не нужен: ничего не запускает и в базу не пишет. */
export const idleWorker = (db: Db): Worker =>
  Object.assign(new Worker(db, { analyzer: { name: 'idle', analyze: () => Promise.reject(new Error('анализа в этом тесте нет')) } }), {
    wake: () => undefined,
    resume: () => undefined,
    onCheck: () => undefined,
  });

/** «Отменить» в окошке последнего действия с вакансией. */
export function undoLast(db: Db, vacancyId: number): void {
  undoStatus(db, vacancyId, repo.lastStatusEvent(db, vacancyId) ?? 0);
}

/** Приложение целиком, без сети: источники — только подставные, анализ стоит. */
export const serverOf = (db: Db, dir: string, sandboxDir: string, sources: SourceModule[] = [], runClaude?: AgentDeps['run']) =>
  buildApp({
    db,
    runClaude,
    worker: idleWorker(db),
    sources,
    webDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    stylePath: join(dir, 'style.md'),
    resumePath: join(dir, 'resume.md'),
    storiesPath: join(dir, 'stories.md'),
    profileDir: dir,
    sandboxDir,
    dataDir: dir,
    whisper: { exe: '', model: '', dir },
    selfUrl: 'http://127.0.0.1:0',
    onShutdown: () => undefined,
  });

/** Номер правки в журнале: без него правку не отменить. */
export function editIdOf(applied: AgentApplied): number {
  assert.ok(applied.editId !== null, 'правка записана в журнал');
  return applied.editId;
}

/** Порядок, в котором `sort()` ставит строки таблицы без функции сравнения. */
export function byText(a: readonly unknown[], b: readonly unknown[]): number {
  const [left, right] = [a.join(), b.join()];
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Подставной Claude: складывает всё, что ему передали, в файл. */
export async function heard(use: (sandboxDir: string) => Promise<unknown>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'jf-heard-'));
  const sandboxDir = join(dir, 'claude-sandbox');
  mkdirSync(sandboxDir);
  const log = join(dir, 'heard.txt');
  const fake = join(dir, 'fake.mjs');
  writeFileSync(
    fake,
    `import { readFileSync, writeFileSync } from 'node:fs';
     const system = readFileSync(process.argv[process.argv.indexOf('--system-prompt-file') + 1], 'utf8');
     let prompt = '';
     process.stdin.on('data', (chunk) => (prompt += chunk));
     process.stdin.on('end', () => { writeFileSync(${JSON.stringify(log)}, system + prompt); process.stdout.write('{"is_error":true,"result":"хватит"}'); });`,
  );
  const previous = process.env.JOBFINDER_CLAUDE;
  process.env.JOBFINDER_CLAUDE = fake;
  try {
    await use(sandboxDir);
  } finally {
    if (previous === undefined) delete process.env.JOBFINDER_CLAUDE;
    else process.env.JOBFINDER_CLAUDE = previous;
  }
  return readFileSync(log, 'utf8');
}
