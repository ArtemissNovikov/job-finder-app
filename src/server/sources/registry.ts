import { pathToFileURL } from 'node:url';
import type { Db } from '../db.ts';
import type { SourceModule } from './types.ts';
import { getSettings } from '../repo.ts';
import { createHirifySource } from './hirify.ts';
import { createLinkedinSource } from './linkedin.ts';
import { isRecord, listOf, record } from '../../shared/read.ts';

// Реестр источников: новый источник — новый модуль и строка здесь (NFR-13).
export function createSources(db: Db): SourceModule[] {
  return [createHirifySource(db), createLinkedinSource(db)];
}

const OPTIONAL = ['needsLogin', 'state', 'openLoginWindow', 'probe', 'preview'];
const isSource = (value: unknown): value is SourceModule =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.name === 'string' &&
  typeof value.fetch === 'function' &&
  OPTIONAL.every((name) => value[name] === undefined || typeof value[name] === 'function');

/** Источники из другого модуля — подставные, у макета и сквозных тестов. */
export async function loadSources(path: string, db: Db): Promise<SourceModule[]> {
  const { createSources: create } = record(await import(pathToFileURL(path).href));
  const sources = listOf(typeof create === 'function' ? Reflect.apply(create, undefined, [db]) : null, (value) => (isSource(value) ? value : null));
  if (!sources) throw new Error(`нет источников в ${path}`);
  return sources;
}

export function enabledSources(db: Db, all: SourceModule[]): SourceModule[] {
  const enabled = getSettings(db).enabledSources;
  return all.filter((source) => enabled.includes(source.id));
}
