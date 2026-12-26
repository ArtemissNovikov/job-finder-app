import type { AgentProposal, Conversation } from '../shared/types.ts';

export function awaitingOf(conversation: Conversation | null): AgentProposal[] {
  if (!conversation) return [];
  return conversation.messages.flatMap((m) => m.proposals).filter((p) => conversation.awaiting.includes(p.id));
}

interface ProposalListProps {
  proposals: AgentProposal[];
  /** Все предложения разговора, которые ждут «Да»: «Да, всё» под последними записывает и ждущие выше. */
  awaiting: AgentProposal[];
  busy: boolean;
  onYes: (agreed: AgentProposal[]) => void;
}

export function ProposalList({ proposals, awaiting, busy, onYes }: ProposalListProps) {
  const several = awaiting.length > 1;
  const last = awaiting.at(-1);
  return (
    <>
      {proposals.map((p) => (
        <div key={p.id} className="proposal-line">
          {/* Номер — чтобы поправить словами: «седьмое убери» (08 ON-10). */}
          <span>
            <span className="proposal-no">{p.id}.</span> {p.detail}
          </span>
          {several && awaiting.includes(p) && (
            <button type="button" disabled={busy} aria-label={`Да: ${p.detail}`} title="Записать только это" onClick={() => onYes([p])}>
              Да
            </button>
          )}
        </div>
      ))}
      {last && proposals.includes(last) && (
        <button type="button" className="primary proposal-yes" disabled={busy} onClick={() => onYes(awaiting)}>
          {several ? `Да, всё · ${awaiting.length}` : 'Да'}
        </button>
      )}
    </>
  );
}
