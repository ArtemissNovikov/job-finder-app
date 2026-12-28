import { configPaths } from '../src/server/config.ts';
import { NewerDatabaseError } from '../src/server/db.ts';
import { isAppRunning } from '../src/server/health.ts';
import { RestoreError, listBackups, restoreBackup } from '../src/server/restore.ts';
import type { BackupKind } from '../src/server/restore.ts';

const { dbPath, backupDir, port } = configPaths();
const copies = listBackups(backupDir);
const KIND_LABEL: Record<BackupKind, string> = { start: '', 'before-update': ' — до обновления приложения', 'before-restore': ' — то, что было перед восстановлением' };
const describe = (copy: (typeof copies)[number]) => copy.at.toLocaleString('ru-RU') + KIND_LABEL[copy.kind];

async function restore(choice: string): Promise<void> {
  const copy = copies[Number(choice) - 1];
  if (!copy) throw new RestoreError(`копии с номером «${choice}» нет`);
  if (await isAppRunning(port)) throw new RestoreError('приложение запущено — нажмите в нём «Выключить» и повторите');
  restoreBackup(dbPath, backupDir, copy.name);
  console.log(`Готово: база от ${describe(copy)}.`);
  console.log('Прежняя база не удалена — она в этом же списке, её можно вернуть так же. Запустите приложение ярлыком.');
}

const choice = process.argv[2];
if (choice === undefined) {
  console.log(copies.length ? 'Копии базы, новые сверху:\n' : `Копий базы нет: ${backupDir}`);
  copies.forEach((copy, i) => console.log(`  ${i + 1} — ${describe(copy)}`));
  if (copies.length) console.log('\nВыключите приложение и выберите копию по номеру, например: npm run restore 1');
} else {
  try {
    await restore(choice);
  } catch (error) {
    if (!(error instanceof RestoreError || error instanceof NewerDatabaseError)) throw error;
    console.error(`Не восстановлено: ${error.message}.`);
    process.exitCode = 1;
  }
}
