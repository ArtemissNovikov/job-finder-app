import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type {
  AnalysisDetails,
  DuplicateRow,
  Reason,
  Settings,
  SourceResult,
  VacancyRow,
  VacancyStatus,
  Verdict,
  WorkerPause,
  TaskKind,
} from '../shared/types.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { workingOn } from './tasks.ts';

// Доступ к данным. Вся работа с SQL — здесь.

const now = () => new Date().toISOString();

// --- настройки ---

export function getSetting<T>(db: Db, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

export function setSetting(db: Db, key: string, value: unknown): void {
  if (value === undefined) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    return;
  }
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}

export function getSettings(db: Db): Settings {
  const stored = getSetting<Partial<Settings>>(db, 'settings') ?? {};
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    conditions: { ...DEFAULT_SETTINGS.conditions, ...(stored.conditions ?? {}) },
    role: { ...DEFAULT_SETTINGS.role, ...(stored.role ?? {}) },
  };
}

export function updateSettings(db: Db, patch: Partial<Settings>): Settings {
  const next = { ...getSettings(db), ...patch };
  setSetting(db, 'settings', next);
  return next;
}

/** Состояние воркера, которое переживает перезапуск: пауза по лимиту и счётчик окна. */
export interface WorkerPersisted {
  pause: WorkerPause | null;
  waitingForCheck: boolean;
  windowStart: string | null;
  windowCount: number;
}

export function getWorkerState(db: Db): WorkerPersisted {
  return getSetting<WorkerPersisted>(db, 'worker') ?? { pause: null, waitingForCheck: false, windowStart: null, windowCount: 0 };
}

export function setWorkerState(db: Db, state: WorkerPersisted): void {
  setSetting(db, 'worker', state);
}

// --- публикации и вакансии ---

export interface StoredPublication {
  id: number;
  vacancyId: number;
  description: string;
  fingerprint: string;
}

export function findPublication(db: Db, sourceId: string, externalId: string): { id: number } | undefined {
  return db.prepare('SELECT id FROM publications WHERE source_id = ? AND external_id = ?').get(sourceId, externalId) as
    | { id: number }
    | undefined;
}

export function touchPublication(db: Db, id: number): void {
  db.prepare('UPDATE publications SET last_seen_at = ? WHERE id = ?').run(now(), id);
}

/** Кандидаты в копии (I-13): тот же ключ «компания + название» или тот же отпечаток текста. Только оригиналы. */
export function copyCandidates(db: Db, matchKey: string, fingerprint: string): StoredPublication[] {
  return db
    .prepare(
      `SELECT id, vacancy_id AS vacancyId, description, fingerprint FROM publications
       WHERE is_copy = 0 AND (match_key = ? OR fingerprint = ?)`,
    )
    .all(matchKey, fingerprint) as unknown as StoredPublication[];
}

export interface NewPublication {
  sourceId: string;
  externalId: string;
  url: string;
  title: string;
  company: string | null;
  description: string;
  publishedAt: string | null;
  matchKey: string;
  fingerprint: string;
  hints?: Record<string, unknown> | null;
}

/** Новая вакансия в очереди: статус «Новая» + оригинал-публикация + задание анализа (S-09). */
export function createVacancy(db: Db, pub: NewPublication): number {
  return transaction(db, () => {
    const at = now();
    const { lastInsertRowid } = db
      .prepare('INSERT INTO vacancies (title, company, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(pub.title, pub.company, 'new', at, at);
    const vacancyId = Number(lastInsertRowid);
    insertPublication(db, vacancyId, pub, null, null);
    db.prepare('INSERT INTO status_events (vacancy_id, status, actor, at) VALUES (?, ?, ?, ?)').run(vacancyId, 'new', 'system', at);
    db.prepare(
      'INSERT INTO jobs (vacancy_id, state, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)',
    ).run(vacancyId, 'pending', at, at, at);
    return vacancyId;
  });
}

/** Отсеяна по правилу без анализа (06 TR-01, TR-02): вакансия сразу в «Отсеянные · по правилу», задание закрыто. */
export function rejectByRule(db: Db, vacancyId: number, reason: { requirement: string; quote: string }): void {
  transaction(db, () => {
    const at = now();
    const reasons: Reason[] = [{ level: 'stop', requirement: reason.requirement, quote: reason.quote, quoteFound: true, mandatory: true, kind: 'condition', assessment: 'stop' }];
    db.prepare(
      `INSERT INTO analyses (vacancy_id, verdict, reasons_json, analyzer, model, duration_ms, created_at) VALUES (?, 'stop', ?, 'rule', NULL, 0, ?)`,
    ).run(vacancyId, JSON.stringify(reasons), at);
    setStatus(db, vacancyId, 'rejected', { verdict: 'stop', analysisError: null });
    db.prepare("UPDATE jobs SET state = 'done', last_error = NULL, updated_at = ? WHERE vacancy_id = ?").run(at, vacancyId);
  });
}

/** Копия (D-2): публикация, привязанная к существующей вакансии, с причиной и сходством. */
export function addCopy(db: Db, vacancyId: number, pub: NewPublication, reason: string, similarity: number): void {
  insertPublication(db, vacancyId, pub, reason, similarity);
}

function insertPublication(db: Db, vacancyId: number, pub: NewPublication, copyReason: string | null, similarity: number | null) {
  const at = now();
  db.prepare(
    `INSERT INTO publications (vacancy_id, source_id, external_id, url, title, company, description, published_at,
       match_key, fingerprint, is_copy, copy_reason, similarity, first_seen_at, last_seen_at, hints_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    vacancyId,
    pub.sourceId,
    pub.externalId,
    pub.url,
    pub.title,
    pub.company,
    pub.description,
    pub.publishedAt,
    pub.matchKey,
    pub.fingerprint,
    copyReason ? 1 : 0,
    copyReason,
    similarity,
    at,
    at,
    pub.hints ? JSON.stringify(pub.hints) : null,
  );
}

// --- очередь ---

export interface Job {
  id: number;
  vacancyId: number;
  sourceId: string;
  attempts: number;
  title: string;
  company: string | null;
  description: string;
  hints: Record<string, unknown> | null;
}

/** После сбоя или закрытия посреди анализа задания возвращаются в ожидание (NFR-06). */
export function resetRunningJobs(db: Db): number {
  return Number(db.prepare("UPDATE jobs SET state = 'pending', updated_at = ? WHERE state = 'running'").run(now()).changes);
}

export function claimJobs(db: Db, limit: number): Job[] {
  return transaction(db, () => {
    const jobs = db
      .prepare(
        `SELECT j.id, j.vacancy_id AS vacancyId, p.source_id AS sourceId, j.attempts, v.title, v.company, p.description, p.hints_json AS hintsJson
         FROM jobs j
         JOIN vacancies v ON v.id = j.vacancy_id
         JOIN publications p ON p.vacancy_id = v.id AND p.is_copy = 0
         WHERE j.state = 'pending' AND j.next_attempt_at <= ?
         ORDER BY j.id
         LIMIT ?`,
      )
      .all(now(), limit) as unknown as (Omit<Job, 'hints'> & { hintsJson: string | null })[];
    const mark = db.prepare("UPDATE jobs SET state = 'running', updated_at = ? WHERE id = ?");
    for (const job of jobs) mark.run(now(), job.id);
    return jobs.map(({ hintsJson, ...job }) => ({ ...job, hints: hintsJson ? JSON.parse(hintsJson) : null }));
  });
}

export function countJobs(db: Db): { pending: number; running: number } {
  const rows = db.prepare("SELECT state, COUNT(*) AS n FROM jobs WHERE state IN ('pending', 'running') GROUP BY state").all() as {
    state: string;
    n: number;
  }[];
  const get = (state: string) => rows.find((r) => r.state === state)?.n ?? 0;
  return { pending: get('pending'), running: get('running') };
}

/** Лимит: задание возвращается в очередь без траты попытки (LM-01). */
export function releaseJob(db: Db, jobId: number): void {
  db.prepare("UPDATE jobs SET state = 'pending', updated_at = ? WHERE id = ?").run(now(), jobId);
}

/** Раскладка по вердикту (BR-01…BR-05): мэтч и слабый гэп — «К решению», остальное — «Отсеяна». */
export function saveAnalysis(
  db: Db,
  job: Job,
  result: {
    verdict: Verdict;
    reasons: Reason[];
    analyzer: string;
    model: string | null;
    durationMs: number;
    effort?: string | null;
    details?: unknown;
    versions?: { promptHash: string; rulesHash: string; mapHash: string };
  },
): void {
  transaction(db, () => {
    const at = now();
    db.prepare(
      `INSERT INTO analyses (vacancy_id, verdict, reasons_json, analyzer, model, duration_ms, created_at,
         result_json, effort, prompt_hash, rules_hash, map_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      job.vacancyId,
      result.verdict,
      JSON.stringify(result.reasons),
      result.analyzer,
      result.model,
      result.durationMs,
      at,
      result.details === undefined ? null : JSON.stringify(result.details),
      result.effort ?? null,
      result.versions?.promptHash ?? null,
      result.versions?.rulesHash ?? null,
      result.versions?.mapHash ?? null,
    );
    const status: VacancyStatus = result.verdict === 'match' || result.verdict === 'weak_gap' ? 'to_decide' : 'rejected';
    setStatus(db, job.vacancyId, status, { verdict: result.verdict, analysisError: null });
    db.prepare("UPDATE jobs SET state = 'done', last_error = NULL, updated_at = ? WHERE id = ?").run(at, job.id);
  });
}

export const MAX_ATTEMPTS = 3;

/** S-10: повтор с задержкой; после 3 неудач — во «Входящие» без вердикта с пометкой «ошибка анализа». */
export function failJob(db: Db, job: Job, error: string, retryDelayMs: number): 'retry' | 'failed' {
  return transaction(db, () => {
    const attempts = job.attempts + 1;
    const at = now();
    if (attempts >= MAX_ATTEMPTS) {
      db.prepare("UPDATE jobs SET state = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?").run(
        attempts,
        error,
        at,
        job.id,
      );
      setStatus(db, job.vacancyId, 'to_decide', { verdict: null, analysisError: error });
      return 'failed';
    }
    const next = new Date(Date.now() + retryDelayMs).toISOString();
    db.prepare("UPDATE jobs SET state = 'pending', attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?").run(
      attempts,
      error,
      next,
      at,
      job.id,
    );
    return 'retry';
  });
}

function setStatus(
  db: Db,
  vacancyId: number,
  status: VacancyStatus,
  fields: { verdict: Verdict | null; analysisError: string | null },
): void {
  const at = now();
  db.prepare(
    "UPDATE vacancies SET status = ?, verdict = ?, analysis_error = ?, status_owner = 'system', updated_at = ? WHERE id = ?",
  ).run(
    status,
    fields.verdict,
    fields.analysisError,
    at,
    vacancyId,
  );
  db.prepare('INSERT INTO status_events (vacancy_id, status, actor, at) VALUES (?, ?, ?, ?)').run(vacancyId, status, 'system', at);
}

// --- виденные ID источника (DS-06) ---

export function hasSeenAny(db: Db, sourceId: string): boolean {
  return db.prepare('SELECT 1 FROM source_seen WHERE source_id = ? LIMIT 1').get(sourceId) !== undefined;
}

export function isSeen(db: Db, sourceId: string, externalId: string): boolean {
  return db.prepare('SELECT 1 FROM source_seen WHERE source_id = ? AND external_id = ?').get(sourceId, externalId) !== undefined;
}

export function markSeen(db: Db, sourceId: string, externalIds: string[]): void {
  if (externalIds.length === 0) return;
  transaction(db, () => {
    const insert = db.prepare('INSERT OR IGNORE INTO source_seen (source_id, external_id, seen_at) VALUES (?, ?, ?)');
    const at = now();
    for (const id of externalIds) insert.run(sourceId, id, at);
  });
}

// --- проверки источников ---

export function startCheckRun(db: Db): number {
  return Number(db.prepare('INSERT INTO check_runs (started_at) VALUES (?)').run(now()).lastInsertRowid);
}

export function finishCheckRun(db: Db, id: number, results: SourceResult[]): void {
  db.prepare('UPDATE check_runs SET finished_at = ?, results_json = ? WHERE id = ?').run(now(), JSON.stringify(results), id);
}

/** Последний результат каждого источника: LinkedIn может проверяться отдельно — после входа (08 UX-23). */
export function latestSourceResults(db: Db): { finishedAt: string; results: SourceResult[] } | null {
  const rows = db
    .prepare('SELECT finished_at, results_json FROM check_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 30')
    .all() as { finished_at: string; results_json: string }[];
  if (!rows.length) return null;
  const bySource = new Map<string, SourceResult>();
  for (const row of rows) {
    for (const r of JSON.parse(row.results_json) as SourceResult[]) if (!bySource.has(r.sourceId)) bySource.set(r.sourceId, { ...r, checkedAt: row.finished_at });
  }
  return { finishedAt: rows[0].finished_at, results: [...bySource.values()] };
}

/** Когда источник в последний раз собрался без ошибки и без шага соискателя — для периода поиска LinkedIn (ADR 0014). */
export function lastSourceSuccessAt(db: Db, sourceId: string): string | null {
  const rows = db
    .prepare('SELECT finished_at, results_json FROM check_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 50')
    .all() as { finished_at: string; results_json: string }[];
  for (const row of rows) {
    const r = (JSON.parse(row.results_json) as SourceResult[]).find((x) => x.sourceId === sourceId);
    if (r && !r.error && !r.needsLogin) return row.finished_at;
  }
  return null;
}

// --- списки для интерфейса ---

interface VacancyQueryRow {
  id: number;
  title: string;
  company: string | null;
  status: VacancyStatus;
  status_owner: 'system' | 'user';
  verdict: Verdict | null;
  analysis_error: string | null;
  seen_at: string | null;
  channel: VacancyRow['channel'];
  last_contact_at: string | null;
  ready_result: TaskKind | null;
  updated_at: string;
  source_id: string;
  url: string;
  published_at: string | null;
  reasons_json: string | null;
  summary: string | null;
  copies: number;
  user_verdict: Verdict | null;
}

const VACANCY_SELECT = `SELECT v.id, v.title, v.company, v.status, v.status_owner, v.verdict, v.analysis_error,
              v.seen_at, v.channel, v.last_contact_at, v.ready_result, v.updated_at,
              p.source_id, p.url, p.published_at,
              (SELECT a.reasons_json FROM analyses a WHERE a.vacancy_id = v.id ORDER BY a.id DESC LIMIT 1) AS reasons_json,
              (SELECT json_extract(a.result_json, '$.summary') FROM analyses a WHERE a.vacancy_id = v.id ORDER BY a.id DESC LIMIT 1) AS summary,
              (SELECT COUNT(*) FROM publications c WHERE c.vacancy_id = v.id AND c.is_copy = 1) AS copies,
              (SELECT d.correct_verdict FROM disagreements d WHERE d.vacancy_id = v.id ORDER BY d.id DESC LIMIT 1) AS user_verdict
       FROM vacancies v
       JOIN publications p ON p.vacancy_id = v.id AND p.is_copy = 0`;

/** Вакансии с последним разбором; `where` — условие по `v.`, без пользовательского ввода в тексте. */
export function queryVacancies(
  db: Db,
  where: string,
  params: (string | number)[],
  order = 'v.created_at DESC, v.id DESC',
): (VacancyRow & { updatedAt: string })[] {
  const rows = db.prepare(`${VACANCY_SELECT} WHERE ${where} ORDER BY ${order}`).all(...params) as unknown as VacancyQueryRow[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    company: r.company,
    sourceId: r.source_id,
    url: r.url,
    publishedAt: r.published_at,
    status: r.status,
    statusOwner: r.status_owner,
    verdict: r.verdict,
    userVerdict: r.status_owner === 'user' ? r.user_verdict : null,
    analysisError: r.analysis_error,
    reasons: r.reasons_json ? (JSON.parse(r.reasons_json) as Reason[]) : [],
    copies: r.copies,
    summary: r.summary,
    seen: r.seen_at !== null,
    channel: r.channel,
    lastContactAt: r.last_contact_at,
    working: workingOn(r.id),
    ready: r.ready_result,
    updatedAt: r.updated_at,
  }));
}

export function listVacancies(db: Db, status: VacancyStatus): VacancyRow[] {
  // Новые сверху (MR-05).
  return queryVacancies(db, 'v.status = ?', [status]);
}

/** Последний разбор вакансии — для раскрытой строки списка. */
export function getAnalysisDetails(db: Db, vacancyId: number): AnalysisDetails | null {
  const row = db
    .prepare('SELECT result_json, model, effort, duration_ms FROM analyses WHERE vacancy_id = ? ORDER BY id DESC LIMIT 1')
    .get(vacancyId) as { result_json: string | null; model: string | null; effort: string | null; duration_ms: number | null } | undefined;
  if (!row) return null;
  const details = row.result_json ? (JSON.parse(row.result_json) as Partial<AnalysisDetails>) : {};
  return {
    summary: details.summary ?? null,
    facts: details.facts ?? null,
    mapProposals: details.mapProposals ?? [],
    model: row.model,
    effort: row.effort,
    durationMs: row.duration_ms,
  };
}

export function listDuplicates(db: Db): DuplicateRow[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.title, c.company, c.source_id, c.url, c.copy_reason, c.similarity,
              v.id AS vacancy_id, v.title AS original_title, v.company AS original_company
       FROM publications c JOIN vacancies v ON v.id = c.vacancy_id
       WHERE c.is_copy = 1
       ORDER BY c.id DESC`,
    )
    .all() as {
    id: number;
    title: string;
    company: string | null;
    source_id: string;
    url: string;
    copy_reason: string;
    similarity: number | null;
    vacancy_id: number;
    original_title: string;
    original_company: string | null;
  }[];
  return rows.map((r) => ({
    publicationId: r.id,
    title: r.title,
    company: r.company,
    sourceId: r.source_id,
    url: r.url,
    reason: r.copy_reason,
    similarity: r.similarity,
    original: { vacancyId: r.vacancy_id, title: r.original_title, company: r.original_company },
  }));
}

export function counts(db: Db): { inbox: number; unseen: number; applications: number; rejected: number; rejectedUnseen: number; duplicates: number; interviews: number; interviewsPending: number } {
  const at = new Date().toISOString();
  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    inbox: one("SELECT COUNT(*) AS n FROM vacancies WHERE status = 'to_decide'"),
    unseen: one("SELECT COUNT(*) AS n FROM vacancies WHERE status = 'to_decide' AND seen_at IS NULL"),
    applications: one("SELECT COUNT(*) AS n FROM vacancies WHERE status IN ('applied', 'ignored', 'reply', 'screen', 'tech', 'fit')"),
    rejected: one("SELECT COUNT(*) AS n FROM vacancies WHERE status = 'rejected'"),
    // 08 BR-06: на проверку — отсеянные системой; «Отсеяно вами» не проверяется.
    rejectedUnseen: one("SELECT COUNT(*) AS n FROM vacancies WHERE status = 'rejected' AND status_owner = 'system' AND seen_at IS NULL"),
    duplicates: one('SELECT COUNT(*) AS n FROM publications WHERE is_copy = 1'),
    // 08 TP-5b: предстоящие интервью — на вкладке «Календарь»; прошедшие без «Как прошло?» — IV-07.
    interviews: (db.prepare('SELECT COUNT(*) AS n FROM interviews WHERE outcome IS NULL AND starts_at >= ?').get(at) as { n: number }).n,
    interviewsPending: (
      db.prepare("SELECT COUNT(*) AS n FROM interviews WHERE outcome IS NULL AND datetime(starts_at, '+' || duration_min || ' minutes') < datetime(?)").get(at) as { n: number }
    ).n,
  };
}
