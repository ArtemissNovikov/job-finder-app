/** Агент приложения для остального кода; сам он — в `agent/`: одно действие — одно описание в `agent/actions/`. */
export type { AgentDeps } from './agent/action.ts';
export { filtersContext } from './agent/contexts.ts';
export { clearConversation, getConversation } from './agent/conversation.ts';
export { undoEdit } from './agent/edits.ts';
export { FILTER_RULES } from './agent/prompt.ts';
export { agreedTo, confirmProposals, handleActions } from './agent/proposals.ts';
export { sendMessage, sttSources } from './agent/talk.ts';
export { listEdits } from './repo.ts';
