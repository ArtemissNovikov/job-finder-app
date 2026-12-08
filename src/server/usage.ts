import type { Db } from './db.ts';
import type { UsageSummary } from '../shared/types.ts';

// Учёт расхода Claude (П-5): каждый вызов `claude -p` — токены и расчётная стоимость из ответа CLI.
// По подписке деньги не списываются, но `total_cost_usd` показывает относительный расход лимита (07, П-2).

export type CallKind = 'analysis' | 'prefilter' | 'titles' | 'message' | 'contacts' | 'agent' | 'probe' | 'resume' | 'review';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
  turns: number | null;
}

/** Расход из JSON-ответа CLI; нет полей — нули. */
export function parseUsage(stdout: string): Usage {
  try {
    const payload = JSON.parse(stdout) as {
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
      total_cost_usd?: number;
      num_turns?: number;
    };
    const u = payload.usage ?? {};
    return {
      inputTokens: Number(u.input_tokens ?? 0),
      outputTokens: Number(u.output_tokens ?? 0),
      cacheReadTokens: Number(u.cache_read_input_tokens ?? 0),
      cacheCreationTokens: Number(u.cache_creation_input_tokens ?? 0),
      costUsd: typeof payload.total_cost_usd === 'number' ? payload.total_cost_usd : null,
      turns: typeof payload.num_turns === 'number' ? payload.num_turns : null,
    };
  } catch {
    return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: null, turns: null };
  }
}

export interface CallRecord {
  kind: CallKind;
  vacancyId: number | null;
  model: string;
  effort: string;
  durationMs: number;
  outcome: 'ok' | 'limit' | 'error';
  usage: Usage;
}

export function recordCall(db: Db, call: CallRecord): void {
  db.prepare(
    `INSERT INTO llm_calls (kind, vacancy_id, model, effort, duration_ms, outcome, input_tokens, output_tokens,
       cache_read_tokens, cache_creation_tokens, cost_usd, turns, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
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
    new Date().toISOString(),
  );
}

/** Сводка за последние `hours` часов по видам вызовов — «на что ушло». */
export function usageSummary(db: Db, hours: number): UsageSummary {
  const since = new Date(Date.now() - hours * 3_600_000).toISOString();
  const rows = db
    .prepare(
      `SELECT kind, model, effort, COUNT(*) AS calls, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
              SUM(cache_read_tokens) AS cache_read, SUM(cache_creation_tokens) AS cache_creation,
              SUM(COALESCE(cost_usd, 0)) AS cost, SUM(duration_ms) AS duration
       FROM llm_calls WHERE at >= ? GROUP BY kind, model, effort ORDER BY cost DESC`,
    )
    .all(since) as Record<string, number | string>[];
  const groups = rows.map((r) => ({
    kind: String(r.kind) as CallKind,
    model: String(r.model),
    effort: String(r.effort),
    calls: Number(r.calls),
    inputTokens: Number(r.input),
    outputTokens: Number(r.output),
    cacheReadTokens: Number(r.cache_read),
    cacheCreationTokens: Number(r.cache_creation),
    costUsd: Number(r.cost),
    durationMs: Number(r.duration),
  }));
  return { hours, totalCostUsd: groups.reduce((sum, g) => sum + g.costUsd, 0), groups };
}
