import * as applications from '../../applications.ts';
import * as repo from '../../repo.ts';
import { numberOrNull, record } from '../../../shared/read.ts';
import { VERDICT_LABEL, toVerdict } from '../../../shared/types.ts';
import type { Verdict } from '../../../shared/types.ts';
import { ActionFailure, defineAction, optStr, str } from '../action.ts';
import { undoStatus } from '../undo.ts';

export const disagree = defineAction<{ verdict: Verdict; comment: string | null }, { before: applications.Disagreed; after: { verdict: Verdict | null } }>({
  help: '- disagree {"verdict": "ok|caveats|no", "comment": "суть несогласия"} (ok — подходит, caveats — подходит с оговорками, no — не подходит) — записать несогласие с вердиктом текущей вакансии (только в разговоре о вакансии). op "do", когда соискатель назвал правильный вердикт или он очевиден из его слов.',
  mode: 'immediate',
  parse(_ctx, params) {
    const verdict = toVerdict(str(params.verdict));
    if (!verdict) throw new ActionFailure(`неизвестный вердикт: ${String(params.verdict)}`);
    return { verdict, comment: optStr(params.comment) };
  },
  describe: (_ctx, { verdict }) => `Несогласие: правильный вердикт — ${VERDICT_LABEL[verdict]}`,
  apply({ db, vacancyId }, { verdict, comment }) {
    if (vacancyId === null) throw new ActionFailure('несогласие записывается только в разговоре о вакансии');
    return { change: { before: applications.disagree(db, vacancyId, verdict, comment), after: { verdict } } };
  },
  undo: {
    read(edit) {
      const before = record(edit.before);
      return { before: { disagreementId: Number(before.disagreementId), statusEvent: numberOrNull(before.statusEvent) }, after: { verdict: toVerdict(record(edit.after).verdict) } };
    },
    places: () => [],
    revert({ db }, { before }, edit) {
      undoStatus(db, edit, before.statusEvent);
      repo.deleteDisagreement(db, before.disagreementId, edit.createdAt);
      return [];
    },
  },
});
