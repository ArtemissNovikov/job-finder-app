// Подставной LinkedIn: страницы отдаёт этот файл, часы виртуальные. Настоящего браузера и сети нет, база настоящая.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { firefox } from '@playwright/test';
import type { TitleScreen } from '../src/server/analysis/title-screen.ts';
import { runCheck } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import { readCardsInPage, readJobInPage, readPlaceInPage } from '../src/server/sources/linkedin-page.ts';
import type { JobCard } from '../src/server/sources/linkedin-page.ts';
import type { FilterPreview } from '../src/server/sources/types.ts';
import type { LinkedinFilter } from '../src/shared/filters.ts';
import type { Settings } from '../src/shared/types.ts';

// Папка профиля браузера вычисляется при загрузке модуля: до неё — временная папка, а не папка человека.
const HOME = mkdtempSync(join(tmpdir(), 'jf-linkedin-'));
for (const key of ['LOCALAPPDATA', 'HOME', 'XDG_DATA_HOME']) process.env[key] = HOME;
const { PROFILE_DIR, createLinkedinSource } = await import('../src/server/sources/linkedin.ts');
assert.ok(PROFILE_DIR.startsWith(HOME), 'linkedin.ts загружен раньше подставного LinkedIn: папка профиля браузера — настоящая');

export const LOGIN = 'https://www.linkedin.com/login';
/** Форма входа на обычном адресе: LinkedIn не увёл на страницу входа, а показал её на месте. */
export const LOGIN_FORM = 'https://www.linkedin.com/jobs/?login-form';
export const CHALLENGE = 'https://www.linkedin.com/checkpoint/challenge/x';

export const card = (id: number, more: Partial<JobCard> = {}): JobCard => ({ id: String(id), title: `Business Analyst ${id}`, company: `Company ${id}`, location: 'Belgrade', posted: '3 hours ago', ...more });
export const cards = (from: number, count: number): JobCard[] => Array.from({ length: count }, (_, i) => card(from + i));
/** Слова фильтра — его id: по ним подставной LinkedIn различает поиски. */
export const filter = (id: string, more: Partial<LinkedinFilter> = {}): LinkedinFilter => ({
  id, source: 'linkedin', roleIds: ['r1'], keywords: id, place: { kind: 'country', code: 'RS' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: '101855366', feed: null, ...more,
});

export interface Site {
  /** Карточки страницы выдачи, первая страница — 0. */
  search: (query: { keywords: string; tpr: string; page: number }) => JobCard[];
  /** Место, в котором LinkedIn ищет на самом деле; не задано — надписи на странице нет. */
  place?: (keywords: string) => string | null;
  /** Куда LinkedIn увёл с открытой страницы; исключение — страница не открылась. */
  redirect?: (url: string) => string | null;
  /** Страница вакансии открылась, а текста на ней нет. */
  noText?: (id: string) => boolean;
}

export function world(t: TestContext, site: Site, settings: Partial<Settings> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-27T08:00:00Z') });
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { filters: [filter('analyst')], linkedinLoggedIn: true, enabledSources: ['linkedin'], ...settings });

  const opened: { url: string; at: number }[] = [];
  let now = 'about:blank';
  const page = {
    url: () => now,
    isClosed: () => false,
    async goto(url: string) {
      opened.push({ url, at: Date.now() });
      now = site.redirect?.(url) ?? url;
    },
    locator: () => ({ count: async () => (now === LOGIN_FORM ? 1 : 0) }),
    waitForFunction: async () => undefined,
    async evaluate(read: unknown) {
      const url = new URL(now);
      if (read === readCardsInPage) return site.search({ keywords: url.searchParams.get('keywords') ?? '', tpr: url.searchParams.get('f_TPR') ?? '', page: Number(url.searchParams.get('start') ?? 0) / 25 });
      if (read === readPlaceInPage) return site.place?.(url.searchParams.get('keywords') ?? '') ?? null;
      const text = site.noText?.(url.pathname.split('/')[3]) ? '' : `${'We are looking for a Business Analyst who knows BPMN and SQL. '.repeat(6)}${url.pathname}`;
      if (read === readJobInPage) return { description: text, header: ['Belgrade · 3 hours ago · 10 applicants'] };
      return undefined;
    },
  };
  t.mock.method(firefox, 'launchPersistentContext', async () => ({ pages: () => [page], newPage: async () => page, close: async () => undefined }));
  let source = createLinkedinSource(db);

  /** Паузы проходят сразу: пока работа не кончилась, часы идут вперёд. */
  const run = async <T>(work: Promise<T>): Promise<T> => {
    let done = false;
    const end = work.finally(() => (done = true));
    end.catch(() => undefined);
    while (!done) {
      await new Promise((r) => setImmediate(r));
      if (!done) t.mock.timers.tick(500);
    }
    return end;
  };

  return {
    db,
    get source() {
      return source;
    },
    /** Приложение закрыли и открыли: осталось только то, что в базе. */
    restart: () => (source = createLinkedinSource(db)),
    opened,
    run,
    check: async (screen?: TitleScreen) => (await run(runCheck(db, [source], screen)))[0],
    async preview(...ids: string[]) {
      const got: [string, FilterPreview][] = [];
      const work = source.preview?.(ids.map((id) => filter(id)), (id, preview) => got.push([id, preview]));
      assert.ok(work);
      return { error: await run(work.then(() => '', String)), got };
    },
    wait: (hours: number) => t.mock.timers.tick(hours * 3_600_000),
    /** Номера открытых вакансий по порядку. */
    jobs: () => opened.filter((o) => o.url.includes('/jobs/view/')).map((o) => o.url.split('/')[5]),
    /** Запросы открытых страниц выдачи по порядку. */
    searches: () => opened.filter((o) => o.url.includes('/jobs/search')).map((o) => new URL(o.url).searchParams),
  };
}
