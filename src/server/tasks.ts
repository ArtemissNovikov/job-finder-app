import type { Db } from './db.ts';
import type { TaskKind } from '../shared/types.ts';

// Фоновые задачи по вакансии (08 UI-01): письмо и поиск контактов. Соискатель нажал и ушёл к следующей вакансии —
// в списке горит огонёк. «Идёт» — в памяти: перезапуск приложения прерывает и вызов Claude.
// «Готово» — в базе (vacancies.ready_result), пока соискатель не откроет вакансию.

// Счётчик, а не флажок: две задачи одного вида по одной вакансии (два разбора интервью подряд) идут одновременно —
// огонёк гаснет и «идёт» в /api/state уменьшается с каждой, иначе интерфейс не узнает о конце второй.
const running = new Map<number, Map<TaskKind, number>>();

export function workingOn(vacancyId: number): TaskKind[] {
  return [...(running.get(vacancyId)?.keys() ?? [])];
}

export function workingCount(): number {
  let n = 0;
  for (const kinds of running.values()) for (const count of kinds.values()) n += count;
  return n;
}

/** Выполнить задачу с огоньком: пока идёт — «пишется», удалась — «готово» до открытия вакансии. */
export async function track<T>(db: Db, vacancyId: number, kind: TaskKind, task: () => Promise<T>, succeeded: (result: T) => boolean): Promise<T> {
  const kinds = running.get(vacancyId) ?? new Map<TaskKind, number>();
  kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  running.set(vacancyId, kinds);
  let ok = false;
  try {
    const result = await task();
    ok = succeeded(result);
    return result;
  } finally {
    const left = (kinds.get(kind) ?? 1) - 1;
    if (left > 0) kinds.set(kind, left);
    else kinds.delete(kind);
    if (!kinds.size) running.delete(vacancyId);
    if (ok) db.prepare('UPDATE vacancies SET ready_result = ? WHERE id = ?').run(kind, vacancyId);
  }
}
