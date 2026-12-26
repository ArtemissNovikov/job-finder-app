import * as repo from '../../repo.ts';
import { strings } from '../../../shared/read.ts';
import { MESSAGE_RULE_MAX, cleanRules } from '../../../shared/resume.ts';
import { ActionFailure, defineAction } from '../action.ts';
import type { Action } from '../action.ts';
import { requireLeft } from '../undo.ts';

function rulesAction({ help, field, whose, maxLength }: { help: string; field: 'resumeRules' | 'messageRules'; whose: 'резюме' | 'сообщений'; maxLength?: number }): Action {
  return defineAction({
    help,
    mode: 'confirm',
    parse({ db }, params) {
      const next = cleanRules(params.rules, maxLength);
      if (!next) throw new ActionFailure(`правила ${whose} — списком`);
      const before = repo.getSettings(db)[field];
      const added = next.filter((rule) => !before.includes(rule));
      const removed = before.filter((rule) => !next.includes(rule));
      if (!added.length && !removed.length) throw new ActionFailure(`в правилах ${whose} ничего не меняется`);
      return { before, next, added, removed };
    },
    describe: (_ctx, { added, removed }) => `Правила ${whose} · ${[...added.map((rule) => `+ «${rule}»`), ...removed.map((rule) => `− «${rule}»`)].join(' · ')}`,
    apply({ db }, { before, next }) {
      repo.updateSettings(db, { [field]: next });
      return { change: { before, after: next } };
    },
    undo: {
      read: (edit) => ({ before: strings(edit.before), after: strings(edit.after) }),
      places: () => [field],
      revert({ db }, { before, after }) {
        requireLeft(`правила ${whose}`, repo.getSettings(db)[field], after);
        repo.updateSettings(db, { [field]: before });
        return [];
      },
    },
  });
}

export const resumeRulesSet = rulesAction({
  help: '- resume_rules_set {"rules": [...]} — правила резюме соискателя (19 RS-18) целиком новым списком: было из <resume_rules> + добавленное − убранное.',
  field: 'resumeRules',
  whose: 'резюме',
});

export const messageRulesSet = rulesAction({
  help: '- message_rules_set {"rules": [...]} — правила сообщений соискателя (16 MS-01) целиком новым списком: было из <message_rules> + добавленное − убранное.',
  field: 'messageRules',
  whose: 'сообщений',
  maxLength: MESSAGE_RULE_MAX,
});
