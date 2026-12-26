import { existsSync } from 'node:fs';
import { configPaths } from './config.ts';
import { MIGRATIONS, NewerDatabaseError, knownVersion, migrate, openDb, openReadOnly } from './db.ts';
import type { OpenDb } from './db.ts';

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Сколько строк каждой таблицы не приняли бы нынешние правила (NFR-40): строки по одной пробуются на вставку в пустую базу. */
export function brokenRows(db: OpenDb): Record<string, number> {
  const strict = openDb(':memory:');
  try {
    migrate(strict);
    strict.exec('PRAGMA foreign_keys = OFF');
    const broken: Record<string, number> = {};
    for (const { name } of strict.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      const table = String(name);
      const columns = strict.prepare(`PRAGMA table_info(${quoted(table)})`).all().map((column) => String(column.name));
      const list = columns.map(quoted).join(', ');
      const insert = strict.prepare(`INSERT INTO ${quoted(table)} (${list}) VALUES (${columns.map(() => '?').join(', ')})`);
      for (const row of db.prepare(`SELECT ${list} FROM ${quoted(table)}`).iterate()) {
        try {
          insert.run(...columns.map((column) => row[column]));
        } catch {
          broken[table] = (broken[table] ?? 0) + 1;
        }
      }
    }
    return broken;
  } finally {
    strict.close();
  }
}

export interface DatabaseReport {
  level: 'ok' | 'warn' | 'fail';
  detail: string;
  fix: string | null;
}

/** Для `npm run doctor`: только названия таблиц и количества, без содержимого строк. */
export function databaseReport(path = configPaths().dbPath): DatabaseReport {
  if (!existsSync(path)) return { level: 'ok', detail: 'появится при первом запуске', fix: null };
  let db: OpenDb | undefined;
  try {
    db = openReadOnly(path);
    const version = knownVersion(db);
    if (version < MIGRATIONS.length) return { level: 'ok', detail: `версия ${version}, обновится при запуске до ${MIGRATIONS.length}`, fix: null };
    const broken = Object.entries(brokenRows(db));
    if (!broken.length) return { level: 'ok', detail: `версия ${version}, все строки по правилам`, fix: null };
    return {
      level: 'warn',
      detail: `строки от старых версий с незнакомыми значениями: ${broken.map(([table, count]) => `${table} — ${count}`).join(', ')}`,
      fix: 'Данные на месте, приложение работает. Новых таких строк база не примет.',
    };
  } catch (error) {
    if (error instanceof NewerDatabaseError) return { level: 'fail', detail: error.message, fix: null };
    return { level: 'fail', detail: `не читается: ${error instanceof Error ? error.message : String(error)}`, fix: 'Копии базы: npm run restore' };
  } finally {
    db?.close();
  }
}
