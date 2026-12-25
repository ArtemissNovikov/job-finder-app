// В коде, тестах, макете и скриптах нет личных данных владельца репозитория (20, срез 3; CLAUDE.md).
// Сами маркеры — имена, работодатели, фрагменты историй — в репозитории хранить нельзя: список лежит в файле
// вне git (private/docs/profile/private-markers.txt, по строке на маркер, «#» — комментарий). Нет файла — проверять нечем, тест пропускается.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const MARKERS = join(ROOT, 'private', 'docs', 'profile', 'private-markers.txt');
const DIRS = ['src', 'test', 'prototype', 'e2e', 'scripts', 'rules'];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : files(path);
    return /\.(ts|tsx|md|json|css|html|ps1|mjs)$/.test(name) ? [path] : [];
  });
}

test('20: в коде, тестах, макете и скриптах нет личных данных владельца', { skip: !existsSync(MARKERS) && 'нет списка маркеров — он есть только у владельца' }, () => {
  const markers = readFileSync(MARKERS, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  assert.ok(markers.length > 0, 'список маркеров пуст');
  const found: string[] = [];
  for (const path of DIRS.flatMap((d) => files(join(ROOT, d)))) {
    const text = readFileSync(path, 'utf8').toLowerCase();
    // Сам маркер в сообщение не попадает — только его номер в списке.
    markers.forEach((m, i) => {
      if (text.includes(m.toLowerCase())) found.push(`${relative(ROOT, path)}: маркер №${i + 1}`);
    });
  }
  assert.deepEqual(found, []);
});
