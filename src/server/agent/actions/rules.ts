import * as repo from '../../repo.ts';
import { strings } from '../../../shared/read.ts';
import { MESSAGE_RULE_MAX, RESUME_RULE_MAX, RULES_MAX, readRules } from '../../../shared/resume.ts';
import { ActionFailure, defineAction, fieldLines } from '../action.ts';
import type { Action } from '../action.ts';
import { requireLeft } from '../undo.ts';

const listed = (rules: string[]) => ({ Список: rules.map((rule, i) => `${i + 1}. ${rule}`).join('; ') });

function rulesAction({ help, field, whose, maxLength }: { help: string; field: 'resumeRules' | 'messageRules'; whose: 'резюме' | 'сообщений'; maxLength: number }): Action {
  return defineAction({
    help,
    mode: 'confirm',
    parse({ db }, params) {
      if (!Array.isArray(params.rules)) throw new ActionFailure(`правила ${whose} — списком`);
      const next = readRules(params.rules);
      const long = next.find((rule) => rule.length > maxLength);
      if (long) throw new ActionFailure(`правило длиннее ${maxLength} символов (${long.length}): «${long.slice(0, 60)}…» — сократите его или разделите на два`);
      if (next.length > RULES_MAX) throw new ActionFailure(`правил ${whose} не больше ${RULES_MAX}, а в списке ${next.length} — объедините или уберите лишние`);
      const before = repo.getSettings(db)[field];
      if (JSON.stringify(before) === JSON.stringify(next)) throw new ActionFailure(`в правилах ${whose} ничего не меняется`);
      return { before, next };
    },
    describe(_ctx, { before, next }) {
      const added = next.filter((rule) => !before.includes(rule)).map((rule) => `+ «${rule}»`);
      const removed = before.filter((rule) => !next.includes(rule)).map((rule) => `− «${rule}»`);
      const onlyAppended = before.every((rule, i) => next[i] === rule);
      return [`Правила ${whose} · ${[...added, ...removed].join(' · ') || 'новый порядок'}`, ...(onlyAppended ? [] : fieldLines(listed(before), listed(next)))].join('\n');
    },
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
  help: '- resume_rules_set {"rules": [...]} — правила резюме соискателя целиком новым списком: было из <resume_rules> + добавленное − убранное.',
  field: 'resumeRules',
  whose: 'резюме',
  maxLength: RESUME_RULE_MAX,
});

export const messageRulesSet = rulesAction({
  help: '- message_rules_set {"rules": [...]} — правила сообщений соискателя целиком новым списком: было из <message_rules> + добавленное − убранное.',
  field: 'messageRules',
  whose: 'сообщений',
  maxLength: MESSAGE_RULE_MAX,
});
