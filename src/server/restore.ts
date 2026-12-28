import { copyFileSync, existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { NewerDatabaseError, backupStamp, knownVersion, madeBeforeUpdate, openDb } from './db.ts';
import type { OpenDb } from './db.ts';

export type BackupKind = 'start' | 'before-update' | 'before-restore';

export interface BackupCopy {
  name: string;
  at: Date;
  kind: BackupKind;
}

export class RestoreError extends Error {}

const NAME = /^(jobfinder|before-restore)-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\.db$/;
const PARTS = ['', '-wal', '-shm'];

export function listBackups(backupDir: string): BackupCopy[] {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir)
    .flatMap((name) => {
      const match = NAME.exec(name);
      if (!match) return [];
      const [, kind, year, month, day, hour, minute, second] = match;
      const made: BackupKind = kind === 'before-restore' ? kind : madeBeforeUpdate(join(backupDir, name)) ? 'before-update' : 'start';
      return [{ name, at: new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`), kind: made }];
    })
    .sort((a, b) => b.at.getTime() - a.at.getTime());
}

function check(path: string): void {
  let db: OpenDb | undefined;
  try {
    db = openDb(path);
    if (knownVersion(db) === 0) throw new RestoreError('в копии нет данных — выберите другую');
    const problems = db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check);
    if (problems.join() !== 'ok') throw new Error(`integrity_check: ${problems.length}`);
    db.exec('PRAGMA journal_mode = DELETE');
  } catch (error) {
    if (error instanceof RestoreError || error instanceof NewerDatabaseError) throw error;
    throw new RestoreError(`копия повреждена — выберите другую (${error instanceof Error ? error.message : String(error)})`);
  } finally {
    db?.close();
  }
}

function swap(staged: string, dbPath: string, aside: string): void {
  const moved: { from: string; to: string }[] = [];
  const move = (from: string, to: string) => {
    if (!existsSync(from)) return;
    renameSync(from, to);
    moved.push({ from, to });
  };
  try {
    for (const part of PARTS) move(dbPath + part, aside + part);
    move(staged, dbPath);
  } catch (error) {
    for (const { from, to } of moved.reverse()) renameSync(to, from);
    throw new RestoreError(`не удалось заменить базу — закройте приложение и другие программы, где она открыта, и повторите (${error instanceof Error ? error.message : String(error)})`);
  }
}

function freeAsideName(backupDir: string): string {
  for (let at = Date.now(); ; at += 1000) {
    const path = join(backupDir, `before-restore-${backupStamp(new Date(at))}.db`);
    if (!existsSync(path)) return path;
  }
}

export function restoreBackup(dbPath: string, backupDir: string, name: string): void {
  const copy = join(backupDir, name);
  const staged = `${dbPath}.restoring`;
  const clear = () => PARTS.forEach((part) => rmSync(staged + part, { force: true }));
  clear();
  try {
    copyFileSync(copy, staged);
    if (existsSync(`${copy}-wal`)) copyFileSync(`${copy}-wal`, `${staged}-wal`);
    check(staged);
    swap(staged, dbPath, freeAsideName(backupDir));
  } finally {
    clear();
  }
}
