import type { AnalysisDetails, FailureKind, Reason, Settings, Verdict } from '../../shared/types.ts';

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

export type CallFailure = { message: string; unspent?: boolean } & ({ kind: 'limit'; resetAt: Date | null } | { kind: Exclude<FailureKind, 'limit'> });

export function failureText(failure: CallFailure): string {
  switch (failure.kind) {
    case 'login':
      return 'войдите в Claude — команда «claude auth login» в терминале';
    case 'limit':
      return `лимит подписки Claude — ${failure.message}`;
    case 'offline':
      return 'Claude не отвечает — проверьте интернет';
    case 'missing':
      return 'Claude Code не найден — установите его, войдите командой «claude auth login» и перезапустите приложение';
    case 'error':
      return failure.message;
  }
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
  | CallFailure;

export interface Analyzer {
  name: string;
  analyze(input: AnalysisInput, settings: Settings): Promise<AnalysisOutcome>;
}
