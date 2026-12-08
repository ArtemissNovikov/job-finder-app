// Разбор страниц LinkedIn Jobs (ADR 0014, 07 П-6c). Вёрстка LinkedIn меняется часто (R-06) — весь разбор здесь.
// Функции для page.evaluate выполняются в браузере: без замыканий на код сервера.

import type { FilterLevel } from '../../shared/filters.ts';

export interface JobCard {
  id: string;
  title: string;
  company: string | null;
  location: string | null;
  posted: string | null;
}

/**
 * Уровень «Experience level» в адресе выдачи — параметр f_SAL (05 DS-09). Коды — внутренние номера LinkedIn, сняты пробой
 * 2026-12-08 (07, «Грейд в запросе LinkedIn»); прежний f_E выдача не принимает. Другие уровни: Senior 277001,
 * Manager 278001, Director 272003, Executive 279001.
 */
const LEVEL_SAL: Record<FilterLevel, string> = { entry: 'f_SA_id_227001:276001' };

export const searchUrl = (search: { keywords: string; geoId: string; remote?: boolean; level?: FilterLevel | null }, tpr: string, start: number) =>
  `https://www.linkedin.com/jobs/search-results/?keywords=${encodeURIComponent(search.keywords)}&geoId=${search.geoId}` +
  `&f_TPR=${tpr}&sortBy=DD${search.remote ? '&f_WT=2' : ''}${search.level ? `&f_SAL=${encodeURIComponent(LEVEL_SAL[search.level])}` : ''}${start ? `&start=${start}` : ''}`;

/** LinkedIn принял уровень: после загрузки он остался в адресе. Убрал — фильтр молча стал общим. */
export const levelKept = (url: string, level: FilterLevel | null | undefined): boolean => !level || new URL(url).searchParams.get('f_SAL') === LEVEL_SAL[level];

export const jobUrl = (id: string) => `https://www.linkedin.com/jobs/view/${id}/`;

/** Карточки выдачи: componentkey="job-card-component-ref-<номер>"; строки — название (иногда дважды), компания, место, время. */
export function readCardsInPage(): JobCard[] {
  const out: JobCard[] = [];
  const seen = new Set<string>();
  const clean = (l: string) => l.replace(/\s*\(Verified job\)$/, '').trim();
  for (const el of document.querySelectorAll<HTMLElement>('[componentkey^="job-card-component-ref-"]')) {
    const id = el.getAttribute('componentkey')!.replace('job-card-component-ref-', '');
    if (seen.has(id) || !/^\d+$/.test(id)) continue;
    seen.add(id);
    const lines = el.innerText.split('\n').map((l) => l.trim()).filter((l) => l && l !== '·');
    const title = clean(lines[0] ?? '');
    const rest = lines.slice(clean(lines[1] ?? '') === title ? 2 : 1).filter((l) => !/^selected, /i.test(l));
    const posted = rest.find((l) => /^Posted /i.test(l))?.replace(/^Posted /i, '') ?? null;
    out.push({ id, title, company: rest[0] ?? null, location: rest[1] ?? null, posted });
  }
  return out;
}

/** Прокрутить список карточек (колесо мыши в Firefox висло — 07, П-6c). */
export function scrollListInPage(dy: number): void {
  const cards = document.querySelectorAll<HTMLElement>('[componentkey^="job-card-component-ref-"]');
  let el: HTMLElement | null = cards[cards.length - 1] ?? null;
  while (el && !(el.scrollHeight > el.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
  if (el) el.scrollBy(0, dy);
  else window.scrollBy(0, dy);
  cards[cards.length - 1]?.scrollIntoView({ block: 'end' });
}

/** Страница вакансии: описание — от «About the job» до блока после него; верх — компания, название, место, формат. */
export function readJobInPage(): { description: string; header: string[] } {
  const main = document.querySelector<HTMLElement>('main') ?? document.body;
  const lines = main.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^(about the job|об этой вакансии|описание вакансии)$/i.test(l));
  const end = lines.findIndex(
    (l, i) => i > at && /^(about the company|о компании|benefits found in job post|set alert for similar jobs|show less|people you can reach out to|meet the hiring team)$/i.test(l),
  );
  const description = at >= 0 ? lines.slice(at + 1, end > at ? end : undefined).filter((l) => l !== '… more').join('\n') : '';
  const top = lines.findIndex((l) => /^activate premium/i.test(l));
  const header = lines
    .slice(top >= 0 && top < at ? top + 1 : 0, at >= 0 ? at : 40)
    .filter((l) => !/premium|tailor my resume|help me stand out|show match details|^apply$|^save$|use ai to assess/i.test(l));
  return { description, header };
}

/** «2 days ago», «5 hours ago», «1 week ago» → примерная дата публикации (DS-07). */
export function parseAgo(text: string | null, now = Date.now()): string | null {
  const m = text && /(\d+)\s*(minute|hour|day|week|month)s?\s+ago/i.exec(text);
  if (!m) return null;
  const unit = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 }[m[2].toLowerCase() as 'day'];
  return new Date(now - Number(m[1]) * unit).toISOString();
}

/** Верх страницы → подсказки анализу (ADR 0004): место, формат, занятость — как пишет LinkedIn. */
export function hintsFromHeader(header: string[], card: JobCard): Record<string, unknown> {
  const placeLine = header.find((l) => / · /.test(l) && /ago|applicant|clicked/i.test(l));
  const workplace = header.find((l) => /^(on-site|hybrid|remote)$/i.test(l)) ?? null;
  const employment = header.find((l) => /^(full-time|part-time|contract|temporary|internship|volunteer)$/i.test(l)) ?? null;
  const hints: Record<string, unknown> = { location: placeLine?.split(' · ')[0] ?? card.location, workplace, employment };
  for (const k of Object.keys(hints)) if (hints[k] == null) delete hints[k];
  return hints;
}
