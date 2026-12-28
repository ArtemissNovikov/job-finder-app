import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import { ActionError } from '../applications.ts';
import * as repo from '../repo.ts';
import type { Edit } from '../repo.ts';
import { headline } from '../../shared/text.ts';
import type { EditDeps } from './action.ts';
import { undoOf } from './registry.ts';

export async function undoEdit(deps: EditDeps, editId: number): Promise<void> {
  const { db } = deps;
  const edit = repo.findEdit(db, editId);
  if (!edit) throw new ActionError('правка не найдена');
  if (edit.undone) throw new ActionError('правка уже отменена');
  const undo = undoOf(edit.kind);
  if (!undo) throw new ActionError('эту правку отменить нельзя');
  if (undo.send) {
    requireLatest(db, edit);
    await undo.send(deps, edit);
  }
  const followUps = transaction(db, () => {
    requireLatest(db, edit);
    if (!repo.markUndone(db, editId)) throw new ActionError('правка уже отменена');
    return undo.revert(deps, edit);
  });
  for (const followUp of followUps) followUp();
}

const placesOf = (edit: Edit): string[] => undoOf(edit.kind)?.places(edit) ?? [];

function requireLatest(db: Db, edit: Edit): void {
  const places = new Set(placesOf(edit));
  const blocker = repo.laterEdits(db, edit.id).find((later) => placesOf(later).some((place) => places.has(place)));
  if (blocker) throw new ActionError(`сначала отмените более позднюю правку того же: «${headline(blocker.summary)}» — иначе отмена сотрёт и её`);
}
