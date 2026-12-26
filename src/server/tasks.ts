import type { Db } from './db.ts';
import type { TaskKind } from '../shared/types.ts';
import * as repo from './repo.ts';
import { finished, started } from './working.ts';

export async function track<T>(db: Db, vacancyId: number, kind: TaskKind, task: () => Promise<T>, succeeded: (result: T) => boolean): Promise<T> {
  started(vacancyId, kind);
  let ok = false;
  try {
    const result = await task();
    ok = succeeded(result);
    return result;
  } finally {
    finished(vacancyId, kind);
    if (ok) repo.markReady(db, vacancyId, kind);
  }
}
