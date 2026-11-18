import type { Verdict } from '../src/shared/types.ts';

export const E2E_PORT = 47899;

/**
 * Вакансии в порядке добавления; вердикт — как будто анализ уже прошёл. По умолчанию список — новые сверху,
 * то есть в обратном порядке; по дате публикации (`daysAgo`) порядок другой — для теста сортировки.
 */
export const VACANCIES: { title: string; company: string; verdict: Verdict; daysAgo: number }[] = [
  { title: 'Системный аналитик (Платежи)', company: 'Альфа', verdict: 'match', daysAgo: 1 },
  { title: 'Бизнес-аналитик (Кредиты)', company: 'Бета', verdict: 'weak_gap', daysAgo: 2 },
  { title: 'Аналитик (Логистика)', company: 'Гамма', verdict: 'match', daysAgo: 3 },
  { title: 'Аналитик данных (Ритейл)', company: 'Дельта', verdict: 'weak_gap', daysAgo: 30 },
  { title: 'Системный аналитик (Страхование)', company: 'Эпсилон', verdict: 'match', daysAgo: 20 },
  { title: 'Бизнес-аналитик (Телеком)', company: 'Зета', verdict: 'match', daysAgo: 10 },
];
