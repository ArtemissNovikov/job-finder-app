// Профиль — в папке данных, а не в репозитории.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import * as resume from '../src/server/resume.ts';
import { getStoriesDoc, listProximityMap, moveLegacyProfile, seedProfile, setStoriesDoc, upsertMapEntry } from '../src/server/profile.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';

test('файлы профиля из прежней папки копируются в папку данных один раз, существующие не перезаписываются', () => {
  const root = mkdtempSync(join(tmpdir(), 'jf-profile-'));
  const paths = { profileDir: join(root, 'data', 'profile'), legacyProfileDir: join(root, 'repo', 'docs', 'profile') };
  mkdirSync(paths.profileDir, { recursive: true });
  assert.deepEqual(moveLegacyProfile(paths), [], 'прежней папки нет — ничего не делаем');

  mkdirSync(paths.legacyProfileDir, { recursive: true });
  writeFileSync(join(paths.legacyProfileDir, 'stories.md'), 'старые истории');
  writeFileSync(join(paths.legacyProfileDir, 'resume.md'), 'резюме');
  writeFileSync(join(paths.profileDir, 'stories.md'), 'новые истории');
  assert.deepEqual(moveLegacyProfile(paths), ['resume.md']);
  assert.equal(readFileSync(join(paths.profileDir, 'stories.md'), 'utf8'), 'новые истории');
  assert.equal(readFileSync(join(paths.profileDir, 'resume.md'), 'utf8'), 'резюме');
  assert.deepEqual(moveLegacyProfile(paths), [], 'повторный запуск ничего не копирует');
});

test('у нового профиля нет личных данных по умолчанию', () => {
  assert.deepEqual(DEFAULT_SETTINGS.filters, []);
  assert.deepEqual(DEFAULT_SETTINGS.conditions, { anyFormat: [], remoteOnly: [], regions: [], regionEdits: [], languages: [] });
  assert.deepEqual(DEFAULT_SETTINGS.resumeHeaders, { en: null, ru: null });
});

test('строки языков и образования — из шапки; без строки языков резюме не собирается', () => {
  const db = openDb(':memory:');
  migrate(db);
  const header = { name: 'A N', city: 'City', email: 'a@example.com', phone: '', linkedin: '', telegram: '', availability: '', languages: '', education: '' };
  repo.updateSettings(db, { resumeHeaders: { en: header, ru: null } });
  assert.ok(resume.missingFor(db, repo.getSettings(db), 'en').some((m) => m.includes('языки')));

  repo.updateSettings(db, { resumeHeaders: { en: { ...header, languages: 'English (C1)' }, ru: null } });
  const settings = repo.getSettings(db);
  assert.ok(!resume.missingFor(db, settings, 'en').some((m) => m.includes('шапка')));
  const doc = resume.withFixed({ summary: 's', places: [], skills: [], coverage: [] }, 'en', settings);
  assert.deepEqual([doc.languages, doc.education], ['English (C1)', ''], 'образование может быть пустым');
});

test('файлы карты и историй читаются, только пока в базе пусто: правки человека и синонимы файл при следующем запуске не затирает', () => {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-seed-'));
  const paths = { proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md') };
  const kept = () => [listProximityMap(db).map((e) => [e.subject, e.level, e.evidence, e.aliases]), getStoriesDoc(db)];
  assert.deepEqual(seedProfile(db, paths), [], 'файлов нет — профиль пустой, запуск не падает');

  writeFileSync(paths.proximityMapPath, '## Инструменты\n\n| Kafka | инструмент | есть | Shopline |\n| SAP | инструмент | далеко | — |\n');
  assert.deepEqual(seedProfile(db, paths), ['карта близости: 2 записей']);
  upsertMapEntry(db, { subject: 'Kafka', kind: 'tool', level: 'near', evidence: 'только читал', aliases: 'Confluent', source: 'seeker', section: 'Инструменты' });
  const map = [['Kafka', 'near', 'только читал', 'Confluent'], ['SAP', 'far', null, null]];
  writeFileSync(paths.storiesPath, '# Истории из файла');
  assert.deepEqual(seedProfile(db, paths), ['список историй'], 'историй ещё не было — их файл прочитан, карта на месте');
  assert.deepEqual(kept(), [map, '# Истории из файла']);

  setStoriesDoc(db, '# Истории с правкой');
  assert.deepEqual(seedProfile(db, paths), []);
  assert.deepEqual(kept(), [map, '# Истории с правкой']);
});
