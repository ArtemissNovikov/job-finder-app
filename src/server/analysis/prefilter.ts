import { extractConditionsBlock, withConditions } from '../../shared/conditions.ts';
import { isRecord, orNull, text } from '../../shared/read.ts';
import { readFileSync } from 'node:fs';
import type { Settings } from '../../shared/types.ts';
import { buildUserPrompt, quoteInVacancy, readStructured, runClaude } from './claude.ts';
import type { AnalysisInput } from './types.ts';

// Предварительный отсев дешёвой моделью (06 раздел 9): только явные отказы по условию из закрытого списка (PF-01, PF-02).
// Инструкция — блок «отсева» файла правил с тем же блоком условий, что у анализа (PF-06, CN-03): правка действует
// со следующей вакансии, как у памятки (ST-04).

// 06 PF-02: три основания блока условий; грейд, роль и особые правила оценивает анализ.
export const FACTOR_LABEL: Record<string, string> = {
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
    factor: { type: ['string', 'null'], enum: [...Object.keys(FACTOR_LABEL), null] },
    quote: { type: ['string', 'null'] },
    reason: { type: 'string' },
  },
};

export type PrefilterOutcome =
  | { kind: 'ok'; stop: boolean; factor: string | null; quote: string | null; reason: string; model: string; durationMs: number }
  | { kind: 'limit'; resetAt: Date | null; message: string }
  | { kind: 'error'; message: string };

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
      if (!instruction) return { kind: 'error', message: 'в rules/vacancy.md не найдена инструкция предварительного отсева (06 PF-06)' };
      const conditionsBlock = extractConditionsBlock(rules);
      if (!conditionsBlock) return { kind: 'error', message: 'в rules/vacancy.md не найден блок условий (06 CN-03)' };
      // 06 CN-03: блок условий — тот же, что у анализа; значения — из настроек профиля.
      const prompt = withConditions(instruction, settings.conditions, conditionsBlock);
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
      const factor = orNull(out.factor);
      const quote = orNull(out.quote);
      // PF-03: отсев — только с цитатой из названия или текста, проверка как у анализа (MR-08); без неё вакансия идёт дальше.
      const quoteFound = !!quote && quoteInVacancy(input, quote, 60);
      const stop = out.stop === true && !!factor && quoteFound;
      return { kind: 'ok', stop, factor: stop ? factor : null, quote: stop ? quote : null, reason: text(out.reason), model: settings.prefilterModel, durationMs: Date.now() - started };
    },
  };
}
