import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { commentLines } from '../scripts/comment-rule.ts';
import { compare, count, grown, parseCounts, parseReport, raised, tightened, withoutReason } from '../scripts/lint.ts';
import { record } from '../src/shared/read.ts';

const problem = (rule: string, file: string) => ({ rule, file, line: 1, message: '' });

test('линтер: новое нарушение в файле видно, даже если в другом файле их стало меньше', () => {
  const now = count([problem('as', 'a.ts'), problem('as', 'a.ts'), problem('as', 'b.ts')]);
  assert.deepEqual(compare(now, { as: { 'a.ts': 1, 'b.ts': 2 } }), { worse: ['as\ta.ts'], better: ['as\tb.ts'] });
  assert.deepEqual(compare(now, { as: { 'a.ts': 2, 'b.ts': 1 } }), { worse: [], better: [] });
});

test('линтер: baseline нельзя поднять правкой файла, перенос между файлами разрешён', () => {
  assert.deepEqual(raised({ as: { 'a.ts': 3 } }, { as: { 'a.ts': 1, 'b.ts': 1 } }), ['as: было 2, стало 3']);
  assert.deepEqual(raised({ as: { 'new.ts': 2 } }, { as: { 'a.ts': 1, 'b.ts': 1 } }), []);
  assert.deepEqual(raised({ fresh: { 'a.ts': 5 } }, {}), [], 'новое правило приходит со своими старыми нарушениями');
  assert.deepEqual(raised({ as: { 'a.ts': 1 } }, tightened({}, { as: { 'a.ts': 1 } })), ['as: было 0, стало 1'], 'дошедшее до нуля остаётся под запретом');
});

test('линтер: lint:update закрепляет перенос и замену, но не рост и не новое правило', () => {
  assert.deepEqual(grown({ comment: { 'b.ts': 2 } }, { comment: { 'a.ts': 2 } }), []);
  assert.deepEqual(grown({ comment: { 'a.ts': 2, 'b.ts': 1 } }, { comment: { 'a.ts': 2 } }), ['comment: было 2, стало 3']);
  assert.deepEqual(grown({ fresh: { 'a.ts': 1 } }, { comment: {} }), ['fresh: было 0, стало 1']);
});

test('линтер: отключить правило можно только с причиной', () => {
  const off = ['oxlint', 'disable-next-line'].join('-');
  const ignore = ['@ts', 'ignore'].join('-');
  assert.equal(withoutReason('a.ts', `// ${off} no-console`).length, 1);
  assert.equal(withoutReason('a.ts', `x;\n/* ${off} no-console -- журнал запуска до открытия файла */`).length, 0);
  assert.equal(withoutReason('a.ts', `ok;\n// ${ignore}`)[0]?.line, 2);
});

test('линтер: отчёт без файлов — ошибка, а не «нарушений нет»', () => {
  assert.throws(() => parseReport('{"diagnostics":[],"number_of_files":0}'), /ни одного файла/);
  assert.throws(() => parseReport('{"ok":true}'), /незнакомый формат/);
  assert.throws(() => parseCounts('{"as":{"a.ts":"1"}}'), /положительные числа/);
});

test('линтер: комментарий считается построчно, служебные директивы и типы в .mjs — нет', () => {
  const comment = (value: string, line = 1, type = 'Line') => ({ type, value, loc: { start: { line } } });
  assert.deepEqual(commentLines([comment(' почему', 3), comment('*\n * первое\n * второе\n ', 7, 'Block')], 'a.ts'), [3, 7, 8, 9, 10]);
  const off = ['oxlint', 'disable-next-line'].join('-');
  assert.deepEqual(commentLines([comment(` ${off} no-console -- журнал запуска`), comment('/ <reference types="vite/client" />'), comment('!/usr/bin/env node', 1, 'Shebang')], 'a.ts'), []);
  const types = comment('* @type {string}', 1, 'Block');
  assert.deepEqual([commentLines([types], 'a.mjs'), commentLines([types], 'a.ts')], [[], [1]]);
});

test('линтер: в сеть ходят только hirify и проверка «уже запущено» — запрос из любого другого файла сервера не проходит', () => {
  const root = join(import.meta.dirname, '..');
  const dir = mkdtempSync(join(tmpdir(), 'jf-lint-'));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  // Правила с типами здесь не нужны: без node_modules рядом они не запустятся.
  put('.oxlintrc.json', JSON.stringify({ ...record(JSON.parse(readFileSync(join(root, '.oxlintrc.json'), 'utf8'))), options: {} }));
  put('scripts/comment-rule.ts', readFileSync(join(root, 'scripts', 'comment-rule.ts'), 'utf8'));
  const allowed = ['src/server/sources/hirify.ts', 'src/server/health.ts'];
  const closed = ['src/server/role.ts', 'src/server/sources/linkedin.ts', 'src/server/data/usage.ts', 'src/server/analysis/claude.ts', 'src/server/agent/actions/map.ts', 'src/server/brand-new.ts'];
  for (const path of [...allowed, ...closed]) put(path, "export const send = () => fetch('https://example.com');\nexport const hidden = () => globalThis.fetch('https://example.com');\n");
  const run = spawnSync(process.execPath, [join(root, 'node_modules', 'oxlint', 'bin', 'oxlint'), '-f', 'json', '.'], { cwd: dir, encoding: 'utf8' });
  const found = parseReport(run.stdout).filter((p) => p.rule.includes('no-restricted-globals'));
  const at = found.map((p) => `${closed.find((path) => p.file.endsWith(path)) ?? p.file}:${p.line}`);
  assert.deepEqual(at.sort(), closed.flatMap((path) => [`${path}:1`, `${path}:2`]).sort());
  assert.match(found[0].message, /в сеть ходят только/);
});
