import type { AnalysisDetails, Reason, Settings, Verdict } from '../../shared/types.ts';

export interface AnalysisInput {
  vacancyId?: number;
  title: string;
  company: string | null;
  description: string;
  hints?: Record<string, unknown> | null;
}

export interface AnalysisVersions {
  promptHash: string;
  rulesHash: string;
  mapHash: string;
}

export interface CallError {
  kind: 'error';
  message: string;
  /** Лимит не потрачен: до модели не дошло. Нет пометки — считается потраченным (LM-04). */
  unspent?: boolean;
}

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
  | CallError;

export interface Analyzer {
  name: string;
  analyze(input: AnalysisInput, settings: Settings): Promise<AnalysisOutcome>;
}
