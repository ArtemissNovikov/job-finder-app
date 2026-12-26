import type { AgentActionType, AgentProposal } from '../shared/types.ts';

const approved: unique symbol = Symbol('approved');

/** Разрешение записать правку. Создаётся только здесь: символ наружу не отдаётся (ADR 0012, «„Да“ — без модели»). */
export interface Approved {
  readonly [approved]: true;
  readonly type: AgentActionType;
  readonly params: Record<string, unknown>;
  readonly detail: string;
  readonly proposalId: number | null;
}

type Action = Pick<AgentProposal, 'type' | 'params' | 'detail'>;

export function approveAtOnce({ type, params, detail }: Action, allowed: readonly AgentActionType[]): Approved | null {
  return allowed.includes(type) ? { [approved]: true, type, params, detail, proposalId: null } : null;
}

/** `now` — что эта же правка изменила бы сейчас. Не совпало с показанным — человек соглашался на другое. */
export function approveShown({ id, type, params, detail }: AgentProposal, now: string): Approved | null {
  return now === detail ? { [approved]: true, type, params, detail, proposalId: id } : null;
}

/** Предложение, каким человек видел его на экране. */
export type Shown = Pick<AgentProposal, 'id' | 'detail'>;

export function readShown(value: unknown): Shown[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null || !('id' in item) || !('detail' in item)) return [];
    const { id, detail } = item;
    return typeof id === 'number' && typeof detail === 'string' ? [{ id, detail }] : [];
  });
}

interface Turn {
  proposals?: AgentProposal[];
  applied?: { type: AgentActionType; proposalId?: number | null }[];
  withdrawn?: number[];
}

/** Предложения, которые ещё ждут «Да»: новый набор закрывает прежний, поправленное — только то, которое заменяет. */
export function awaitingProposals(history: Turn[]): AgentProposal[] {
  return history.reduce<AgentProposal[]>((open, { proposals = [], applied = [], withdrawn = [] }) => {
    const left = open.filter((p) => !withdrawn.includes(p.id) && !applied.some((a) => (a.proposalId ? a.proposalId === p.id : a.type === p.type)));
    if (!proposals.length) return left;
    const replaced = proposals.flatMap((p) => p.replaces ?? []);
    return replaced.length ? [...left.filter((p) => !replaced.includes(p.id)), ...proposals] : proposals;
  }, []);
}

const YES = new Set(['да', 'ага', 'давай', 'давайте', 'ок', 'окей', 'ok', 'согласен', 'согласна', 'применяй', 'применяйте', 'записывай', 'записывайте', 'подтверждаю']);
const FILLER = new Set(['все', 'верно', 'правильно', 'спасибо', 'пожалуйста']);

/** Согласие без условий: любое другое слово — уже реплика для агента. */
export function isYes(text: string): boolean {
  if (text.includes('?')) return false;
  const words = text.toLowerCase().replaceAll('ё', 'е').split(/[\s.,!…]+/).filter(Boolean);
  return words.some((w) => YES.has(w)) && words.every((w) => YES.has(w) || FILLER.has(w));
}
