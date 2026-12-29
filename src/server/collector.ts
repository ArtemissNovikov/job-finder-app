import type { Db } from './db.ts';
import type { RawPublication, SourceModule, TitleCard } from './sources/types.ts';
import { TITLE_BATCH } from './analysis/title-screen.ts';
import type { TitleScreen } from './analysis/title-screen.ts';
import { failureText } from './analysis/types.ts';
import type { SourceResult, VacancyStatus } from '../shared/types.ts';
import { NEAR_LITERAL_THRESHOLD, fingerprint, jaccard, matchKey, shingles } from './dedup.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';

export async function screenCards(
  db: Db,
  sourceId: string,
  cards: TitleCard[],
  limit: number,
  screen: TitleScreen | undefined,
  onDropped: (count: number) => void = () => undefined,
): Promise<TitleCard[]> {
  const settings = repo.getSettings(db);
  if (!screen || settings.role.roles.length === 0 || cards.length === 0) return cards;
  const saved = repo.titleDecisions(db, sourceId, cards.map((c) => c.externalId));
  const kept = new Set<string>();
  const droppedBefore: string[] = [];
  const pending: TitleCard[] = [];
  for (const card of cards) {
    const decision = saved.get(card.externalId);
    if (!decision) pending.push(card);
    else if (decision.decision === 'keep' || decision.restored) kept.add(card.externalId);
    else droppedBefore.push(card.externalId);
  }
  repo.markSeen(db, sourceId, droppedBefore);
  for (let from = 0; from < pending.length; from += TITLE_BATCH) {
    const batch = pending.slice(from, from + TITLE_BATCH);
    const ahead = cards.slice(0, cards.indexOf(batch[0]));
    if (ahead.filter((c) => kept.has(c.externalId)).length >= limit) break;
    const outcome = await screen.screen(batch.map((c) => c.title), settings);
    if (outcome.kind !== 'ok') {
      throw new Error(`отбор по названию не прошёл: ${failureText(outcome)}`);
    }
    repo.saveTitleDecisions(db, sourceId, batch.map((card, i) => ({ ...card, ...outcome.verdicts[i] })));
    const dropped = batch.filter((_, i) => outcome.verdicts[i].decision !== 'keep');
    repo.markSeen(db, sourceId, dropped.map((c) => c.externalId));
    onDropped(dropped.length);
    batch.forEach((card, i) => {
      if (outcome.verdicts[i].decision === 'keep') kept.add(card.externalId);
    });
  }
  return cards.filter((c) => kept.has(c.externalId));
}

export async function runCheck(db: Db, sources: SourceModule[], titleScreen?: TitleScreen): Promise<SourceResult[]> {
  const runId = repo.startCheckRun(db);
  const maxAgeMs = repo.getSettings(db).maxAgeDays * 86_400_000;
  const results: SourceResult[] = [];
  await Promise.all(
    sources.map(async (source) => {
      let outcome: PromiseSettledResult<RawPublication[]>;
      let titleDropped = 0;
      try {
        outcome = {
          status: 'fulfilled',
          value: await source.fetch({
            isKnown: (externalId) => repo.findPublication(db, source.id, externalId) !== undefined,
            isSeen: (externalId) => repo.isSeen(db, source.id, externalId),
            markSeen: (externalIds) => repo.markSeen(db, source.id, externalIds),
            firstRun: !repo.hasSeenAny(db, source.id),
            screenTitles: (cards, limit) => screenCards(db, source.id, cards, limit, titleScreen, (count) => (titleDropped += count)),
            restoredCards: () => repo.restoredTitleCards(db, source.id),
          }),
        };
      } catch (reason) {
        outcome = { status: 'rejected', reason };
      }
      const result = store(db, source, outcome, maxAgeMs);
      if (titleDropped) result.titleDropped = titleDropped;
      results.push(result);
    }),
  );

  repo.finishCheckRun(db, runId, results);
  log('info', 'проверка источников завершена', results);
  return results;
}

function store(db: Db, source: SourceModule, outcome: PromiseSettledResult<RawPublication[]>, maxAgeMs: number): SourceResult {
  const result: SourceResult = { sourceId: source.id, name: source.name, newCount: 0, copies: 0, error: null };
  const blocked = source.blocked?.();
  if (blocked) result.blocked = blocked;
  const warning = source.warning?.();
  if (warning) result.warning = warning;
  if (outcome.status === 'rejected') {
    result.error = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
    log('warn', `источник ${source.id}: ошибка: ${result.error}`);
    return result;
  }
  const settled: string[] = [];
  let tooOld = 0;
  for (const raw of outcome.value) {
    if (raw.publishedAt && Date.now() - Date.parse(raw.publishedAt) > maxAgeMs) {
      tooOld++;
      settled.push(raw.externalId);
      continue;
    }
    try {
      const kind = ingest(db, source.id, raw);
      if (kind === 'new') result.newCount++;
      if (kind === 'copy') result.copies++;
      settled.push(raw.externalId);
    } catch (error) {
      log('error', `источник ${source.id}: не удалось сохранить ${raw.externalId}`, error);
    }
  }
  repo.markSeen(db, source.id, settled);
  const lost = outcome.value.length - settled.length;
  if (lost) result.error = `не сохранено вакансий: ${lost}, попробую снова в следующую проверку`;
  if (tooOld) log('info', `источник ${source.id}: старше ${repo.getSettings(db).maxAgeDays} дн., не взято: ${tooOld}`);
  return result;
}

type IngestResult = 'known' | 'copy' | 'new';

export const RETURN_AFTER_DAYS: Partial<Record<VacancyStatus, number>> = { skipped: 30, rejected: 30, ignored: 30, declined: 90 };

function canReturn({ status, statusSince }: Pick<repo.StoredPublication, 'status' | 'statusSince'>, at: Date): boolean {
  const days = RETURN_AFTER_DAYS[status];
  return days !== undefined && at.getTime() - Date.parse(statusSince) >= days * 86_400_000;
}

export function ingest(
  db: Db,
  sourceId: string,
  raw: RawPublication,
): IngestResult {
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

  const own = shingles(raw.description);
  let best: { vacancyId: number; similarity: number } | null = null;
  for (const candidate of own.size ? repo.copyCandidates(db, pub.matchKey, pub.fingerprint) : []) {
    if (canReturn(candidate, new Date())) continue;
    const similarity = candidate.fingerprint === pub.fingerprint ? 1 : jaccard(own, shingles(candidate.description));
    if (!best || similarity > best.similarity) best = { vacancyId: candidate.vacancyId, similarity };
  }
  if (best && best.similarity >= NEAR_LITERAL_THRESHOLD) {
    repo.addCopy(db, best.vacancyId, pub, 'почти буквальная копия текста', Math.round(best.similarity * 100) / 100);
    return 'copy';
  }

  repo.createVacancy(db, pub);
  return 'new';
}
