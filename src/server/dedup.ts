import { createHash } from 'node:crypto';

// Дешёвые проверки копий до анализа (D-0, D-11, I-13). Полное распознавание по содержательной
// части (типы 1 и 2, D-1…D-1b) — после анализа, в П-7.

/** Порог «почти буквальной копии» по сходству шинглов. Подбирается в П-7 (D-6). */
export const NEAR_LITERAL_THRESHOLD = 0.9;

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Ключ кандидатов (I-13): нормализованные компания и название — чтобы не сравнивать каждую с каждой. */
const LEGAL_FORMS = new Set(['ооо', 'ао', 'пао', 'зао', 'ип', 'llc', 'ltd', 'inc', 'gmbh']);

/** Компания без формы собственности и регистра: «ООО Acme» = «Acme» (тип 1 копий, D-9). */
export function normalizeCompany(company: string | null): string {
  // По словам, а не через \b: в JS \b не видит границ кириллических слов.
  return normalizeText(company ?? '')
    .split(' ')
    .filter((word) => word && !LEGAL_FORMS.has(word))
    .join(' ');
}

export function matchKey(company: string | null, title: string): string {
  return `${normalizeCompany(company)}|${normalizeText(title)}`;
}

export function fingerprint(text: string): string {
  return createHash('sha256').update(normalizeText(text)).digest('hex').slice(0, 32);
}

export function shingles(text: string, size = 5): Set<string> {
  const words = normalizeText(text).split(' ').filter(Boolean);
  const result = new Set<string>();
  if (words.length < size) {
    if (words.length) result.add(words.join(' '));
    return result;
  }
  for (let i = 0; i + size <= words.length; i++) result.add(words.slice(i, i + size).join(' '));
  return result;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let common = 0;
  for (const item of a) if (b.has(item)) common++;
  return common / (a.size + b.size - common);
}
