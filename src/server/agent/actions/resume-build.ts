import { log } from '../../log.ts';
import * as repo from '../../repo.ts';
import * as resume from '../../resume.ts';
import { track } from '../../tasks.ts';
import { oneOf } from '../../../shared/read.ts';
import { ActionFailure, defineAction, optStr } from '../action.ts';

export const resumeBuild = defineAction({
  help: '- resume_build {"wish": "что поменять — твой пересказ и слова соискателя дословно", "lang": "en|ru" или null} — пересобрать резюме текущей вакансии (08 RV-09): «подними Kafka выше», «поставь другое название должности», «убери пункт про чатбот»; lang — только если соискатель просит другой язык («сделай на русском»). Только в разговоре о вакансии. op "do": запускается сразу, собирается в фоне. Неясно, о каком пункте или что именно поменять, — сначала спроси, текущее резюме — в <resume>. Прежнее резюме, на любом языке, остаётся в истории: его возвращает стрелка ↶ в карточке. Если резюме правили вручную — предупреди, что пересборка заменит правки, и запускай после согласия.',
  mode: 'immediate',
  parse: (_ctx, params) => ({ lang: oneOf(['ru', 'en'], params.lang), wish: optStr(params.wish) }),
  describe: (_ctx, { lang, wish }) => `Резюме · пересобрать${lang ? ` на ${lang === 'ru' ? 'русском' : 'английском'}` : ''}${wish ? `: «${wish}»` : ''}`,
  apply({ db, vacancyId, sandboxDir, command, run, resumeFit: fit }, { lang, wish }, detail) {
    if (vacancyId === null) throw new ActionFailure('резюме пересобирается только в разговоре о вакансии');
    const view = resume.getView(db, vacancyId);
    if (view.status === 'not_applicable') throw new ActionFailure('резюме собирается только для подходящих вакансий');
    if (view.status === 'building') throw new ActionFailure('резюме уже собирается');
    const missing = resume.missingFor(db, repo.getSettings(db), lang ?? view.lang);
    if (missing.length) throw new ActionFailure(`не хватает данных: ${missing.join('; ')}`);
    const build = () => resume.buildResume({ db, sandboxDir, command, run, fit }, vacancyId, { wish, lang });
    return {
      summary: `${detail} — собирается, резюме обновится в карточке`,
      followUp: () => void track(db, vacancyId, 'resume', build, (o) => o.kind === 'ok').catch((error) => log('warn', 'агент: сборка резюме не удалась', error)),
    };
  },
  undo: { none: 'прежняя версия резюме остаётся: стрелка «назад» в карточке' },
});
