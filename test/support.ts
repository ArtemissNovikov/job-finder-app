import assert from 'node:assert/strict';
import type { Db } from '../src/server/db.ts';
import { Worker } from '../src/server/worker.ts';
import type { AgentApplied } from '../src/shared/types.ts';

/** Воркер для сервера в тестах, где анализ не нужен: ничего не запускает и в базу не пишет. */
export const idleWorker = (db: Db): Worker =>
  Object.assign(new Worker(db, { analyzer: { name: 'idle', analyze: () => Promise.reject(new Error('анализа в этом тесте нет')) } }), {
    wake: () => undefined,
    resume: () => undefined,
    onCheck: () => undefined,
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
