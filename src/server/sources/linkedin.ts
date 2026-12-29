import { configPaths } from '../config.ts';
import { mkdirSync } from 'node:fs';
import type { BrowserContext, Page } from '@playwright/test';
import type { Db } from '../db.ts';
import type { LinkedinBlock, LinkedinState } from '../../shared/types.ts';
import { BLOCK_TEXT } from '../../shared/types.ts';
import { record, strings, text } from '../../shared/read.ts';
import { filterTitle, placeBlocked, placeLabel } from '../../shared/filters.ts';
import type { FilterLevel, FilterPlace } from '../../shared/filters.ts';
import type { RawPublication, SourceModule, TitleCard } from './types.ts';
import { getSetting, getSettings, lastSourceSuccessStart, saveUnreadCards, setSetting, unreadCards, updateSettings } from '../repo.ts';
import type { UnreadCard } from '../repo.ts';
import { log } from '../log.ts';
import { filtersKept, hintsFromHeader, jobUrl, otherPlace, parseAgo, readCardsInPage, readJobInPage, readPlaceInPage, scrollListInPage, searchUrl } from './linkedin-page.ts';
import type { JobCard } from './linkedin-page.ts';

// Вход и проверки LinkedIn проходит только человек: защиту не обходим.

export const PROFILE_DIR = configPaths().linkedinProfileDir;
const MAX_PAGES = 4;
const TRIAL_READS = 3;
const NOTHING_READ = 'linkedinNothingRead';
const FAILED_READS = 'linkedinFailedReads';
const HOUR_MS = 3_600_000;
const RETRY_FAILED_MS = 20 * HOUR_MS;
const FRESH_MS = 23 * HOUR_MS;

const pause = (min: number, max: number) => new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));

// У page.evaluate нет тайм-аута: прогон однажды висел 2,5 часа.
function step<T>(what: string, promise: Promise<T>, limit = 60_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`LinkedIn: ${what} дольше ${limit / 1000} с`)), limit))),
  ]);
}

class Blocked extends Error {
  kind: LinkedinBlock;

  constructor(kind: LinkedinBlock) {
    super(BLOCK_TEXT[kind].reason);
    this.kind = kind;
  }
}

async function gate(page: Page): Promise<LinkedinBlock | null> {
  const { pathname } = new URL(page.url());
  if (/\/(login|authwall|signup|uas\/login|checkpoint\/(lg|rm)\/)/i.test(pathname)) return 'needs_login';
  if (/\/checkpoint\/|\/challenge/i.test(pathname)) return 'challenge';
  return (await page.locator('input[name="session_key"]').count().catch(() => 0)) ? 'needs_login' : null;
}

const LOSES_LOGIN: Record<LinkedinBlock, boolean> = { needs_login: true, challenge: false };

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function takeTurns<T>(queues: T[][]): T[] {
  const longest = Math.max(0, ...queues.map((q) => q.length));
  return Array.from({ length: longest }, (_, i) => queues.flatMap((q) => q.slice(i, i + 1))).flat();
}

const searchKey = (search: LinkedinSearchQuery): string => searchUrl(search, '', 0);
const toTitleCard = (c: UnreadCard): TitleCard => ({ externalId: c.id, title: c.title, company: c.company, url: jobUrl(c.id) });

async function launch(headless: boolean): Promise<BrowserContext> {
  mkdirSync(PROFILE_DIR, { recursive: true });
  const { firefox } = await import('@playwright/test');
  return firefox.launchPersistentContext(PROFILE_DIR, { headless, viewport: { width: 1280, height: 900 }, locale: 'ru-RU' });
}

export interface LinkedinSource extends SourceModule {
  state(): LinkedinState;
  openLoginWindow(onLoggedIn: () => void): Promise<void>;
}

export interface LinkedinSearchQuery {
  label: string;
  keywords: string;
  place: FilterPlace;
  geoId: string;
  remote: boolean;
  level: FilterLevel | null;
}

export function createLinkedinSource(db: Db): LinkedinSource {
  let state: LinkedinState = 'idle';
  let blocked: LinkedinBlock | null = null;
  let warning: string | null = null;
  let busy = false;

  function stop(kind: LinkedinBlock): void {
    blocked = kind;
    if (LOSES_LOGIN[kind]) updateSettings(db, { linkedinLoggedIn: false });
  }

  async function open(page: Page, url: string): Promise<void> {
    await step('открытие страницы', page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }));
    await pause(4000, 6500);
    const wall = await gate(page);
    if (wall) throw new Blocked(wall);
  }

  async function readSearch(page: Page, search: LinkedinSearchQuery, tpr: string, isOld: (id: string) => boolean): Promise<JobCard[]> {
    const cards: JobCard[] = [];
    let knownInRow = 0;
    for (let p = 0; p < MAX_PAGES; p++) {
      await open(page, searchUrl(search, tpr, p * 25));
      if (p === 0) {
        if (!filtersKept(page.url(), search)) log('warn', `LinkedIn: условия фильтра «${search.label}» не приняты — поиск идёт без них`, page.url());
        const seen = await step('место поиска', page.evaluate(readPlaceInPage)).catch(() => null);
        if (otherPlace(search.place, seen)) throw new Error(`LinkedIn ищет не там: вместо «${placeLabel(search.place)}» — «${seen}»`);
      }
      const byId = new Map<string, JobCard>();
      const readCards = () => step('карточки', page.evaluate(readCardsInPage));
      for (let i = 0; i < 6; i++) {
        for (const c of await readCards().catch(() => [])) byId.set(c.id, c);
        await step('прокрутка', page.evaluate(scrollListInPage, 900 + Math.random() * 300), 15_000).catch(() => undefined);
        await pause(1500, 2800);
      }
      const last = await readCards().catch((error) => {
        if (byId.size === 0) throw error;
        return [];
      });
      for (const c of last) byId.set(c.id, c);
      const pageCards = [...byId.values()];
      cards.push(...pageCards);
      knownInRow = pageCards.every((c) => isOld(c.id)) ? knownInRow + 1 : 0;
      if (pageCards.length < 20 || knownInRow === 2) break;
      await pause(2500, 5000);
    }
    return cards;
  }

  return {
    id: 'linkedin',
    name: 'LinkedIn',
    prefilter: true,
    blocked: () => blocked,
    warning: () => warning,
    state: () => state,

    async fetch(context) {
      if (busy) throw new Error('сбор LinkedIn уже идёт');
      const settings = getSettings(db);
      const on = settings.filters.filter((f) => f.source === 'linkedin' && f.enabled);
      const searches: LinkedinSearchQuery[] = on.flatMap((f) => (f.geoId && !placeBlocked(f) ? [{ label: filterTitle(settings.role, f), keywords: f.keywords, place: f.place, geoId: f.geoId, remote: f.remote, level: f.level }] : []));
      if (on.length > searches.length) log('info', `LinkedIn: фильтров, по которым нельзя искать, — ${on.length - searches.length}: ${[...new Set(on.map(placeBlocked).filter(Boolean))].join('; ')}`);
      if (searches.length === 0) throw new Error(on.length ? `по включённым фильтрам искать нельзя: ${placeBlocked(on[0])}` : 'нет включённых фильтров LinkedIn — попросите агента добавить фильтр');
      const last = lastSourceSuccessStart(db, 'linkedin');
      const tpr = last && Date.now() - Date.parse(last) < FRESH_MS ? 'r86400' : 'r604800';
      const isOld = (id: string) => context.isKnown(id) || context.isSeen(id);

      busy = true;
      state = 'collecting';
      blocked = null;
      warning = null;
      const publications: RawPublication[] = [];
      let browser: BrowserContext | null = null;
      try {
        browser = await launch(true);
        const page = browser.pages()[0] ?? (await browser.newPage());
        const now = Date.now();
        const left = new Map(unreadCards(db).map((c) => [c.id, c]));
        const fresh = new Map<string, UnreadCard>();
        const failures: string[] = [];
        let found = 0;
        for (const search of searches) {
          try {
            const cards = await readSearch(page, search, tpr, isOld);
            found += cards.length;
            for (const { id, title, company, location, posted } of cards) {
              if (isOld(id) || fresh.has(id)) continue;
              fresh.set(id, { id, title, company, location, postedAt: parseAgo(posted, now), search: searchKey(search), foundAt: left.get(id)?.foundAt ?? new Date(now).toISOString() });
            }
          } catch (error) {
            if (error instanceof Blocked) throw error;
            failures.push(reasonOf(error));
            log('warn', `LinkedIn: поиск «${search.label}» не прочитан`, String(error));
          }
        }
        if (failures.length === searches.length) throw new Error(`ни один фильтр не прочитан: ${failures[0]}`);
        if (failures.length) warning = `не прочитано фильтров: ${failures.length} из ${searches.length}`;
        else if (found === 0) warning = 'пусто во всех фильтрах';

        const unread = [...fresh.values(), ...[...left.values()].filter((c) => !fresh.has(c.id) && !isOld(c.id))];
        saveUnreadCards(db, unread);
        const restored = context.restoredCards().map((c) => ({ id: c.externalId, title: c.title, company: c.company, location: null, postedAt: null }));
        const back = new Set(restored.map((c) => c.id));
        const failed = new Map(Object.entries(record(getSetting(db, FAILED_READS))).map(([id, at]) => [id, text(at)]));
        const worthOpening = (c: { id: string }) => !(now - Date.parse(failed.get(c.id) ?? '') < RETRY_FAILED_MS);
        const queues = searches.map((s) =>
          unread.filter((c) => c.search === searchKey(s) && !back.has(c.id) && worthOpening(c)).sort((a, b) => (b.postedAt ?? '').localeCompare(a.postedAt ?? '')),
        );
        const kept = new Set((await context.screenTitles(takeTurns(queues).map(toTitleCard), settings.linkedinMaxReads)).map((c) => c.externalId));
        const tried = strings(getSetting(db, NOTHING_READ));
        const toOpen = [...restored.filter(worthOpening), ...takeTurns(queues.map((q) => q.filter((c) => kept.has(c.id))))].sort((a, b) => tried.indexOf(a.id) - tried.indexOf(b.id) || Number(failed.has(a.id)) - Number(failed.has(b.id)));

        const limited = toOpen.slice(0, settings.linkedinMaxReads);
        const opened: string[] = [];
        const empty: string[] = [];
        let cause = 'LinkedIn, похоже, изменил страницу вакансии';
        for (const card of limited) {
          if (tried.length && opened.length === TRIAL_READS && publications.length === 0) break;
          opened.push(card.id);
          try {
            await open(page, jobUrl(card.id));
            await page
              .waitForFunction(() => /\n(About the job|Об этой вакансии)\n/i.test(document.body.innerText), null, { timeout: 15_000 })
              .catch(() => undefined);
            const { description, header } = await step('страница вакансии', page.evaluate(readJobInPage));
            const placeLine = header.find((l) => / · /.test(l) && /ago/i.test(l));
            if (description.length < 200) {
              empty.push(card.id);
              log('warn', `LinkedIn: у вакансии ${card.id} не прочитан текст (${description.length} симв.)`);
            } else
              publications.push({
                externalId: card.id,
                url: jobUrl(card.id),
                title: card.title,
                company: card.company,
                description: `${header.join('\n')}\n\n${description}`,
                publishedAt: parseAgo(placeLine ?? null) ?? card.postedAt,
                hints: hintsFromHeader(header, card),
              });
          } catch (error) {
            if (error instanceof Blocked) throw error;
            cause = reasonOf(error);
            log('warn', `LinkedIn: вакансия ${card.id} не прочитана`, String(error));
          }
          await pause(2500, 5000);
        }
        if (!getSettings(db).linkedinLoggedIn) updateSettings(db, { linkedinLoggedIn: true });
        log('info', `LinkedIn: фильтров ${searches.length}, за ${tpr === 'r86400' ? 'сутки' : 'неделю'}; новых ${fresh.size}, ждали с прошлых проверок ${unread.length - fresh.size}, взято по названию ${kept.size}, возвращено соискателем ${restored.length}, открыто ${opened.length}, прочитано ${publications.length}${toOpen.length > opened.length ? `, отложено ${toOpen.length - opened.length}` : ''}`);
        const onlyKnownBad = opened.every((id) => empty.includes(id) && failed.has(id));
        for (const id of empty) if (publications.length || onlyKnownBad) failed.set(id, failed.has(id) ? new Date(now).toISOString() : '');
        const waiting = new Set([...unread, ...restored].map((c) => c.id));
        setSetting(db, FAILED_READS, Object.fromEntries([...failed].filter(([id]) => waiting.has(id))));
        if (publications.length) setSetting(db, NOTHING_READ, []);
        else if (!onlyKnownBad) {
          setSetting(db, NOTHING_READ, [...tried.filter((id) => waiting.has(id) && !opened.includes(id)), ...opened]);
          throw new Error(`открыто ${opened.length}, прочитано 0 — ${cause}`);
        }
        if (publications.length < opened.length) warning = [warning, `прочитано вакансий: ${publications.length} из ${opened.length}`].filter(Boolean).join(' · ');
        return publications;
      } catch (error) {
        if (error instanceof Blocked) {
          stop(error.kind);
          log('info', `${error.message} — сбор ждёт соискателя`);
          return publications;
        }
        throw error;
      } finally {
        await browser?.close().catch(() => undefined);
        busy = false;
        state = blocked ?? 'idle';
      }
    },

    async preview(filters, emit) {
      if (busy) throw new Error('LinkedIn занят — дождитесь конца сбора');
      busy = true;
      state = 'collecting';
      let browser: BrowserContext | null = null;
      try {
        browser = await launch(true);
        const page = browser.pages()[0] ?? (await browser.newPage());
        const role = getSettings(db).role;
        for (const f of filters) {
          const noPlace = placeBlocked(f);
          if (noPlace || !f.geoId) {
            emit(f.id, { error: noPlace ?? '' });
            continue;
          }
          try {
            const cards = await readSearch(page, { label: filterTitle(role, f), keywords: f.keywords, place: f.place, geoId: f.geoId, remote: f.remote, level: f.level }, 'r604800', () => false);
            const unique = [...new Map(cards.map((c) => [c.id, c])).values()];
            emit(f.id, { cards: unique.map((c) => ({ externalId: c.id, title: c.title, company: c.company, url: jobUrl(c.id) })), truncated: cards.length >= MAX_PAGES * 20 });
          } catch (error) {
            if (error instanceof Blocked) throw error;
            throw new Error(`LinkedIn не отдал выдачу: ${reasonOf(error)}. Проверку фильтров LinkedIn стоит повторить позже`);
          }
          await pause(2500, 5000);
        }
        blocked = null;
        if (!getSettings(db).linkedinLoggedIn) updateSettings(db, { linkedinLoggedIn: true });
      } catch (error) {
        if (error instanceof Blocked) stop(error.kind);
        throw error;
      } finally {
        await browser?.close().catch(() => undefined);
        busy = false;
        state = blocked ?? 'idle';
      }
    },

    async openLoginWindow(onLoggedIn) {
      if (busy) throw new Error('сбор LinkedIn идёт — дождитесь конца');
      busy = true;
      state = 'login_window';
      let browser: BrowserContext | null = null;
      let ok = false;
      let wall: LinkedinBlock = 'needs_login';
      try {
        browser = await launch(false);
        const page = browser.pages()[0] ?? (await browser.newPage());
        await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => undefined);
        const until = Date.now() + 15 * 60_000;
        while (Date.now() < until && !page.isClosed()) {
          await pause(3000, 3000);
          if (page.isClosed()) break;
          const now = await gate(page).catch(() => 'needs_login' as const);
          if (now === null && /linkedin\.com\/(feed|jobs|in\/|mynetwork)/.test(page.url())) {
            ok = true;
            break;
          }
          wall = now ?? 'needs_login';
        }
      } finally {
        await browser?.close().catch(() => undefined);
        busy = false;
        if (ok) {
          blocked = null;
          updateSettings(db, { linkedinLoggedIn: true });
        } else stop(wall);
        state = blocked ?? 'idle';
      }
      log('info', ok ? 'LinkedIn: вход выполнен — запускаю сбор' : `LinkedIn: окно закрыто без входа — ${BLOCK_TEXT[wall].chip}`);
      if (ok) onLoggedIn();
    },
  };
}
