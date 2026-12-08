import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type {
  AnalysisDetails,
  DuplicateRow,
  Reason,
  Settings,
  SourceResult,
  TitleDroppedRow,
  VacancyRow,
  VacancyStatus,
  Verdict,
  WorkerPause,
  TaskKind,
} from '../shared/types.ts';
import { ACTIVE_STATUSES, DEFAULT_SETTINGS, verdictStatus } from '../shared/types.ts';
import type { AppState } from '../shared/types.ts';
import { sanitizeConditions } from '../shared/conditions.ts';
import { sanitizeFilters } from '../shared/filters.ts';
import { sanitizeOnboarding } from '../shared/setup.ts';
import type { Filter } from '../shared/filters.ts';
import { sanitizeRole, upgradeRole, withRoleIds } from '../shared/role.ts';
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

/** В базе есть хотя бы одна вакансия — профиль настроен ещё до экрана настройки (25 FL-07). */
export function hasVacancies(db: Db): boolean {
  return db.prepare('SELECT 1 FROM vacancies LIMIT 1').get() !== undefined;
}

/** Прежние поиски LinkedIn (до фильтров, 05 DS-09 в редакции до 2026-12-03) — в фильтры как есть: слова, номер места, «удалённо». */
function legacyLinkedinFilters(searches: unknown): Filter[] {
  if (!Array.isArray(searches)) return [];
  return (searches as { label?: string; keywords?: string; geoId?: string; remote?: boolean; enabled?: boolean }[])
    .filter((s) => s && typeof s.keywords === 'string' && /^\d+$/.test(String(s.geoId)))
    .map((s, i) => ({
      id: `f${i + 1}`, source: 'linkedin' as const, roleIds: [], keywords: s.keywords!, place: { kind: 'other' as const, label: String(s.label ?? '') }, remote: s.remote === true, level: null,
      approved: s.enabled !== false, enabled: s.enabled !== false, reset: null, countryFlagged: false, geoId: String(s.geoId), feed: null,
    }));
}

export function getSettings(db: Db): Settings {
  const raw = getSetting<Record<string, unknown>>(db, 'settings') ?? {};
  // Прежние поля поисков — до фильтров: у профиля с вакансиями переводятся в фильтры, у остальных отбрасываются (25, раздел 4.2).
  const { linkedinSearches: legacySearches, hirifyFeedIds: legacyFeeds, ...rest } = raw;
  const stored = rest as Partial<Settings>;
  const migrate = stored.filters === undefined && (legacySearches !== undefined || legacyFeeds !== undefined) && hasVacancies(db);
  // 06 версия 1.18: роль и условия в прежнем виде переводятся в нынешний при чтении — ничего не теряется,
  // прежние поля уходят из базы со следующей записью настроек.
  const legacyExtra = (stored.conditions as Record<string, unknown> | undefined)?.extra;
  const role = { ...DEFAULT_SETTINGS.role, ...sanitizeRole(upgradeRole(stored.role, legacyExtra)) };
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    filters: stored.filters === undefined ? (migrate ? legacyLinkedinFilters(legacySearches) : []) : sanitizeFilters(stored.filters),
    hirifyLegacyFeeds: stored.filters === undefined ? (migrate ? ((legacyFeeds as number[] | null | undefined) ?? 'all') : null) : (stored.hirifyLegacyFeeds ?? null),
    conditions: { ...DEFAULT_SETTINGS.conditions, ...sanitizeConditions(stored.conditions) },
    role: { ...role, roles: withRoleIds(role.roles, role.roles) },
    onboarding: sanitizeOnboarding(stored.onboarding),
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

/** Раскладка по вердикту (BR-01…BR-05): подходящие — «К решению», «Не подходит» — «Отсеяна». */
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
    setAnalysisResult(db, job.vacancyId, verdictStatus(result.verdict), { verdict: result.verdict, analysisError: null });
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
      setAnalysisResult(db, job.vacancyId, 'to_decide', { verdict: null, analysisError: error });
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

/** Статусы, которые система пересчитывает сама (08 ST-01), — пока их владелец система. */
const SYSTEM_STATUSES: VacancyStatus[] = ['new', 'to_decide', 'rejected'];

/**
 * Итог разбора у вакансии. Статус меняется, только если он системный (08 ST-01): соискатель мог пропустить вакансию,
 * откликнуться или не согласиться с вердиктом, пока она ждала перепроверки или повтора, — его решение разбор не трогает.
 * Тогда обновляется только вердикт; неудачный разбор прежний вердикт не стирает, а ставит пометку ошибки.
 */
function setAnalysisResult(
  db: Db,
  vacancyId: number,
  status: VacancyStatus,
  fields: { verdict: Verdict | null; analysisError: string | null },
): void {
  const at = now();
  const moved = db
    .prepare(
      `UPDATE vacancies SET status = ?, verdict = ?, analysis_error = ?, updated_at = ?
       WHERE id = ? AND status_owner = 'system' AND status IN (${SYSTEM_STATUSES.map(() => '?').join(', ')})`,
    )
    .run(status, fields.verdict, fields.analysisError, at, vacancyId, ...SYSTEM_STATUSES).changes;
  if (moved) {
    db.prepare('INSERT INTO status_events (vacancy_id, status, actor, at) VALUES (?, ?, ?, ?)').run(vacancyId, status, 'system', at);
    return;
  }
  db.prepare('UPDATE vacancies SET verdict = COALESCE(?, verdict), analysis_error = ? WHERE id = ?').run(fields.verdict, fields.analysisError, vacancyId);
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

// --- отбор по названию (06 раздел 1): память решений и список отсеянных ---

/** Сколько дней отсеянные по названию видны в списке и ждут «Всё-таки проверить» (06 TR-09). */
export const TITLE_DROPPED_DAYS = 30;

export interface TitleCardRow {
  externalId: string;
  title: string;
  company: string | null;
  url: string | null;
}

/** Сохранённые решения по карточкам источника (TR-08): решение и вернул ли карточку соискатель. */
export function titleDecisions(db: Db, sourceId: string, externalIds: string[]): Map<string, { decision: string; restored: boolean }> {
  const found = new Map<string, { decision: string; restored: boolean }>();
  const select = db.prepare('SELECT decision, restored_at FROM title_decisions WHERE source_id = ? AND external_id = ?');
  for (const id of externalIds) {
    const row = select.get(sourceId, id) as { decision: string; restored_at: string | null } | undefined;
    if (row) found.set(id, { decision: row.decision, restored: row.restored_at !== null });
  }
  return found;
}

export function saveTitleDecisions(
  db: Db,
  sourceId: string,
  rows: (TitleCardRow & { decision: string; role: string | null; grade: string | null })[],
): void {
  if (rows.length === 0) return;
  transaction(db, () => {
    const insert = db.prepare(
      `INSERT INTO title_decisions (source_id, external_id, title, company, url, decision, role, grade, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, external_id) DO NOTHING`,
    );
    const at = now();
    for (const r of rows) insert.run(sourceId, r.externalId, r.title, r.company, r.url, r.decision, r.role, r.grade, at);
  });
}

/** Список «по названию» (TR-09, 08 UX-25): отсеянные за последние дни, новые сверху; возвращённые соискателем — нет. */
export function listTitleDropped(db: Db, days = TITLE_DROPPED_DAYS): TitleDroppedRow[] {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT source_id, external_id, title, company, url, decision, role, grade, decided_at FROM title_decisions
       WHERE decision != 'keep' AND restored_at IS NULL AND decided_at >= ? ORDER BY decided_at DESC, rowid DESC`,
    )
    .all(since) as unknown as { source_id: string; external_id: string; title: string; company: string | null; url: string | null; decision: TitleDroppedRow['decision']; role: string | null; grade: string | null; decided_at: string }[];
  return rows.map((r) => ({ sourceId: r.source_id, externalId: r.external_id, title: r.title, company: r.company, url: r.url, decision: r.decision, role: r.role, grade: r.grade, decidedAt: r.decided_at }));
}

/**
 * «Всё-таки проверить» (TR-09): карточка уходит из списка и снова становится невиденной — источник прочитает её
 * в следующую проверку, минуя отбор по названию. Нет такой отсеянной карточки — false.
 */
export function restoreTitleDecision(db: Db, sourceId: string, externalId: string): boolean {
  return transaction(db, () => {
    const changed = db
      .prepare("UPDATE title_decisions SET restored_at = ? WHERE source_id = ? AND external_id = ? AND decision != 'keep' AND restored_at IS NULL")
      .run(now(), sourceId, externalId).changes;
    if (!changed) return false;
    db.prepare('DELETE FROM source_seen WHERE source_id = ? AND external_id = ?').run(sourceId, externalId);
    return true;
  });
}

/** Возвращённые соискателем карточки, которые источник ещё не прочитал: читаются первыми, даже если ушли из выдачи. */
export function restoredTitleCards(db: Db, sourceId: string, days = TITLE_DROPPED_DAYS): TitleCardRow[] {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT d.external_id, d.title, d.company, d.url FROM title_decisions d
       WHERE d.source_id = ? AND d.restored_at >= ?
         AND NOT EXISTS (SELECT 1 FROM publications p WHERE p.source_id = d.source_id AND p.external_id = d.external_id)
       ORDER BY d.restored_at`,
    )
    .all(sourceId, since) as unknown as { external_id: string; title: string; company: string | null; url: string | null }[];
  return rows.map((r) => ({ externalId: r.external_id, title: r.title, company: r.company, url: r.url }));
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

/** Счётчики вкладок. Числа «Календаря» — из interviews.upcoming(): те же интервью, что в «Ближайших» и «Как прошло?». */
export function counts(db: Db): Omit<AppState['counts'], 'interviews' | 'interviewsPending'> {
  const one = (sql: string, ...params: string[]) => (db.prepare(sql).get(...params) as { n: number }).n;
  return {
    inbox: one("SELECT COUNT(*) AS n FROM vacancies WHERE status = 'to_decide'"),
    unseen: one("SELECT COUNT(*) AS n FROM vacancies WHERE status = 'to_decide' AND seen_at IS NULL"),
    applications: one(`SELECT COUNT(*) AS n FROM vacancies WHERE status IN (${ACTIVE_STATUSES.map(() => '?').join(', ')})`, ...ACTIVE_STATUSES),
    rejected: one("SELECT COUNT(*) AS n FROM vacancies WHERE status = 'rejected'"),
    // 08 BR-06: на проверку — отсеянные системой; «Отсеяно вами» не проверяется.
    rejectedUnseen: one("SELECT COUNT(*) AS n FROM vacancies WHERE status = 'rejected' AND status_owner = 'system' AND seen_at IS NULL"),
    duplicates: one('SELECT COUNT(*) AS n FROM publications WHERE is_copy = 1'),
  };
}
