// Русский текст интерфейса и ответов приложения: общие правила — в одном месте для сервера и интерфейса.

/** Форма слова по числу: 1 «вакансия», 2–4 «вакансии», 5–20 «вакансий» (11–14 — всегда «вакансий»). */
export function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
}

/** Число со словом: «3 вопроса». */
export function countOf(n: number, one: string, few: string, many: string): string {
  return `${n} ${plural(n, one, few, many)}`;
}
