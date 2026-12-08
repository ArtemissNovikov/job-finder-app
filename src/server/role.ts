import { readFileSync } from 'node:fs';
import type { Db } from './db.ts';
import { DEFAULT_ROLE, roleIsEmpty, sanitizeRole, upgradeRole } from '../shared/role.ts';
import { MESSAGE_RULE_MAX, cleanRules } from '../shared/resume.ts';
import * as repo from './repo.ts';

/**
 * Роль — в базе (06 раздел 6b). Если она там пустая, а в папке профиля лежит role.json, — загрузить один раз (RL-07):
 * так роль попадает в базу у того, чья роль раньше была в коде, и в макете.
 */
export function seedRole(db: Db, path: string): boolean {
  if (!roleIsEmpty(repo.getSettings(db).role)) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return false; // файла нет или он не читается — роль задаст соискатель через агента
  }
  // role.json может быть в прежнем виде (до 2026-11-19, 06 версия 1.18) — переводится в нынешний.
  const patch = sanitizeRole(upgradeRole(raw));
  if (!Object.keys(patch).length) return false;
  repo.updateSettings(db, { role: { ...DEFAULT_ROLE, ...patch } });
  return true;
}

/** «Правила сообщений» (16 MS-03): пусто в базе, а в папке профиля лежит message-rules.json (массив строк) — загрузить один раз. */
export function seedMessageRules(db: Db, path: string): boolean {
  if (repo.getSettings(db).messageRules.length) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
  const rules = cleanRules(raw, MESSAGE_RULE_MAX);
  if (!rules?.length) return false;
  repo.updateSettings(db, { messageRules: rules });
  return true;
}
