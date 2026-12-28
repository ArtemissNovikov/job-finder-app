import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { MIGRATIONS, backupOnStart, backupStamp, migrate, openDb } from '../src/server/db.ts';
import { listBackups, restoreBackup } from '../src/server/restore.ts';

const notes = (path: string): unknown[] => {
  const db = openDb(path);
  try {
    return db.prepare("SELECT value ->> '$' AS value FROM settings ORDER BY key").all().map((row) => row.value);
  } finally {
    db.close();
  }
};

/** Папка данных после аварии: в копии — «старое», а «новое» лежит только в -wal. */
async function crashed(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jf-restore-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dbPath = join(root, 'jobfinder.db');
  const backupDir = join(root, 'backups');
  const live = join(root, 'live');
  mkdirSync(backupDir);
  mkdirSync(live);
  const db = openDb(join(live, 'x.db'));
  migrate(db);
  db.prepare("INSERT INTO settings (key, value) VALUES ('note', '\"старое\"')").run();
  const copy = await backupOnStart(join(live, 'x.db'), backupDir);
  assert.ok(copy);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.prepare("UPDATE settings SET value = '\"новое\"'").run();
  copyFileSync(join(live, 'x.db'), dbPath);
  copyFileSync(join(live, 'x.db-wal'), `${dbPath}-wal`);
  db.close();
  assert.ok(statSync(`${dbPath}-wal`).size > 0, 'приложение закрыто не кнопкой: рядом остался -wal');
  return { root, dbPath, backupDir, copy };
}

const files = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('jobfinder.db')).sort();

test('NFR-37: восстановление возвращает копию, даже если рядом остался -wal, и само обратимо', async (t) => {
  const { root, dbPath, backupDir } = await crashed(t);
  const [first] = listBackups(backupDir);
  assert.equal(first.beforeRestore, false);
  restoreBackup(dbPath, backupDir, first.name);
  assert.deepEqual(files(root), ['jobfinder.db'], 'прежнего -wal рядом нет');
  assert.deepEqual(notes(dbPath), ['старое']);

  const aside = listBackups(backupDir).find((copy) => copy.beforeRestore);
  assert.ok(aside, 'то, что было до восстановления, есть в списке');
  restoreBackup(dbPath, backupDir, aside.name);
  assert.deepEqual(notes(dbPath), ['новое'], 'вместе с записями из -wal');
  assert.equal(listBackups(backupDir).filter((copy) => copy.beforeRestore).length, 2, 'второе восстановление не заменило отложенное первым');
});

test('NFR-37: негодная копия — отказ, база не тронута', async (t) => {
  const { root, dbPath, backupDir, copy } = await crashed(t);
  const before = [readFileSync(dbPath), readFileSync(`${dbPath}-wal`)];
  writeFileSync(join(backupDir, 'jobfinder-20260101-000000.db'), 'это не база '.repeat(1000));
  openDb(join(backupDir, 'jobfinder-20260102-000000.db')).close();
  const torn = readFileSync(copy);
  torn.fill(0xff, 8192, 40_960);
  writeFileSync(join(backupDir, 'jobfinder-20260104-000000.db'), torn);
  const newer = openDb(join(backupDir, 'jobfinder-20260103-000000.db'));
  migrate(newer);
  newer.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
  newer.close();
  assert.throws(() => restoreBackup(dbPath, backupDir, 'jobfinder-20260101-000000.db'), /повреждена/);
  assert.throws(() => restoreBackup(dbPath, backupDir, 'jobfinder-20260102-000000.db'), /нет данных/);
  assert.throws(() => restoreBackup(dbPath, backupDir, 'jobfinder-20260104-000000.db'), /повреждена/, 'заголовок цел, страницы внутри — нет');
  assert.throws(() => restoreBackup(dbPath, backupDir, 'jobfinder-20260103-000000.db'), /база новее приложения/);
  assert.deepEqual(files(root), ['jobfinder.db', 'jobfinder.db-wal'], 'лишних файлов не осталось');
  assert.ok(before[0].equals(readFileSync(dbPath)) && before[1].equals(readFileSync(`${dbPath}-wal`)));
});

test('NFR-37: база открыта другой программой — отказ, файлы на месте', { skip: process.platform !== 'win32' && 'открытый файл не даёт переименовать только Windows' }, async (t) => {
  const { root, dbPath, backupDir } = await crashed(t);
  const db = openDb(dbPath);
  try {
    assert.throws(() => restoreBackup(dbPath, backupDir, listBackups(backupDir)[0].name), /не удалось заменить базу/);
    assert.ok(files(root).includes('jobfinder.db-wal'));
  } finally {
    db.close();
  }
  assert.deepEqual(notes(dbPath), ['новое']);
});

test('NFR-37: перенос сорвался на полпути — прежние файлы возвращаются на место', async (t) => {
  const { root, dbPath, backupDir } = await crashed(t);
  const now = Date.now();
  for (let i = 0; i < 10; i++) mkdirSync(join(backupDir, `before-restore-${backupStamp(new Date(now + i * 1000))}.db-wal`));
  assert.throws(() => restoreBackup(dbPath, backupDir, listBackups(backupDir)[0].name), /не удалось заменить базу/);
  assert.deepEqual(files(root), ['jobfinder.db', 'jobfinder.db-wal']);
  assert.deepEqual(notes(dbPath), ['новое']);
});

test('NFR-09, NFR-37: «до восстановления» чистка последних 10 копий не удаляет', async (t) => {
  const { dbPath, backupDir } = await crashed(t);
  restoreBackup(dbPath, backupDir, listBackups(backupDir)[0].name);
  await backupOnStart(dbPath, backupDir, 1);
  const kinds = listBackups(backupDir).map((copy) => copy.beforeRestore);
  assert.equal(kinds.length, 2);
  assert.ok(kinds.includes(true) && kinds.includes(false));
});

test('npm run restore: без номера — список, с номером — восстановление, при запущенном приложении — отказ', async (t) => {
  const { root, dbPath } = await crashed(t);
  const app = createServer((_, response) => response.setHeader('content-type', 'application/json').end('{"app":"job-finder"}')).listen(0, '127.0.0.1');
  await once(app, 'listening');
  const address = app.address();
  assert.ok(address && typeof address === 'object');
  const run = async (...args: string[]) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'scripts', 'restore.ts'), ...args], {
      env: { ...process.env, JOBFINDER_DATA_DIR: root, JOBFINDER_PORT: String(address.port) },
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
    await once(child, 'close');
    return { code: child.exitCode, out };
  };
  assert.match((await run()).out, /^\s*1 — /m, 'список виден и при запущенном приложении');
  const refused = await run('1');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /Выключить/);
  assert.ok(existsSync(`${dbPath}-wal`), 'база не тронута');
  app.close();
  await once(app, 'close');
  assert.equal((await run('7')).code, 1, 'такого номера нет');
  assert.equal((await run('1')).code, 0);
  assert.deepEqual(notes(dbPath), ['старое']);
});
