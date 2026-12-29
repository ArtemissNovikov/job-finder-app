// Функции …InPage выполняет браузер: код сервера из них не виден.

import { parsePlace } from '../../shared/filters.ts';
import type { FilterLevel, FilterPlace } from '../../shared/filters.ts';

export interface JobCard {
  id: string;
  title: string;
  company: string | null;
  location: string | null;
  posted: string | null;
}

// f_SAL — внутренние номера LinkedIn, сняты пробой 2026-12-29; прежние f_E и f_WT выдача молча отбрасывает.
const LEVEL_SAL: Record<FilterLevel, string> = { entry: 'f_SA_id_227001:276001' };
const REMOTE_SAL = 'f_SA_id_225001:272001';

interface SearchFilters {
  remote?: boolean;
  level?: FilterLevel | null;
}
const salOf = ({ remote, level }: SearchFilters): string => [remote ? REMOTE_SAL : '', level ? LEVEL_SAL[level] : ''].filter(Boolean).join('$');

export const searchUrl = (search: { keywords: string; geoId: string } & SearchFilters, tpr: string, start: number) =>
  `https://www.linkedin.com/jobs/search-results/?keywords=${encodeURIComponent(search.keywords)}&geoId=${search.geoId}` +
  `&f_TPR=${tpr}&sortBy=DD${salOf(search) ? `&f_SAL=${encodeURIComponent(salOf(search))}` : ''}${start ? `&start=${start}` : ''}`;

export const filtersKept = (url: string, search: SearchFilters): boolean => (new URL(url).searchParams.get('f_SAL') ?? '') === salOf(search);

export function otherPlace(asked: FilterPlace, seen: string | null): boolean {
  const found = seen ? parsePlace(seen) : null;
  if (!found || found.kind === 'anywhere' || asked.kind === 'other') return false;
  return JSON.stringify(found) !== JSON.stringify(asked);
}

export function readPlaceInPage(): string | null {
  return document.querySelector('[aria-label^="Location "]')?.getAttribute('aria-label')?.slice('Location '.length) ?? null;
}

export const jobUrl = (id: string) => `https://www.linkedin.com/jobs/view/${id}/`;

export function readCardsInPage(): JobCard[] {
  const out: JobCard[] = [];
  const seen = new Set<string>();
  const clean = (l: string) => l.replace(/\s*\(Verified job\)$/, '').trim();
  for (const el of document.querySelectorAll<HTMLElement>('[componentkey^="job-card-component-ref-"]')) {
    const id = (el.getAttribute('componentkey') ?? '').replace('job-card-component-ref-', '');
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

// Колесо мыши в Firefox висло.
export function scrollListInPage(dy: number): void {
  const cards = document.querySelectorAll<HTMLElement>('[componentkey^="job-card-component-ref-"]');
  let el: HTMLElement | null = cards[cards.length - 1] ?? null;
  while (el && !(el.scrollHeight > el.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
  if (el) el.scrollBy(0, dy);
  else window.scrollBy(0, dy);
  cards[cards.length - 1]?.scrollIntoView({ block: 'end' });
}

export function readJobInPage(): { description: string; header: string[] } {
  const PEOPLE = /^(people you can reach out to|meet the hiring team|люди, [ск] котор\S+ .{1,40}|(познакомьтесь с командой|команда) (по )?(найм|подбор)\S*)$/i;
  const main = document.querySelector<HTMLElement>('main') ?? document.body;
  const lines = main.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^(about the job|об этой вакансии|описание вакансии)$/i.test(l));
  const end = lines.findIndex(
    (l, i) => i > at && (PEOPLE.test(l) || /^(about the company|о компании|benefits found in job post|set alert for similar jobs|show less)$/i.test(l)),
  );
  const description = at >= 0 ? lines.slice(at + 1, end > at ? end : undefined).filter((l) => l !== '… more').join('\n') : '';
  const top = lines.findIndex((l) => /^activate premium/i.test(l));
  const above = lines.slice(top >= 0 && top < at ? top + 1 : 0, at >= 0 ? at : 40);
  const people = above.findIndex((l) => PEOPLE.test(l));
  const header = above
    .slice(0, people >= 0 ? people : undefined)
    .filter((l) => !/premium|tailor my resume|help me stand out|show match details|^apply$|^save$|use ai to assess/i.test(l));
  return { description, header };
}

const UNIT_MS: Record<string, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 };

export function parseAgo(text: string | null, now = Date.now()): string | null {
  const m = text && /(\d+)\s*(minute|hour|day|week|month)s?\s+ago/i.exec(text);
  if (!m) return null;
  return new Date(now - Number(m[1]) * UNIT_MS[m[2].toLowerCase()]).toISOString();
}

export function hintsFromHeader(header: string[], card: Pick<JobCard, 'location'>): Record<string, unknown> {
  const placeLine = header.find((l) => / · /.test(l) && /ago|applicant|clicked/i.test(l));
  const workplace = header.find((l) => /^(on-site|hybrid|remote)$/i.test(l)) ?? null;
  const employment = header.find((l) => /^(full-time|part-time|contract|temporary|internship|volunteer)$/i.test(l)) ?? null;
  const hints: Record<string, unknown> = { location: placeLine?.split(' · ')[0] ?? card.location, workplace, employment };
  for (const k of Object.keys(hints)) if (hints[k] == null) delete hints[k];
  return hints;
}
