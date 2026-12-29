import { ASKED, ForbiddenSetting, agentSettings } from '../../agent-settings.ts';
import type { SettingsEdit } from '../../agent-settings.ts';
import * as repo from '../../repo.ts';
import { record } from '../../../shared/read.ts';
import { ActionFailure, defineAction } from '../action.ts';
import type { Params } from '../action.ts';
import { ownFields } from '../undo.ts';

export const settings = defineAction<SettingsEdit, { before: Params; after: Params }>({
  help: `- settings {"patch": {ключ: значение}} — настройки приложения из <settings>. op "do": применяется сразу. ${ASKED.join(', ')} — только op "propose": от них зависит, что найдётся и как оценится.`,
  mode: 'immediate',
  parse({ db }, params) {
    try {
      return agentSettings(repo.getSettings(db), record(params.patch));
    } catch (error) {
      throw error instanceof ForbiddenSetting ? new ActionFailure(error.message) : error;
    }
  },
  describe: (_ctx, { text }) => `Настройки · ${text}`,
  asks: (_ctx, { after }) => ASKED.some((key) => Object.hasOwn(after, key)),
  apply(ctx, { before, after }) {
    repo.updateSettings(ctx.db, after);
    return { change: { before: { ...before }, after: { ...after } }, followUp: ctx.wake };
  },
  undo: {
    read: (edit) => ({ before: record(edit.before), after: record(edit.after) }),
    places: ({ after }) => Object.keys(after).map((key) => `settings:${key}`),
    revert({ db, wake }, { before, after }) {
      const now: Params = { ...repo.getSettings(db) };
      repo.updateSettings(db, ownFields((key) => `настройку ${key}`, now, before, after));
      return [wake];
    },
  },
});
