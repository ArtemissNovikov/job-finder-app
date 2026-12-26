import type { Usage } from './repo.ts';
import { numberOrNull, record } from '../shared/read.ts';

// Учёт расхода Claude (П-5): каждый вызов `claude -p` — токены и расчётная стоимость из ответа CLI.
// По подписке деньги не списываются, но `total_cost_usd` показывает относительный расход лимита (07, П-2).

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
