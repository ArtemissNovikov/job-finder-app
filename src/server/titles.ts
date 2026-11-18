// Проверка названия (06 раздел 1): целевые названия, стоп-слова TR-01, стоп-слова грейда TR-02.
// Сравнение — по вхождению подстроки без учёта регистра; стоп-слова важнее целевых. Без модели (NFR-23).
// Списки названий — из роли соискателя (06 раздел 6b), в коде их нет.
import type { Role } from '../shared/role.ts';

/** TR-02: слова грейда Junior и стажировки — общий словарь; применяется, если соискатель их не берёт (role.juniorStop). */
export const GRADE_STOP_TITLES = ['intern', 'internship', 'trainee', 'junior', 'стажёр', 'стажер', 'стажировка', 'младший'];

export type TitleCheck = { kind: 'target'; match: string } | { kind: 'stop'; word: string; grade: boolean } | { kind: 'none' };

export function checkTitle(
  title: string,
  role: Pick<Role, 'targetTitles' | 'stopTitles' | 'juniorStop'>,
  options: { gradeStop: boolean },
): TitleCheck {
  const t = title.toLowerCase();
  // Без целевого названия — не наша вакансия, стоп-слова не нужны (у hirify такие не приходят из ленты; ADR 0014).
  // Список целевых пуст — отбора по названию нет: выдачу определяют поиски соискателя (RL-04).
  const target = role.targetTitles.length ? role.targetTitles.find((w) => t.includes(w.toLowerCase())) : '';
  if (target === undefined) return { kind: 'none' };
  if (options.gradeStop && role.juniorStop) {
    // По слову: «intern» не должен ловить «international», «internal».
    const grade = GRADE_STOP_TITLES.find((w) => new RegExp(`(^|[^\\p{L}])${w}([^\\p{L}]|$)`, 'iu').test(t));
    if (grade) return { kind: 'stop', word: grade, grade: true };
  }
  const stop = role.stopTitles.find((w) => t.includes(w.toLowerCase()));
  if (stop) return { kind: 'stop', word: stop, grade: false };
  return { kind: 'target', match: target };
}
