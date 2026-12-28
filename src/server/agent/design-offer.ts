import * as repo from '../repo.ts';
import { analyzeDesign } from '../resume-design.ts';
import type { FoundContacts } from '../resume-file.ts';
import type { Upload } from '../resume-upload.ts';
import { STYLE_KEYS, styleOf } from '../../shared/resume-style.ts';
import type { AgentDeps } from './action.ts';
import { getConversation } from './conversation.ts';
import { handleActions } from './proposals.ts';

export async function offerDesign(deps: AgentDeps, upload: Upload, contacts: Partial<FoundContacts>[]): Promise<void> {
  const { db } = deps;
  const design = upload.kind === 'pdf' ? await analyzeDesign(deps, { path: upload.path, fileName: upload.fileName, contacts }) : null;
  if (!design) return;
  const now = styleOf(repo.getSettings(db).resumeStyle);
  const { awaiting, messages } = getConversation(db, null);
  const undecided = messages.flatMap((m) => m.proposals).filter((p) => awaiting.includes(p.id));
  if (STYLE_KEYS.every((key) => (design.style[key] ?? now[key]) === now[key]) || undecided.some((p) => p.type !== 'resume_style_set')) return;
  const convId = repo.openConversation(db, null);
  const offer = { op: 'propose', type: 'resume_style_set', proposal: null, summary: 'Оформление резюме', params_json: JSON.stringify(design.style) };
  const data = await handleActions(deps, { convId, vacancyId: null }, [offer]);
  repo.addMessage(db, convId, 'agent', `Посмотрел, как оформлено ваше резюме. ${design.notes} Собирать резюме под вакансии в таком же виде?`.replace(/\s+/g, ' '), data);
}
