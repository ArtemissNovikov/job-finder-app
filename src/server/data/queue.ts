import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import type { Reason, Verdict } from '../../shared/types.ts';
import { verdictStatus } from '../../shared/types.ts';
import { isRecord } from '../../shared/read.ts';
import { all, json, now, number, one, readAll, run, text, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';
import { setAnalysisResult } from './status.ts';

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

function toJob(row: Row): Job {
  const hints = json(row, 'hints_json');
  return {
    id: number(row, 'id'),
    vacancyId: number(row, 'vacancy_id'),
    sourceId: text(row, 'source_id'),
    attempts: number(row, 'attempts'),
    title: text(row, 'title'),
    company: textOrNull(row, 'company'),
    description: text(row, 'description'),
    hints: isRecord(hints) ? hints : null,
  };
}

/** Задание у вакансии одно: ждущее или идущее остаётся как есть, законченное начинается заново. */
export function enqueue(db: Db, vacancyId: number, at: string): void {
  run(
    db,
    `INSERT INTO jobs (vacancy_id, state, attempts, next_attempt_at, created_at, updated_at) VALUES (?, 'pending', 0, ?, ?, ?)
       ON CONFLICT(vacancy_id) DO UPDATE SET state = 'pending', attempts = 0, last_error = NULL, next_attempt_at = excluded.next_attempt_at,
         updated_at = excluded.updated_at
       WHERE jobs.state NOT IN ('pending', 'running')`,
    vacancyId,
    at,
    at,
    at,
  );
}

export function isQueued(db: Db, vacancyId: number): boolean {
  return one(db, "SELECT 1 FROM jobs WHERE vacancy_id = ? AND state IN ('pending', 'running')", vacancyId) !== undefined;
}

export function resetRunningJobs(db: Db): number {
  return run(db, "UPDATE jobs SET state = 'pending', updated_at = ? WHERE state = 'running'", now()).changes;
}

export function claimJobs(db: Db, limit: number): Job[] {
  return transaction(db, () => {
    const rows = all(
      db,
      `SELECT j.id, j.vacancy_id, p.source_id, j.attempts, v.title, v.company, p.description, p.hints_json
         FROM jobs j
         JOIN vacancies v ON v.id = j.vacancy_id
         JOIN publications p ON p.vacancy_id = v.id AND p.is_copy = 0
         WHERE j.state = 'pending' AND j.next_attempt_at <= ?
         ORDER BY j.id
         LIMIT ?`,
      now(),
      limit,
    );
    const jobs = readAll(rows, toJob);
    for (const job of jobs) run(db, "UPDATE jobs SET state = 'running', updated_at = ? WHERE id = ?", now(), job.id);
    return jobs;
  });
}

export function countJobs(db: Db): { pending: number; running: number } {
  const rows = all(db, "SELECT state, COUNT(*) AS n FROM jobs WHERE state IN ('pending', 'running') GROUP BY state");
  const count = (state: string) => Number(rows.find((row) => row.state === state)?.n ?? 0);
  return { pending: count('pending'), running: count('running') };
}

/** Лимит: задание возвращается в очередь без траты попытки (LM-01). */
export function releaseJob(db: Db, jobId: number): void {
  run(db, "UPDATE jobs SET state = 'pending', updated_at = ? WHERE id = ?", now(), jobId);
}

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
    run(
      db,
      `INSERT INTO analyses (vacancy_id, verdict, reasons_json, analyzer, model, duration_ms, created_at,
         result_json, effort, prompt_hash, rules_hash, map_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    run(db, "UPDATE jobs SET state = 'done', last_error = NULL, updated_at = ? WHERE id = ?", at, job.id);
  });
}

export const MAX_ATTEMPTS = 3;

/** S-10: повтор с задержкой; после 3 неудач — во «Входящие» без вердикта с пометкой «ошибка анализа». */
export function failJob(db: Db, job: Job, error: string, retryDelayMs: number): 'retry' | 'failed' {
  return transaction(db, () => {
    const attempts = job.attempts + 1;
    const at = now();
    if (attempts >= MAX_ATTEMPTS) {
      run(db, "UPDATE jobs SET state = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?", attempts, error, at, job.id);
      setAnalysisResult(db, job.vacancyId, 'to_decide', { verdict: null, analysisError: error });
      return 'failed';
    }
    const next = new Date(Date.now() + retryDelayMs).toISOString();
    run(db, "UPDATE jobs SET state = 'pending', attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?", attempts, error, next, at, job.id);
    return 'retry';
  });
}
