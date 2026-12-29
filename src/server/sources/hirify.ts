import type { Db } from '../db.ts';
import type { RawPublication, SourceModule, TitleCard } from './types.ts';
import { getSetting, getSettings, setSetting } from '../repo.ts';
import { readSecret } from '../secrets.ts';
import { log } from '../log.ts';
import { isRecord, numberOrNull, oneOf, orNull, readable, record, text } from '../../shared/read.ts';
import { HIRIFY_FAILURES } from '../../shared/types.ts';
import type { HirifyFailure, HirifyTrouble } from '../../shared/types.ts';

const BASE_URL = 'https://api.hirify.me';
export const HIRIFY_SECRET = 'hirify';

const PER_PAGE = 50;
// hirify отвечает не больше чем на 5000 запросов в день.
const MAX_PAGES = 10;
const READ_CONCURRENCY = 4;

const TROUBLE = 'hirify:trouble';

const SAID: Record<HirifyFailure, (detail: string) => string> = {
  login: (detail) => `ключ hirify не подошёл: ${detail}`,
  limit: (detail) => `лимит hirify исчерпан: ${detail}`,
  offline: () => 'hirify не отвечает — проверьте интернет или повторите позже',
  error: (detail) => `hirify ответил ошибкой: ${detail}`,
};
const BROKEN_FROM = 3;
const STOPS_READING: Record<HirifyFailure, boolean> = { login: true, limit: true, offline: true, error: false };

export class HirifyError extends Error {
  kind: HirifyFailure;
  gone: boolean;

  constructor(kind: HirifyFailure, detail: string, gone = false) {
    super(SAID[kind](detail));
    this.kind = kind;
    this.gone = gone;
  }
}

function kindOf(code: string | null, status: number): HirifyFailure {
  if (status === 401 || ['unauthenticated', 'access_restricted', 'action_required'].includes(code ?? '')) return 'login';
  if (status === 429 || ['quota_exhausted', 'rate_limited', 'reasonable_rate_limit_exceeded'].includes(code ?? '')) return 'limit';
  return 'error';
}

export interface HirifyAccess {
  db: Db;
  key: string;
}

export function hirifyTrouble(db: Db): HirifyTrouble | null {
  const { kind: stored, message } = record(getSetting(db, TROUBLE));
  const kind = oneOf(HIRIFY_FAILURES, stored);
  return kind && { kind, message: text(message) };
}

export const forgetTrouble = (db: Db): void => setSetting(db, TROUBLE, undefined);

export function noteTrouble(db: Db, error: unknown): void {
  if (!(error instanceof HirifyError)) return;
  if (error.kind !== 'login' && hirifyTrouble(db)?.kind === 'login') return;
  setSetting(db, TROUBLE, { kind: error.kind, message: error.message } satisfies HirifyTrouble);
}

interface Answer {
  data: unknown;
  lastPage: number | null;
}

export async function hirifyGet(access: HirifyAccess, path: string, query: Record<string, string | number> = {}): Promise<Answer> {
  const url = new URL(path, BASE_URL);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  return ask(access, url, { method: 'GET' });
}

export type HirifyWrite = '/api/agent/setup/saved-search' | `/api/agent/vacancies/${string}/reveal`;

const hirifyPost = (access: HirifyAccess, path: HirifyWrite, body?: unknown): Promise<Answer> =>
  ask(access, new URL(path, BASE_URL), { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

export async function checkKey(key: string): Promise<void> {
  await request(key, new URL('/api/agent/me', BASE_URL), { method: 'GET' });
}

// Тратит один из 100 показов контакта в день.
export async function hirifyReveal(access: HirifyAccess, vacancyId: string): Promise<unknown> {
  const { data } = await hirifyPost(access, `/api/agent/vacancies/${vacancyId}/reveal`);
  return data;
}

async function ask({ db, key }: HirifyAccess, url: URL, init: { method: string; body?: string }): Promise<Answer> {
  try {
    const answer = await request(key, url, init);
    if (hirifyTrouble(db)) forgetTrouble(db);
    return answer;
  } catch (error) {
    if (error instanceof HirifyError && error.kind !== 'error') noteTrouble(db, error);
    throw error;
  }
}

function unreachable(error: unknown): never {
  log('warn', 'hirify: нет ответа', String(error));
  throw new HirifyError('offline', '');
}

async function request(key: string, url: URL, init: { method: string; body?: string }): Promise<Answer> {
  const response = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    signal: AbortSignal.timeout(20_000),
  }).catch(unreachable);
  const payload = record(await response.json().catch((error: unknown) => (error instanceof SyntaxError ? null : unreachable(error))));
  if (!response.ok || !payload.ok) {
    const error = record(payload.error);
    const code = orNull(error.code);
    throw new HirifyError(kindOf(code, response.status), `${orNull(error.message) ?? 'без объяснения'} (${code ?? response.status})`, code !== null && [404, 410].includes(response.status));
  }
  return { data: payload.data, lastPage: numberOrNull(record(payload.meta).last_page) };
}

export interface HirifyFeed {
  id: number;
  name: string;
  active: boolean;
}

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

export async function listFeedsFull(access: HirifyAccess): Promise<HirifyFeedFull[]> {
  const { data } = await hirifyGet(access, '/api/agent/feeds');
  return readable(data, (raw) => {
    const feed = record(raw);
    return { ...toFeed(feed), criteria: record(feed.criteria ?? feed.filters) };
  }).filter((f) => Number.isFinite(f.id));
}

// PATCH /feeds/{id} фильтры не меняет — только название и включение.
export async function saveFeed(access: HirifyAccess, name: string, filters: Record<string, unknown>): Promise<void> {
  await hirifyPost(access, '/api/agent/setup/saved-search', { name, state: 'present', filters });
}

export async function removeFeed(access: HirifyAccess, name: string): Promise<void> {
  await hirifyPost(access, '/api/agent/setup/saved-search', { name, state: 'absent' });
}

export async function filterGuide(access: HirifyAccess): Promise<string> {
  const { data } = await hirifyGet(access, '/api/agent/filters/guide');
  if (typeof data === 'string') return data;
  const answer = record(data);
  return orNull(answer.guide ?? answer.text ?? answer.content) ?? JSON.stringify(data);
}

export interface FeedCard {
  vacancy_id: number;
  title: string;
  slug: string;
}

function toFeedCard(raw: unknown): FeedCard | null {
  const card = record(raw);
  const id = numberOrNull(card.vacancy_id) ?? Number(orNull(card.vacancy_id) || NaN);
  return Number.isInteger(id) ? { vacancy_id: id, title: text(card.title), slug: text(card.slug) } : null;
}

async function feedPage(access: HirifyAccess, feedId: number, page: number, perPage: number): Promise<{ cards: FeedCard[]; last: boolean }> {
  const { data, lastPage } = await hirifyGet(access, `/api/agent/feeds/${feedId}/vacancies`, { page, per_page: perPage });
  if (!Array.isArray(data)) throw new Error('hirify вернул не список вакансий');
  const cards = readable(data, toFeedCard);
  if (cards.length < data.length) log('warn', `hirify: поиск ${feedId} — карточек без номера: ${data.length - cards.length}`);
  return { cards, last: data.length < perPage || (lastPage !== null && page >= lastPage) };
}

async function readFeed(access: HirifyAccess, feedId: number, cards: Map<number, FeedCard>): Promise<boolean> {
  for (let page = 1; page <= MAX_PAGES; page++) {
    const got = await feedPage(access, feedId, page, PER_PAGE);
    for (const card of got.cards) cards.set(card.vacancy_id, card);
    if (got.last) return false;
  }
  return true;
}

const cardUrl = (card: FeedCard) => `https://hirify.me/vacancy/${card.slug}`;

export const toTitleCard = (card: FeedCard): TitleCard => ({ externalId: String(card.vacancy_id), title: card.title, company: null, url: cardUrl(card) });

export function planReads(fresh: FeedCard[], keptIds: Set<string>, restored: TitleCard[], limit: number): { toRead: FeedCard[]; rest: FeedCard[] } {
  const inFeed = new Set(fresh.map((card) => String(card.vacancy_id)));
  const back: FeedCard[] = restored
    .filter((c) => !inFeed.has(c.externalId) && Number.isInteger(Number(c.externalId)))
    .map((c) => ({ vacancy_id: Number(c.externalId), title: c.title, slug: c.url?.split('/').pop() ?? '' }));
  const toRead = [...back, ...fresh.filter((card) => keptIds.has(String(card.vacancy_id)))].slice(0, limit);
  const reading = new Set(toRead.map((card) => card.vacancy_id));
  return { toRead, rest: fresh.filter((card) => !reading.has(card.vacancy_id)) };
}

// created_at — когда вакансию нашёл hirify: даты публикации он не отдаёт.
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

async function selectedFeeds(db: Db): Promise<{ access: HirifyAccess; feeds: HirifyFeed[] }> {
  const key = await readSecret(db, HIRIFY_SECRET);
  if (!key) throw new Error('не задан ключ API — Настройки → hirify');
  const { syncHirify } = await import('../filters.ts');
  const feeds = (await syncHirify(db, key)).flatMap((f) =>
    f.source === 'hirify' && f.enabled && f.feed.id !== null && f.reset?.reason !== 'hirify_missing' ? [{ id: f.feed.id, name: f.feed.name, active: true }] : [],
  );
  if (feeds.length === 0) throw new Error('нет включённых фильтров hirify — Настройки → Источники');
  return { access: { db, key }, feeds };
}

export function createHirifySource(db: Db): SourceModule {
  let warning: string | null = null;
  return {
    id: 'hirify',
    name: 'hirify',
    warning: () => warning,
    async probe() {
      const { access, feeds } = await selectedFeeds(db);
      const { cards } = await feedPage(access, feeds[0].id, 1, 1);
      return cards.length ? `доступ есть · поиск «${feeds[0].name}» отдаёт вакансии` : `доступ есть · в поиске «${feeds[0].name}» сейчас пусто`;
    },
    async preview(filters, emit) {
      const key = await readSecret(db, HIRIFY_SECRET);
      if (!key) throw new Error('не задан ключ hirify');
      for (const f of filters) {
        if (f.feed?.id == null) {
          emit(f.id, { error: 'поиска нет в этом аккаунте hirify' });
          continue;
        }
        try {
          const cards = new Map<number, FeedCard>();
          const truncated = await readFeed({ db, key }, f.feed.id, cards);
          emit(f.id, { cards: [...cards.values()].map(toTitleCard), truncated });
        } catch (error) {
          if (error instanceof HirifyError && error.kind === 'login') throw error;
          emit(f.id, { error: error instanceof Error ? error.message : String(error) });
        }
      }
    },
    async fetch(context) {
      warning = null;
      const { access, feeds } = await selectedFeeds(db);
      const settings = getSettings(db);

      const cards = new Map<number, FeedCard>();
      for (const feed of feeds) await readFeed(access, feed.id, cards);

      // ID hirify растут со временем: свежие — первыми.
      const fresh = [...cards.values()]
        .filter((card) => !context.isKnown(String(card.vacancy_id)) && !context.isSeen(String(card.vacancy_id)))
        .sort((a, b) => b.vacancy_id - a.vacancy_id);
      const kept = new Set((await context.screenTitles(fresh.map(toTitleCard), settings.hirifyMaxReads)).map((c) => c.externalId));
      const { toRead, rest } = planReads(fresh, kept, context.restoredCards(), settings.hirifyMaxReads);
      if (context.firstRun && rest.length) {
        context.markSeen(rest.map((card) => String(card.vacancy_id)));
        log('info', `hirify: первая проверка — читаем ${toRead.length} самых свежих, остальные ${rest.length} запомнены как виденные`);
      } else if (rest.length) {
        log('info', `hirify: новых ${fresh.length}, читаем ${toRead.length} самых свежих, остальные — при следующей проверке`);
      }

      const publications: RawPublication[] = [];
      const failures: unknown[] = [];
      const gone: string[] = [];
      let stopped = false;
      const queue = [...toRead];
      const readOne = async () => {
        for (let card = queue.shift(); card && !stopped; card = queue.shift()) {
          try {
            const { data } = await hirifyGet(access, `/api/agent/vacancies/${card.vacancy_id}`);
            if (!isRecord(data)) throw new Error('в ответе нет вакансии');
            publications.push(toPublication(card, data));
          } catch (error) {
            if (error instanceof HirifyError && error.gone) {
              gone.push(String(card.vacancy_id));
              continue;
            }
            failures.push(error);
            stopped ||= error instanceof HirifyError && STOPS_READING[error.kind];
            log('warn', `hirify: не удалось прочитать вакансию ${card.vacancy_id}`, String(error));
          }
        }
      };
      await Promise.all(Array.from({ length: READ_CONCURRENCY }, readOne));

      const cause: unknown = failures.length ? failures.at(-1) : new Error(`hirify отвечает, что вакансий нет, на все открытые: ${gone.length}`);
      if (publications.length === 0 && (stopped || failures.length + gone.length >= BROKEN_FROM)) throw cause;
      context.markSeen(gone);
      if (gone.length) log('info', `hirify: вакансии убрали с сайта: ${gone.join(', ')}`);
      if (failures.length) warning = `прочитано вакансий: ${publications.length} из ${toRead.length} — ${cause instanceof Error ? cause.message : String(cause)}`;
      return publications;
    },
  };
}
