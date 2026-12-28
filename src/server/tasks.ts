import type { Db } from './db.ts';
import { numberOrNull, oneOf, readable, record } from '../shared/read.ts';
import { TASK_KINDS } from '../shared/types.ts';
import type { TaskKind } from '../shared/types.ts';
import * as repo from './repo.ts';
import { finished, forget, setInterrupted, started, unfinished } from './working.ts';
import type { Work } from './working.ts';

const UNFINISHED = 'tasks:unfinished';

const remember = (db: Db): void => repo.setSetting(db, UNFINISHED, unfinished().length ? unfinished() : undefined);

function toWork(value: unknown): Work | null {
  const { vacancyId: storedId, kind: storedKind } = record(value);
  const [vacancyId, kind] = [numberOrNull(storedId), oneOf(TASK_KINDS, storedKind)];
  return vacancyId !== null && kind ? { vacancyId, kind } : null;
}

export function restoreInterrupted(db: Db): number {
  setInterrupted(readable(repo.getSetting(db, UNFINISHED), toWork));
  return unfinished().length;
}

export function forgetInterrupted(db: Db, vacancyId: number): void {
  forget(vacancyId);
  remember(db);
}

export async function track<T>(db: Db, vacancyId: number, kind: TaskKind, task: () => Promise<T>, succeeded: (result: T) => boolean): Promise<T> {
  started(vacancyId, kind);
  let ok = false;
  try {
    remember(db);
    const result = await task();
    ok = succeeded(result);
    return result;
  } finally {
    finished(vacancyId, kind);
    remember(db);
    if (ok) repo.markReady(db, vacancyId, kind);
  }
}
