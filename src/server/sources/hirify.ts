import type { Db } from '../db.ts';
import type { RawPublication, SourceModule, TitleCard } from './types.ts';
import { getSettings } from '../repo.ts';
import { readSecret } from '../secrets.ts';
import { log } from '../log.ts';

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

interface Envelope<T> {
  ok: boolean;
  data: T;
  meta?: { page?: number; per_page?: number; total?: number; last_page?: number };
  error?: { code: string; message: string; retry_after?: number | null };
}

export async function hirifyGet<T>(apiKey: string, path: string, query: Record<string, string | number> = {}): Promise<Envelope<T>> {
  return hirifyRequest<T>(apiKey, 'GET', path, query);
}

/** Показ контакта вакансии (`reveal`): тратит один из 100 показов в день; используется только по CR-12. */
export async function hirifyReveal(apiKey: string, vacancyId: string): Promise<unknown> {
  const { data } = await hirifyRequest<unknown>(apiKey, 'POST', `/api/agent/vacancies/${vacancyId}/reveal`);
  return data;
}

async function hirifyRequest<T>(
  apiKey: string,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  query: Record<string, string | number> = {},
  body?: unknown,
): Promise<Envelope<T>> {
  const url = new URL(path, BASE_URL);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  let payload: Envelope<T> | null = null;
  try {
    payload = (await response.json()) as Envelope<T>;
  } catch {
    // не JSON — разберём по статусу ниже
  }
  if (!response.ok || !payload?.ok) {
    const error = payload?.error;
    throw new HirifyError(
      error?.message ?? `hirify ответил ${response.status}`,
      error?.code ?? 'http_error',
      response.status,
      error?.retry_after ?? null,
    );
  }
  return payload;
}

export interface HirifyFeed {
  id: number;
  name: string;
  active: boolean;
}

/** Форма элемента списка поисков в OpenAPI не описана — читаем осторожно. */
export function toFeed(raw: Record<string, unknown>): HirifyFeed {
  return {
    id: Number(raw.id ?? raw.feed_id),
    name: String(raw.name ?? raw.title ?? `Поиск ${raw.id ?? raw.feed_id}`),
    active: raw.is_active === undefined ? true : Boolean(raw.is_active),
  };
}

export async function listFeeds(apiKey: string): Promise<HirifyFeed[]> {
  const { data } = await hirifyGet<Record<string, unknown>[]>(apiKey, '/api/agent/feeds');
  return (Array.isArray(data) ? data : []).map(toFeed).filter((f) => Number.isFinite(f.id));
}

/** Сохранённый поиск с фильтрами (`criteria`) — для агента настройки (ADR 0012). */
export interface HirifyFeedFull extends HirifyFeed {
  criteria: Record<string, unknown>;
}

export async function listFeedsFull(apiKey: string): Promise<HirifyFeedFull[]> {
  const { data } = await hirifyGet<Record<string, unknown>[]>(apiKey, '/api/agent/feeds');
  return (Array.isArray(data) ? data : [])
    .map((raw) => ({ ...toFeed(raw), criteria: (raw.criteria ?? raw.filters ?? {}) as Record<string, unknown> }))
    .filter((f) => Number.isFinite(f.id));
}

/**
 * Создать поиск или заменить фильтры поиска с этим названием (`setup/saved-search`, state = present).
 * PATCH /feeds/{id} фильтры не меняет — только название и включение (openapi, 2026-11-04).
 */
export async function saveFeed(apiKey: string, name: string, filters: Record<string, unknown>): Promise<void> {
  await hirifyRequest(apiKey, 'POST', '/api/agent/setup/saved-search', {}, { name, state: 'present', filters });
}

export async function patchFeed(apiKey: string, feedId: number, patch: { name?: string; is_active?: boolean }): Promise<void> {
  await hirifyRequest(apiKey, 'PATCH', `/api/agent/feeds/${feedId}`, {}, patch);
}

/** Удалить поиск по названию — только для отмены созданного агентом поиска. */
export async function removeFeed(apiKey: string, name: string): Promise<void> {
  await hirifyRequest(apiKey, 'POST', '/api/agent/setup/saved-search', {}, { name, state: 'absent' });
}

/** Справочник фильтров hirify — текст для агента, который составляет фильтр. */
export async function filterGuide(apiKey: string): Promise<string> {
  const { data } = await hirifyGet<unknown>(apiKey, '/api/agent/filters/guide');
  if (typeof data === 'string') return data;
  const obj = data as Record<string, unknown> | null;
  const text = obj && (obj.guide ?? obj.text ?? obj.content);
  return typeof text === 'string' ? text : JSON.stringify(data);
}

export interface FeedCard {
  vacancy_id: number;
  title: string;
  slug: string;
}

const cardUrl = (card: FeedCard) => `https://hirify.me/vacancy/${card.slug}`;

/** Карточка ленты — для отбора по названию (06 TR-03): полного текста и компании у неё ещё нет. */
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
  const company = full.company;
  const companyName =
    typeof company === 'string'
      ? company
      : company && typeof company === 'object'
        ? ((company as Record<string, unknown>).name as string | undefined) ?? null
        : pick('company_name');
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

/** Структурные поля hirify — агенту как подсказки, не как истина (ADR 0004). Регионы — по названию. */
export function hintsOf(full: Record<string, unknown>): Record<string, unknown> {
  const names = (value: unknown) =>
    Array.isArray(value)
      ? value.map((item) => (item && typeof item === 'object' ? (item as Record<string, unknown>).name_en ?? (item as Record<string, unknown>).code : item))
      : value;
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

/**
 * Ключ и поиски включённых фильтров hirify (05 DS-09): перед сбором фильтры сверяются с аккаунтом. Нет — ошибка с
 * подсказкой, где поправить.
 */
async function selectedFeeds(db: Db): Promise<{ apiKey: string; feeds: HirifyFeed[] }> {
  const apiKey = await readSecret(db, HIRIFY_SECRET);
  if (!apiKey) throw new Error('не задан ключ API — Настройки → hirify');
  const { syncHirify } = await import('../filters.ts');
  const feeds = (await syncHirify(db, apiKey))
    .filter((f) => f.source === 'hirify' && f.enabled && f.feed?.id != null && f.reset?.reason !== 'hirify_missing')
    .map((f) => ({ id: f.feed!.id!, name: f.feed!.name, active: true }));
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
      const { data } = await hirifyGet<FeedCard[]>(apiKey, `/api/agent/feeds/${feeds[0].id}/vacancies`, { page: 1, per_page: 1 });
      return data.length ? `доступ есть · поиск «${feeds[0].name}» отдаёт вакансии` : `доступ есть · в поиске «${feeds[0].name}» сейчас пусто`;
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
          let truncated = false;
          for (let page = 1; page <= MAX_PAGES; page++) {
            const { data, meta } = await hirifyGet<FeedCard[]>(apiKey, `/api/agent/feeds/${f.feed.id}/vacancies`, { page, per_page: PER_PAGE });
            for (const card of data) cards.set(card.vacancy_id, card);
            const last = data.length < PER_PAGE || (meta?.last_page !== undefined && page >= meta.last_page);
            if (last) break;
            truncated = page === MAX_PAGES;
          }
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

      // Карточки из всех поисков; одна вакансия в нескольких поисках — один раз.
      const cards = new Map<number, FeedCard>();
      for (const feed of feeds) {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const { data, meta } = await hirifyGet<FeedCard[]>(apiKey, `/api/agent/feeds/${feed.id}/vacancies`, {
            page,
            per_page: PER_PAGE,
          });
          for (const card of data) cards.set(card.vacancy_id, card);
          if (data.length < PER_PAGE || (meta?.last_page !== undefined && page >= meta.last_page)) break;
        }
      }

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
        // Первая проверка: старый хвост выдачи — базовая линия, в анализ не пойдёт (DS-06).
        context.markSeen(rest.map((card) => String(card.vacancy_id)));
        log('info', `hirify: первая проверка — читаем ${toRead.length} самых свежих, остальные ${rest.length} запомнены как виденные`);
      } else if (rest.length) {
        log('info', `hirify: новых ${fresh.length}, читаем ${toRead.length} самых свежих, остальные — при следующей проверке`);
      }

      const publications: RawPublication[] = [];
      let stopped: HirifyError | null = null;
      const queue = [...toRead];
      const readOne = async () => {
        for (let card = queue.shift(); card && !stopped; card = queue.shift()) {
          try {
            const { data } = await hirifyGet<Record<string, unknown>>(apiKey, `/api/agent/vacancies/${card.vacancy_id}`);
            publications.push(toPublication(card, data));
          } catch (error) {
            if (error instanceof HirifyError && ['quota_exhausted', 'rate_limited', 'reasonable_rate_limit_exceeded',
              'unauthenticated', 'access_restricted', 'action_required'].includes(error.code)) {
              stopped = error;
            } else {
              log('warn', `hirify: не удалось прочитать вакансию ${card.vacancy_id}`, String(error));
            }
          }
        }
      };
      await Promise.all(Array.from({ length: READ_CONCURRENCY }, readOne));

      if (stopped && publications.length === 0) throw stopped;
      if (stopped) log('warn', `hirify: чтение остановлено (${(stopped as HirifyError).code}), сохранено ${publications.length}`);
      return publications;
    },
  };
}
