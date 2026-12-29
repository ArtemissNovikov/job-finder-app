import { DEFAULT_CONDITIONS } from './conditions.ts';
import type { Conditions } from './conditions.ts';
import { DEFAULT_ONBOARDING } from './setup.ts';
import type { Onboarding, ResumeContacts, ResumeFileInfo } from './setup.ts';
import type { Filter } from './filters.ts';
import { DEFAULT_ROLE } from './role.ts';
import type { Role } from './role.ts';
import type { ResumeHeader } from './resume.ts';
import type { ResumeStyle } from './resume-style.ts';
import { oneOf } from './read.ts';

export const VERDICTS = ['ok', 'caveats', 'no'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const VERDICT_LABEL: Record<Verdict, string> = {
  ok: 'Подходит',
  caveats: 'Подходит с оговорками',
  no: 'Не подходит',
};

const FORMER_VERDICT = new Map<string, Verdict>([['match', 'ok'], ['weak_gap', 'caveats'], ['strong_gap', 'no'], ['stop', 'no']]);

export function toVerdict(value: unknown): Verdict | null {
  if (typeof value !== 'string') return null;
  return oneOf(VERDICTS, value) ?? FORMER_VERDICT.get(value) ?? null;
}

export function isPositiveVerdict(verdict: Verdict | null | undefined): boolean {
  return verdict === 'ok' || verdict === 'caveats';
}

export function standingVerdict(row: Pick<VacancyRow, 'verdict' | 'userVerdict'>): Verdict | null {
  return row.userVerdict ?? row.verdict;
}

export function companyLabel({ company, client }: Pick<VacancyRow, 'company' | 'client'>): string | null {
  if (!client || client === company) return company;
  return `${company ?? 'Агентство'} · для ${client}`;
}

export const STATUSES = ['new', 'to_decide', 'rejected', 'skipped', 'applied', 'ignored', 'reply', 'screen', 'tech', 'fit', 'offer', 'declined'] as const;
export type VacancyStatus = (typeof STATUSES)[number];

export const STATUS_LABEL: Record<VacancyStatus, string> = {
  new: 'Новая',
  to_decide: 'К решению',
  rejected: 'Отсеяна',
  skipped: 'Пропущена',
  applied: 'Отклик',
  ignored: 'Игнор',
  reply: 'Ответ рекрутера',
  screen: 'Первичное интервью',
  tech: 'Техническое интервью',
  fit: 'Фит-интервью',
  offer: 'Оффер',
  declined: 'Отказ',
};

export function verdictStatus(verdict: Verdict): 'to_decide' | 'rejected' {
  return isPositiveVerdict(verdict) ? 'to_decide' : 'rejected';
}

export const RECHECK_STATUSES: VacancyStatus[] = ['to_decide', 'rejected'];

export const ACTIVE_STATUSES: VacancyStatus[] = ['applied', 'ignored', 'reply', 'screen', 'tech', 'fit'];
export const FINISHED_STATUSES: VacancyStatus[] = ['offer', 'declined'];
export const AFTER_APPLY_STATUSES: VacancyStatus[] = [...ACTIVE_STATUSES, ...FINISHED_STATUSES];

export const CHANNELS = ['direct', 'agency'] as const;
export type Channel = (typeof CHANNELS)[number];
export const CHANNEL_LABEL: Record<Channel, string> = {
  direct: 'работодатель',
  agency: 'агентство',
};

export const CONTACT_TYPES = ['telegram', 'linkedin', 'email', 'phone', 'other'] as const;
export type ContactType = (typeof CONTACT_TYPES)[number];
export const CONTACT_TYPE_LABEL: Record<ContactType, string> = {
  telegram: 'Telegram',
  linkedin: 'LinkedIn',
  email: 'Email',
  phone: 'Телефон',
  other: 'Другое',
};

export interface Contact {
  id: number;
  type: ContactType;
  value: string;
  name: string | null;
  createdAt: string;
}

export const MESSAGE_FORMATS = ['email', 'telegram', 'linkedin', 'site'] as const;
export type MessageFormat = (typeof MESSAGE_FORMATS)[number];
export const MESSAGE_FORMAT_LABEL: Record<MessageFormat, string> = {
  email: 'Письмо',
  telegram: 'Telegram',
  linkedin: 'LinkedIn',
  site: 'Поле на сайте',
};

export interface ApplicationMessage {
  format: MessageFormat;
  subject: string | null;
  text: string;
  maxChars: number | null;
  stories: string[];
  gaps: string[];
  updatedAt: string;
}

export interface StatusEvent {
  status: VacancyStatus;
  actor: 'system' | 'user';
  note: string | null;
  at: string;
}

export interface ApplyWarning {
  kind: 'company' | 'contact';
  text: string;
}

export const STALE_REASONS = ['map', 'terms'] as const;
export type StaleReason = (typeof STALE_REASONS)[number];
const STALE_LABEL: Record<StaleReason, string> = { map: 'карта', terms: 'роль или условия' };
export const staleText = (stale: StaleReason[]) => `После разбора изменились: ${stale.map((reason) => STALE_LABEL[reason]).join(', ')} — вердикт мог устареть`;

export interface VacancyCard {
  row: VacancyRow;
  description: string;
  hints: Record<string, unknown> | null;
  details: AnalysisDetails | null;
  contacts: Contact[];
  messages: ApplicationMessage[];
  history: StatusEvent[];
  warnings: ApplyWarning[];
  interviews: Interview[];
  stale: StaleReason[];
  rechecking: boolean;
}

export const EMAIL_KINDS = ['published', 'guessed'] as const;
export const CONFIDENCES = ['high', 'medium', 'low'] as const;

export interface ContactCandidate {
  id: number;
  name: string;
  role: string | null;
  priority: number | null;
  why: string | null;
  linkedinUrl: string | null;
  email: string | null;
  emailKind: (typeof EMAIL_KINDS)[number] | null;
  emailEvidenceUrl: string | null;
  emailPattern: string | null;
  telegram: string | null;
  sourceUrl: string;
  confidence: (typeof CONFIDENCES)[number] | null;
  foundAt: string;
}

export interface CompanyPeople {
  company: string;
  searchedAt: string;
  notes: string | null;
  companyLinkedinUrl: string | null;
  people: ContactCandidate[];
}

export interface ApplicationRow extends VacancyRow {
  contacts: Contact[];
  daysWithoutReply: number | null;
  updatedAt: string;
}

export const REASON_LEVELS = ['refusal', 'caveat', 'covered'] as const;
export type ReasonLevel = (typeof REASON_LEVELS)[number];

export type RefusalKind = 'condition' | 'experience' | 'other_profession';

export interface Reason {
  level: ReasonLevel;
  requirement: string;
  quote: string;
  quoteFound?: boolean;
  mandatory?: boolean;
  kind?: RequirementKind;
  assessment?: Assessment;
  mapEntry?: string | null;
  rationale?: string;
  needsCaveat?: boolean;
  uncounted?: boolean;
}

export const REQUIREMENT_KINDS = ['domain', 'tool', 'skill', 'role', 'condition'] as const;
export type RequirementKind = (typeof REQUIREMENT_KINDS)[number];
export const ASSESSMENTS = ['covered', 'near', 'far', 'other_profession', 'condition'] as const;
export type Assessment = (typeof ASSESSMENTS)[number];

export const ASSESSMENT_LABEL: Record<Assessment, string> = {
  covered: 'есть',
  near: 'близко',
  far: 'далеко',
  other_profession: 'другая профессия',
  condition: 'отказ по условию',
};

export function verdictOf(reasons: Pick<Reason, 'level'>[]): Verdict {
  if (reasons.some((r) => r.level === 'refusal')) return 'no';
  return reasons.some((r) => r.level === 'caveat') ? 'caveats' : 'ok';
}

export function refusalKind(r: Pick<Reason, 'level' | 'assessment'>): RefusalKind | null {
  if (r.level !== 'refusal') return null;
  if (r.assessment === 'other_profession') return 'other_profession';
  return r.assessment === 'far' ? 'experience' : 'condition';
}

export interface VacancyFacts {
  language: string | null;
  roleType: string | null;
  grade: string | null;
  teamLeadRequired: string | null;
  workFormat: string | null;
  country: string | null;
  remoteRestriction: string | null;
  relocation: string | null;
  salary: string | null;
  publisher: string | null;
  agencyClient: string | null;
  contact: string | null;
}

export interface MapProposal {
  subject: string;
  kind: string;
  level: string;
  evidence: string;
}

export interface AnalysisDetails {
  summary: string | null;
  facts: VacancyFacts | null;
  mapProposals: MapProposal[];
  model: string | null;
  effort: string | null;
  durationMs: number | null;
}

export const PROXIMITY_KINDS = ['skill', 'tool', 'domain', 'role'] as const;
export type ProximityKind = (typeof PROXIMITY_KINDS)[number];
export interface StoriesView {
  updatedAt: string | null;
  places: { heading: string; intro: string[]; stories: StoryView[] }[];
  general: { heading: string; items: string[] }[];
}

export interface StoryView {
  code: string;
  title: string;
  short: string | null;
  fields: { label: string; value: string }[];
  bullets: { en: string; ru: string; only: number | null }[];
}

export const PROXIMITY_LEVELS = ['have', 'near', 'far'] as const;
export type ProximityLevel = (typeof PROXIMITY_LEVELS)[number];

export interface ProximityEntry {
  id: number;
  subject: string;
  kind: ProximityKind;
  level: ProximityLevel;
  evidence: string | null;
  aliases: string | null;
  source: 'seeker' | 'agent';
  section: string | null;
  updatedAt: string;
}

export interface VacancyRow {
  id: number;
  title: string;
  company: string | null;
  client: string | null;
  sourceId: string;
  url: string;
  publishedAt: string | null;
  status: VacancyStatus;
  verdict: Verdict | null;
  userVerdict: Verdict | null;
  analysisError: string | null;
  reasons: Reason[];
  copies: number;
  summary: string | null;
  statusOwner: 'system' | 'user';
  seen: boolean;
  channel: Channel | null;
  lastContactAt: string | null;
  working: TaskKind[];
  ready: TaskKind | null;
  interrupted: TaskKind[];
}

export const TASK_KINDS = ['message', 'contacts', 'resume', 'review'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export type WorkKind = TaskKind | 'agent';

export interface DuplicateRow {
  publicationId: number;
  title: string;
  company: string | null;
  sourceId: string;
  url: string;
  reason: string;
  similarity: number | null;
  original: { vacancyId: number; title: string; company: string | null };
}

export interface TitleDroppedRow {
  sourceId: string;
  externalId: string;
  title: string;
  company: string | null;
  url: string | null;
  decision: 'drop_role' | 'drop_grade';
  role: string | null;
  grade: string | null;
  decidedAt: string;
}

export interface SourceResult {
  sourceId: string;
  name: string;
  newCount: number;
  copies: number;
  error: string | null;
  warning?: string;
  blocked?: LinkedinBlock;
  titleDropped?: number;
  checkedAt?: string;
}

export interface SourceProbe {
  ok: boolean | null;
  detail: string;
  at: string;
}

export const LINKEDIN_BLOCKS = ['needs_login', 'challenge'] as const;
export type LinkedinBlock = (typeof LINKEDIN_BLOCKS)[number];
export const BLOCK_TEXT: Record<LinkedinBlock, { chip: string; reason: string; advice: string }> = {
  needs_login: { chip: 'нужен вход', reason: 'LinkedIn просит войти заново', advice: 'Нужен вход.' },
  challenge: {
    chip: 'просит проверку, подождите',
    reason: 'LinkedIn просит проверку, подождите',
    advice: 'LinkedIn просит проверку, сбор остановлен. Подождите и повторите позже; просит снова — пройдите проверку сами, в окне LinkedIn.',
  },
};

export const LINKEDIN_LOGIN_HINT = 'нужны почта и пароль LinkedIn: вход через Google в этом окне не сработает';

export type LinkedinState = 'idle' | 'collecting' | 'login_window' | LinkedinBlock;

export const HIRIFY_FAILURES = ['login', 'limit', 'offline', 'error'] as const;
export type HirifyFailure = (typeof HIRIFY_FAILURES)[number];
export const FAILURE_KINDS = [...HIRIFY_FAILURES, 'missing'] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

export const PAUSE_REASONS = ['limit', 'cap', 'login', 'offline', 'missing'] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export interface WorkerPause {
  reason: PauseReason;
  resetAt: string | null;
}

export interface AppState {
  check: {
    running: boolean;
    lastCheckAt: string | null;
    sources: SourceResult[];
    probes: Record<string, SourceProbe>;
  };
  queue: {
    pending: number;
    running: number;
    pause: WorkerPause | null;
    waitingForCheck: boolean;
    windowCount: number;
  };
  counts: { inbox: number; unseen: number; applications: number; rejected: number; rejectedUnseen: number; duplicates: number; interviews: number; interviewsPending: number };
  linkedin: LinkedinState;
  tasks: { working: number; ready: number; now: WorkKind[] };
  settings: Settings;
  setupPassed: boolean;
}

export function linkedinNow({ linkedin, check, settings }: AppState): LinkedinState {
  if (linkedin !== 'idle') return linkedin;
  const blocked = check.sources.find((s) => s.sourceId === 'linkedin')?.blocked ?? 'idle';
  return blocked === 'needs_login' && settings.linkedinLoggedIn ? 'idle' : blocked;
}

export interface Settings {
  autoContinue: boolean;
  perWindowCap: number | null;
  concurrency: number;
  claudeModel: string;
  claudeEffort: string;
  profileText: string;
  enabledSources: string[];
  hirifyLegacyFeeds: number[] | 'all' | null;
  hirifyMaxReads: number;
  filters: Filter[];
  linkedinLoggedIn: boolean;
  linkedinMaxReads: number;
  prefilterModel: string;
  prefilterEffort: string;
  maxAgeDays: number;
  emailMaxChars: number;
  telegramMaxChars: number;
  linkedinMaxChars: number;
  messageModel: string;
  messageEffort: string;
  contactSearchModel: string;
  contactSearchEffort: string;
  agentModel: string;
  agentEffort: string;
  agentHistoryLimit: number;
  timeZone: string;
  // days: 1 — понедельник … 7 — воскресенье
  workHours: { days: number[]; from: number; to: number };
  conditions: Conditions;
  role: Role;
  resumeHeaders: { en: ResumeHeader | null; ru: ResumeHeader | null };
  resumeFile: ResumeFileInfo | null;
  contactsManual: (keyof ResumeContacts)[];
  onboarding: Onboarding;
  resumeStyle: ResumeStyle | null;
  resumeModel: string;
  resumeEffort: string;
  resumeDir: string | null;
  resumeRules: string[];
  messageRules: string[];
  resumeSummaryMaxChars: number;
}

export const DEFAULT_SETTINGS: Settings = {
  autoContinue: true,
  perWindowCap: 50,
  concurrency: 1,
  claudeModel: 'sonnet',
  claudeEffort: 'medium',
  profileText: '',
  enabledSources: [],
  hirifyLegacyFeeds: null,
  hirifyMaxReads: 50,
  filters: [],
  linkedinLoggedIn: false,
  linkedinMaxReads: 50,
  prefilterModel: 'haiku',
  prefilterEffort: 'low',
  maxAgeDays: 14,
  emailMaxChars: 1500,
  telegramMaxChars: 1000,
  linkedinMaxChars: 300,
  messageModel: 'opus',
  messageEffort: 'medium',
  contactSearchModel: 'sonnet',
  contactSearchEffort: 'medium',
  agentModel: 'opus',
  agentEffort: 'medium',
  agentHistoryLimit: 30,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  workHours: { days: [1, 2, 3, 4, 5], from: 10, to: 18 },
  conditions: DEFAULT_CONDITIONS,
  role: DEFAULT_ROLE,
  resumeHeaders: { en: null, ru: null },
  resumeFile: null,
  contactsManual: [],
  onboarding: DEFAULT_ONBOARDING,
  resumeStyle: null,
  resumeModel: 'sonnet',
  resumeEffort: 'medium',
  resumeDir: null,
  resumeRules: [],
  messageRules: [],
  resumeSummaryMaxChars: 350,
};

export interface SourceInfo {
  id: string;
  name: string;
  enabled: boolean;
}

export interface HirifyTrouble {
  kind: HirifyFailure;
  message: string;
}

export interface HirifyStatus {
  hasKey: boolean;
  rejected: boolean;
  account: { plan: string; planExpiresAt: string | null; readsRemaining: number | null; requestsRemaining: number | null } | null;
  error: string | null;
}

export interface UsageSummary {
  hours: number;
  totalCostUsd: number;
  groups: {
    kind: 'analysis' | 'prefilter' | 'titles' | 'message' | 'contacts' | 'agent' | 'probe' | 'resume' | 'review';
    model: string;
    effort: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    costUsd: number;
    durationMs: number;
  }[];
}

export const AGENT_ACTIONS = [
  'settings',
  'disagree',
  'recheck',
  'map_set',
  'map_delete',
  'story_set',
  'place_set',
  'resume_style_set',
  'filters_set',
  'filter_approve',
  'map_fill',
  'requirements_set',
  'requirements_mark',
  'interview_set',
  'conditions_set',
  'region_edit',
  'role_set',
  'resume_rules_set',
  'message_rules_set',
  'resume_build',
] as const;
export type AgentActionType = (typeof AGENT_ACTIONS)[number];

export interface AgentProposal {
  id: number;
  type: AgentActionType;
  summary: string;
  detail: string;
  params: Record<string, unknown>;
  replaces?: number;
}

export interface AgentApplied {
  editId: number | null;
  type: AgentActionType;
  summary: string;
  undone: boolean;
}

export interface ChatMessage {
  id: number;
  role: 'user' | 'agent' | 'app' | 'event';
  text: string;
  proposals: AgentProposal[];
  applied: AgentApplied[];
  errors: string[];
  recheck: { vacancyIds: number[]; text: string } | null;
  createdAt: string;
}

export interface Conversation {
  vacancyId: number | null;
  messages: ChatMessage[];
  awaiting: number[];
  interrupted: boolean;
  answering: boolean;
  historyLimit: number;
}

export interface EditRow {
  id: number;
  kind: string;
  summary: string;
  vacancyId: number | null;
  vacancyTitle: string | null;
  createdAt: string;
  undoneAt: string | null;
}

export const INTERVIEW_STAGES = ['screen', 'tech', 'fit', 'manager', 'other'] as const;
export type InterviewStage = (typeof INTERVIEW_STAGES)[number];
export const INTERVIEW_STAGE_LABEL: Record<InterviewStage, string> = { screen: 'Первичное', tech: 'Техническое', fit: 'Фит', manager: 'С менеджером', other: 'Другое' };
export const STAGE_STATUS: Partial<Record<InterviewStage, VacancyStatus>> = { screen: 'screen', tech: 'tech', fit: 'fit' };

export function contactCompany(card: Pick<VacancyCard, 'row' | 'details'>): string | null {
  return card.row.company ?? card.details?.facts?.agencyClient ?? null;
}

export function stageLabel(i: { stage: InterviewStage; stageName: string | null }): string {
  return i.stage === 'other' ? i.stageName?.trim() || INTERVIEW_STAGE_LABEL.other : INTERVIEW_STAGE_LABEL[i.stage];
}

export function interviewTitle(i: { stage: InterviewStage; stageName: string | null }): string {
  if (i.stage === 'other') return i.stageName?.trim() || 'Интервью';
  return i.stage === 'manager' ? 'Интервью с менеджером' : `${INTERVIEW_STAGE_LABEL[i.stage]} интервью`;
}

export const INTERVIEW_OUTCOMES = ['next', 'declined'] as const;
export type InterviewOutcome = (typeof INTERVIEW_OUTCOMES)[number];

export interface Interview {
  id: number;
  vacancyId: number;
  title: string;
  company: string | null;
  status: VacancyStatus;
  stage: InterviewStage;
  stageName: string | null;
  startsAt: string;
  durationMin: number;
  employerTz: string;
  link: string | null;
  inCalendar: boolean;
  outcome: InterviewOutcome | null;
}
