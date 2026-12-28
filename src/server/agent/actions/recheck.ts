import * as applications from '../../applications.ts';
import * as repo from '../../repo.ts';
import { readable } from '../../../shared/read.ts';
import { ActionFailure, defineAction } from '../action.ts';

export const recheck = defineAction({
  help: '- recheck {"vacancy_ids": [номера]} — перепроверить вакансии по текущей карте; пустой список — текущая вакансия. Только «К решению» и «Отсеянные». op "do".',
  mode: 'immediate',
  parse({ vacancyId }, params) {
    const ids = readable(params.vacancy_ids, Number);
    return ids.length || !vacancyId ? ids : [vacancyId];
  },
  describe: ({ db }, ids) => ['Перепроверить вакансии', ...ids.map((id) => repo.vacancyHead(db, id)).filter((v) => v !== null).map((v) => [v.company, v.title].filter(Boolean).join(' — '))].join('\n'),
  apply(ctx, ids) {
    const queued = applications.recheck(ctx.db, ids);
    if (!queued.length) throw new ActionFailure('перепроверяются только вакансии «К решению» и «Отсеянные»');
    return { summary: `Перепроверка: вакансий в очереди — ${queued.length}`, followUp: ctx.wake };
  },
  undo: { none: 'вакансия снова в очереди — данные не меняются' },
});
