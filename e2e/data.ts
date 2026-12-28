import type { Verdict } from '../src/shared/types.ts';

export const E2E_PORT = Number(process.env.E2E_PORT ?? 47899);
/** Сервер с пустым профилем — для сценария первичной настройки. */
export const E2E_EMPTY_PORT = E2E_PORT - 1;

/**
 * Вакансии в порядке добавления; вердикт — как будто анализ уже прошёл. По умолчанию список — новые сверху,
 * то есть в обратном порядке; по дате публикации (`daysAgo`) порядок другой — для теста сортировки.
 */
export const VACANCIES: { title: string; company: string; verdict: Verdict; daysAgo: number }[] = [
  { title: 'Системный аналитик (Платежи)', company: 'Альфа', verdict: 'ok', daysAgo: 1 },
  { title: 'Бизнес-аналитик (Кредиты)', company: 'Бета', verdict: 'caveats', daysAgo: 2 },
  { title: 'Аналитик (Логистика)', company: 'Гамма', verdict: 'ok', daysAgo: 3 },
  { title: 'Аналитик данных (Ритейл)', company: 'Дельта', verdict: 'caveats', daysAgo: 30 },
  { title: 'Системный аналитик (Страхование)', company: 'Эпсилон', verdict: 'ok', daysAgo: 20 },
  { title: 'Бизнес-аналитик (Телеком)', company: 'Зета', verdict: 'ok', daysAgo: 10 },
];
