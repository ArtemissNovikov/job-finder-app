// Готовые ссылки поиска LinkedIn по ролям BR-10 (CR-13): соискатель открывает их сам, под своим входом.
// Приложение и агент LinkedIn не открывают (C-11, ADR 0011).

export interface SearchLink {
  label: string;
  url: string;
}

const ROLES: { label: string; keywords: string }[] = [
  { label: 'Рекрутеры', keywords: 'recruiter' },
  { label: 'Talent Acquisition', keywords: 'talent acquisition' },
  { label: 'HR Business Partner', keywords: 'HR business partner' },
];

/** Страница компании без хвоста: …/company/acme/people?x → …/company/acme. */
export function companyBase(companyLinkedinUrl: string): string | null {
  const match = companyLinkedinUrl.match(/^(https?:\/\/(?:[a-z]{2,3}\.|www\.)?linkedin\.com\/company\/[^/?#]+)/i);
  return match ? match[1] : null;
}

/**
 * Есть страница компании — поиск внутри вкладки сотрудников; нет — общий поиск людей LinkedIn
 * по роли и названию компании.
 */
/** `managerQueries` — запросы поиска нанимающего менеджера из роли соискателя (06 RL-05). */
export function linkedinSearchLinks(company: string, companyLinkedinUrl: string | null, managerQueries: string[] = []): SearchLink[] {
  const base = companyLinkedinUrl ? companyBase(companyLinkedinUrl) : null;
  return [...ROLES, ...managerQueries.map((q) => ({ label: `Нанимающий менеджер: ${q}`, keywords: q }))].map((role) => ({
    label: role.label,
    url: base
      ? `${base}/people/?keywords=${encodeURIComponent(role.keywords)}`
      : `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${role.keywords} ${company}`)}`,
  }));
}
