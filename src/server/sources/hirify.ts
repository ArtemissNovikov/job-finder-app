import type { Db } from '../db.ts';
import type { RawPublication, SourceModule } from './types.ts';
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

interface FeedCard {
  vacancy_id: number;
  title: string;
  slug: string;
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
    url: pick('url', 'source_url', 'public_url', 'link') ?? `https://hirify.me/vacancy/${card.slug}`,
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

/** Ключ и выбранные поиски; нет — ошибка с подсказкой, где поправить. */
async function selectedFeeds(db: Db): Promise<{ apiKey: string; feeds: HirifyFeed[] }> {
  const apiKey = await readSecret(db, HIRIFY_SECRET);
  if (!apiKey) throw new Error('не задан ключ API — Настройки → hirify');
  const settings = getSettings(db);
  // `is_active` у поиска на hirify — включённые уведомления, а не «поиск в работе»: выбор — только галочками в приложении.
  const feeds = (await listFeeds(apiKey)).filter((feed) => settings.hirifyFeedIds === null || settings.hirifyFeedIds.includes(feed.id));
  if (feeds.length === 0) throw new Error('не выбран ни один сохранённый поиск — Настройки → hirify');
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
      const toRead = fresh.slice(0, settings.hirifyMaxReads);
      const rest = fresh.slice(toRead.length);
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
