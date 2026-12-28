import { TASK_KINDS } from '../shared/types.ts';
import type { TaskKind } from '../shared/types.ts';

export interface Work {
  vacancyId: number;
  kind: TaskKind;
}

const running = new Map<number, Map<TaskKind, number>>();
let interrupted: Work[] = [];

export const interruptedOn = (vacancyId: number): TaskKind[] => interrupted.filter((w) => w.vacancyId === vacancyId).map((w) => w.kind);

export function setInterrupted(works: Work[]): void {
  interrupted = works;
}

export function forget(vacancyId: number): void {
  interrupted = interrupted.filter((w) => w.vacancyId !== vacancyId);
}

export function unfinished(): Work[] {
  return [...interrupted, ...[...running].flatMap(([vacancyId, kinds]) => [...kinds.keys()].map((kind) => ({ vacancyId, kind })))];
}

export const workingKinds = (): TaskKind[] => TASK_KINDS.filter((kind) => [...running.values()].some((kinds) => kinds.has(kind)));

export function workingOn(vacancyId: number): TaskKind[] {
  return [...(running.get(vacancyId)?.keys() ?? [])];
}

export function workingCount(): number {
  let n = 0;
  for (const kinds of running.values()) for (const count of kinds.values()) n += count;
  return n;
}

export function started(vacancyId: number, kind: TaskKind): void {
  interrupted = interrupted.filter((w) => w.vacancyId !== vacancyId || w.kind !== kind);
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
