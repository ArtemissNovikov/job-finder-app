// Ярлык запуска (NFR-25): npm run shortcut.
// Windows — «Job Finder.lnk» на рабочем столе (create-shortcut.ps1).
// macOS — приложение «Job Finder.app» в ~/Applications и копия на рабочем столе (osacompile, встроен в macOS; 20, срез 8).
// Пути к node и лаунчеру прописываются абсолютные: у программы, запущенной из Finder, короткий PATH.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Строка в одинарных кавычках для sh.
 * @param {string} s */
export const shQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
/** Строка в двойных кавычках для AppleScript.
 * @param {string} s */
export const asQuote = (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** AppleScript приложения: запустить лаунчер; вывод — в никуда, иначе Finder ждёт его.
 * @param {string} node
 * @param {string} launcher */
export function appleScript(node, launcher) {
  return `do shell script ${asQuote(`${shQuote(node)} ${shQuote(launcher)} > /dev/null 2>&1`)}`;
}

function main() {
  if (process.platform === 'win32') {
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(ROOT, 'scripts', 'create-shortcut.ps1')], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  if (process.platform !== 'darwin') {
    console.error('Ярлык делается только на Windows и macOS. Запуск вручную: node launcher.ts');
    process.exit(1);
  }
  const apps = join(homedir(), 'Applications');
  const app = join(apps, 'Job Finder.app');
  const desktop = join(homedir(), 'Desktop', 'Job Finder.app');
  mkdirSync(apps, { recursive: true });
  rmSync(app, { recursive: true, force: true });
  const r = spawnSync('osacompile', ['-o', app, '-e', appleScript(process.execPath, join(ROOT, 'launcher.ts'))], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('osacompile не собрал приложение.');
    process.exit(1);
  }
  rmSync(desktop, { recursive: true, force: true });
  cpSync(app, desktop, { recursive: true });
  console.log(`Приложение создано: ${app}`);
  console.log(`Копия на рабочем столе: ${desktop}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
