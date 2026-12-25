import { readFileSync } from 'node:fs';
import type { Db } from './db.ts';
import { DEFAULT_ROLE, roleIsEmpty, sanitizeRole, upgradeRole } from '../shared/role.ts';
import { MESSAGE_RULE_MAX, cleanRules } from '../shared/resume.ts';
import * as repo from './repo.ts';

export function seedRole(db: Db, path: string): boolean {
  if (!roleIsEmpty(repo.getSettings(db).role)) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
  const patch = sanitizeRole(upgradeRole(raw));
  if (!Object.keys(patch).length) return false;
  repo.updateSettings(db, { role: { ...DEFAULT_ROLE, ...patch } });
  return true;
}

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
