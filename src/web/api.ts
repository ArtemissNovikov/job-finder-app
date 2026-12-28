import { orNull, record } from '../shared/read.ts';
import type { ReviewBrief, ReviewView } from '../shared/review.ts';
import type { InterviewStage, TitleDroppedRow } from '../shared/types.ts';
import type { ResumeDoc, ResumeHeader, ResumeView } from '../shared/resume.ts';
import type { ResumeStyle } from '../shared/resume-style.ts';
import { MAX_RESUME_MB, MAX_TRANSCRIPT_MB } from '../shared/setup.ts';
import type { OnbStep, OnboardingView, ResumeContacts, ResumeUploadBrief } from '../shared/setup.ts';
import type { CountryAct } from './Countries.tsx';
import type {
  AgentProposal,
  ApplicationMessage,
  Conversation,
  Interview,
  EditRow,
  ApplicationRow,
  AppState,
  CompanyPeople,
  ApplyWarning,
  ContactType,
  DuplicateRow,
  HirifyStatus,
  MessageFormat,
  ProximityEntry,
  StoriesView,
  Settings,
  SourceInfo,
  SourceProbe,
  UsageSummary,
  VacancyCard,
  VacancyRow,
  VacancyStatus,
} from '../shared/types.ts';

export interface ContactInput {
  type: ContactType;
  value: string;
  name?: string | null;
}

export class Unanswered extends Error {}

function fits(what: string, size: number, maxMb: number): void {
  if (size > maxMb * 1024 * 1024) throw new Error(`${what} больше ${maxMb} МБ`);
}

async function request<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<T> {
  const raw = body instanceof Blob;
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': raw ? body.type : 'application/json' },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  }).catch(() => {
    window.dispatchEvent(new Event('jf-lost'));
    throw new Unanswered('приложение не отвечает');
  });
  if (!response.ok && !okStatuses.includes(response.status)) {
    const { error } = record(await response.json().catch(() => null));
    throw new Error(orNull(error) ?? `${method} ${path}: ${response.status}`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- ответ своего сервера: форму держат общие типы src/shared/types.ts
  return (await response.json()) as T;
}

const shown = (agreed: AgentProposal[]) => agreed.map(({ id, detail }) => ({ id, detail }));

export interface Done {
  event: number;
}

export const api = {
  state: () => request<AppState>('GET', '/api/state'),
  vacancies: (list: 'inbox' | 'rejected') => request<VacancyRow[]>('GET', `/api/vacancies?list=${list}`),
  duplicates: () => request<DuplicateRow[]>('GET', '/api/duplicates'),
  check: () => request<{ started?: boolean; error?: string }>('POST', '/api/check'),
  resume: () => request<{ ok: boolean }>('POST', '/api/worker/resume'),
  settings: (patch: Partial<Settings>) => request<Settings>('PUT', '/api/settings', patch),
  shutdown: () => request<{ ok: boolean }>('POST', '/api/shutdown'),
  resumeView: (id: number) => request<ResumeView>('GET', `/api/vacancies/${id}/resume`),
  buildResume: (id: number) => request<ResumeView>('POST', `/api/vacancies/${id}/resume`),
  editResume: (id: number, doc: ResumeDoc) => request<ResumeView>('PUT', `/api/vacancies/${id}/resume`, { doc }),
  resumePdf: (id: number) => request<{ path: string; copied: boolean; overflow: boolean }>('POST', `/api/vacancies/${id}/resume/pdf`),
  undoResume: (id: number) => request<ResumeView>('POST', `/api/vacancies/${id}/resume/undo`),
  redoResume: (id: number) => request<ResumeView>('POST', `/api/vacancies/${id}/resume/redo`),
  sources: () => request<SourceInfo[]>('GET', '/api/sources'),
  hirify: () => request<HirifyStatus>('GET', '/api/sources/hirify'),
  linkedinLogin: () => request<{ started: boolean }>('POST', '/api/sources/linkedin/login'),
  probeSource: (id: string) => request<SourceProbe>('POST', `/api/sources/${id}/probe`),
  saveHirifyKey: (key: string) => request<{ ok: boolean }>('PUT', '/api/sources/hirify/key', { key }),
  deleteHirifyKey: () => request<{ ok: boolean }>('DELETE', '/api/sources/hirify/key'),
  proximityMap: () => request<ProximityEntry[]>('GET', '/api/profile/map'),
  stories: () => request<StoriesView>('GET', '/api/profile/stories'),
  card: (id: number) => request<VacancyCard>('GET', `/api/vacancies/${id}`),
  seen: (id: number) => request<{ ok: boolean }>('POST', `/api/vacancies/${id}/seen`),
  forgetInterrupted: (id: number) => request<{ ok: boolean }>('DELETE', `/api/vacancies/${id}/interrupted`),
  rejectedSeen: (ids: number[], seen = true) => request<{ ok: boolean }>('POST', '/api/rejected/seen', { ids, seen }),
  titleDropped: () => request<TitleDroppedRow[]>('GET', '/api/title-dropped'),
  restoreTitleDropped: (sourceId: string, externalId: string) => request<{ ok: boolean }>('POST', '/api/title-dropped/restore', { sourceId, externalId }),
  skip: (id: number) => request<Done>('POST', `/api/vacancies/${id}/skip`),
  undo: (id: number, event: number) => request<{ ok: boolean }>('POST', `/api/vacancies/${id}/undo`, { event }),
  generateMessage: (id: number, format: MessageFormat, maxChars: number | null, wishes: string) =>
    request<ApplicationMessage>('POST', `/api/vacancies/${id}/messages`, { format, maxChars, wishes }),
  saveMessage: (id: number, format: MessageFormat, text: string, subject: string | null) =>
    request<ApplicationMessage>('PUT', `/api/vacancies/${id}/messages/${format}`, { text, subject }),
  applyCheck: (id: number, contacts: ContactInput[]) => request<ApplyWarning[]>('POST', `/api/vacancies/${id}/apply-check`, { contacts }),
  apply: (id: number, contacts: ContactInput[]) => request<Done>('POST', `/api/vacancies/${id}/apply`, { contacts }),
  addContact: (id: number, contact: ContactInput) => request<Done>('POST', `/api/vacancies/${id}/contacts`, contact),
  setStatus: (id: number, status: VacancyStatus) => request<Done>('PUT', `/api/vacancies/${id}/status`, { status }),
  usage: () => request<UsageSummary[]>('GET', '/api/usage'),
  people: (id: number) => request<CompanyPeople | null>('GET', `/api/vacancies/${id}/people`),
  searchPeople: (id: number) => request<CompanyPeople & { dropped: number }>('POST', `/api/vacancies/${id}/people/search`),
  conversation: (vacancyId: number | null) => request<Conversation>('GET', `/api/agent/${vacancyId ?? 'settings'}`),
  // 429 — тоже разговор: в нём время сброса лимита.
  say: (vacancyId: number | null, text: string, seen: number) => request<Conversation>('POST', `/api/agent/${vacancyId ?? 'settings'}`, { text, seen }, [429]),
  retryAnswer: (vacancyId: number | null) => request<Conversation>('POST', `/api/agent/${vacancyId ?? 'settings'}/retry`, undefined, [429]),
  sayYes: (vacancyId: number | null, agreed: AgentProposal[]) => request<Conversation>('POST', `/api/agent/${vacancyId ?? 'settings'}/confirm`, { proposals: shown(agreed) }),
  resumePreview: () => request<{ doc: ResumeDoc; header: ResumeHeader | null; lang: 'en' | 'ru'; style: ResumeStyle }>('GET', '/api/resume-preview'),
  uploadResume: async (file: File) => {
    fits(`${file.name}: файл`, file.size, MAX_RESUME_MB);
    return request<ResumeUploadBrief>('POST', `/api/resume-upload?name=${encodeURIComponent(file.name)}`, new Blob([file], { type: 'application/octet-stream' }));
  },
  confirmResume: (id: string, contacts: ResumeContacts, lang: 'en' | 'ru') =>
    request<Conversation>('POST', `/api/resume-upload/${id}/confirm`, { contacts, lang }, [429]),
  toggleFilter: (id: string, enabled: boolean) => request<{ ok: boolean }>('PUT', `/api/filters/${id}`, { enabled }),
  deleteFilter: (id: string) => request<{ ok: boolean }>('DELETE', `/api/filters/${id}`),
  onboarding: () => request<OnboardingView>('GET', '/api/onboarding'),
  onbStep: (step: OnbStep) => request<OnboardingView>('POST', '/api/onboarding/step', { step }),
  onbClose: (step: OnbStep) => request<OnboardingView & { finished: boolean }>('POST', '/api/onboarding/close', { step }),
  onbSay: (step: OnbStep, text: string, seen: number) => request<OnboardingView>('POST', '/api/onboarding/say', { step, text, seen }),
  onbYes: (step: OnbStep, agreed: AgentProposal[]) => request<OnboardingView>('POST', '/api/onboarding/confirm', { step, proposals: shown(agreed) }),
  onbRetry: (step: OnbStep) => request<OnboardingView>('POST', '/api/onboarding/retry', { step }),
  onbResume: (id: string, contacts: ResumeContacts, lang: 'en' | 'ru') => request<OnboardingView>('POST', `/api/onboarding/resume/${id}/confirm`, { contacts, lang }),
  onbDropUpload: (id: string) => request<{ ok: boolean }>('DELETE', `/api/onboarding/resume/${id}`),
  onbGrade: (roleId: string, grade: string, fits: boolean) => request<OnboardingView>('POST', '/api/onboarding/grade', { roleId, grade, fits }),
  onbCountry: (act: CountryAct) => request<OnboardingView>('POST', '/api/onboarding/countries', act),
  onbApprove: (id: string, approved: boolean) => request<OnboardingView>('POST', `/api/onboarding/filters/${id}/approve`, { approved }),
  onbRemoveFilter: (id: string) => request<OnboardingView>('DELETE', `/api/onboarding/filters/${id}`),
  onbCheck: () => request<OnboardingView>('POST', '/api/onboarding/check'),
  clearChat: (vacancyId: number | null) => request<{ ok: boolean }>('DELETE', `/api/agent/${vacancyId ?? 'settings'}`),
  edits: () => request<EditRow[]>('GET', '/api/edits'),
  undoEdit: (id: number) => request<{ ok: boolean }>('POST', `/api/edits/${id}/undo`),
  recheck: (vacancyIds: number[]) => request<{ queued: number }>('POST', '/api/recheck', { vacancyIds }),
  transcribe: (wav: Blob) => request<{ text: string }>('POST', '/api/stt', wav),
  interviews: () => request<{ interviews: Interview[]; next: Interview[]; pending: Interview[] }>('GET', '/api/interviews'),
  interviewCalendar: (id: number, inCalendar: boolean) => request<{ ok: boolean }>('POST', `/api/interviews/${id}/calendar`, { inCalendar }),
  interviewOutcome: (id: number, outcome: 'next' | 'declined') => request<{ ok: boolean }>('POST', `/api/interviews/${id}/outcome`, { outcome }),
  undoInterviewOutcome: (id: number) => request<{ ok: boolean }>('DELETE', `/api/interviews/${id}/outcome`),
  reviews: (vacancyId: number) => request<ReviewBrief[]>('GET', `/api/vacancies/${vacancyId}/reviews`),
  review: (interviewId: number) => request<ReviewView>('GET', `/api/interviews/${interviewId}/review`),
  uploadTranscript: async (interviewId: number, fileName: string, text: string) => {
    const body = { fileName, text };
    fits(`${fileName}: текст`, new Blob([JSON.stringify(body)]).size, MAX_TRANSCRIPT_MB);
    return request<ReviewBrief>('POST', `/api/interviews/${interviewId}/transcript`, body);
  },
  reviewMe: (interviewId: number, speaker: string) => request<ReviewBrief>('POST', `/api/interviews/${interviewId}/review/me`, { speaker }),
  reviewRun: (interviewId: number) => request<ReviewBrief>('POST', `/api/interviews/${interviewId}/review/run`),
  addPastInterview: (vacancyId: number, body: { stage: InterviewStage; stageName: string | null; date: string; time: string | null }) =>
    request<{ interviewId: number }>('POST', `/api/vacancies/${vacancyId}/interviews/past`, body),
  applications: (filter: 'active' | 'finished' | 'skipped', q: string) =>
    request<ApplicationRow[]>('GET', `/api/applications?filter=${filter}&q=${encodeURIComponent(q)}`),
};
