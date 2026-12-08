import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COUNTRIES, countryCode, countryName } from '../src/shared/countries.ts';
import { REGIONS } from '../src/shared/regions.ts';
import {
  EMPTY_LISTS, addRegion, changeLists, colorRegion, describeList, editRegion, findRegion, moveCountry, regionCount, regionCountries, regionMissing,
  removeCountry, removeRegion, sanitizeLists,
} from '../src/shared/country-lists.ts';

// Справочник регионов (24) и два списка стран (06 LR-03; 25 FL-03, FL-04).

test('24: справочник — 36 регионов, 199 стран, каждая хотя бы в одном регионе, составы только из перечня', () => {
  assert.equal(REGIONS.length, 36);
  assert.equal(COUNTRIES.length, 199);
  const codes = new Set(COUNTRIES.map((c) => c.code));
  const used = new Set(REGIONS.flatMap((r) => r.countries));
  assert.equal(used.size, 199);
  for (const c of used) assert.ok(codes.has(c), c);
  assert.equal(findRegion('eu')!.countries.length, 27);
  assert.equal(findRegion('EMEA')!.countries.length, 123);
  assert.equal(findRegion('Страны Залива')!.key, 'gcc');
  assert.equal(findRegion('Атлантида'), null);
});

test('перечень стран: страна узнаётся по коду и по написаниям на русском и английском', () => {
  for (const name of ['ОАЭ', 'UAE', 'Emirates', 'United Arab Emirates', 'ae']) assert.equal(countryCode(name), 'AE', name);
  assert.equal(countryCode('Чехия'), 'CZ');
  assert.equal(countryCode('Czech Republic'), 'CZ');
  assert.equal(countryCode('Нарния'), null);
  assert.equal(countryName('RS'), 'Сербия');
});

test('25 FL-03: страна стоит не более чем в одном списке — названная уходит из другого, регион её не возвращает', () => {
  let { lists } = changeLists(EMPTY_LISTS, { anyFormat: { add: ['ЕС', 'Сербия'], remove: ['Франция'] }, remoteOnly: { add: ['Португалия'] } });
  assert.ok(lists.remoteOnly.includes('PT') && !lists.anyFormat.includes('PT'), 'Португалия названа отдельно — в ЕС другого списка не попала');
  assert.ok(!lists.anyFormat.includes('FR'));
  lists = moveCountry(lists, 'DE');
  assert.ok(lists.remoteOnly.includes('DE') && !lists.anyFormat.includes('DE'));
  lists = addRegion(lists, 'anyFormat', 'eu');
  assert.ok(!lists.anyFormat.includes('DE'), 'повторно названный регион страну из другого списка не забирает');
  const clean = sanitizeLists({ anyFormat: ['RS', 'RS', 'XX'], remoteOnly: ['RS', 'PT'], regions: [{ region: 'eu', list: 'anyFormat' }, { region: 'нет', list: 'anyFormat' }] });
  assert.deepEqual(clean, { anyFormat: ['RS'], remoteOnly: ['PT'], regions: [{ region: 'eu', list: 'anyFormat' }], regionEdits: [] });
});

test('25 FL-04: метка региона — счёт, «!» с убранными и стоящими в другом списке, цвет первого названного региона', () => {
  let { lists } = changeLists(EMPTY_LISTS, { anyFormat: { add: ['ЕС'], remove: ['Франция'] }, remoteOnly: { add: ['Португалия'] } });
  const mark = lists.regions[0];
  assert.deepEqual(regionCount(lists, mark), { inList: 25, total: 27 });
  assert.deepEqual(regionMissing(lists, mark), [{ country: 'PT', where: 'remoteOnly' }, { country: 'FR', where: null }]);
  assert.equal(describeList(lists, 'anyFormat'), 'ЕС (25 из 27)');
  assert.equal(colorRegion(lists, 'anyFormat', 'DE'), 'eu');
  assert.equal(colorRegion(lists, 'remoteOnly', 'PT'), null, 'метки ЕС в этом списке нет — страна без цвета');

  // Несколько регионов: повторов нет, страна — в цвете первого названного.
  lists = changeLists(EMPTY_LISTS, { anyFormat: { add: ['Прибалтика', 'Восточная Европа'] } }).lists;
  assert.equal(lists.anyFormat.filter((c) => c === 'LT').length, 1);
  assert.equal(colorRegion(lists, 'anyFormat', 'LT'), 'baltics');
  // «✕» у метки: уходят страны региона, которых не держит другая метка списка.
  const noBaltics = removeRegion(lists, 'anyFormat', 'baltics');
  assert.ok(noBaltics.anyFormat.includes('LT'), 'Литву держит Восточная Европа');
  const noEast = removeRegion(lists, 'anyFormat', 'eastern_europe');
  assert.deepEqual(noEast.anyFormat.sort(), ['EE', 'LT', 'LV']);
  assert.deepEqual(removeCountry(noEast, 'LT').anyFormat.sort(), ['EE', 'LV']);
});

test('25 UC-13: правка состава региона — только у соискателя; добавленная страна встаёт в список, убранная остаётся без цвета', () => {
  let { lists } = changeLists(EMPTY_LISTS, { remoteOnly: { add: ['страны Залива'] } });
  lists = editRegion(lists, 'gcc', 'IQ', 'add');
  assert.ok(regionCountries('gcc', lists.regionEdits).includes('IQ') && lists.remoteOnly.includes('IQ'));
  assert.ok(!REGIONS.find((r) => r.key === 'gcc')!.countries.includes('IQ'), 'справочник не меняется');
  lists = editRegion(lists, 'gcc', 'OM', 'remove');
  assert.ok(lists.remoteOnly.includes('OM'), 'убранная из состава остаётся в списке');
  assert.equal(colorRegion(lists, 'remoteOnly', 'OM'), null);
  lists = editRegion(lists, 'gcc', 'IQ', 'remove');
  assert.deepEqual(lists.regionEdits, [{ region: 'gcc', country: 'OM', op: 'remove' }], 'правка, вернувшая справочный состав, стирается');
  // Добавленная в регион страна уже стоит в другом списке — остаётся там.
  let other = changeLists(EMPTY_LISTS, { remoteOnly: { add: ['страны Залива'] }, anyFormat: { add: ['Ирак'] } }).lists;
  other = editRegion(other, 'gcc', 'IQ', 'add');
  assert.ok(other.anyFormat.includes('IQ') && !other.remoteOnly.includes('IQ'));
  assert.deepEqual(regionMissing(other, other.regions[0]), [{ country: 'IQ', where: 'anyFormat' }]);
});
