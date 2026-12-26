import type { TaskKind } from '../shared/types.ts';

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

export function started(vacancyId: number, kind: TaskKind): void {
  const kinds = running.get(vacancyId) ?? new Map<TaskKind, number>();
  kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  running.set(vacancyId, kinds);
}

export function finished(vacancyId: number, kind: TaskKind): void {
  const kinds = running.get(vacancyId);
  if (!kinds) return;
  const left = (kinds.get(kind) ?? 1) - 1;
  if (left > 0) kinds.set(kind, left);
  else kinds.delete(kind);
  if (!kinds.size) running.delete(vacancyId);
}
