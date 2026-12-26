import type { Db } from '../db.ts';
import { ActionError, undoStatusEvent } from '../applications.ts';
import * as repo from '../repo.ts';
import type { Edit } from '../repo.ts';
import { isRecord, record } from '../../shared/read.ts';

/** Порядок полей не важен: в журнале и в базе он бывает разным. */
export function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isRecord(a) && isRecord(b)) return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => same(a[key], b[key]));
  return (a ?? null) === (b ?? null);
}

export const touched = (place: string) => new ActionError(`${place} с тех пор меняли не через агента — отмена стёрла бы ту правку. Поправьте вручную или попросите агента`);

export function requireLeft(place: string, now: unknown, left: unknown): void {
  if (!same(now, left)) throw touched(place);
}

/** Поля, которые изменила правка, — какими она их застала. */
export function ownFields<T extends object>(place: (key: string) => string, now: T, before: T, left: T): Partial<T> {
  const own: Partial<T> = {};
  for (const key in { ...before, ...left }) {
    if (same(before[key], left[key])) continue;
    requireLeft(place(key), now[key], left[key]);
    own[key] = before[key];
  }
  return own;
}

/** До 2026-12-26 номер события в журнал не записывался: это последнее событие на момент записи. */
function unnumberedEvent(db: Db, edit: Edit): number | null {
  const before = record(edit.before);
  const moved = before.statusChanged === true || before.moved === true;
  return moved && edit.vacancyId !== null ? repo.lastStatusEvent(db, edit.vacancyId, edit.createdAt) : null;
}

export function undoStatus(db: Db, edit: Edit, statusEvent: number | null): void {
  const event = statusEvent ?? unnumberedEvent(db, edit);
  if (event === null || edit.vacancyId === null) return;
  if (!repo.sharesStatusEvent(db, edit, event)) undoStatusEvent(db, edit.vacancyId, event);
}
