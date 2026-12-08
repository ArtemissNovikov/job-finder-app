// Источники макета (13): те же id и поведение, что у hirify и LinkedIn, но без сети и браузера.
// LinkedIn сначала «просит вход» — видно состояние 08 UX-23; «Открыть окно LinkedIn» через 3 с «входит».
import type { Db } from '../src/server/db.ts';
import { updateSettings } from '../src/server/repo.ts';
import type { FetchContext, RawPublication, SourceModule, TitleCard } from '../src/server/sources/types.ts';
import type { LinkedinState } from '../src/shared/types.ts';
import { DEMO, DEMO_NEXT, DEMO_NEXT_NOISE } from './data.ts';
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

/**
 * Сбор как у настоящих источников (06 раздел 1): карточки → отбор по названию → тексты только взятых. Карточки,
 * которые соискатель вернул кнопкой «Всё-таки проверить», читаются первыми; текст у них — заготовка макета.
 */
async function collect(source: 'hirify' | 'linkedin', context: FetchContext, noise: { key: string; title: string; company: string }[]): Promise<RawPublication[]> {
  const demo = DEMO_NEXT.filter((d) => d.source === source && !context.isKnown(d.key) && !context.isSeen(d.key));
  const urlOf = (key: string) => toRaw({ ...DEMO[0], key, source }).url;
  const cards: TitleCard[] = [
    ...demo.map((d) => ({ externalId: d.key, title: d.title, company: d.company, url: urlOf(d.key) })),
    ...noise.filter((n) => !context.isSeen(n.key)).map((n) => ({ externalId: n.key, title: n.title, company: n.company, url: urlOf(n.key) })),
  ];
  const kept = new Set((await context.screenTitles(cards, 50)).map((c) => c.externalId));
  const restored = context.restoredCards().map((c) =>
    toRaw({
      ...DEMO[0],
      key: c.externalId,
      source,
      title: c.title,
      company: c.company ?? 'Компания',
      daysAgo: 1,
      text: `${c.title}\n\nЗадачи:\n- Собирать и описывать требования\n- Работать с заказчиком и командой разработки\n\nТребования:\n- Опыт бизнес-анализа от 3 лет\n\nУсловия:\n- Удалённо`,
      hints: undefined,
    }),
  );
  return [...restored, ...demo.filter((d) => kept.has(d.key)).map((d) => toRaw(d))];
}

/** Выдача фильтра карточками — для проверки фильтров на шаге «Источники» (25 UC-16): демо-названия, без сети. */
const PREVIEW_TITLES = [
  'Business Analyst', 'Senior Business Analyst', 'System Analyst', 'Business Analyst (Payments)', 'Junior Business Analyst', 'Product Owner', 'Data Analyst',
  'Business Systems Analyst', 'Senior System Analyst', 'Financial Analyst', 'Business Analyst Intern', 'IT Business Analyst',
];
const previewOf: NonNullable<SourceModule['preview']> = async (filters, emit) => {
  for (const [i, f] of filters.entries()) {
    await new Promise((r) => setTimeout(r, 900));
    const cards = PREVIEW_TITLES.slice(0, 5 + ((i * 3 + f.keywords.length) % 8)).map((title, n) => ({ externalId: `${f.id}-${n}`, title, company: 'Демо', url: null }));
    emit(f.id, { cards, truncated: false });
  }
};

export function createSources(db: Db): SourceModule[] {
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
    async fetch(context: FetchContext) {
      await new Promise((r) => setTimeout(r, 1500));
      return collect('hirify', context, []);
    },
    preview: previewOf,
  };
  const linkedin = {
    id: 'linkedin',
    name: 'LinkedIn',
    prefilter: true,
    needsLogin: () => !loggedIn,
    state: () => state,
    async fetch(context: FetchContext) {
      if (!loggedIn) return [];
      state = 'collecting';
      try {
        await new Promise((r) => setTimeout(r, 4000));
        return await collect('linkedin', context, DEMO_NEXT_NOISE);
      } finally {
        state = 'idle';
      }
    },
    async openLoginWindow(onLoggedIn: () => void) {
      state = 'login_window';
      await new Promise((r) => setTimeout(r, 3000));
      loggedIn = true;
      state = 'idle';
      updateSettings(db, { linkedinLoggedIn: true });
      onLoggedIn();
    },
    preview: previewOf,
  };
  return [hirify, linkedin];
}
