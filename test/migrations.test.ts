import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { MIGRATIONS } from '../src/server/db.ts';

const RELEASED: string[] = [
  '94954fdea836206b',
  '6d3f4e3d0edb5503',
  '99c2ab6c530f8024',
  '9baeef60dd926252',
  '8618d6e1d8a9fbcd',
  'afdb2812ae9566ae',
  '37a243dc19e162c2',
  'c9994402e87f2430',
  'b5f09ee2d9362b85',
  'daacb9074271b701',
  '98c3c02b9c66f87b',
  '66bcbe9b950a847e',
  '435c526ee3e25bfe',
  'bed37b2751c631ca',
  '7311a60305c25aa7',
  '335fd42c14e7effd',
  '7474cea963c0f96e',
  '02e6a5114642c0ba',
  '50e20686ac8f4039',
  'cb7cbe1738a879f5',
  '9b07a669e72810d0',
];

test('ADR 0002: выпущенная миграция не меняется, новая добавляется в конец', () => {
  const now = MIGRATIONS.map((sql) => createHash('sha256').update(sql).digest('hex').slice(0, 16));
  RELEASED.forEach((hash, i) => assert.equal(now[i], hash, `миграция ${i + 1} уже стоит у людей: верните её и допишите новую в конец`));
  assert.equal(now.length, RELEASED.length, `новая миграция ${now.length}: допишите её хеш ${now.at(-1)} в RELEASED`);
});
