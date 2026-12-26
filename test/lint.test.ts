import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentLines } from '../scripts/comment-rule.ts';
import { compare, count, grown, parseCounts, parseReport, raised, tightened, withoutReason } from '../scripts/lint.ts';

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
