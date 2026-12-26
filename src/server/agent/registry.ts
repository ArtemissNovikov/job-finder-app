import { AGENT_ACTIONS } from '../../shared/types.ts';
import type { AgentActionType } from '../../shared/types.ts';
import { oneOf } from '../../shared/read.ts';
import type { Action } from './action.ts';
import { conditionsSet, regionEdit } from './actions/conditions.ts';
import { disagree } from './actions/disagree.ts';
import { filterApprove, filtersSet } from './actions/filters.ts';
import { interviewSet } from './actions/interview.ts';
import { mapDelete, mapFill, mapSet } from './actions/map.ts';
import { placeSet } from './actions/place.ts';
import { recheck } from './actions/recheck.ts';
import { requirementsMark, requirementsSet } from './actions/requirements.ts';
import { resumeBuild } from './actions/resume-build.ts';
import { resumeStyleSet } from './actions/resume-style.ts';
import { roleSet } from './actions/role.ts';
import { messageRulesSet, resumeRulesSet } from './actions/rules.ts';
import { settings } from './actions/settings.ts';
import { storySet } from './actions/story.ts';

/** Все действия агента. Порядок — тот, в котором их видит модель. */
export const ACTIONS: Record<AgentActionType, Action> = {
  settings,
  disagree,
  recheck,
  map_set: mapSet,
  map_delete: mapDelete,
  story_set: storySet,
  place_set: placeSet,
  filters_set: filtersSet,
  filter_approve: filterApprove,
  interview_set: interviewSet,
  conditions_set: conditionsSet,
  region_edit: regionEdit,
  role_set: roleSet,
  resume_rules_set: resumeRulesSet,
  message_rules_set: messageRulesSet,
  resume_style_set: resumeStyleSet,
  resume_build: resumeBuild,
  map_fill: mapFill,
  requirements_set: requirementsSet,
  requirements_mark: requirementsMark,
};

const typesOf = (...modes: Action['mode'][]): AgentActionType[] =>
  Object.keys(ACTIONS).flatMap((key) => {
    const type = oneOf(AGENT_ACTIONS, key);
    return type && modes.includes(ACTIONS[type].mode) ? [type] : [];
  });

export const GENERAL = typesOf('immediate', 'confirm');
export const IMMEDIATE = typesOf('immediate');
export const CONFIRMED = typesOf('confirm');

/** Как отменить правку из журнала; вид незнакомый или отменять нечего — `null`. */
export function undoOf(kind: string): Action['undo'] {
  const type = oneOf(AGENT_ACTIONS, kind);
  return type && ACTIONS[type].undo;
}
