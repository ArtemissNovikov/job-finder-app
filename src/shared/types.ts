import { DEFAULT_CONDITIONS } from './conditions.ts';
import type { Conditions } from './conditions.ts';
import { DEFAULT_ONBOARDING } from './setup.ts';
import type { Onboarding, ResumeContacts, ResumeFileInfo } from './setup.ts';
import type { Filter } from './filters.ts';
import { DEFAULT_ROLE } from './role.ts';
import type { Role } from './role.ts';
import type { ResumeHeader } from './resume.ts';
import type { ResumeStyle } from './resume-style.ts';
// Типы, общие для сервера и интерфейса. Термины — глоссарий (docs/00).

/** Вердикт (06 раздел 2, MR-01): по худшему уровню причин; считает приложение, а не модель. */
export type Verdict = 'ok' | 'caveats' | 'no';

export const VERDICT_LABEL: Record<Verdict, string> = {
  ok: 'Подходит',
  caveats: 'Подходит с оговорками',
  no: 'Не подходит',
};

/** Вердикты от лучшего к худшему (06, MR-01). */
export const VERDICTS: Verdict[] = ['ok', 'caveats', 'no'];

/** Вердикты до 2026-11-25 — для старых записей и слов из прежних разговоров (06 раздел 2). */
const FORMER_VERDICT: Record<string, Verdict> = { match: 'ok', weak_gap: 'caveats', strong_gap: 'no', stop: 'no' };

/** Вердикт из строки: нынешнее значение или прежнее; иначе null. */
export function toVerdict(value: unknown): Verdict | null {
  if (typeof value !== 'string') return null;
  if ((VERDICTS as string[]).includes(value)) return value as Verdict;
  return FORMER_VERDICT[value] ?? null;
}

/** «Подходит» и «Подходит с оговорками»: вакансия «К решению», по ней пишутся сообщение и резюме (08 BR-01…BR-05, BR-08, RV-01). */
export function isPositiveVerdict(verdict: Verdict | null | undefined): boolean {
  return verdict === 'ok' || verdict === 'caveats';
}

/** Модель статусов — 08, раздел 9. */
export type VacancyStatus =
  | 'new'
  | 'to_decide'
  | 'rejected'
  | 'skipped'
  | 'applied'
  | 'ignored'
  | 'reply'
  | 'screen'
  | 'tech'
  | 'fit'
  | 'offer'
  | 'declined';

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

/** Статусы после отклика: «Мои отклики» (08, раздел 3). */
/** Куда вердикт кладёт вакансию: подходящие — «К решению», «Не подходит» — «Отсеянные» (BR-01…BR-05, BR-09). */
export function verdictStatus(verdict: Verdict): VacancyStatus {
  return isPositiveVerdict(verdict) ? 'to_decide' : 'rejected';
}

/** Перепроверяются по карте только «К решению» и «Отсеянные»; вакансии в работе — нет (08 ST-04). */
export const RECHECK_STATUSES: VacancyStatus[] = ['to_decide', 'rejected'];

export const ACTIVE_STATUSES: VacancyStatus[] = ['applied', 'ignored', 'reply', 'screen', 'tech', 'fit'];
export const FINISHED_STATUSES: VacancyStatus[] = ['offer', 'declined'];
/** Что соискатель может поставить вручную после отклика (ST-03). */
export const AFTER_APPLY_STATUSES: VacancyStatus[] = [...ACTIVE_STATUSES, ...FINISHED_STATUSES];

/** Канал отклика (D-10): не выбирается — проставляется по публикатору вакансии (2026-11-03). */
export type Channel = 'direct' | 'agency';
export const CHANNEL_LABEL: Record<Channel, string> = {
  direct: 'работодатель',
  agency: 'агентство',
};

export type ContactType = 'telegram' | 'linkedin' | 'email' | 'phone' | 'other';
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

/** Форматы сообщения для отклика (BR-08, 16). */
export type MessageFormat = 'email' | 'telegram' | 'linkedin' | 'site';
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
  /** Проекты, на которых построено сообщение, — «PR-13. Название» (16, 2026-11-03); у правленных вручную — прежние. */
  stories: string[];
  /** Пункты фокуса вакансии, под которые нет истории в списке историй (16, 2026-11-03). */
  gaps: string[];
  updatedAt: string;
}

export interface StatusEvent {
  status: VacancyStatus;
  actor: 'system' | 'user';
  note: string | null;
  at: string;
}

/** Предупреждения шага отклика: другой канал в той же компании (D-9), контакт уже в другом отклике (CR-04). */
export interface ApplyWarning {
  kind: 'company' | 'contact';
  text: string;
}

/** Всё, что нужно карточке вакансии. */
export interface VacancyCard {
  row: VacancyRow;
  description: string;
  /** Структурные поля источника (hirify): формат, удалёнка, регионы, грейд, зарплата, язык — показываются как есть. */
  hints: Record<string, unknown> | null;
  details: AnalysisDetails | null;
  contacts: Contact[];
  messages: ApplicationMessage[];
  history: StatusEvent[];
  warnings: ApplyWarning[];
  /** Интервью отклика (08 TP-5b). */
  interviews: Interview[];
  /** Карта изменилась после разбора — вердикт мог устареть (ADR 0012); только «К решению» и «Отсеянные». */
  mapChanged: boolean;
  /** Вакансия в очереди на анализ — например, после «Перепроверить». */
  rechecking: boolean;
}

/** Человек, найденный поиском контактов (TP-3a, CR-08, CR-09) — кандидат, а не контакт отклика. */
export interface ContactCandidate {
  id: number;
  name: string;
  role: string | null;
  /** Приоритет по BR-10: 1 — рекрутер вакансии, 2 — IT-рекрутер, 3 — нанимающий менеджер, 4 — HRBP. */
  priority: number | null;
  why: string | null;
  linkedinUrl: string | null;
  email: string | null;
  emailKind: 'published' | 'guessed' | null;
  emailEvidenceUrl: string | null;
  emailPattern: string | null;
  /** Ник в Telegram — из показа контакта hirify (CR-12). */
  telegram: string | null;
  sourceUrl: string;
  confidence: 'high' | 'medium' | 'low' | null;
  foundAt: string;
}

/** Кандидаты компании — кеш поиска (CR-10). */
export interface CompanyPeople {
  company: string;
  searchedAt: string;
  notes: string | null;
  /** Страница компании в LinkedIn — соискатель открывает вкладку сотрудников сам (CR-13). */
  companyLinkedinUrl: string | null;
  people: ContactCandidate[];
}

/** Строка «Моих откликов» (08, раздел 3). */
export interface ApplicationRow extends VacancyRow {
  contacts: Contact[];
  /** Дней с последнего контакта — пока статус «Отклик» (CR-06). */
  daysWithoutReply: number | null;
  updatedAt: string;
}

/** Уровень причины (06 раздел 2): покрыто, оговорка, отказ. */
export type ReasonLevel = 'refusal' | 'caveat' | 'covered';

/** Вид отказа (06 раздел 2): по условию, по опыту, другая профессия. */
export type RefusalKind = 'condition' | 'experience' | 'other_profession';

export interface Reason {
  level: ReasonLevel;
  requirement: string;
  /** Дословная цитата из текста вакансии (MR-08). */
  quote: string;
  /** Цитата действительно найдена в тексте — проверяет воркер. */
  quoteFound?: boolean;
  // Поля контракта анализа (ADR 0004); у заглушки их нет.
  mandatory?: boolean;
  kind?: RequirementKind;
  assessment?: Assessment;
  /** Запись карты близости, по которой оценено; null — «оценено агентом». */
  mapEntry?: string | null;
  rationale?: string;
  /** Незнакомый домен: в отклике нужна оговорка (MR-11). */
  needsCaveat?: boolean;
  /** 06 MR-14: отказ по условию, цитаты которого нет в тексте вакансии, — не засчитан: уровень причины — оговорка. */
  uncounted?: boolean;
}

export type RequirementKind = 'domain' | 'tool' | 'skill' | 'role' | 'condition';
export type Assessment = 'covered' | 'near' | 'far' | 'other_profession' | 'condition';

export const ASSESSMENT_LABEL: Record<Assessment, string> = {
  covered: 'есть',
  near: 'близко',
  far: 'далеко',
  other_profession: 'другая профессия',
  condition: 'отказ по условию',
};

/** 06 MR-01: вердикт — по худшему уровню причин; оговорки не суммируются (MR-02). */
export function verdictOf(reasons: Pick<Reason, 'level'>[]): Verdict {
  if (reasons.some((r) => r.level === 'refusal')) return 'no';
  return reasons.some((r) => r.level === 'caveat') ? 'caveats' : 'ok';
}

/** Вид отказа у причины; у покрытого и оговорки — null. Отказ без оценки модели (язык, отсев) — по условию. */
export function refusalKind(r: Pick<Reason, 'level' | 'assessment'>): RefusalKind | null {
  if (r.level !== 'refusal') return null;
  if (r.assessment === 'other_profession') return 'other_profession';
  return r.assessment === 'far' ? 'experience' : 'condition';
}

/** Факты вакансии, которые извлекает агент (ADR 0004, поле `vacancy`). */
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

/** Полный разбор вакансии для раскрытой строки списка. */
export interface AnalysisDetails {
  summary: string | null;
  facts: VacancyFacts | null;
  mapProposals: MapProposal[];
  model: string | null;
  effort: string | null;
  durationMs: number | null;
}

export type ProximityKind = 'skill' | 'tool' | 'domain' | 'role';
/** Список историй для просмотра в «Настройки → Профиль» (08 UI-04): разбор документа из базы. */
export interface StoriesView {
  updatedAt: string | null;
  /** Места работы в порядке документа — «## Компания · роль · период». */
  places: { heading: string; intro: string[]; stories: StoryView[] }[];
  /** Разделы без историй — «Общее», «Открытые вопросы». */
  general: { heading: string; items: string[] }[];
}

export interface StoryView {
  code: string;
  title: string;
  short: string | null;
  /** Остальные поля в порядке документа: «Контекст», «Что делал я», «Результат»… */
  fields: { label: string; value: string }[];
  /** Пункты резюме (19 RS-16): английский и русский текст; «Только с: N». */
  bullets: { en: string; ru: string; only: number | null }[];
}

export type ProximityLevel = 'have' | 'near' | 'far';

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
  sourceId: string;
  url: string;
  publishedAt: string | null;
  status: VacancyStatus;
  verdict: Verdict | null;
  /** Вердикт соискателя по последнему несогласию — бейдж в «Отсеяно вами» (08 BR-06). */
  userVerdict: Verdict | null;
  analysisError: string | null;
  reasons: Reason[];
  copies: number;
  /** Короткое обоснование вердикта от агента — для колонки «Причина». */
  summary: string | null;
  /** Кто поставил статус (ST-01): системный пересчитывается, поставленный соискателем — нет. */
  statusOwner: 'system' | 'user';
  /** Открывал ли соискатель карточку — непросмотренные выделяются во «Входящих». */
  seen: boolean;
  channel: Channel | null;
  lastContactAt: string | null;
  /** Фоновые задачи, которые сейчас идут (08 UI-01). */
  working: TaskKind[];
  /** Задача закончилась, а вакансию ещё не открывали — зелёный огонёк. */
  ready: TaskKind | null;
}

/** Фоновая задача по вакансии (08 UI-01): письмо или поиск контактов. */
export type TaskKind = 'message' | 'contacts' | 'resume' | 'review';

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

/** Карточка, отсеянная по названию до чтения текста (06 TR-09): не вакансия — строки в реестре и вердикта у неё нет. */
export interface TitleDroppedRow {
  sourceId: string;
  externalId: string;
  title: string;
  company: string | null;
  url: string | null;
  /** «Не моя роль» или «не мой грейд». */
  decision: 'drop_role' | 'drop_grade';
  /** Роль и грейд, как их поняла модель. */
  role: string | null;
  grade: string | null;
  decidedAt: string;
}

export interface SourceResult {
  sourceId: string;
  name: string;
  /** Новых вакансий за последнюю проверку (DS-05). */
  newCount: number;
  copies: number;
  error: string | null;
  /** LinkedIn ждёт соискателя: нет сессии или проверка (08 UX-23) — не ошибка, а шаг соискателя. */
  needsLogin?: boolean;
  /** Карточек отсеяно по названию до чтения текста за эту проверку (06 TR-09). */
  titleDropped?: number;
  /** Когда источник проверялся — заполняется при чтении последних результатов. */
  checkedAt?: string;
}

/** Проверка доступа к источнику (05 DS-05): ok = null — идёт. */
export interface SourceProbe {
  ok: boolean | null;
  detail: string;
  at: string;
}

/** Состояние сбора LinkedIn для верхней строки и настроек (08 UX-23). */
export type LinkedinState = 'idle' | 'collecting' | 'needs_login' | 'login_window';

export type PauseReason = 'limit' | 'cap';

export interface WorkerPause {
  reason: PauseReason;
  /** Когда сбросится лимит или закончится окно; null — неизвестно (LM-02). */
  resetAt: string | null;
}

export interface AppState {
  check: {
    running: boolean;
    lastCheckAt: string | null;
    sources: SourceResult[];
    /** Последняя проверка доступа по источникам, у которых она есть (05 DS-05). */
    probes: Record<string, SourceProbe>;
  };
  queue: {
    pending: number;
    running: number;
    pause: WorkerPause | null;
    /** Пауза закончилась, но дообработка выключена — ждём «Проверить» (LM-03). */
    waitingForCheck: boolean;
    windowCount: number;
  };
  counts: { inbox: number; unseen: number; applications: number; rejected: number; rejectedUnseen: number; duplicates: number; interviews: number; interviewsPending: number };
  linkedin: LinkedinState;
  /** Счётчик фоновых задач в верхней строке (08 UI-01). */
  tasks: { working: number; ready: number };
  settings: Settings;
  /** Первичная настройка профиля: что заполнено и что осталось (08 TP-0). */
  /** Первичная настройка пройдена (25 FL-07): нет — показывается только экран настройки. */
  setupPassed: boolean;
}


export interface Settings {
  /** LM-03: дорабатывать очередь автоматически после сброса лимита. */
  autoContinue: boolean;
  /** LM-04: не больше N вакансий за 5-часовое окно; null — без ограничения. */
  perWindowCap: number | null;
  concurrency: number;
  claudeModel: string;
  claudeEffort: string;
  /** Резюме — необязательно: опыт соискателя целиком в карте близости (решение соискателя 2026-10-27). */
  profileText: string;
  /** Какие источники опрашивать по «Проверить». */
  enabledSources: string[];
  /** Сохранённые поиски hirify; null — все активные. */
  /** Прежний выбор сохранённых поисков hirify — до фильтров; переводится в фильтры при первой сверке с аккаунтом и стирается. */
  hirifyLegacyFeeds: number[] | 'all' | null;
  /** Не больше полных чтений вакансий hirify за одну проверку (дневной лимит — 1000). */
  hirifyMaxReads: number;
  /** Фильтры источников — одна модель для LinkedIn и hirify (05 DS-09; 25 FL-05). */
  filters: Filter[];
  /** Вход в LinkedIn выполнен: ставится, когда окно входа закрылось со входом; снимается, когда LinkedIn попросил войти (25, раздел 3.3). */
  linkedinLoggedIn: boolean;
  /** Не больше новых страниц вакансий LinkedIn за проверку (05 DS-08). */
  linkedinMaxReads: number;
  /** Предварительный отсев (06 раздел 9, PF-01): модель и effort. */
  prefilterModel: string;
  prefilterEffort: string;
  /** DS-07: публикации старше N дней в анализ не идут. */
  maxAgeDays: number;
  /** Рекомендуемая длина сообщения (BR-08); от неё зависит глубина сообщения (16). */
  emailMaxChars: number;
  telegramMaxChars: number;
  linkedinMaxChars: number;
  /** Сообщения для отклика: модель и effort отдельно от анализа (BR-08, 2026-11-03). */
  messageModel: string;
  messageEffort: string;
  /** Поиск контактов (NFR-32): модель и effort отдельно от анализа. */
  contactSearchModel: string;
  contactSearchEffort: string;
  /** Агент настройки (ADR 0012): Opus medium — решение соискателя. */
  agentModel: string;
  agentEffort: string;
  /** Окно истории агента: сколько последних сообщений разговора уходит модели (ADR 0012, дополнение 2026-11-18). */
  agentHistoryLimit: number;
  /** Пояс соискателя (08 IV-03), имя IANA. */
  timeZone: string;
  /** Рабочие часы для свободных окон (08 IV-08): дни недели (1 — пн … 7 — вс), с и до, часы по поясу соискателя. */
  workHours: { days: number[]; from: number; to: number };
  /** «Мои условия» (06 раздел 6a): правятся только через агента после «Да» (CN-02). */
  conditions: Conditions;
  /** «Роль» (06 раздел 6b): кого ищет соискатель; правится только через агента после «Да» (RL-02). */
  role: Role;
  /** Шапка резюме по языкам (19 RS-05): в модель не передаётся (NFR-35). */
  resumeHeaders: { en: ResumeHeader | null; ru: ResumeHeader | null };
  /** Действующее резюме файлом (25 UC-05, UC-06); null — не загружено. */
  resumeFile: ResumeFileInfo | null;
  /** Контакты, которые соискатель вписал или поправил руками: замена резюме их не перетирает (25 UC-06). */
  contactsManual: (keyof ResumeContacts)[];
  /** Первичная настройка: пройдена ли, шаги, частые требования (25, раздел 3.3). */
  onboarding: Onboarding;
  /** Оформление резюме (19 RS-19); null — не выбрано, «Классическое». Правит только агент (resume_style_set). */
  resumeStyle: ResumeStyle | null;
  /** Модель сборки резюме (08 RV-04). */
  resumeModel: string;
  resumeEffort: string;
  /** Папка для PDF резюме (08 RV-10); null — «Загрузки». Меняется через «Агента». */
  resumeDir: string | null;
  /** Правила резюме соискателя (19 RS-18): правятся только через агента после «Да» (resume_rules_set). */
  resumeRules: string[];
  /** Правила сообщений соискателя (16 MS-01): вступление, подпись, одобренные формулировки, чего не упоминать; правятся только через агента после «Да» (message_rules_set). */
  messageRules: string[];
  /** Длина сводки для проверки (19 RS-06): по умолчанию 350 символов. */
  resumeSummaryMaxChars: number;
}

export const DEFAULT_SETTINGS: Settings = {
  autoContinue: true,
  // 08 ON-12: у нового профиля — 50 за окно, чтобы первая проверка не выбрала лимит подписки за раз.
  perWindowCap: 50,
  concurrency: 1,
  // ADR 0004, пересмотр 2026-10-28: Sonnet medium.
  claudeModel: 'sonnet',
  claudeEffort: 'medium',
  profileText: '',
  // 05 DS-10: у нового профиля источников нет — hirify включается сохранением ключа, LinkedIn — галочкой в «Настройки → Источники».
  enabledSources: [],
  hirifyLegacyFeeds: null,
  hirifyMaxReads: 50,
  // Фильтры — данные профиля; у нового профиля список пуст (20).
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
  // Пояс нового профиля — пояс компьютера (08 IV-03); меняется в настройках.
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  // 08 IV-08: один шаблон — пн–пт 10:00–18:00 (решение соискателя 2026-11-07).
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

export interface HirifyStatus {
  hasKey: boolean;
  account: { plan: string; planExpiresAt: string | null; readsRemaining: number | null; requestsRemaining: number | null } | null;
  error: string | null;
}

/** Расход Claude за период по видам вызовов (П-5). */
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

// --- Агент настройки (ADR 0012) ---

/** Действия из белого списка: IMMEDIATE_ACTIONS — сразу, остальные — только после «да» на предложение. */
export type AgentActionType =
  | 'settings'
  | 'disagree'
  | 'recheck'
  | 'map_set'
  | 'map_delete'
  | 'story_set'
  | 'place_set'
  | 'resume_style_set'
  | 'filters_set'
  | 'filter_approve'
  | 'map_fill'
  | 'requirements_set'
  | 'requirements_mark'
  | 'interview_set'
  | 'conditions_set'
  | 'region_edit'
  | 'role_set'
  | 'resume_rules_set'
  | 'message_rules_set'
  | 'resume_build';

export const IMMEDIATE_ACTIONS: AgentActionType[] = ['settings', 'disagree', 'recheck', 'resume_build', 'filter_approve'];

export interface AgentProposal {
  id: number;
  type: AgentActionType;
  summary: string;
  /** Что именно изменится — строкой, собранной приложением, а не агентом. */
  detail: string;
  params: Record<string, unknown>;
}

export interface AgentApplied {
  /** Запись журнала правок; у перепроверки её нет. */
  editId: number | null;
  type: AgentActionType;
  summary: string;
  /** Чем применённое отличается от предложения: «поле: было → стало». */
  diff: string[];
  undone: boolean;
}

export interface ChatMessage {
  id: number;
  /** event — действие соискателя щелчком или сброс фильтров на шаге настройки (25 FL-02). */
  role: 'user' | 'agent' | 'app' | 'event';
  text: string;
  proposals: AgentProposal[];
  applied: AgentApplied[];
  errors: string[];
  /** После правки карты: вакансии, в разборе которых участвовала изменённая запись (вместе с текущей). */
  recheck: { vacancyIds: number[]; text: string } | null;
  createdAt: string;
}

export interface Conversation {
  vacancyId: number | null;
  messages: ChatMessage[];
  /** Сколько последних сообщений уходит агенту (ADR 0012, дополнение 2026-11-18). */
  historyLimit: number;
}

/** Строка «Журнала правок» (ADR 0012). */
export interface EditRow {
  id: number;
  kind: AgentActionType;
  summary: string;
  vacancyId: number | null;
  vacancyTitle: string | null;
  createdAt: string;
  undoneAt: string | null;
}

// --- Интервью и календарь (08 TP-5b) ---

/** Этапов пять (IV-02): «другое» — со своим названием (stageName). */
export type InterviewStage = 'screen' | 'tech' | 'fit' | 'manager' | 'other';
export const INTERVIEW_STAGES: InterviewStage[] = ['screen', 'tech', 'fit', 'manager', 'other'];
export const INTERVIEW_STAGE_LABEL: Record<InterviewStage, string> = { screen: 'Первичное', tech: 'Техническое', fit: 'Фит', manager: 'С менеджером', other: 'Другое' };
/** Статус отклика, который ставит записанное интервью (IV-05): у «с менеджером» и «другого» статуса в воронке нет. */
export const STAGE_STATUS: Partial<Record<InterviewStage, VacancyStatus>> = { screen: 'screen', tech: 'tech', fit: 'fit' };

/** Чьих людей искать и под каким ключом хранить найденных (05 CR-10): компания вакансии, иначе клиент агентства. */
export function contactCompany(card: Pick<VacancyCard, 'row' | 'details'>): string | null {
  return card.row.company ?? card.details?.facts?.agencyClient ?? null;
}

/** Коротко, для календаря и списков: «Техническое», «С менеджером», своё название. */
export function stageLabel(i: { stage: InterviewStage; stageName: string | null }): string {
  return i.stage === 'other' ? i.stageName?.trim() || INTERVIEW_STAGE_LABEL.other : INTERVIEW_STAGE_LABEL[i.stage];
}

/** Полностью: «Техническое интервью», «Интервью с менеджером», своё название. */
export function interviewTitle(i: { stage: InterviewStage; stageName: string | null }): string {
  if (i.stage === 'other') return i.stageName?.trim() || 'Интервью';
  return i.stage === 'manager' ? 'Интервью с менеджером' : `${INTERVIEW_STAGE_LABEL[i.stage]} интервью`;
}

/** «Как прошло?» (IV-07): дальше — закрыто без смены статуса; отказ — статус «Отказ». */
export type InterviewOutcome = 'next' | 'declined';

export interface Interview {
  id: number;
  vacancyId: number;
  title: string;
  company: string | null;
  status: VacancyStatus;
  stage: InterviewStage;
  /** Своё название этапа «другое». */
  stageName: string | null;
  /** Момент начала, ISO UTC. */
  startsAt: string;
  durationMin: number;
  /** Пояс, в котором время назвал HR (IV-03). */
  employerTz: string;
  link: string | null;
  inCalendar: boolean;
  outcome: InterviewOutcome | null;
}
