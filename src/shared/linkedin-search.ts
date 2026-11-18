import type { LinkedinSearch } from './types.ts';

// Поиск LinkedIn Jobs добавляется ссылкой (05 DS-09; 20 — срез 6): соискатель настраивает поиск на сайте LinkedIn
// под своим входом и вставляет ссылку из адресной строки. Номер локации (geoId) знает только LinkedIn — выдумывать его нельзя.

export type ParsedSearch = { kind: 'ok'; search: Omit<LinkedinSearch, 'id' | 'enabled'> } | { kind: 'error'; message: string };

export function parseLinkedinSearchUrl(text: string): ParsedSearch {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return { kind: 'error', message: 'это не ссылка — скопируйте адрес страницы поиска вакансий LinkedIn целиком' };
  }
  if (!/(^|\.)linkedin\.com$/i.test(url.hostname) || !url.pathname.startsWith('/jobs/')) {
    return { kind: 'error', message: 'нужна ссылка на поиск вакансий LinkedIn (linkedin.com/jobs/…)' };
  }
  const keywords = url.searchParams.get('keywords')?.trim() ?? '';
  const geoId = url.searchParams.get('geoId')?.trim() ?? '';
  if (!keywords) return { kind: 'error', message: 'в ссылке нет слов поиска — введите их в поле поиска LinkedIn и скопируйте ссылку заново' };
  if (!/^\d+$/.test(geoId)) return { kind: 'error', message: 'в ссылке нет локации — выберите страну или город в поле «Местоположение» LinkedIn и скопируйте ссылку заново' };
  // f_WT — формат работы: 1 — в офисе, 2 — удалённо, 3 — гибрид; удалёнка — если среди выбранных есть 2.
  const remote = (url.searchParams.get('f_WT') ?? '').split(',').includes('2');
  const location = url.searchParams.get('location')?.trim();
  return { kind: 'ok', search: { label: location || `локация ${geoId}`, keywords, geoId, remote } };
}

/** Новый поиск в список: тот же поиск (слова, локация, удалёнка) второй раз не добавляется. */
export function addLinkedinSearch(list: LinkedinSearch[], search: Omit<LinkedinSearch, 'id' | 'enabled'>): LinkedinSearch[] | null {
  const same = list.some((s) => s.keywords === search.keywords && s.geoId === search.geoId && !!s.remote === search.remote);
  if (same) return null;
  const used = new Set(list.map((s) => s.id));
  let n = list.length + 1;
  while (used.has(`search-${n}`)) n++;
  return [...list, { id: `search-${n}`, ...search, enabled: true }];
}
