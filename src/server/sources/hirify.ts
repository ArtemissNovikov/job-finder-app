import type { Db } from '../db.ts';
import type { RawPublication, SourceModule, TitleCard } from './types.ts';
import { getSettings } from '../repo.ts';
import { readSecret } from '../secrets.ts';
import { log } from '../log.ts';
import { isRecord, numberOrNull, orNull, readable, record, text } from '../../shared/read.ts';

// Источник hirify.me (12, П-3): REST API по личному ключу (Plus).
// Берём вакансии из сохранённых поисков соискателя; полный текст читаем только для новых —
// каждое чтение тратит дневной лимит открытий (1000/день).

const BASE_URL = 'https://api.hirify.me';
export const HIRIFY_SECRET = 'hirify';

const PER_PAGE = 50;
/** Не больше страниц на один сохранённый поиск за проверку — бережём лимит запросов (5000/день). */
const MAX_PAGES = 10;
const READ_CONCURRENCY = 4;

export class HirifyError extends Error {
  code: string;
  status: number;
  retryAfter: number | null;

  constructor(message: string, code: string, status: number, retryAfter: number | null) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** Ответ hirify: что в `data`, разбирает тот, кто спросил. */
interface Answer {
  data: unknown;
  lastPage: number | null;
}

export async function hirifyGet(apiKey: string, path: string, query: Record<string, string | number> = {}): Promise<Answer> {
  const url = new URL(path, BASE_URL);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  return ask(apiKey, url, { method: 'GET' });
}

const hirifyPost = (apiKey: string, path: string, body?: unknown): Promise<Answer> =>
  ask(apiKey, new URL(path, BASE_URL), { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

/** Показ контакта вакансии (`reveal`): тратит один из 100 показов в день; используется только по CR-12. */
export async function hirifyReveal(apiKey: string, vacancyId: string): Promise<unknown> {
  const { data } = await hirifyPost(apiKey, `/api/agent/vacancies/${vacancyId}/reveal`);
  return data;
}

async function ask(apiKey: string, url: URL, init: { method: string; body?: string }): Promise<Answer> {
  const response = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const payload = record(await response.json().catch(() => null));
  if (!response.ok || !payload.ok) {
    const error = record(payload.error);
    throw new HirifyError(
      orNull(error.message) ?? `hirify ответил ${response.status}`,
      orNull(error.code) ?? 'http_error',
      response.status,
      numberOrNull(error.retry_after),
    );
  }
  return { data: payload.data, lastPage: numberOrNull(record(payload.meta).last_page) };
}

export interface HirifyFeed {
  id: number;
  name: string;
  active: boolean;
}

/** Форма элемента списка поисков в OpenAPI не описана — читаем осторожно. */
export function toFeed(raw: Record<string, unknown>): HirifyFeed {
  const id = Number(raw.id ?? raw.feed_id);
  return {
    id,
    name: orNull(raw.name) ?? orNull(raw.title) ?? `Поиск ${id}`,
    active: raw.is_active === undefined ? true : Boolean(raw.is_active),
  };
}

export interface HirifyFeedFull extends HirifyFeed {
  criteria: Record<string, unknown>;
}

export async function listFeedsFull(apiKey: string): Promise<HirifyFeedFull[]> {
  const { data } = await hirifyGet(apiKey, '/api/agent/feeds');
  return readable(data, (raw) => {
    const feed = record(raw);
    return { ...toFeed(feed), criteria: record(feed.criteria ?? feed.filters) };
  }).filter((f) => Number.isFinite(f.id));
}

/**
 * Создать поиск или заменить фильтры поиска с этим названием (`setup/saved-search`, state = present).
 * PATCH /feeds/{id} фильтры не меняет — только название и включение (openapi, 2026-11-04).
 */
export async function saveFeed(apiKey: string, name: string, filters: Record<string, unknown>): Promise<void> {
  await hirifyPost(apiKey, '/api/agent/setup/saved-search', { name, state: 'present', filters });
}

export async function removeFeed(apiKey: string, name: string): Promise<void> {
  await hirifyPost(apiKey, '/api/agent/setup/saved-search', { name, state: 'absent' });
}

export async function filterGuide(apiKey: string): Promise<string> {
  const { data } = await hirifyGet(apiKey, '/api/agent/filters/guide');
  if (typeof data === 'string') return data;
  const answer = record(data);
  return orNull(answer.guide ?? answer.text ?? answer.content) ?? JSON.stringify(data);
}

export interface FeedCard {
  vacancy_id: number;
  title: string;
  slug: string;
}

/** Без номера карточку не прочитать и не запомнить; остального может не быть — оно есть и в полной вакансии. */
function toFeedCard(raw: unknown): FeedCard | null {
  const card = record(raw);
  const id = numberOrNull(card.vacancy_id) ?? Number(orNull(card.vacancy_id) || NaN);
  return Number.isInteger(id) ? { vacancy_id: id, title: text(card.title), slug: text(card.slug) } : null;
}

async function feedPage(apiKey: string, feedId: number, page: number, perPage: number): Promise<{ cards: FeedCard[]; last: boolean }> {
  const { data, lastPage } = await hirifyGet(apiKey, `/api/agent/feeds/${feedId}/vacancies`, { page, per_page: perPage });
  if (!Array.isArray(data)) throw new Error('hirify вернул не список вакансий');
  const cards = readable(data, toFeedCard);
  if (cards.length < data.length) log('warn', `hirify: поиск ${feedId} — карточек без номера: ${data.length - cards.length}`);
  return { cards, last: data.length < perPage || (lastPage !== null && page >= lastPage) };
}

/** Карточки поиска — в `cards`. `true` — страниц в поиске больше, чем читаем. */
async function readFeed(apiKey: string, feedId: number, cards: Map<number, FeedCard>): Promise<boolean> {
  for (let page = 1; page <= MAX_PAGES; page++) {
    const got = await feedPage(apiKey, feedId, page, PER_PAGE);
    for (const card of got.cards) cards.set(card.vacancy_id, card);
    if (got.last) return false;
  }
  return true;
}

const cardUrl = (card: FeedCard) => `https://hirify.me/vacancy/${card.slug}`;

export const toTitleCard = (card: FeedCard): TitleCard => ({ externalId: String(card.vacancy_id), title: card.title, company: null, url: cardUrl(card) });

/**
 * Что читать после отбора по названию (06 раздел 1): сначала карточки, которые соискатель вернул кнопкой
 * «Всё-таки проверить» (TR-09) и которых уже нет в ленте, затем взятые — свежие первыми, не больше лимита (DS-07, DS-08).
 * `rest` — новые карточки ленты, которые в эту проверку не читаются: в первую проверку они — базовая линия (DS-06).
 */
export function planReads(fresh: FeedCard[], keptIds: Set<string>, restored: TitleCard[], limit: number): { toRead: FeedCard[]; rest: FeedCard[] } {
  const inFeed = new Set(fresh.map((card) => String(card.vacancy_id)));
  const back: FeedCard[] = restored
    .filter((c) => !inFeed.has(c.externalId) && Number.isInteger(Number(c.externalId)))
    .map((c) => ({ vacancy_id: Number(c.externalId), title: c.title, slug: c.url?.split('/').pop() ?? '' }));
  const toRead = [...back, ...fresh.filter((card) => keptIds.has(String(card.vacancy_id)))].slice(0, limit);
  const reading = new Set(toRead.map((card) => card.vacancy_id));
  return { toRead, rest: fresh.filter((card) => !reading.has(card.vacancy_id)) };
}

/**
 * Полная вакансия. Схема в OpenAPI открытая; по образцу 2026-10-26: `description` (текст после обработки hirify),
 * `company` (строка), `url` (страница на hirify), `created_at` (когда hirify нашёл вакансию — даты публикации нет).
 * Остальные имена — запас на случай изменений API.
 */
export function toPublication(card: FeedCard, full: Record<string, unknown>): RawPublication {
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = full[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
    return null;
  };
  const { company } = full;
  const companyName = typeof company === 'string' ? company : isRecord(company) ? orNull(company.name) : pick('company_name');
  return {
    externalId: String(card.vacancy_id),
    url: pick('url', 'source_url', 'public_url', 'link') ?? cardUrl(card),
    title: pick('title') ?? card.title,
    company: full.company_masked === true ? null : companyName,
    description: pick('description', 'description_text', 'text', 'body', 'content') ?? '',
    publishedAt: pick('published_at', 'publication_date', 'created_at', 'date'),
    hints: hintsOf(full),
  };
}

export function hintsOf(full: Record<string, unknown>): Record<string, unknown> {
  const names = (value: unknown): unknown => (Array.isArray(value) ? value.map((item: unknown) => (isRecord(item) ? item.name_en ?? item.code : item)) : value);
  const hints: Record<string, unknown> = {
    remote_type: full.remote_type,
    work_format: full.work_format,
    work_type: full.work_type,
    employee_type: full.employee_type,
    grades: full.grades,
    regions: names(full.regions),
    cities: full.cities,
    salary: full.salary,
    vacancy_language: full.vacancy_language,
    english_level: full.english_level,
  };
  for (const key of Object.keys(hints)) {
    const value = hints[key];
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) delete hints[key];
  }
  return hints;
}

async function selectedFeeds(db: Db): Promise<{ apiKey: string; feeds: HirifyFeed[] }> {
  const apiKey = await readSecret(db, HIRIFY_SECRET);
  if (!apiKey) throw new Error('не задан ключ API — Настройки → hirify');
  const { syncHirify } = await import('../filters.ts');
  const feeds = (await syncHirify(db, apiKey)).flatMap((f) =>
    f.source === 'hirify' && f.enabled && f.feed?.id != null && f.reset?.reason !== 'hirify_missing' ? [{ id: f.feed.id, name: f.feed.name, active: true }] : [],
  );
  if (feeds.length === 0) throw new Error('нет включённых фильтров hirify — Настройки → Источники');
  return { apiKey, feeds };
}

export function createHirifySource(db: Db): SourceModule {
  return {
    id: 'hirify',
    name: 'hirify',
    // 05 DS-05: одна карточка из первого выбранного поиска — лимит чтения вакансий не тратится.
    async probe() {
      const { apiKey, feeds } = await selectedFeeds(db);
      const { cards } = await feedPage(apiKey, feeds[0].id, 1, 1);
      return cards.length ? `доступ есть · поиск «${feeds[0].name}» отдаёт вакансии` : `доступ есть · в поиске «${feeds[0].name}» сейчас пусто`;
    },
    // 25 UC-16: выдача фильтров карточками — полные тексты не читаются, лимит открытий не тратится.
    async preview(filters, emit) {
      const apiKey = await readSecret(db, HIRIFY_SECRET);
      if (!apiKey) throw new Error('не задан ключ hirify');
      for (const f of filters) {
        if (f.feed?.id == null) {
          emit(f.id, { error: 'поиска нет в этом аккаунте hirify' });
          continue;
        }
        try {
          const cards = new Map<number, FeedCard>();
          const truncated = await readFeed(apiKey, f.feed.id, cards);
          emit(f.id, { cards: [...cards.values()].map(toTitleCard), truncated });
        } catch (error) {
          // ER-HIR-03: ключ перестал подходить — источник останавливается целиком; прочее — сбой этого фильтра.
          if (error instanceof HirifyError && ['unauthenticated', 'access_restricted', 'action_required'].includes(error.code)) throw new Error(`hirify отклонил ключ: ${error.message}`);
          emit(f.id, { error: error instanceof HirifyError ? `${error.message} (${error.code})` : String(error) });
        }
      }
    },
    async fetch(context) {
      const { apiKey, feeds } = await selectedFeeds(db);
      const settings = getSettings(db);

      const cards = new Map<number, FeedCard>();
      for (const feed of feeds) await readFeed(apiKey, feed.id, cards);

      // D-0 и DS-06 до чтения: известные и уже виденные не открываем — не тратим лимит.
      // DS-07: свежие первыми — ID hirify растут со временем.
      const fresh = [...cards.values()]
        .filter((card) => !context.isKnown(String(card.vacancy_id)) && !context.isSeen(String(card.vacancy_id)))
        .sort((a, b) => b.vacancy_id - a.vacancy_id);
      // 06 раздел 1: отбор по названию — до чтения полного текста, чтобы не тратить лимит открытий на чужие вакансии.
      // Отсеянные сборщик сам помечает виденными; отбор не прошёл — исключение, ничего не читается (TR-07).
      const kept = new Set((await context.screenTitles(fresh.map(toTitleCard), settings.hirifyMaxReads)).map((c) => c.externalId));
      const { toRead, rest } = planReads(fresh, kept, context.restoredCards(), settings.hirifyMaxReads);
      if (context.firstRun && rest.length) {
        context.markSeen(rest.map((card) => String(card.vacancy_id)));
        log('info', `hirify: первая проверка — читаем ${toRead.length} самых свежих, остальные ${rest.length} запомнены как виденные`);
      } else if (rest.length) {
        log('info', `hirify: новых ${fresh.length}, читаем ${toRead.length} самых свежих, остальные — при следующей проверке`);
      }

      const publications: RawPublication[] = [];
      const refusals: HirifyError[] = [];
      const queue = [...toRead];
      const readOne = async () => {
        for (let card = queue.shift(); card && !refusals.length; card = queue.shift()) {
          try {
            const { data } = await hirifyGet(apiKey, `/api/agent/vacancies/${card.vacancy_id}`);
            if (!isRecord(data)) throw new Error('в ответе нет вакансии');
            publications.push(toPublication(card, data));
          } catch (error) {
            if (error instanceof HirifyError && ['quota_exhausted', 'rate_limited', 'reasonable_rate_limit_exceeded',
              'unauthenticated', 'access_restricted', 'action_required'].includes(error.code)) {
              refusals.push(error);
            } else {
              log('warn', `hirify: не удалось прочитать вакансию ${card.vacancy_id}`, String(error));
            }
          }
        }
      };
      await Promise.all(Array.from({ length: READ_CONCURRENCY }, readOne));

      const refusal = refusals.at(-1);
      if (refusal && publications.length === 0) throw refusal;
      if (refusal) log('warn', `hirify: чтение остановлено (${refusal.code}), сохранено ${publications.length}`);
      return publications;
    },
  };
}
