import { deleteMapEntry, findMapEntry, upsertMapEntry } from '../../profile.ts';
import * as repo from '../../repo.ts';
import { oneOf, readable, strings } from '../../../shared/read.ts';
import { MARK_LABEL, REQUIREMENTS_SECTION } from '../../../shared/setup.ts';
import type { Requirement, RequirementMark } from '../../../shared/setup.ts';
import type { ProximityLevel } from '../../../shared/types.ts';
import { ActionFailure, defineAction } from '../action.ts';
import type { Params } from '../action.ts';

const undo = { none: 'черновик шага настройки: отметки меняются там же' };

export const requirementsSet = defineAction({
  help: '- requirements_set {"items": ["требование", …]} — список из 20–30 требований, частых для ролей таблицы, включая смежные, — тех, которых нет среди записей «есть». Составляется один раз.',
  mode: 'setup',
  parse({ db }, params) {
    const items = [...new Set(strings(params.items).map((item) => item.trim()).filter(Boolean))].filter((item) => findMapEntry(db, item)?.level !== 'have');
    if (items.length < 5) throw new ActionFailure('items — список частых требований, которых нет среди записей «есть», 20–30 пунктов');
    return items.slice(0, 40);
  },
  describe: (_ctx, items) => `Частые требования · ${items.length}: ${items.join('; ')}`,
  apply({ db }, items) {
    const { onboarding } = repo.getSettings(db);
    if (onboarding.requirements.length) throw new ActionFailure('список частых требований уже составлен — отмечай его пункты (requirements_mark)');
    repo.updateSettings(db, { onboarding: { ...onboarding, requirements: items.map((text, i) => ({ n: i + 1, text, mark: null })) } });
    return {};
  },
  undo,
});

const MARKS: RequirementMark[] = ['did', 'similar', 'didnt'];
const MARK_LEVEL: Record<RequirementMark, ProximityLevel> = { did: 'have', similar: 'near', didnt: 'far' };

function marked(list: Requirement[], params: Params): Requirement[] {
  const numbers = (value: unknown) => new Set(readable(value, Number).filter(Number.isInteger));
  const byMark = MARKS.map((mark) => ({ mark, numbers: numbers(params[mark]) }));
  const clear = numbers(params.clear);
  const rest = oneOf(MARKS, params.rest);
  return list.map((r) => {
    const named = byMark.find((m) => m.numbers.has(r.n));
    const mark = named ? named.mark : clear.has(r.n) ? null : (r.mark ?? rest);
    return mark === r.mark ? r : { ...r, mark };
  });
}

export const requirementsMark = defineAction({
  help: '- requirements_mark {"did": [номера], "similar": [номера], "didnt": [номера], "clear": [номера — снять отметку], "rest": "didnt" — отметить так все неотмеченные («остальное не делал»)} — отметки по номерам списка.',
  mode: 'setup',
  parse({ db }, params) {
    const list = repo.getSettings(db).onboarding.requirements;
    const next = marked(list, params);
    const changed = next.filter((r) => !list.includes(r));
    if (!changed.length) throw new ActionFailure('в отметках ничего не меняется');
    return { next, changed };
  },
  describe: (_ctx, { changed }) => `Отметки · ${changed.map((r) => `${r.n} — ${r.mark ? MARK_LABEL[r.mark] : 'без отметки'}`).join(', ')}`,
  apply({ db }, { next, changed }) {
    repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, requirements: next } });
    for (const { text: subject, mark } of changed) {
      const known = findMapEntry(db, subject);
      if (known && known.section !== REQUIREMENTS_SECTION) continue;
      if (mark) upsertMapEntry(db, { subject, kind: 'skill', level: MARK_LEVEL[mark], evidence: 'отмечено при настройке', aliases: null, source: 'seeker', section: REQUIREMENTS_SECTION });
      else if (known) deleteMapEntry(db, subject);
    }
    return { mapSubjects: changed.map((r) => r.text), file: 'map' };
  },
  undo,
});
