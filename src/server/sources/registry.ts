import type { Db } from '../db.ts';
import type { SourceModule } from './types.ts';
import { getSettings } from '../repo.ts';
import { createHirifySource } from './hirify.ts';
import { createLinkedinSource } from './linkedin.ts';

// Реестр источников: новый источник — новый модуль и строка здесь (NFR-13).
export function createSources(db: Db): SourceModule[] {
  return [createHirifySource(db), createLinkedinSource(db)];
}

/** Источники, включённые в настройках; опрашиваются по «Проверить». */
export function enabledSources(db: Db, all: SourceModule[]): SourceModule[] {
  const enabled = getSettings(db).enabledSources;
  return all.filter((source) => enabled.includes(source.id));
}
