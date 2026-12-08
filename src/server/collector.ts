import type { Db } from './db.ts';
import type { RawPublication, SourceModule, TitleCard } from './sources/types.ts';
import { TITLE_BATCH } from './analysis/title-screen.ts';
import type { TitleScreen } from './analysis/title-screen.ts';
import type { SourceResult } from '../shared/types.ts';
import { NEAR_LITERAL_THRESHOLD, fingerprint, jaccard, matchKey, shingles } from './dedup.ts';
import * as repo from './repo.ts';
import { log } from './log.ts';

// Сборщик (TP-2, шаги 1–3): опрос модулей, отбор по названию, дешёвые проверки копий, постановка в очередь.

/**
 * Отбор по названию — общий шаг для источников, где название известно до чтения текста (06 раздел 1, ADR 0006).
 * Возвращает взятые карточки в прежнем порядке. Карточки с сохранённым решением в модель повторно не идут (TR-08);
 * остальные уходят пачками, пока взятых не наберётся на лимит чтений (TR-04) — до прочих очередь дойдёт в следующую
 * проверку. Отсеянные помечаются виденными и остаются в списке «по названию» (TR-09).
 * Нет модели отбора или таблица ролей пустая — берутся все (TR-06). Вызов не удался — исключение (TR-07).
 */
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
  for (let from = 0; from < pending.length && kept.size < limit; from += TITLE_BATCH) {
    const batch = pending.slice(from, from + TITLE_BATCH);
    const outcome = await screen.screen(batch.map((c) => c.title), settings);
    if (outcome.kind !== 'ok') {
      // TR-07: читать всё подряд без отбора приложение не станет — источник в эту проверку ничего не читает.
      throw new Error(`отбор по названию не прошёл: ${outcome.kind === 'limit' ? 'лимит подписки Claude — ' : ''}${outcome.message}`);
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
  // Источники опрашиваются параллельно; ошибка одного не мешает остальным (NFR-08).
  // Каждый источник сохраняется, как только закончил: долгий сбор LinkedIn не задерживает hirify (05 DS-08).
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
      if (kind === 'new') result.newCount++;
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

  repo.createVacancy(db, pub);
  return 'new';
}
