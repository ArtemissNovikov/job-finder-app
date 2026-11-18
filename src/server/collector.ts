import type { Db } from './db.ts';
import type { RawPublication, SourceModule } from './sources/types.ts';
import type { SourceResult } from '../shared/types.ts';
import { NEAR_LITERAL_THRESHOLD, fingerprint, jaccard, matchKey, shingles } from './dedup.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';

// Сборщик (TP-2, шаги 1–3): опрос модулей, дешёвые проверки копий, постановка в очередь.

export async function runCheck(db: Db, sources: SourceModule[]): Promise<SourceResult[]> {
  const runId = repo.startCheckRun(db);
  // Источники опрашиваются параллельно; ошибка одного не мешает остальным (NFR-08).
  // Каждый источник сохраняется, как только закончил: долгий сбор LinkedIn не задерживает hirify (05 DS-08).
  const maxAgeMs = repo.getSettings(db).maxAgeDays * 86_400_000;
  const results: SourceResult[] = [];
  await Promise.all(
    sources.map(async (source) => {
      let outcome: PromiseSettledResult<RawPublication[]>;
      try {
        outcome = {
          status: 'fulfilled',
          value: await source.fetch({
            isKnown: (externalId) => repo.findPublication(db, source.id, externalId) !== undefined,
            isSeen: (externalId) => repo.isSeen(db, source.id, externalId),
            markSeen: (externalIds) => repo.markSeen(db, source.id, externalIds),
            firstRun: !repo.hasSeenAny(db, source.id),
          }),
        };
      } catch (reason) {
        outcome = { status: 'rejected', reason };
      }
      results.push(store(db, source, outcome, maxAgeMs));
    }),
  );

  repo.finishCheckRun(db, runId, results);
  log('info', 'проверка источников завершена', results);
  return results;
}

function store(db: Db, source: SourceModule, outcome: PromiseSettledResult<RawPublication[]>, maxAgeMs: number): SourceResult {
  const result: SourceResult = { sourceId: source.id, name: source.name, newCount: 0, copies: 0, error: null };
  if (source.needsLogin?.()) result.needsLogin = true;
  if (outcome.status === 'rejected') {
    result.error = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
    log('warn', `источник ${source.id}: ошибка: ${result.error}`);
    return result;
  }
  // Публикации обрабатываются по одной, поэтому копии внутри пачки находятся так же, как копии в реестре.
  // Всё, что вернул источник, — виденное (DS-06), даже если отсеется по возрасту.
  repo.markSeen(db, source.id, outcome.value.map((raw) => raw.externalId));
  let tooOld = 0;
  for (const raw of outcome.value) {
    // DS-07: старше N дней в анализ не идёт; дата неизвестна — проходит (MR-04).
    if (raw.publishedAt && Date.now() - Date.parse(raw.publishedAt) > maxAgeMs) {
      tooOld++;
      continue;
    }
    try {
      const kind = ingest(db, source.id, raw);
      if (kind === 'new' && raw.ruleRejection) result.ruleRejected = (result.ruleRejected ?? 0) + 1;
      else if (kind === 'new') result.newCount++;
      if (kind === 'copy') result.copies++;
    } catch (error) {
      log('error', `источник ${source.id}: не удалось сохранить ${raw.externalId}`, error);
    }
  }
  if (tooOld) log('info', `источник ${source.id}: старше ${repo.getSettings(db).maxAgeDays} дн., не взято: ${tooOld}`);
  return result;
}

type IngestResult = 'known' | 'copy' | 'new';

export function ingest(
  db: Db,
  sourceId: string,
  raw: RawPublication,
): IngestResult {
  // D-0: тот же источник и та же ссылка — та же строка; правки текста в MVP не отслеживаются (S-02).
  const known = repo.findPublication(db, sourceId, raw.externalId);
  if (known) {
    repo.touchPublication(db, known.id);
    return 'known';
  }

  const pub: repo.NewPublication = {
    sourceId,
    ...raw,
    matchKey: matchKey(raw.company, raw.title),
    fingerprint: fingerprint(raw.description),
  };

  // D-11: почти буквальная копия — до анализа, без LLM.
  const candidates = repo.copyCandidates(db, pub.matchKey, pub.fingerprint);
  if (candidates.length) {
    const own = shingles(raw.description);
    let best: { vacancyId: number; similarity: number } | null = null;
    for (const candidate of candidates) {
      const similarity = candidate.fingerprint === pub.fingerprint ? 1 : jaccard(own, shingles(candidate.description));
      if (!best || similarity > best.similarity) best = { vacancyId: candidate.vacancyId, similarity };
    }
    if (best && best.similarity >= NEAR_LITERAL_THRESHOLD) {
      repo.addCopy(db, best.vacancyId, pub, 'почти буквальная копия текста', Math.round(best.similarity * 100) / 100);
      return 'copy';
    }
  }

  const vacancyId = repo.createVacancy(db, pub);
  // 06 TR-01, TR-02: отсеяна по названию — без анализа, сразу в «Отсеянные · по правилу».
  if (raw.ruleRejection) repo.rejectByRule(db, vacancyId, raw.ruleRejection);
  return 'new';
}
