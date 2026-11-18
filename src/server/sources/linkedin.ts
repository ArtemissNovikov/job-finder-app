import { configPaths } from '../config.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import type { Db } from '../db.ts';
import type { LinkedinSearch, LinkedinState } from '../../shared/types.ts';
import type { RawPublication, SourceModule } from './types.ts';
import { getSettings, lastSourceSuccessAt } from '../repo.ts';
import { checkTitle } from '../titles.ts';
import { log } from '../log.ts';
import { hintsFromHeader, jobUrl, parseAgo, readCardsInPage, readJobInPage, scrollListInPage, searchUrl } from './linkedin-page.ts';
import type { JobCard } from './linkedin-page.ts';

// Источник LinkedIn Jobs (ADR 0014): код сам открывает сохранённые поиски и страницы новых вакансий в браузере
// под сессией тестового аккаунта соискателя. Вход и проверки — только руками соискателя в окне; защиту не обходим.

/** Тот же профиль, что у проб (scripts/linkedin-browser.ts): сессия живёт в нём между запусками. */
/** Папка — по системе (20, срез 8): на Windows %LOCALAPPDATA%\JobFinder, на Mac ~/Library/Application Support/JobFinder. */
export const PROFILE_DIR = configPaths().linkedinProfileDir;
const MAX_PAGES = 4;
const DAY_MS = 86_400_000;

const pause = (min: number, max: number) => new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));

/** Любой шаг на странице — не дольше limit: у page.evaluate нет тайм-аута (07: прогон висел 2,5 часа). */
function step<T>(what: string, promise: Promise<T>, limit = 60_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`LinkedIn: ${what} дольше ${limit / 1000} с`)), limit))),
  ]);
}

class NeedsLogin extends Error {}

async function gate(page: Page): Promise<'ok' | 'login' | 'challenge'> {
  const url = page.url();
  if (/\/checkpoint\/|\/challenge/i.test(url)) return 'challenge';
  if (/\/(login|authwall|signup|uas\/login)/i.test(url)) return 'login';
  if (await page.locator('input[name="session_key"]').count().catch(() => 0)) return 'login';
  return 'ok';
}

async function launch(headless: boolean): Promise<BrowserContext> {
  mkdirSync(PROFILE_DIR, { recursive: true });
  const { firefox } = await import('@playwright/test');
  return firefox.launchPersistentContext(PROFILE_DIR, { headless, viewport: { width: 1280, height: 900 }, locale: 'ru-RU' });
}

export interface LinkedinSource extends SourceModule {
  state(): LinkedinState;
  /** Окно для входа (08 UX-23): закрывается само, как только вход есть; затем — onLoggedIn. */
  openLoginWindow(onLoggedIn: () => void): Promise<void>;
}

export function createLinkedinSource(db: Db): LinkedinSource {
  let state: LinkedinState = 'idle';
  let needsLogin = false;
  let busy = false;

  async function open(page: Page, url: string): Promise<void> {
    await step('открытие страницы', page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }));
    await pause(4000, 6500);
    if ((await gate(page)) !== 'ok') throw new NeedsLogin('нужен вход');
  }

  async function readSearch(page: Page, search: LinkedinSearch, tpr: string, isOld: (id: string) => boolean): Promise<JobCard[]> {
    const cards: JobCard[] = [];
    for (let p = 0; p < MAX_PAGES; p++) {
      await open(page, searchUrl(search, tpr, p * 25));
      const byId = new Map<string, JobCard>();
      for (let i = 0; i < 6; i++) {
        for (const c of await step('карточки', page.evaluate(readCardsInPage)).catch(() => [])) byId.set(c.id, c);
        await step('прокрутка', page.evaluate(scrollListInPage, 900 + Math.random() * 300), 15_000).catch(() => undefined);
        await pause(1500, 2800);
      }
      for (const c of await step('карточки', page.evaluate(readCardsInPage)).catch(() => [])) byId.set(c.id, c);
      const pageCards = [...byId.values()];
      cards.push(...pageCards);
      // DS-06: страница, где все номера уже известны, останавливает листание; меньше 25 — последняя.
      if (pageCards.length < 20 || pageCards.every((c) => isOld(c.id))) break;
      await pause(2500, 5000);
    }
    return cards;
  }

  return {
    id: 'linkedin',
    name: 'LinkedIn',
    prefilter: true,
    gradeUnfiltered: true,
    needsLogin: () => needsLogin,
    state: () => state,

    async fetch(context) {
      if (busy) throw new Error('сбор LinkedIn уже идёт');
      const settings = getSettings(db);
      const searches = settings.linkedinSearches.filter((s) => s.enabled);
      if (searches.length === 0) throw new Error('не выбран ни один поиск — Настройки → LinkedIn');
      // ADR 0014: обычно — за сутки; прошлый сбор был больше суток назад или его не было — за неделю.
      const last = lastSourceSuccessAt(db, 'linkedin');
      const tpr = last && Date.now() - Date.parse(last) < DAY_MS ? 'r86400' : 'r604800';
      const isOld = (id: string) => context.isKnown(id) || context.isSeen(id);

      busy = true;
      state = 'collecting';
      needsLogin = false;
      const publications: RawPublication[] = [];
      let browser: BrowserContext | null = null;
      try {
        browser = await launch(true);
        const page = browser.pages()[0] ?? (await browser.newPage());
        const fresh = new Map<string, JobCard>();
        for (const search of searches) {
          try {
            for (const card of await readSearch(page, search, tpr, isOld)) if (!isOld(card.id) && !fresh.has(card.id)) fresh.set(card.id, card);
          } catch (error) {
            if (error instanceof NeedsLogin) throw error;
            log('warn', `LinkedIn: поиск «${search.label}» не прочитан`, String(error));
          }
        }

        // 06 раздел 1: без целевого названия — шум выдачи, только виденная; стоп-слово — «по правилу» без страницы.
        const noise: string[] = [];
        const toOpen: JobCard[] = [];
        for (const card of fresh.values()) {
          const check = checkTitle(card.title, settings.role, { gradeStop: true });
          if (check.kind === 'none') noise.push(card.id);
          else if (check.kind === 'stop') {
            publications.push({
              externalId: card.id,
              url: jobUrl(card.id),
              title: card.title,
              company: card.company,
              description: [card.title, card.company, card.location].filter(Boolean).join('\n'),
              publishedAt: parseAgo(card.posted),
              ruleRejection: { requirement: `название: ${check.word}`, quote: card.title },
            });
          } else toOpen.push(card);
        }
        context.markSeen(noise);

        // DS-08: не больше N страниц вакансий за проверку; остальные — в следующую (не помечаются виденными).
        const limited = toOpen.slice(0, settings.linkedinMaxReads);
        for (const card of limited) {
          try {
            await open(page, jobUrl(card.id));
            await page
              .waitForFunction(() => /\n(About the job|Об этой вакансии)\n/i.test(document.body.innerText), null, { timeout: 15_000 })
              .catch(() => undefined);
            const { description, header } = await step('страница вакансии', page.evaluate(readJobInPage));
            if (description.length < 200) {
              log('warn', `LinkedIn: у вакансии ${card.id} не прочитан текст (${description.length} симв.)`);
              continue;
            }
            const placeLine = header.find((l) => / · /.test(l) && /ago/i.test(l));
            publications.push({
              externalId: card.id,
              url: jobUrl(card.id),
              title: card.title,
              company: card.company,
              description: `${header.join('\n')}\n\n${description}`,
              publishedAt: parseAgo(placeLine ?? card.posted),
              hints: hintsFromHeader(header, card),
            });
          } catch (error) {
            if (error instanceof NeedsLogin) throw error;
            log('warn', `LinkedIn: вакансия ${card.id} не прочитана`, String(error));
          }
          await pause(2500, 5000);
        }
        log('info', `LinkedIn: поисков ${searches.length}, за ${tpr === 'r86400' ? 'сутки' : 'неделю'}; новых ${fresh.size}, без целевого названия ${noise.length}, по правилу ${fresh.size - noise.length - toOpen.length}, открыто ${limited.length}${toOpen.length > limited.length ? `, отложено ${toOpen.length - limited.length}` : ''}`);
        return publications;
      } catch (error) {
        if (error instanceof NeedsLogin) {
          needsLogin = true;
          log('info', 'LinkedIn: нужен вход — сбор ждёт соискателя');
          // Собранное до остановки сохраняется; ничего не собрано — это шаг соискателя, а не ошибка.
          return publications;
        }
        throw error;
      } finally {
        await browser?.close().catch(() => undefined);
        busy = false;
        state = needsLogin ? 'needs_login' : 'idle';
      }
    },

    async openLoginWindow(onLoggedIn) {
      if (busy) throw new Error('сбор LinkedIn идёт — дождитесь конца');
      busy = true;
      state = 'login_window';
      let browser: BrowserContext | null = null;
      let ok = false;
      try {
        browser = await launch(false);
        const page = browser.pages()[0] ?? (await browser.newPage());
        await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => undefined);
        // Соискатель входит сам; окно закрывается, как только вход есть, или через 15 минут, или когда его закрыли.
        const until = Date.now() + 15 * 60_000;
        while (Date.now() < until && !page.isClosed()) {
          await pause(3000, 3000);
          if (page.isClosed()) break;
          if ((await gate(page).catch(() => 'login')) === 'ok' && /linkedin\.com\/(feed|jobs|in\/|mynetwork)/.test(page.url())) {
            ok = true;
            break;
          }
        }
      } finally {
        await browser?.close().catch(() => undefined);
        busy = false;
        needsLogin = !ok;
        state = ok ? 'idle' : 'needs_login';
      }
      log('info', ok ? 'LinkedIn: вход выполнен — запускаю сбор' : 'LinkedIn: окно входа закрыто без входа');
      if (ok) onLoggedIn();
    },
  };
}
