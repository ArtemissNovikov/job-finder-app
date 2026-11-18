import { languageStop } from './analysis/language.ts';
import { LANGUAGE_PREP } from '../shared/conditions.ts';
import type { Db } from './db.ts';
import type { Analyzer, AnalysisOutcome } from './analysis/types.ts';
import { FACTOR_LABEL } from './analysis/prefilter.ts';
import type { Prefilter } from './analysis/prefilter.ts';
import type { Reason, Settings } from '../shared/types.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';

// Воркер анализа (ADR 0005): фоновый цикл в процессе сервера.
// Лимит и потолок за окно — LM-01…LM-04; ошибки — S-10.

const WINDOW_MS = 5 * 60 * 60 * 1000;
/** Сколько общая часть промпта живёт в кеше после вызова: TTL кеша — 5 минут, берём с запасом. */
const CACHE_WARM_MS = 4 * 60 * 1000;

export interface WorkerOptions {
  analyzer: Analyzer;
  /** Предварительный отсев (06 раздел 9) — для источников с флагом prefilter; только при настоящем анализе. */
  prefilter?: Prefilter;
  /** Флаги источников (sources/types.ts): отсев и неотобранный грейд. */
  sourceFlags?: Record<string, { prefilter?: boolean; gradeUnfiltered?: boolean }>;
  tickMs?: number;
  retryDelayMs?: (attempt: number) => number;
}

export class Worker {
  private db: Db;
  private options: WorkerOptions;
  private running = 0;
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

  /** Сколько заданий сейчас в работе. */
  get inFlight(): number {
    return this.running;
  }

  /** «Проверить»: снимает ожидание после сброса лимита при выключенной дообработке (LM-03). */
  onCheck(): void {
    const state = repo.getWorkerState(this.db);
    if (state.waitingForCheck) repo.setWorkerState(this.db, { ...state, waitingForCheck: false });
    this.wake();
  }

  /** Кнопка «Продолжить»: соискатель снимает паузу сам (LM-02, время сброса неизвестно). */
  resume(): void {
    const state = repo.getWorkerState(this.db);
    repo.setWorkerState(this.db, { ...state, pause: null, waitingForCheck: false });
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

  /** Один шаг цикла; вынесен отдельно, чтобы тесты могли вызывать его напрямую. */
  step(): void {
    const settings = repo.getSettings(this.db);
    let state = repo.getWorkerState(this.db);
    const now = Date.now();

    if (state.pause) {
      const resetAt = state.pause.resetAt ? Date.parse(state.pause.resetAt) : null;
      if (resetAt === null || now < resetAt) return;
      // Лимит сброшен: с дообработкой — продолжаем сами, без неё — ждём «Проверить».
      state = { ...state, pause: null, waitingForCheck: !settings.autoContinue, windowStart: null, windowCount: 0 };
      repo.setWorkerState(this.db, state);
      log('info', settings.autoContinue ? 'воркер: лимит сброшен, продолжаем' : 'воркер: лимит сброшен, ждём «Проверить»');
    }
    if (state.waitingForCheck) return;

    if (state.windowStart && now - Date.parse(state.windowStart) >= WINDOW_MS) {
      state = { ...state, windowStart: null, windowCount: 0 };
      repo.setWorkerState(this.db, state);
    }

    let free = Math.max(1, settings.concurrency) - this.running;
    if (settings.perWindowCap !== null) free = Math.min(free, settings.perWindowCap - state.windowCount - this.running);
    if (settings.perWindowCap !== null && state.windowCount >= settings.perWindowCap) {
      const resetAt = state.windowStart ? new Date(Date.parse(state.windowStart) + WINDOW_MS).toISOString() : null;
      repo.setWorkerState(this.db, { ...state, pause: { reason: 'cap', resetAt } });
      log('info', `воркер: потолок ${settings.perWindowCap} за окно, пауза до ${resetAt}`);
      return;
    }
    // Первый вызов после перерыва идёт один: остальные прочитают общую часть промпта из кеша,
    // а не запишут её параллельно каждый (ADR 0004, пересмотр 2026-10-28; 07, П-5).
    if (now >= this.cacheWarmUntil) free = Math.min(free, 1 - this.running);
    if (free <= 0) return;

    for (const job of repo.claimJobs(this.db, free)) {
      this.running++;
      this.process(job, settings).finally(() => {
        this.running--;
        this.cacheWarmUntil = Date.now() + CACHE_WARM_MS;
        this.wake();
      });
    }
  }

  private async process(job: repo.Job, settings: Settings): Promise<void> {
    const analyzer = this.options.analyzer;
    const started = Date.now();
    const flags = this.options.sourceFlags?.[job.sourceId] ?? {};
    const input = { vacancyId: job.vacancyId, title: job.title, company: job.company, description: job.description, hints: job.hints };
    let outcome: AnalysisOutcome;
    try {
      // 06 MR-13: язык вакансии — бесплатно, до отсева и анализа, для всех источников.
      const lang = languageStop(job.description, settings.conditions.languages, settings.conditions.vacancyLanguageStop);
      if (lang) {
        const reasons: Reason[] = [
          { level: 'stop', requirement: `Язык вакансии: на ${LANGUAGE_PREP[lang.code] ?? lang.code} — рабочая среда, скорее всего, на этом языке`, quote: lang.quote, quoteFound: true, mandatory: true, kind: 'condition', assessment: 'stop' },
        ];
        repo.saveAnalysis(this.db, job, { verdict: 'stop', reasons, analyzer: 'language', model: null, durationMs: Date.now() - started });
        return;
      }
      const pre = flags.prefilter && this.options.prefilter ? await this.options.prefilter.check(input, settings) : null;
      if (pre && pre.kind !== 'ok') outcome = pre;
      else if (pre?.stop) {
        // 06 PF-04: отсеянная дешёвой моделью — в «Отсеянные» со стоп-фактором, причиной и цитатой.
        const reasons: Reason[] = [
          { level: 'stop', requirement: `${FACTOR_LABEL[pre.factor!] ?? pre.factor}: ${pre.reason}`, quote: pre.quote!, quoteFound: true, mandatory: true, kind: 'condition', assessment: 'stop' },
        ];
        repo.saveAnalysis(this.db, job, { verdict: 'stop', reasons, analyzer: 'prefilter', model: pre.model, durationMs: pre.durationMs, effort: settings.prefilterEffort });
        return;
      } else {
        // 06 GR-01: грейд источником не отобран — пометка для пункта 10 памятки.
        const description = flags.gradeUnfiltered ? `Грейд источником не отобран.\n\n${job.description}` : job.description;
        outcome = await analyzer.analyze({ ...input, description }, settings);
      }
    } catch (error) {
      outcome = { kind: 'error' as const, message: error instanceof Error ? error.message : String(error) };
    }

    if (outcome.kind === 'ok') {
      repo.saveAnalysis(this.db, job, {
        verdict: outcome.verdict,
        reasons: outcome.reasons,
        analyzer: analyzer.name,
        model: outcome.model,
        durationMs: Date.now() - started,
        effort: outcome.effort,
        // Полный ответ агента — рядом с разбором (ADR 0004): для разбора несогласий и будущего поиска копий (П-7).
        details: outcome.details === undefined ? undefined : { ...outcome.details, raw: outcome.raw },
        versions: outcome.versions,
      });
      const state = repo.getWorkerState(this.db);
      repo.setWorkerState(this.db, {
        ...state,
        windowStart: state.windowStart ?? new Date(started).toISOString(),
        windowCount: state.windowCount + 1,
      });
      return;
    }

    if (outcome.kind === 'limit') {
      // LM-01: очередь сохраняется, задание возвращается без траты попытки.
      repo.releaseJob(this.db, job.id);
      const state = repo.getWorkerState(this.db);
      if (!state.pause) {
        const resetAt = outcome.resetAt ? outcome.resetAt.toISOString() : null;
        repo.setWorkerState(this.db, { ...state, pause: { reason: 'limit', resetAt } });
        log('warn', `воркер: лимит, сброс ${resetAt ?? 'неизвестен'}: ${outcome.message}`);
      }
      return;
    }

    const delay = (this.options.retryDelayMs ?? ((attempt) => 30_000 * attempt))(job.attempts + 1);
    const result = repo.failJob(this.db, job, outcome.message, delay);
    log(result === 'failed' ? 'error' : 'warn', `воркер: ошибка анализа вакансии ${job.vacancyId} (${result})`, outcome.message);
  }
}
