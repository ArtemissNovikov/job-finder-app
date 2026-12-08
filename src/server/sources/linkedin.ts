import { configPaths } from '../config.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import type { Db } from '../db.ts';
import type { LinkedinState } from '../../shared/types.ts';
import { filterTitle } from '../../shared/filters.ts';
import type { FilterLevel } from '../../shared/filters.ts';
import type { RawPublication, SourceModule } from './types.ts';
import { getSettings, lastSourceSuccessAt, updateSettings } from '../repo.ts';
import { log } from '../log.ts';
import { hintsFromHeader, jobUrl, levelKept, parseAgo, readCardsInPage, readJobInPage, scrollListInPage, searchUrl } from './linkedin-page.ts';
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

/** Запрос к поиску LinkedIn Jobs — из фильтра, который строит приложение (05 DS-09). */
export interface LinkedinSearchQuery {
  label: string;
  keywords: string;
  geoId: string;
  remote: boolean;
  /** Уровень LinkedIn фильтра (05 DS-09); null — общий поиск. */
  level: FilterLevel | null;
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

  async function readSearch(page: Page, search: LinkedinSearchQuery, tpr: string, isOld: (id: string) => boolean): Promise<JobCard[]> {
    const cards: JobCard[] = [];
    for (let p = 0; p < MAX_PAGES; p++) {
      await open(page, searchUrl(search, tpr, p * 25));
      // 05 DS-09: LinkedIn убрал уровень из адреса — фильтр молча стал общим; коды уровней могли смениться.
      if (p === 0 && !levelKept(page.url(), search.level)) log('warn', `LinkedIn: уровень фильтра «${search.label}» не принят — поиск идёт без уровня`, page.url());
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
    needsLogin: () => needsLogin,
    state: () => state,

    async fetch(context) {
      if (busy) throw new Error('сбор LinkedIn уже идёт');
      const settings = getSettings(db);
      // 05 DS-09: сбор идёт по включённым фильтрам LinkedIn; фильтр, у которого номер места ещё не собран, пропускается.
      const on = settings.filters.filter((f) => f.source === 'linkedin' && f.enabled);
      const searches: LinkedinSearchQuery[] = on.filter((f) => f.geoId).map((f) => ({ label: filterTitle(settings.role, f), keywords: f.keywords, geoId: f.geoId!, remote: f.remote, level: f.level }));
      if (on.length > searches.length) log('info', `LinkedIn: фильтров без номера места — ${on.length - searches.length}, по ним сбор не идёт`);
      if (searches.length === 0) throw new Error(on.length ? 'у включённых фильтров LinkedIn ещё не собран номер места' : 'нет включённых фильтров LinkedIn — попросите агента добавить фильтр');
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

        // 06 раздел 1, ADR 0014 (пересмотр 2026-11-29): между двумя проходами — отбор по названию дешёвой моделью.
        // Страницы выдачи уже прочитаны; на время вызова браузер просто ждёт. Отсеянные сборщик помечает виденными
        // и кладёт в список «по названию»; отбор не прошёл — исключение, страницы вакансий не открываются (TR-07).
        const cards = [...fresh.values()];
        const kept = new Set(
          (await context.screenTitles(cards.map((c) => ({ externalId: c.id, title: c.title, company: c.company, url: jobUrl(c.id) })), settings.linkedinMaxReads)).map(
            (c) => c.externalId,
          ),
        );
        // TR-09: карточки, которые соискатель вернул кнопкой «Всё-таки проверить», — первыми, по прямой ссылке.
        const restored: JobCard[] = context
          .restoredCards()
          .filter((c) => !fresh.has(c.externalId))
          .map((c) => ({ id: c.externalId, title: c.title, company: c.company, location: null, posted: null }));
        const toOpen: JobCard[] = [...restored, ...cards.filter((c) => kept.has(c.id))];

        // DS-08: не больше N страниц вакансий за проверку; остальные взятые — в следующую (не помечаются виденными,
        // решение по ним сохранено — в модель повторно не идут, TR-08).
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
        if (!getSettings(db).linkedinLoggedIn) updateSettings(db, { linkedinLoggedIn: true });
        log('info', `LinkedIn: фильтров ${searches.length}, за ${tpr === 'r86400' ? 'сутки' : 'неделю'}; новых ${fresh.size}, взято по названию ${kept.size}, возвращено соискателем ${restored.length}, открыто ${limited.length}${toOpen.length > limited.length ? `, отложено ${toOpen.length - limited.length}` : ''}`);
        return publications;
      } catch (error) {
        if (error instanceof NeedsLogin) {
          needsLogin = true;
          updateSettings(db, { linkedinLoggedIn: false });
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

    // 25 UC-16: выдача фильтров карточками — те же страницы выдачи и тот же предел страниц, что у обычного сбора; за неделю.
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
          if (!f.geoId) {
            emit(f.id, { error: 'номер места ещё не собран' });
            continue;
          }
          try {
            const cards = await readSearch(page, { label: filterTitle(role, f), keywords: f.keywords, geoId: f.geoId, remote: f.remote, level: f.level }, 'r604800', () => false);
            const unique = [...new Map(cards.map((c) => [c.id, c])).values()];
            emit(f.id, { cards: unique.map((c) => ({ externalId: c.id, title: c.title, company: c.company, url: jobUrl(c.id) })), truncated: cards.length >= MAX_PAGES * 20 });
          } catch (error) {
            // ER-LI-06: LinkedIn просит войти или не отдаёт выдачу — проверка его фильтров останавливается, новых обращений нет.
            if (error instanceof NeedsLogin) throw error;
            throw new Error(`LinkedIn не отдал выдачу: ${error instanceof Error ? error.message : String(error)}. Проверку фильтров LinkedIn стоит повторить позже`);
          }
          await pause(2500, 5000);
        }
        needsLogin = false;
        if (!getSettings(db).linkedinLoggedIn) updateSettings(db, { linkedinLoggedIn: true });
      } catch (error) {
        if (error instanceof NeedsLogin) {
          needsLogin = true;
          updateSettings(db, { linkedinLoggedIn: false });
          throw new Error('LinkedIn просит войти заново');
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
        updateSettings(db, { linkedinLoggedIn: ok });
      }
      log('info', ok ? 'LinkedIn: вход выполнен — запускаю сбор' : 'LinkedIn: окно входа закрыто без входа');
      if (ok) onLoggedIn();
    },
  };
}
