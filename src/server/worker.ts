import { languageStop } from './analysis/language.ts';
import { LANGUAGE_PREP } from '../shared/conditions.ts';
import type { Db } from './db.ts';
import { failureText } from './analysis/types.ts';
import type { Analyzer, AnalysisOutcome, CallFailure } from './analysis/types.ts';
import { FACTOR_LABEL } from './analysis/prefilter.ts';
import type { Prefilter } from './analysis/prefilter.ts';
import type { Reason, Settings, WorkerPause } from '../shared/types.ts';
import { termsHashOf } from './profile.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';

const WINDOW_MS = 5 * 60 * 60 * 1000;
// Кеш промпта живёт 5 минут после вызова.
const CACHE_WARM_MS = 4 * 60 * 1000;
const OFFLINE_RETRY_MS = 5 * 60 * 1000;

function pauseFor(failure: CallFailure): WorkerPause | null {
  switch (failure.kind) {
    case 'limit':
      return { reason: 'limit', resetAt: failure.resetAt?.toISOString() ?? null };
    case 'login':
    case 'missing':
      return { reason: failure.kind, resetAt: null };
    case 'offline':
      return { reason: 'offline', resetAt: new Date(Date.now() + OFFLINE_RETRY_MS).toISOString() };
    case 'error':
      return null;
  }
}

export interface WorkerOptions {
  analyzer: Analyzer;
  prefilter?: Prefilter;
  sourceFlags?: Record<string, { prefilter?: boolean }>;
  tickMs?: number;
  retryDelayMs?: (attempt: number) => number;
}

export class Worker {
  private db: Db;
  private options: WorkerOptions;
  private running = 0;
  private reserved = new Set<number>();
  private brokenOff: number[] = [];
  private cacheWarmUntil = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(db: Db, options: WorkerOptions) {
    this.db = db;
    this.options = options;
  }

  start(): void {
    const reset = repo.resetRunningJobs(this.db);
    if (reset) log('info', `воркер: возвращено в очередь после перезапуска: ${reset}`);
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  get inFlight(): number {
    return this.running;
  }

  onCheck(): void {
    const state = repo.getWorkerState(this.db);
    if (state.waitingForCheck) repo.setWorkerState(this.db, { ...state, waitingForCheck: false });
    this.wake();
  }

  resume(): void {
    const state = repo.getWorkerState(this.db);
    const window = state.pause?.reason === 'cap' ? { windowStart: null, windowCount: 0 } : {};
    repo.setWorkerState(this.db, { ...state, ...window, pause: null, waitingForCheck: false });
    this.wake();
  }

  wake(): void {
    this.schedule(0);
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), delay);
  }

  private tick(): void {
    try {
      this.step();
    } catch (error) {
      log('error', 'воркер: сбой цикла', error);
    }
    this.schedule(this.options.tickMs ?? 1000);
  }

  step(): void {
    const settings = repo.getSettings(this.db);
    let state = repo.getWorkerState(this.db);
    const now = Date.now();

    if (state.pause) {
      const resetAt = state.pause.resetAt ? Date.parse(state.pause.resetAt) : null;
      if (resetAt === null || now < resetAt) return;
      const offline = state.pause.reason === 'offline';
      state = { ...state, pause: null, ...(offline ? {} : { waitingForCheck: !settings.autoContinue, windowStart: null, windowCount: 0 }) };
      repo.setWorkerState(this.db, state);
      log('info', offline ? 'воркер: Claude не отвечал, пробуем снова' : settings.autoContinue ? 'воркер: лимит сброшен, продолжаем' : 'воркер: лимит сброшен, ждём «Проверить»');
    }
    if (state.waitingForCheck) return;

    if (state.windowStart && now - Date.parse(state.windowStart) >= WINDOW_MS) {
      state = { ...state, windowStart: null, windowCount: 0 };
      repo.setWorkerState(this.db, state);
    }

    let free = Math.max(1, settings.concurrency) - this.running;
    if (settings.perWindowCap !== null) free = Math.min(free, settings.perWindowCap - state.windowCount - this.reserved.size);
    if (settings.perWindowCap !== null && state.windowCount >= settings.perWindowCap) {
      if (this.running) return;
      const resetAt = state.windowStart ? new Date(Date.parse(state.windowStart) + WINDOW_MS).toISOString() : null;
      repo.setWorkerState(this.db, { ...state, pause: { reason: 'cap', resetAt } });
      log('info', `воркер: потолок ${settings.perWindowCap} за окно, пауза до ${resetAt}`);
      return;
    }
    if (now >= this.cacheWarmUntil) free = Math.min(free, 1 - this.running);
    if (free <= 0) return;

    for (const job of repo.claimJobs(this.db, free, this.brokenOff)) {
      this.running++;
      this.reserved.add(job.id);
      this.process(job, settings)
        .finally(() => {
          this.running--;
          this.reserved.delete(job.id);
          this.cacheWarmUntil = repo.getWorkerState(this.db).pause ? 0 : Date.now() + CACHE_WARM_MS;
          this.wake();
        })
        .catch((error) => log('error', `воркер: итог разбора вакансии ${job.vacancyId} не записан`, error));
    }
  }

  private countCall(jobId: number): void {
    this.reserved.delete(jobId);
    const state = repo.getWorkerState(this.db);
    repo.setWorkerState(this.db, { ...state, windowStart: state.windowStart ?? new Date().toISOString(), windowCount: state.windowCount + 1 });
  }

  private uncountCall(): void {
    const state = repo.getWorkerState(this.db);
    repo.setWorkerState(this.db, { ...state, windowCount: Math.max(0, state.windowCount - 1) });
  }

  private async process(job: repo.Job, settings: Settings): Promise<void> {
    const analyzer = this.options.analyzer;
    const started = Date.now();
    const flags = this.options.sourceFlags?.[job.sourceId] ?? {};
    const save = (result: Parameters<typeof repo.saveAnalysis>[2]) => repo.saveAnalysis(this.db, job, { ...result, termsHash: termsHashOf(settings) });
    const input = { vacancyId: job.vacancyId, title: job.title, company: job.company, description: job.description, hints: job.hints };
    let outcome: AnalysisOutcome;
    try {
      const lang = languageStop(job.description, settings.conditions.languages);
      if (lang) {
        const reasons: Reason[] = [
          { level: 'refusal', requirement: `Язык текста: вакансия написана на ${LANGUAGE_PREP[lang.code] ?? lang.code} — рабочая среда, скорее всего, на этом языке`, quote: lang.quote, quoteFound: true, mandatory: true, kind: 'condition', assessment: 'condition' },
        ];
        save({ verdict: 'no', reasons, analyzer: 'language', model: null, durationMs: Date.now() - started });
        return;
      }
      const pre = flags.prefilter && this.options.prefilter ? await this.options.prefilter.check(input, settings) : null;
      if (pre && pre.kind !== 'ok') outcome = pre;
      else if (pre?.stop && pre.factor) {
        const reasons: Reason[] = [
          { level: 'refusal', requirement: `${FACTOR_LABEL[pre.factor]}: ${pre.reason}`, quote: pre.quote ?? '', quoteFound: true, mandatory: true, kind: 'condition', assessment: 'condition' },
        ];
        save({ verdict: 'no', reasons, analyzer: 'prefilter', model: pre.model, durationMs: pre.durationMs, effort: settings.prefilterEffort });
        return;
      } else {
        this.countCall(job.id);
        outcome = await analyzer.analyze(input, settings);
        if (outcome.kind === 'limit' || (outcome.kind !== 'ok' && outcome.unspent)) this.uncountCall();
      }
    } catch (error) {
      outcome = { kind: 'error' as const, message: error instanceof Error ? error.message : String(error) };
    }

    if (outcome.kind === 'ok') {
      save({
        verdict: outcome.verdict,
        reasons: outcome.reasons,
        analyzer: analyzer.name,
        model: outcome.model,
        durationMs: Date.now() - started,
        effort: outcome.effort,
        details: outcome.details === undefined ? undefined : { ...outcome.details, raw: outcome.raw },
        versions: outcome.versions,
      });
      return;
    }

    const pause = pauseFor(outcome);
    const paid = outcome.kind === 'offline' && !outcome.unspent;
    if (outcome.kind === 'offline') this.brokenOff = [...this.brokenOff.filter((id) => id !== job.id), job.id];
    if (pause) {
      if (!paid) repo.releaseJob(this.db, job.id);
      const state = repo.getWorkerState(this.db);
      if (!state.pause) {
        repo.setWorkerState(this.db, { ...state, pause });
        log('warn', `воркер: пауза (${pause.reason}), сброс ${pause.resetAt ?? 'неизвестен'}: ${outcome.message}`);
      }
      if (!paid) return;
    }

    const delay = (this.options.retryDelayMs ?? ((attempt) => 30_000 * attempt))(job.attempts + 1);
    const result = repo.failJob(this.db, job, failureText(outcome), delay);
    log(result === 'failed' ? 'error' : 'warn', `воркер: ошибка анализа вакансии ${job.vacancyId} (${result})`, outcome.message);
  }
}
