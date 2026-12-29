// В коде, тестах, макете и скриптах нет личных данных владельца репозитория.
// Сами маркеры — имена, работодатели, фрагменты историй — в репозитории хранить нельзя: список лежит в файле
// вне git (private/docs/profile/private-markers.txt, по строке на маркер, «#» — комментарий). Нет файла — проверять нечем, тест пропускается.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const MARKERS = join(ROOT, 'private', 'docs', 'profile', 'private-markers.txt');
const HOOKS = join(ROOT, 'private', 'hooks');
const DIRS = ['src', 'test', 'prototype', 'e2e', 'scripts', 'rules', '.github'];
const OWN = new Set(['CLAUDE.local.md', '.env']);
// Адрес публичного репозитория — не утечка: имя владельца в нём и так видно.
const PUBLIC_ADDRESS = 'github.com/artemissnovikov/job-finder-app';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : files(path);
    return /\.(ts|tsx|md|json|css|html|ps1|mjs|yml)$/.test(name) ? [path] : [];
  });
}

/** Файлы в корне: README, инструкции агенту, запуск, настройки сборки и git. Свои файлы человека в git не попадают. */
const rootFiles = () => readdirSync(ROOT).filter((name) => !OWN.has(name) && !name.endsWith('.log')).map((name) => join(ROOT, name)).filter((path) => statSync(path).isFile());

test('в коде, тестах, макете и скриптах нет личных данных владельца', { skip: !existsSync(MARKERS) && 'нет списка маркеров — он есть только у владельца' }, () => {
  const markers = readFileSync(MARKERS, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  assert.ok(markers.length > 0, 'список маркеров пуст');
  const found: string[] = [];
  for (const path of [...rootFiles(), ...DIRS.flatMap((d) => files(join(ROOT, d)))]) {
    const text = readFileSync(path, 'utf8').toLowerCase().replaceAll(PUBLIC_ADDRESS, '');
    // Сам маркер в сообщение не попадает — только его номер в списке.
    markers.forEach((m, i) => {
      if (text.includes(m.toLowerCase())) found.push(`${relative(ROOT, path)}: маркер №${i + 1}`);
    });
  }
  assert.deepEqual(found, []);
});

test('проверка перед push подключена, и полным путём: относительный из рабочей копии без private/ не находится, и git отправляет молча', { skip: !(existsSync(HOOKS) && existsSync(join(ROOT, '.git'))) && 'проверка перед push есть только у владельца' }, () => {
  const path = spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  assert.ok(path, 'core.hooksPath не задан: git config core.hooksPath "<полный путь>/private/hooks"');
  assert.ok(isAbsolute(path), 'core.hooksPath — не полный путь');
  assert.equal(realpathSync.native(path), realpathSync.native(HOOKS));
  assert.ok(existsSync(join(HOOKS, 'pre-push')));
});

test('тесты проверки перед push проходят', { skip: !existsSync(HOOKS) && 'проверка перед push есть только у владельца' }, () => {
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = spawnSync(process.execPath, ['--test', ...readdirSync(HOOKS).filter((name) => name.endsWith('.test.ts')).map((name) => join(HOOKS, name))], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout.split('failing tests:').at(-1));
  assert.match(run.stdout, /^ℹ pass [1-9]/m);
});
