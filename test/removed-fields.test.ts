// Снятые поля и правила роли и условий (06 версия 1.18) не возвращаются — ни в коде, ни в правилах для модели, ни в документах.
// Упоминание допустимо только в истории версий (строка «> …»), в строке с «1.18» и в константе LEGACY, которая переводит старые данные.
// docs/archive — история решений (CLAUDE.md), не проверяется.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'test-results', 'playwright-report', 'archive', 'private']);
const SKIP_FILES = new Set(['package-lock.json', 'test/removed-fields.test.ts']);
const EXT = new Set(['.ts', '.tsx', '.mjs', '.js', '.md', '.json', '.html', '.css']);

const REMOVED: [RegExp, string][] = [
  [/\bjuniorStop\b|не брать junior|отказ от junior|берёт ли junior|если не берём junior/i, 'отметка Junior — это строка правила грейда (06 RL-01)'],
  [/GRADE_STOP|gradeStop|стоп-слов\S* грейда/i, 'стоп-слова грейда сняты — грейд оценивает анализ (06 GR-01)'],
  [/\botherProfessions\b|«други[ех] профессий?»|Другие профессии|\{\{другие профессии\}\}/, 'отдельного списка чужих профессий нет — это «Не мои» (06 RL-01, MR-10)'],
  [/\bresidence\b|стран\S* проживания/i, 'страна проживания снята — место задают поиски источника (06 раздел 6)'],
  [/\bcitizenship\b|\boffice_country\b|\bremote_country\b/, 'гражданство и страны в отсеве сняты (06 PF-02)'],
  [/\brelocateSelf\b|самостоятельного переезда|переехать сам|переезд сам|стран\S* переезда/i, 'страны переезда сняты (06 раздел 6)'],
  [/\bvacancyLanguageStop\b|отсев по языку вакансии/i, 'галочки отсева по языку нет — проверка включена, когда языки заданы (06 MR-13)'],
  [/\bLR-0[1245]\b|\bTR-02\b/, 'правило 06 снято'],
];

/** Снято в 06 версиях 1.20 и 1.21: отбор названия подстрокой, пометка грейда у источника, вакансия «отсеяна по правилу». */
const GONE_FROM_CODE: [RegExp, string][] = [
  [/parseLinkedinSearchUrl|addLinkedinSearch|linkedin-search\.ts|hirify_search_(set|toggle)|ссылк\S* (поиска вакансий|со страницы поиска)|вставь\S* ссылку|из адресной строки/i, 'поиск LinkedIn вставкой адреса снят: фильтр строит приложение, добавляет и меняет его агент (05 DS-09, B-23)'],
  [/\bbannedCountries\b|\{\{страны\}\}|[Нн]едопустим\S* стран/, 'недопустимых стран нет — два списка «где могу» (06 LR-03, версия 1.22)'],
  [/\bgradeUnfiltered\b|Грейд источником не отобран/, 'пометки грейда у источника нет — роль и грейд анализ оценивает у всех (06 GR-01)'],
  [/\bruleRejection\b|\bruleRejected\b|\brejectByRule\b/, 'отсеянная по названию — не вакансия, а строка списка «по названию» (06 TR-09)'],
  [/\bcheckTitle\b|titles\.ts/, 'названия отбирает дешёвая модель, а не подстрока (06 раздел 1)'],
  [/\{\{не мои\}\}|\{\{грейд\}\}/, 'метки роли — {{чужие профессии}} и {{грейды}} (06 RL-03)'],
  [/VERDICT_LABEL\.(match|weak_gap|strong_gap|stop)\b|verdict: '(match|weak_gap|strong_gap|stop)'/, 'вердиктов три: ok, caveats, no (06 раздел 2)'],
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : files(path);
    return EXT.has(extname(entry.name)) ? [path] : [];
  });
}

test('06 версия 1.18: снятые поля и правила роли и условий нигде не возвращаются', () => {
  const found: string[] = [];
  for (const path of files(ROOT)) {
    const rel = relative(ROOT, path).replaceAll('\\', '/');
    if (SKIP_FILES.has(rel)) continue;
    readFileSync(path, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (line.trimStart().startsWith('>') || line.includes('1.18') || (rel === 'src/shared/role.ts' && line.startsWith('const LEGACY = '))) return;
        for (const [pattern, why] of REMOVED) {
          const match = pattern.exec(line);
          if (match) found.push(`${rel}:${i + 1} «${match[0]}» — ${why}`);
        }
      });
  }
  assert.deepEqual(found, [], `снятое вернулось:\n${found.join('\n')}`);
});

// Документы хранят историю решений и называют снятое по имени — поэтому здесь только код, правила для модели, макет и скрипты.
test('06 версии 1.20 и 1.21: снятые поля и названия не возвращаются в код, правила для модели, макет и скрипты', () => {
  const found: string[] = [];
  for (const dir of ['src', 'rules', 'prototype', 'e2e', 'scripts']) {
    for (const path of files(join(ROOT, dir))) {
      const rel = relative(ROOT, path).replaceAll('\\', '/');
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const [pattern, why] of GONE_FROM_CODE) {
            const match = pattern.exec(line);
            if (match) found.push(`${rel}:${i + 1} «${match[0]}» — ${why}`);
          }
        });
    }
  }
  assert.deepEqual(found, [], `снятое вернулось:\n${found.join('\n')}`);
});
