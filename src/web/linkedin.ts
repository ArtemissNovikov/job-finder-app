export interface SearchLink {
  label: string;
  url: string;
}

const ROLES: { label: string; keywords: string }[] = [
  { label: 'Рекрутеры', keywords: 'recruiter' },
  { label: 'Talent Acquisition', keywords: 'talent acquisition' },
  { label: 'HR Business Partner', keywords: 'HR business partner' },
];

export function companyBase(companyLinkedinUrl: string): string | null {
  const match = companyLinkedinUrl.match(/^(https?:\/\/(?:[a-z]{2,3}\.|www\.)?linkedin\.com\/company\/[^/?#]+)/i);
  return match ? match[1] : null;
}

export function linkedinSearchLinks(company: string, companyLinkedinUrl: string | null, managerQueries: string[] = []): SearchLink[] {
  const base = companyLinkedinUrl ? companyBase(companyLinkedinUrl) : null;
  return [...ROLES, ...managerQueries.map((q) => ({ label: `Нанимающий менеджер: ${q}`, keywords: q }))].map((role) => ({
    label: role.label,
    url: base
      ? `${base}/people/?keywords=${encodeURIComponent(role.keywords)}`
      : `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${role.keywords} ${company}`)}`,
  }));
}
