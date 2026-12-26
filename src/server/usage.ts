import type { Usage } from './repo.ts';
import { numberOrNull, record } from '../shared/read.ts';

// По подписке деньги не списываются: total_cost_usd — мера расхода лимита.

export function parseUsage(stdout: string): Usage {
  try {
    const payload = record(JSON.parse(stdout));
    const usage = record(payload.usage);
    return {
      inputTokens: numberOrNull(usage.input_tokens) ?? 0,
      outputTokens: numberOrNull(usage.output_tokens) ?? 0,
      cacheReadTokens: numberOrNull(usage.cache_read_input_tokens) ?? 0,
      cacheCreationTokens: numberOrNull(usage.cache_creation_input_tokens) ?? 0,
      costUsd: numberOrNull(payload.total_cost_usd),
      turns: numberOrNull(payload.num_turns),
    };
  } catch {
    return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: null, turns: null };
  }
}
