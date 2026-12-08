import { readFileSync } from 'node:fs';
import { withRole } from '../../shared/role.ts';
import type { Settings } from '../../shared/types.ts';
import { readStructured, runClaude } from './claude.ts';

// Отбор по названию дешёвой моделью (06 раздел 1, TR-03…TR-11): до чтения полного текста модель одним вызовом решает
// по названиям новых карточек источника — берём, не моя роль, не мой грейд. Экономия, а не отдельное правило: работает
// по той же таблице ролей и грейдов, что и анализ, и отсекает только явное.
// Инструкция — блок «Отбор по названию» файла правил (TR-11): правка действует со следующего вызова.

export const TITLE_DECISIONS = ['keep', 'drop_role', 'drop_grade'] as const;
export type TitleDecision = (typeof TITLE_DECISIONS)[number];

/** Не больше стольких названий в одном вызове (TR-04): проба на 100–120 названиях ошибок от размера не показала. */
export const TITLE_BATCH = 100;

export const TITLE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['n', 'decision', 'role', 'grade'],
        properties: {
          n: { type: 'integer', description: 'Номер карточки из списка' },
          decision: { type: 'string', enum: [...TITLE_DECISIONS] },
          role: { type: ['string', 'null'], description: 'Роль из таблицы, к которой относится название' },
          grade: { type: ['string', 'null'], description: 'Колонка грейда, если грейд написан в названии' },
        },
      },
    },
  },
};

export interface TitleVerdict {
  decision: TitleDecision;
  /** Роль и грейд, как их поняла модель, — для строки списка «по названию» (TR-09). */
  role: string | null;
  grade: string | null;
}

export type TitleScreenOutcome =
  | { kind: 'ok'; verdicts: TitleVerdict[]; model: string }
  | { kind: 'limit'; resetAt: Date | null; message: string }
  | { kind: 'error'; message: string };

export interface TitleScreen {
  /** Решение по каждому названию, в том же порядке. Названий — не больше TITLE_BATCH. */
  screen(titles: string[], settings: Settings): Promise<TitleScreenOutcome>;
}

export function extractTitlePrompt(rules: string): string | null {
  const match = rules.match(/<!-- начало отбора по названию -->\s*([\s\S]*?)\s*<!-- конец отбора по названию -->/);
  return match ? match[1].trim() : null;
}

/** Ответ модели — в решения по порядку карточек. Нет решения по карточке или оно не из списка — «берём» (TR-06). */
export function readTitleVerdicts(output: unknown, count: number): TitleVerdict[] | null {
  const items = (output as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  const verdicts: TitleVerdict[] = Array.from({ length: count }, () => ({ decision: 'keep', role: null, grade: null }));
  for (const item of items) {
    const o = (item ?? {}) as Record<string, unknown>;
    const n = typeof o.n === 'number' ? o.n : NaN;
    if (!Number.isInteger(n) || n < 1 || n > count) continue;
    const decision = (TITLE_DECISIONS as readonly string[]).includes(String(o.decision)) ? (o.decision as TitleDecision) : 'keep';
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    verdicts[n - 1] = { decision, role: text(o.role), grade: text(o.grade) };
  }
  return verdicts;
}

export function createTitleScreen(options: { sandboxDir: string; rulesPath: string; command?: string; timeoutMs?: number }): TitleScreen {
  const { sandboxDir, rulesPath, command = 'claude', timeoutMs = 300_000 } = options;
  return {
    async screen(titles, settings) {
      let rules: string;
      try {
        rules = readFileSync(rulesPath, 'utf8');
      } catch (error) {
        return { kind: 'error', message: `не прочитаны правила rules/vacancy.md: ${(error as Error).message}` };
      }
      const instruction = extractTitlePrompt(rules);
      if (!instruction) return { kind: 'error', message: 'в rules/vacancy.md не найдена инструкция отбора по названию (06 TR-11)' };
      // Модели уходят только названия — без компании, места и данных соискателя, кроме таблицы ролей (TR-04).
      const prompt = `<cards>\n${titles.map((title, i) => `${i + 1}. ${title.replace(/\s+/g, ' ').trim()}`).join('\n')}\n</cards>`;
      const run = await runClaude({
        command,
        sandboxDir,
        timeoutMs,
        systemPrompt: withRole(instruction, settings.role),
        schema: TITLE_SCHEMA,
        // Та же дешёвая модель, что у предварительного отсева (TR-04).
        settings: { claudeModel: settings.prefilterModel, claudeEffort: settings.prefilterEffort },
        prompt,
        label: { kind: 'titles', vacancyId: null },
      });
      if (run.kind !== 'ok') return run;
      const read = readStructured(run.stdout);
      if (read.kind !== 'ok') return read;
      const verdicts = readTitleVerdicts(read.output, titles.length);
      if (!verdicts) return { kind: 'error', message: 'ответ отбора по названию не по схеме' };
      return { kind: 'ok', verdicts, model: settings.prefilterModel };
    },
  };
}
