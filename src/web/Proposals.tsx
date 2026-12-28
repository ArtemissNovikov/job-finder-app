import { useState } from 'react';
import { headline } from '../shared/text.ts';
import type { AgentProposal, Conversation } from '../shared/types.ts';

const LINE_MAX = 200;

function Line({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= LINE_MAX) return <>{text}</>;
  return (
    <>
      {open ? text : `${text.slice(0, LINE_MAX)}…`}{' '}
      <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Свернуть' : 'Показать полностью'}
      </button>
    </>
  );
}

function Lines({ detail }: { detail: string }) {
  const lines = detail.split('\n').slice(1);
  if (!lines.length) return null;
  return (
    <ul className="detail-lines">
      {lines.map((line, i) => (
        <li key={i}>
          <Line text={line} />
        </li>
      ))}
    </ul>
  );
}

export function Applied({ detail }: { detail: string }) {
  if (!detail.includes('\n')) return <>{detail}</>;
  return (
    <details className="detail">
      <summary>{headline(detail)}</summary>
      <Lines detail={detail} />
    </details>
  );
}

export function awaitingOf(conversation: Conversation | null): AgentProposal[] {
  if (!conversation) return [];
  return conversation.messages.flatMap((m) => m.proposals).filter((p) => conversation.awaiting.includes(p.id));
}

export const lastShown = (conversation: Conversation | null): number => Math.max(0, ...(conversation?.messages ?? []).map((m) => m.id));

interface ProposalListProps {
  proposals: AgentProposal[];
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
          <span>
            <span className="proposal-no">{p.id}.</span> {headline(p.detail)}
            <Lines detail={p.detail} />
          </span>
          {several && awaiting.includes(p) && (
            <button type="button" disabled={busy} aria-label={`Да: ${headline(p.detail)}`} title="Записать только это" onClick={() => onYes([p])}>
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
