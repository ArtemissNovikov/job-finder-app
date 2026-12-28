import type { Db } from '../db.ts';
import { settingsForAgent } from '../agent-settings.ts';
import { readStructured, runClaude } from '../analysis/claude.ts';
import { failureText } from '../analysis/types.ts';
import * as applications from '../applications.ts';
import { ActionError } from '../applications.ts';
import { connectedSources } from '../filters.ts';
import * as review from '../interview-review.ts';
import { log } from '../log.ts';
import { getStoriesDoc, listProximityMap, renderProximityMap } from '../profile.ts';
import * as repo from '../repo.ts';
import { getDesign } from '../resume-design.ts';
import * as resume from '../resume.ts';
import { styleOf } from '../../shared/resume-style.ts';
import { roleForAgent } from '../../shared/role.ts';
import { shortTime } from '../../shared/time.ts';
import type { Conversation } from '../../shared/types.ts';
import type { AgentDeps } from './action.ts';
import { applicationsContext, filterPlacesContext, filtersContext, hirifyContext, nextStoryCode, nowContext, regionsContext, vacancyContext } from './contexts.ts';
import { getConversation, isInterrupted, readAnswer, renderConversation, whileAnswering } from './conversation.ts';
import { INSTRUCTIONS, schemaFor } from './prompt.ts';
import { agreedTo, confirmProposals, handleActions } from './proposals.ts';
import { GENERAL } from './registry.ts';

export type SendOutcome = { kind: 'ok'; conversation: Conversation } | { kind: 'limit'; message: string; conversation: Conversation };

export async function sendMessage(deps: AgentDeps, vacancyId: number | null, text: string, seen = Infinity): Promise<SendOutcome> {
  const { db } = deps;
  if (vacancyId !== null) applications.getCard(db, vacancyId);
  const convId = repo.openConversation(db, vacancyId);
  const agreed = agreedTo(db, convId, text, seen);
  if (agreed.length) return { kind: 'ok', conversation: await confirmProposals(deps, vacancyId, agreed, { said: text.trim() }) };
  repo.addMessage(db, convId, 'user', text.trim());
  return respond(deps, vacancyId, convId);
}

export async function retryMessage(deps: AgentDeps, vacancyId: number | null): Promise<SendOutcome> {
  const { db } = deps;
  const convId = repo.findConversation(db, vacancyId);
  if (convId === null || !isInterrupted(db, convId)) throw new ActionError('отвечать не на что: последняя реплика уже с ответом или агент ещё отвечает');
  return respond(deps, vacancyId, convId);
}

async function respond(deps: AgentDeps, vacancyId: number | null, convId: number): Promise<SendOutcome> {
  const limit = await whileAnswering(deps.db, convId, () => answer(deps, vacancyId, convId));
  const conversation = getConversation(deps.db, vacancyId);
  return limit === null ? { kind: 'ok', conversation } : { kind: 'limit', message: limit, conversation };
}

async function answer(deps: AgentDeps, vacancyId: number | null, convId: number): Promise<string | null> {
  const { db } = deps;
  const pause = repo.getWorkerState(db).pause;
  if (pause?.reason === 'limit' && (!pause.resetAt || Date.parse(pause.resetAt) > Date.now())) {
    const when = pause.resetAt ? `сбросится в ${shortTime(new Date(pause.resetAt))}` : 'время сброса неизвестно';
    const message = `Лимит подписки исчерпан, ${when}. Реплика сохранена — отправьте её снова после сброса.`;
    repo.addMessage(db, convId, 'app', message);
    return message;
  }

  const history = repo.storedMessages(db, convId);
  const talkAboutHirify = history.some((m) => /hirify|харифа|хирифа|поиск|фильтр|выдач/i.test(m.text));
  const hirify = await hirifyContext(deps, talkAboutHirify);
  const settings = repo.getSettings(db);
  const stories = getStoriesDoc(db);
  const design = getDesign(db);

  const system = [
    INSTRUCTIONS,
    `<proximity_map>\n${renderProximityMap(listProximityMap(db))}\n</proximity_map>`,
    `<stories next_code="${nextStoryCode(stories)}">\n${stories}\n</stories>`,
    `<settings>\n${settingsForAgent(settings)}\n</settings>`,
    `<conditions>\n${JSON.stringify(settings.conditions)}\n</conditions>`,
    `<regions>\n${regionsContext(settings.conditions)}\n</regions>`,
    `<role>\n${JSON.stringify(roleForAgent(settings.role))}\n</role>`,
    `<resume_rules>\n${JSON.stringify(settings.resumeRules)}\n</resume_rules>`,
    `<message_rules>\n${JSON.stringify(settings.messageRules)}\n</message_rules>`,
    `<resume_style>\n${JSON.stringify(styleOf(settings.resumeStyle))}${settings.resumeStyle ? '' : ' (не выбрано — действует «Классическое»)'}\n</resume_style>`,
    design ? `<resume_design>\n${JSON.stringify({ style: design.style, notes: design.notes })}\n</resume_design>` : '',
    `<applications>\n${applicationsContext(db, settings.timeZone) || 'активных откликов нет'}\n</applications>`,
    `<filters>\n${filtersContext(settings, connectedSources(db), deps.filterNumbers)}\n</filters>`,
    `<filter_places>\n${filterPlacesContext()}\n</filter_places>`,
    hirify.hasKey && hirify.error ? `<hirify_error>${hirify.error}</hirify_error>` : '',
    hirify.guide ? `<hirify_filter_guide>\n${hirify.guide}\n</hirify_filter_guide>` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const reviews = vacancyId !== null ? review.describeForAgent(db, vacancyId) : '';
  const prompt = [
    vacancyId !== null ? vacancyContext(db, vacancyId) : 'Разговор в настройках — без вакансии.',
    vacancyId !== null ? `<resume>\n${resume.describeForAgent(db, vacancyId)}\n</resume>` : '',
    vacancyId !== null && reviews ? `<interview_reviews>\n${reviews}\n</interview_reviews>` : '',
    `<now>${nowContext(settings.timeZone)}</now>`,
    `<conversation>\n${renderConversation(history.slice(-settings.agentHistoryLimit))}\n</conversation>`,
    'Ответь на последнюю реплику соискателя.',
  ].join('\n\n');

  const run = await (deps.run ?? runClaude)({
    command: deps.command ?? 'claude',
    sandboxDir: deps.sandboxDir,
    timeoutMs: 300_000,
    systemPrompt: system,
    schema: schemaFor(GENERAL),
    settings: { claudeModel: settings.agentModel, claudeEffort: settings.agentEffort },
    prompt,
    label: { kind: 'agent', vacancyId },
  });
  const read = run.kind === 'ok' ? readStructured(run.stdout) : run;
  if (read.kind === 'limit') {
    const message = `Лимит подписки исчерпан${read.resetAt ? `, сбросится в ${shortTime(read.resetAt)}` : ''}. Реплика сохранена — отправьте её снова после сброса.`;
    repo.addMessage(db, convId, 'app', message);
    return message;
  }
  if (read.kind !== 'ok') {
    log('warn', `агент настройки: ${read.message}`);
    repo.addMessage(db, convId, 'app', `Агент не ответил: ${failureText(read)}`);
    return null;
  }

  const { reply, actions } = readAnswer(read.output);
  const data = await handleActions(deps, { convId, vacancyId }, actions);
  repo.addMessage(db, convId, 'agent', reply, data);
  return null;
}

export function sttSources(db: Db): string[] {
  return [listProximityMap(db).map((e) => `${e.subject} ${e.evidence ?? ''} ${e.aliases ?? ''}`).join('\n'), getStoriesDoc(db)];
}
