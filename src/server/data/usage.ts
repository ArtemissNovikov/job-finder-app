import type { Db } from '../db.ts';
import type { FailureKind, UsageSummary } from '../../shared/types.ts';
import { all, choice, now, number, readAll, run, text } from './sql.ts';

const CALL_KINDS = ['analysis', 'prefilter', 'titles', 'message', 'contacts', 'agent', 'probe', 'resume', 'review'] as const;
export type CallKind = (typeof CALL_KINDS)[number];

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
  turns: number | null;
}

export interface CallRecord {
  kind: CallKind;
  vacancyId: number | null;
  model: string;
  effort: string;
  durationMs: number;
  outcome: 'ok' | FailureKind;
  usage: Usage;
}

export function recordCall(db: Db, call: CallRecord): void {
  run(
    db,
    `INSERT INTO llm_calls (kind, vacancy_id, model, effort, duration_ms, outcome, input_tokens, output_tokens,
       cache_read_tokens, cache_creation_tokens, cost_usd, turns, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    call.kind,
    call.vacancyId,
    call.model,
    call.effort,
    call.durationMs,
    call.outcome,
    call.usage.inputTokens,
    call.usage.outputTokens,
    call.usage.cacheReadTokens,
    call.usage.cacheCreationTokens,
    call.usage.costUsd,
    call.usage.turns,
    now(),
  );
}

export function usageSummary(db: Db, hours: number): UsageSummary {
  const rows = all(
    db,
    `SELECT kind, model, effort, COUNT(*) AS calls, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
            SUM(cache_read_tokens) AS cache_read, SUM(cache_creation_tokens) AS cache_creation,
            SUM(COALESCE(cost_usd, 0)) AS cost, SUM(duration_ms) AS duration
       FROM llm_calls WHERE at >= ? GROUP BY kind, model, effort ORDER BY cost DESC`,
    new Date(Date.now() - hours * 3_600_000).toISOString(),
  );
  const groups = readAll(rows, (row) => ({
    kind: choice(row, 'kind', CALL_KINDS),
    model: text(row, 'model'),
    effort: text(row, 'effort'),
    calls: number(row, 'calls'),
    inputTokens: number(row, 'input'),
    outputTokens: number(row, 'output'),
    cacheReadTokens: number(row, 'cache_read'),
    cacheCreationTokens: number(row, 'cache_creation'),
    costUsd: number(row, 'cost'),
    durationMs: number(row, 'duration'),
  }));
  return { hours, totalCostUsd: groups.reduce((sum, g) => sum + g.costUsd, 0), groups };
}
