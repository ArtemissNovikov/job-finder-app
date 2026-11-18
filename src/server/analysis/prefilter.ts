import { withConditions } from '../../shared/conditions.ts';
import { withRole } from '../../shared/role.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Settings } from '../../shared/types.ts';
import { hashText } from '../profile.ts';
import { readStructured, runClaude } from './claude.ts';
import type { AnalysisInput } from './types.ts';

// Предварительный отсев дешёвой моделью (06 раздел 9): только явные стоп-факторы условий из закрытого списка (PF-01, PF-02).
// Инструкция — блок 06 между метками «отсева» (PF-06): правка действует со следующей вакансии, как у памятки (ST-04).

export const FACTOR_LABEL: Record<string, string> = {
  citizenship: 'гражданство или право на работу',
  remote_country: 'удалёнка только из другой страны',
  office_country: 'офис в недопустимой стране',
  language: 'обязательный язык',
  grade: 'грейд',
  other: 'стоп-фактор соискателя',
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
      let prompt: string | null;
      try {
        prompt = extractPrefilterPrompt(readFileSync(rulesPath, 'utf8'));
      } catch (error) {
        return { kind: 'error', message: `не прочитаны правила rules/vacancy.md: ${(error as Error).message}` };
      }
      if (!prompt) return { kind: 'error', message: 'в rules/vacancy.md не найдена инструкция предварительного отсева (06 PF-06)' };
      // 06 CN-03, RL-03: условия и роль соискателя — из настроек профиля.
      prompt = withRole(withConditions(prompt, settings.conditions), settings.role);
      const file = join(sandboxDir, '..', `prefilter-system-prompt-${hashText(prompt)}.txt`);
      writeFileSync(file, prompt, 'utf8');
      const started = Date.now();
      const run = await runClaude({
        command,
        sandboxDir,
        timeoutMs,
        systemPromptFile: file,
        schema: PREFILTER_SCHEMA,
        settings: { claudeModel: settings.prefilterModel, claudeEffort: settings.prefilterEffort },
        prompt: `<vacancy>\nНазвание: ${input.title}\nКомпания: ${input.company ?? 'Неизвестно'}\n${input.hints ? `Подсказки источника: ${JSON.stringify(input.hints)}\n` : ''}\n${input.description}\n</vacancy>`,
        label: { kind: 'prefilter', vacancyId: input.vacancyId ?? null },
      });
      if (run.kind !== 'ok') return run;
      const read = readStructured(run.stdout);
      if (read.kind !== 'ok') return read;
      const out = read.output as { stop: boolean; factor: string | null; quote: string | null; reason: string };
      // PF-03: отсев — только с цитатой из текста; без неё вакансия идёт дальше.
      const quoteFound = !!out.quote && input.description.toLowerCase().includes(out.quote.toLowerCase().slice(0, 60));
      const stop = out.stop && !!out.factor && quoteFound;
      return { kind: 'ok', stop, factor: stop ? out.factor : null, quote: stop ? out.quote : null, reason: out.reason, model: settings.prefilterModel, durationMs: Date.now() - started };
    },
  };
}
