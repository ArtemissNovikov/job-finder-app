// Источники макета (13): те же id и поведение, что у hirify и LinkedIn, но без сети и браузера.
// LinkedIn сначала «просит вход» — видно состояние 08 UX-23; «Открыть окно LinkedIn» через 3 с «входит».
import type { Db } from '../src/server/db.ts';
import type { RawPublication, SourceModule } from '../src/server/sources/types.ts';
import type { LinkedinState } from '../src/shared/types.ts';
import { DEMO_NEXT } from './data.ts';
import type { DemoVacancy } from './data.ts';

export const toRaw = (d: DemoVacancy, id = d.key): RawPublication => ({
  externalId: id,
  url: d.source === 'linkedin' ? `https://www.linkedin.com/jobs/view/${id}/` : `https://hirify.me/vacancy/${id}`,
  title: d.title,
  company: d.company,
  description: d.text,
  publishedAt: new Date(Date.now() - d.daysAgo * 86_400_000).toISOString(),
  hints: d.hints ?? null,
});

export function createSources(_db: Db): SourceModule[] {
  let state: LinkedinState = 'idle';
  let loggedIn = false;
  // 05 DS-05: при старте макета доступа «нет» (как после запуска без интернета), щелчок по жёлтому hirify — доступ есть.
  let probes = 0;
  const hirify: SourceModule = {
    id: 'hirify',
    name: 'hirify',
    async probe() {
      await new Promise((r) => setTimeout(r, 800));
      if (probes++ === 0) throw new Error('fetch failed (демо: приложение запустили без интернета)');
      return 'доступ есть · поиск «Аналитик, удалёнка» отдаёт вакансии (демо)';
    },
    async fetch() {
      await new Promise((r) => setTimeout(r, 1500));
      return DEMO_NEXT.filter((d) => d.source === 'hirify').map((d) => toRaw(d));
    },
  };
  const linkedin = {
    id: 'linkedin',
    name: 'LinkedIn',
    prefilter: true,
    gradeUnfiltered: true,
    needsLogin: () => !loggedIn,
    state: () => state,
    async fetch() {
      if (!loggedIn) return [];
      state = 'collecting';
      await new Promise((r) => setTimeout(r, 4000));
      state = 'idle';
      return DEMO_NEXT.filter((d) => d.source === 'linkedin').map((d) => toRaw(d));
    },
    async openLoginWindow(onLoggedIn: () => void) {
      state = 'login_window';
      await new Promise((r) => setTimeout(r, 3000));
      loggedIn = true;
      state = 'idle';
      onLoggedIn();
    },
  };
  return [hirify, linkedin];
}
