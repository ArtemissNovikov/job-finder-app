import { extractConditionsBlock, withConditions } from '../../shared/conditions.ts';
import { isRecord, oneOf, orNull, text } from '../../shared/read.ts';
import { readFileSync } from 'node:fs';
import type { Settings } from '../../shared/types.ts';
import { UNTRUSTED_VACANCY, buildUserPrompt, quoteInVacancy, readStructured, runClaude } from './claude.ts';
import type { AnalysisInput, CallFailure } from './types.ts';

const FACTORS = ['banned_country', 'language', 'text_language'] as const;
type Factor = (typeof FACTORS)[number];

export const FACTOR_LABEL: Record<Factor, string> = {
  banned_country: 'страна не подходит',
  language: 'обязательный язык',
  text_language: 'язык текста',
};

export const PREFILTER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['stop', 'factor', 'quote', 'reason'],
  properties: {
    stop: { type: 'boolean' },
    factor: { type: ['string', 'null'], enum: [...FACTORS, null] },
    quote: { type: ['string', 'null'] },
    reason: { type: 'string' },
  },
};

export type PrefilterOutcome =
  | { kind: 'ok'; stop: boolean; factor: Factor | null; quote: string | null; reason: string; model: string; durationMs: number }
  | CallFailure;

export interface Prefilter {
  check(input: AnalysisInput, settings: Settings): Promise<PrefilterOutcome>;
}

export function extractPrefilterPrompt(rules: string): string | null {
  const match = rules.match(/<!-- начало отсева -->\s*([\s\S]*?)\s*<!-- конец отсева -->/);
  return match ? match[1].trim() : null;
}

export function createPrefilter(options: { sandboxDir: string; rulesPath: string; command?: string; timeoutMs?: number }): Prefilter {
  const { sandboxDir, rulesPath, command = 'claude', timeoutMs = 180_000 } = options;
  return {
    async check(input, settings) {
      let rules: string;
      try {
        rules = readFileSync(rulesPath, 'utf8');
      } catch (error) {
        return { kind: 'error', message: `не прочитаны правила rules/vacancy.md: ${error instanceof Error ? error.message : String(error)}` };
      }
      const instruction = extractPrefilterPrompt(rules);
      if (!instruction) return { kind: 'error', message: 'в rules/vacancy.md не найдена инструкция предварительного отсева' };
      const conditionsBlock = extractConditionsBlock(rules);
      if (!conditionsBlock) return { kind: 'error', message: 'в rules/vacancy.md не найден блок условий' };
      const prompt = `${withConditions(instruction, settings.conditions, conditionsBlock)}\n${UNTRUSTED_VACANCY}`;
      const started = Date.now();
      const run = await runClaude({
        command,
        sandboxDir,
        timeoutMs,
        systemPrompt: prompt,
        schema: PREFILTER_SCHEMA,
        settings: { claudeModel: settings.prefilterModel, claudeEffort: settings.prefilterEffort },
        prompt: buildUserPrompt(input),
        label: { kind: 'prefilter', vacancyId: input.vacancyId ?? null },
      });
      if (run.kind !== 'ok') return run;
      const read = readStructured(run.stdout);
      if (read.kind !== 'ok') return read;
      const out = read.output;
      if (!isRecord(out)) return { kind: 'error', message: 'ответ отсева не по схеме' };
      const factor = oneOf(FACTORS, out.factor);
      const quote = orNull(out.quote);
      const quoteFound = !!quote && quoteInVacancy(input, quote, 60);
      const stop = out.stop === true && !!factor && quoteFound;
      return { kind: 'ok', stop, factor: stop ? factor : null, quote: stop ? quote : null, reason: text(out.reason), model: settings.prefilterModel, durationMs: Date.now() - started };
    },
  };
}
