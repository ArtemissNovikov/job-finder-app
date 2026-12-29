// Снятые поля, правила и номера удалённых документов не возвращаются — ни в код, ни в правила для модели.
// Снятое по имени допустимо только в константе LEGACY, которая переводит старые данные, и в тестах — в строке со словом «прежние».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'test-results', 'playwright-report', 'private']);
const SKIP_FILES = new Set(['package-lock.json', 'test/removed-fields.test.ts']);
const EXT = new Set(['.ts', '.tsx', '.mjs', '.js', '.md', '.json', '.html', '.css']);

const REMOVED: [RegExp, string][] = [
  [/\bjuniorStop\b|не брать junior|отказ от junior|берёт ли junior|если не берём junior/i, 'отметка Junior — это строка правила грейда'],
  [/GRADE_STOP|gradeStop|стоп-слов\S* грейда/i, 'стоп-слова грейда сняты — грейд оценивает анализ'],
  [/\botherProfessions\b|«други[ех] профессий?»|Другие профессии|\{\{другие профессии\}\}/, 'отдельного списка чужих профессий нет — это «Не мои»'],
  [/\bresidence\b|стран\S* проживания/i, 'страна проживания снята — место задают поиски источника'],
  [/\bcitizenship\b|\boffice_country\b|\bremote_country\b/, 'гражданство и страны в отсеве сняты'],
  [/\brelocateSelf\b|самостоятельного переезда|переехать сам|переезд сам|стран\S* переезда/i, 'страны переезда сняты'],
  [/\bvacancyLanguageStop\b|отсев по языку вакансии/i, 'галочки отсева по языку нет — проверка включена, когда языки заданы'],
];

/** Снято: отбор названия подстрокой, пометка грейда у источника, вакансия «отсеяна по правилу». */
const GONE_FROM_CODE: [RegExp, string][] = [
  [/parseLinkedinSearchUrl|addLinkedinSearch|linkedin-search\.ts|hirify_search_(set|toggle)|ссылк\S* (поиска вакансий|со страницы поиска)|вставь\S* ссылку|из адресной строки/i, 'поиск LinkedIn вставкой адреса снят: фильтр строит приложение, добавляет и меняет его агент'],
  [/\bbannedCountries\b|\{\{страны\}\}|[Нн]едопустим\S* стран/, 'недопустимых стран нет — два списка «где могу»'],
  [/\bgradeUnfiltered\b|Грейд источником не отобран/, 'пометки грейда у источника нет — роль и грейд анализ оценивает у всех'],
  [/\bruleRejection\b|\bruleRejected\b|\brejectByRule\b/, 'отсеянная по названию — не вакансия, а строка списка «по названию»'],
  [/\bcheckTitle\b|titles\.ts/, 'названия отбирает дешёвая модель, а не подстрока'],
  [/\{\{не мои\}\}|\{\{грейд\}\}/, 'метки роли — {{чужие профессии}} и {{грейды}}'],
  [/VERDICT_LABEL\.(match|weak_gap|strong_gap|stop)\b|verdict: '(match|weak_gap|strong_gap|stop)'/, 'вердиктов три: ok, caveats, no'],
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : files(path);
    return EXT.has(extname(entry.name)) ? [path] : [];
  });
}

test('снятые поля и правила роли и условий нигде не возвращаются', () => {
  const found: string[] = [];
  for (const path of files(ROOT)) {
    const rel = relative(ROOT, path).replaceAll('\\', '/');
    if (SKIP_FILES.has(rel)) continue;
    readFileSync(path, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if ((rel === 'src/shared/role.ts' && line.startsWith('const LEGACY = ')) || (rel.startsWith('test/') && /прежн/i.test(line))) return;
        for (const [pattern, why] of REMOVED) {
          const match = pattern.exec(line);
          if (match) found.push(`${rel}:${i + 1} «${match[0]}» — ${why}`);
        }
      });
  }
  assert.deepEqual(found, [], `снятое вернулось:\n${found.join('\n')}`);
});

test('снятые поля и названия не возвращаются в код, правила для модели, макет и скрипты', () => {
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

// Выпущенная миграция ищет этот текст в базах людей; CODEX.md и метка для «npm run mutate NFR-35» называют номер как имя.
const NUMBERED_KEPT = new Set(['src/server/db.ts', 'CODEX.md', 'AGENTS.md', 'test/removed-fields.test.ts']);
const NUMBER = /(?<![\w-])(?:(?:BR|CR|MR|DS|RV|RS|MS|IV|TP|AN|LM|NFR|ST|CN|LR|PF|TR|GR|RL|UX|UI|ON|FL|UC|SR|П|ER(?:-[A-Z]{2,3})?)-\d+|ADR \d)|[Дд]окумент[а-я]* \d\d\b|private\/docs\/(?!profile)/;

test('в коде, тестах и скриптах нет номеров правил и ссылок на документы: правило названо смыслом', () => {
  const found = [...files(ROOT), join(ROOT, '.oxlintrc.json'), join(ROOT, 'scripts', 'create-shortcut.ps1')].flatMap((path) => {
    const rel = relative(ROOT, path).replaceAll('\\', '/');
    if (NUMBERED_KEPT.has(rel)) return [];
    return readFileSync(path, 'utf8').split('\n').flatMap((line, i) => {
      const match = NUMBER.exec(rel === 'test/mutations.ts' ? line.replace(/^( *what: ['"`])NFR-35: /, '$1') : line);
      return match ? [`${rel}:${i + 1} «${match[0]}»`] : [];
    });
  });
  assert.deepEqual(found, [], `номер без документа ничего не говорит:\n${found.join('\n')}`);
});
