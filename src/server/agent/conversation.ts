import type { Db } from '../db.ts';
import { awaitingProposals } from '../approval.ts';
import * as repo from '../repo.ts';
import type { Conversation } from '../../shared/types.ts';
import { record, text } from '../../shared/read.ts';
import { headline } from '../../shared/text.ts';

const answering = new WeakMap<Db, Set<{ convId: number }>>();

export async function whileAnswering<T>(db: Db, convId: number, work: () => Promise<T>): Promise<T> {
  const open = answering.get(db) ?? new Set();
  const turn = { convId };
  answering.set(db, open.add(turn));
  try {
    return await work();
  } finally {
    open.delete(turn);
  }
}

export const isBusy = (db: Db): boolean => (answering.get(db)?.size ?? 0) > 0;

const isAnswering = (db: Db, convId: number | null): boolean => [...(answering.get(db) ?? [])].some((turn) => turn.convId === convId);

export function isInterrupted(db: Db, convId: number | null): boolean {
  return convId !== null && !isAnswering(db, convId) && repo.storedMessages(db, convId).at(-1)?.role === 'user';
}

export function getConversation(db: Db, vacancyId: number | null, scope: string | null = null): Conversation {
  const convId = repo.findConversation(db, vacancyId, scope);
  const messages = repo.storedMessages(db, convId);
  const undone = repo.undoneEdits(db);
  return {
    vacancyId,
    historyLimit: repo.getSettings(db).agentHistoryLimit,
    interrupted: isInterrupted(db, convId),
    answering: isAnswering(db, convId),
    awaiting: awaitingProposals(messages.map((m) => m.data)).map((p) => p.id),
    messages: messages.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      proposals: m.data.proposals ?? [],
      applied: (m.data.applied ?? []).map(({ editId, type, summary }) => ({ editId, type, summary, undone: editId !== null && undone.has(editId) })),
      errors: m.data.errors ?? [],
      recheck: m.data.recheck ?? null,
      createdAt: m.createdAt,
    })),
  };
}

export function clearConversation(db: Db, vacancyId: number | null): void {
  const id = repo.findConversation(db, vacancyId);
  if (id !== null) repo.clearMessages(db, id);
}

export function renderConversation(messages: repo.StoredMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    const who = m.role === 'user' ? 'соискатель' : m.role === 'agent' ? 'агент' : m.role === 'event' ? 'событие' : 'приложение';
    lines.push(`[${who}] ${m.text}`);
    for (const p of m.data.proposals ?? []) lines.push(`  (предложение ${p.id}, ${p.type}: ${headline(p.detail)}; params: ${JSON.stringify(p.params)})`);
    for (const a of m.data.applied ?? []) lines.push(`  (применено${a.proposalId ? ` предложение ${a.proposalId}` : ''}: ${headline(a.summary)})`);
    for (const id of m.data.withdrawn ?? []) lines.push(`  (снято предложение ${id})`);
    for (const e of m.data.errors ?? []) lines.push(`  (не выполнено: ${e})`);
    if (m.data.recheck) lines.push(`  (приложение: ${m.data.recheck.text}; номера вакансий: ${m.data.recheck.vacancyIds.join(', ')})`);
  }
  return lines.join('\n');
}

export interface ModelAction {
  op: string;
  type: string;
  proposal: number | null;
  summary: string;
  params_json: string;
}

export function readAnswer(output: unknown): { reply: string; actions: ModelAction[] } {
  const { reply, actions } = record(output);
  return { reply: text(reply).trim() || '…', actions: Array.isArray(actions) ? actions.map(readAction) : [] };
}

function readAction(value: unknown): ModelAction {
  const a = record(value);
  return {
    op: text(a.op),
    type: text(a.type),
    proposal: typeof a.proposal === 'number' ? a.proposal : null,
    summary: text(a.summary),
    params_json: typeof a.params_json === 'string' ? a.params_json : JSON.stringify(a.params_json ?? {}),
  };
}
