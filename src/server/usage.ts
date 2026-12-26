import type { Usage } from './repo.ts';

// Учёт расхода Claude (П-5): каждый вызов `claude -p` — токены и расчётная стоимость из ответа CLI.
// По подписке деньги не списываются, но `total_cost_usd` показывает относительный расход лимита (07, П-2).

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
