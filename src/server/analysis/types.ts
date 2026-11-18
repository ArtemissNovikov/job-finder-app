import type { AnalysisDetails, Reason, Settings, Verdict } from '../../shared/types.ts';

export interface AnalysisInput {
  /** Для учёта расхода (П-5). */
  vacancyId?: number;
  title: string;
  company: string | null;
  description: string;
  /** Структурные поля источника (у hirify — формат, грейд, регионы, зарплата): подсказки, не истина (ADR 0004). */
  hints?: Record<string, unknown> | null;
}

/** Версии входных данных анализа — видно, на чём основан вердикт (ADR 0004, TP-6). */
export interface AnalysisVersions {
  promptHash: string;
  rulesHash: string;
  mapHash: string;
}

/** Три исхода анализа (ADR 0005). */
export type AnalysisOutcome =
  | {
      kind: 'ok';
      verdict: Verdict;
      reasons: Reason[];
      model: string | null;
      effort?: string | null;
      details?: Omit<AnalysisDetails, 'model' | 'effort' | 'durationMs'>;
      raw?: unknown;
      versions?: AnalysisVersions;
    }
  | { kind: 'limit'; resetAt: Date | null; message: string }
  | { kind: 'error'; message: string };

export interface Analyzer {
  name: string;
  analyze(input: AnalysisInput, settings: Settings): Promise<AnalysisOutcome>;
}
