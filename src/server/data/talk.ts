import type { Db } from '../db.ts';
import { AGENT_ACTIONS } from '../../shared/types.ts';
import type { AgentApplied, AgentProposal, ChatMessage } from '../../shared/types.ts';
import { isRecord, numberOrNull, oneOf, readable, record, strings } from '../../shared/read.ts';
import { all, choice, json, now, number, one, readAll, run, text } from './sql.ts';

export type Applied = Omit<AgentApplied, 'undone'> & { proposalId?: number | null };

export interface MessageData {
  seen?: boolean;
  proposals?: AgentProposal[];
  applied?: Applied[];
  withdrawn?: number[];
  errors?: string[];
  recheck?: { vacancyIds: number[]; text: string } | null;
}

export interface StoredMessage {
  id: number;
  role: ChatMessage['role'];
  text: string;
  data: MessageData;
  createdAt: string;
}

function readProposal(value: unknown): AgentProposal | null {
  const p = record(value);
  const type = oneOf(AGENT_ACTIONS, p.type);
  if (typeof p.id !== 'number' || !type || typeof p.summary !== 'string' || typeof p.detail !== 'string') return null;
  return { id: p.id, type, summary: p.summary, detail: p.detail, params: record(p.params), ...(typeof p.replaces === 'number' ? { replaces: p.replaces } : {}) };
}

function readApplied(value: unknown): Applied | null {
  const a = record(value);
  const type = oneOf(AGENT_ACTIONS, a.type);
  if (!type || typeof a.summary !== 'string') return null;
  return { editId: numberOrNull(a.editId), type, summary: a.summary, ...('proposalId' in a ? { proposalId: numberOrNull(a.proposalId) } : {}) };
}

function readMessageData(value: unknown): MessageData {
  const d = record(value);
  return {
    ...(typeof d.seen === 'boolean' ? { seen: d.seen } : {}),
    proposals: readable(d.proposals, readProposal),
    applied: readable(d.applied, readApplied),
    withdrawn: readable(d.withdrawn, numberOrNull),
    errors: strings(d.errors),
    recheck: isRecord(d.recheck) && typeof d.recheck.text === 'string' ? { vacancyIds: readable(d.recheck.vacancyIds, numberOrNull), text: d.recheck.text } : null,
  };
}

const ROLES: ChatMessage['role'][] = ['user', 'agent', 'app', 'event'];

export const stepScope = (step: string) => `onboarding:${step}`;

/** Разговор о вакансии, шага настройки (`scope`) или общий. */
export function findConversation(db: Db, vacancyId: number | null, scope: string | null = null): number | null {
  const row =
    scope !== null
      ? one(db, 'SELECT id FROM conversations WHERE scope = ?', scope)
      : vacancyId === null
        ? one(db, 'SELECT id FROM conversations WHERE vacancy_id IS NULL AND scope IS NULL')
        : one(db, 'SELECT id FROM conversations WHERE vacancy_id = ?', vacancyId);
  return row ? number(row, 'id') : null;
}

export function openConversation(db: Db, vacancyId: number | null, scope: string | null = null): number {
  const found = findConversation(db, vacancyId, scope);
  if (found !== null) return found;
  const at = now();
  return run(db, 'INSERT INTO conversations (vacancy_id, scope, created_at, updated_at) VALUES (?, ?, ?, ?)', scope === null ? vacancyId : null, scope, at, at).id;
}

export function addMessage(db: Db, conversationId: number, role: ChatMessage['role'], message: string, data: MessageData | null = null): void {
  const at = now();
  run(
    db,
    'INSERT INTO conversation_messages (conversation_id, role, text, data_json, created_at) VALUES (?, ?, ?, ?, ?)',
    conversationId,
    role,
    message,
    data ? JSON.stringify(data) : null,
    at,
  );
  run(db, 'UPDATE conversations SET updated_at = ? WHERE id = ?', at, conversationId);
}

export function storedMessages(db: Db, conversationId: number | null): StoredMessage[] {
  if (conversationId === null) return [];
  const rows = all(db, 'SELECT id, role, text, data_json, created_at FROM conversation_messages WHERE conversation_id = ? ORDER BY id', conversationId);
  return readAll(rows, (row) => ({
    id: number(row, 'id'),
    role: choice(row, 'role', ROLES),
    text: text(row, 'text'),
    data: readMessageData(json(row, 'data_json')),
    createdAt: text(row, 'created_at'),
  }));
}

export function clearMessages(db: Db, conversationId: number): void {
  run(db, 'DELETE FROM conversation_messages WHERE conversation_id = ?', conversationId);
}

export function markEventsSeen(db: Db, conversationId: number): void {
  run(
    db,
    "UPDATE conversation_messages SET data_json = json_set(COALESCE(data_json, '{}'), '$.seen', json('true')) WHERE conversation_id = ? AND role = 'event'",
    conversationId,
  );
}
