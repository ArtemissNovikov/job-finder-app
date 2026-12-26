import type { Db } from '../db.ts';
import { ActionError } from '../applications.ts';
import { approveAtOnce, approveShown, awaitingProposals, isYes } from '../approval.ts';
import type { Approved, Shown } from '../approval.ts';
import { log } from '../log.ts';
import * as repo from '../repo.ts';
import { HirifyError } from '../sources/hirify.ts';
import { isRecord, oneOf } from '../../shared/read.ts';
import { plural } from '../../shared/text.ts';
import { RECHECK_STATUSES } from '../../shared/types.ts';
import type { AgentActionType, AgentProposal, Conversation } from '../../shared/types.ts';
import { ActionFailure } from './action.ts';
import type { AgentDeps, Context, Params, Talk } from './action.ts';
import { getConversation } from './conversation.ts';
import type { ModelAction } from './conversation.ts';
import { OPS } from './prompt.ts';
import { ACTIONS, GENERAL, IMMEDIATE } from './registry.ts';

function readParams(json: string): Params | null {
  try {
    const params: unknown = JSON.parse(json || '{}');
    return isRecord(params) ? params : null;
  } catch {
    return null;
  }
}

export async function handleActions(
  deps: AgentDeps,
  talk: Talk,
  actions: ModelAction[],
  { allowed = GENERAL, immediate = IMMEDIATE }: { allowed?: AgentActionType[]; immediate?: AgentActionType[] } = {},
): Promise<repo.MessageData> {
  const ctx = { ...deps, ...talk };
  const history = repo.storedMessages(deps.db, talk.convId).map((m) => m.data);
  const awaiting = awaitingProposals(history).map((p) => p.id);
  const proposals: AgentProposal[] = [];
  const withdrawn: number[] = [];
  const results = emptyResults();
  let nextId = nextProposalId(history);

  for (const action of actions) {
    const type = oneOf(allowed, action.type);
    if (!type) {
      results.errors.push(`неизвестное действие ${action.type}`);
      continue;
    }
    const op = oneOf(OPS, action.op);
    if (!op) {
      results.errors.push(`${type}: неизвестная операция «${action.op}»`);
      continue;
    }
    const earlier = awaiting.find((id) => id === action.proposal);
    if (op === 'withdraw') {
      if (earlier === undefined) results.errors.push(`снять нечего: предложение ${action.proposal ?? 'без номера'} уже не ждёт «Да»`);
      else withdrawn.push(earlier);
      continue;
    }
    const params = readParams(action.params_json);
    if (!params) {
      results.errors.push(`${type}: параметры не JSON-объект`);
      continue;
    }
    const summary = action.summary.trim() || type;
    try {
      const detail = ACTIONS[type].describe(ctx, params);
      const approved = op === 'do' ? approveAtOnce({ type, params, detail }, immediate) : null;
      if (approved) await carryOut(ctx, approved, results);
      else proposals.push({ id: nextId++, type, summary, detail, params, ...(earlier === undefined ? {} : { replaces: earlier }) });
    } catch (error) {
      results.errors.push(`${summary}: ${failureText(type, error)}`);
    }
  }
  return { ...messageData(deps.db, talk, proposals, results), withdrawn };
}

interface Results {
  applied: repo.Applied[];
  errors: string[];
  mapSubjects: string[];
}

const emptyResults = (): Results => ({ applied: [], errors: [], mapSubjects: [] });
const nextProposalId = (history: repo.MessageData[]): number => Math.max(0, ...history.flatMap((m) => m.proposals ?? []).map((p) => p.id)) + 1;

async function carryOut(ctx: Context, approved: Approved, results: Results): Promise<void> {
  const { type, proposalId } = approved;
  const { editId, summary, mapSubjects, warning } = await ACTIONS[type].perform(ctx, approved);
  results.applied.push({ editId, type, summary, proposalId });
  results.mapSubjects.push(...mapSubjects);
  if (warning) results.errors.push(warning);
}

function failureText(type: AgentActionType, error: unknown): string {
  if (error instanceof ActionFailure) return error.message;
  log('warn', `агент настройки: действие ${type} не выполнено`, error);
  return error instanceof HirifyError ? `hirify: ${error.message}` : String(error);
}

function messageData(db: Db, { vacancyId }: Talk, proposals: AgentProposal[], { applied, errors, mapSubjects }: Results): repo.MessageData {
  if (!mapSubjects.length) return { proposals, applied, errors, recheck: null };
  const others = affectedBy(db, mapSubjects).filter((id) => id !== vacancyId);
  const ids = [...(vacancyId !== null && recheckable(db, vacancyId) ? [vacancyId] : []), ...others];
  const text = others.length
    ? `Изменённая запись участвовала в разборе ещё ${others.length} ${plural(others.length, 'вакансии', 'вакансий', 'вакансий')}`
    : 'Карта изменилась — вердикт этой вакансии мог устареть';
  return { proposals, applied, errors, recheck: ids.length ? { vacancyIds: ids, text } : null };
}

function affectedBy(db: Db, subjects: string[]): number[] {
  const wanted = new Set(subjects.map((s) => s.toLowerCase()));
  return repo
    .listVacancies(db, RECHECK_STATUSES)
    .filter((v) => v.reasons.some((r) => r.mapEntry && wanted.has(r.mapEntry.toLowerCase())))
    .map((v) => v.id);
}

/** Текущая вакансия перепроверяется, только если она «К решению» или «Отсеяна». */
function recheckable(db: Db, vacancyId: number): boolean {
  const v = repo.vacancyHead(db, vacancyId);
  return !!v && RECHECK_STATUSES.includes(v.status);
}

/** Согласие словами — то же, что кнопка под последним ответом: предложений в нём нет — «да» отвечает на что-то другое. */
export function agreedTo(db: Db, convId: number, text: string): AgentProposal[] {
  if (!isYes(text)) return [];
  const history = repo.storedMessages(db, convId);
  const last = history.findLast((m) => m.role === 'agent')?.data.proposals ?? [];
  const awaiting = awaitingProposals(history.map((m) => m.data));
  return awaiting.some((p) => last.some((l) => l.id === p.id)) ? awaiting : [];
}

const confirming = new Set<number>();

/** «Да» на показанные предложения: записывает приложение, модель не вызывается (ADR 0012, «„Да“ — без модели»). */
export async function confirmProposals(deps: AgentDeps, vacancyId: number | null, shown: Shown[], { scope = null, said }: { scope?: string | null; said?: string } = {}): Promise<Conversation> {
  const { db } = deps;
  const convId = repo.findConversation(db, vacancyId, scope);
  if (convId !== null && confirming.has(convId)) throw new ActionError('предложение уже записывается — подождите');
  const history = repo.storedMessages(db, convId).map((m) => m.data);
  const awaiting = awaitingProposals(history);
  const agreed = awaiting.filter((p) => shown.some((s) => s.id === p.id && s.detail === p.detail));
  if (convId === null || !agreed.length || agreed.length !== shown.length) throw new ActionError('это предложение больше не ждёт «Да» — посмотрите последние сообщения');

  confirming.add(convId);
  try {
    const ctx = { ...deps, convId, vacancyId };
    repo.addMessage(db, convId, 'user', said ?? (agreed.length < awaiting.length ? `Да — ${agreed.map((p) => p.id).join(', ')}` : 'Да'));
    const again: AgentProposal[] = [];
    const results = emptyResults();
    for (const proposal of agreed) {
      try {
        const detail = ACTIONS[proposal.type].describe(ctx, proposal.params);
        const approved = approveShown(proposal, detail);
        if (approved) await carryOut(ctx, approved, results);
        else again.push({ ...proposal, id: nextProposalId(history) + again.length, detail, replaces: proposal.id });
      } catch (error) {
        results.errors.push(`${proposal.detail}: ${failureText(proposal.type, error)}`);
      }
    }
    const reply = [
      results.applied.length ? 'Записал.' : null,
      again.length ? 'С тех пор данные изменились — проверьте ещё раз, что будет записано.' : null,
    ].filter(Boolean);
    repo.addMessage(db, convId, 'agent', reply.join(' ') || 'Не записал.', messageData(db, ctx, again, results));
  } finally {
    confirming.delete(convId);
  }
  return getConversation(db, vacancyId, scope);
}
