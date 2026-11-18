import { spawn } from 'node:child_process';
import type { Db } from './db.ts';
import { getSetting, setSetting } from './repo.ts';

// Секреты (ключ hirify) — только этому пользователю на этом компьютере (NFR-10, 14 «Секреты»):
// - Windows: в базе, зашифрованные DPAPI под текущим пользователем. Открытый текст — PowerShell через stdin
//   (в base64 — без проблем с кодировкой консоли), не через аргументы.
// - macOS: в Связке ключей входа (20, срез 8), в базе — только отметка, что ключ есть. Запись — командой `security -i`
//   со stdin: секрет не попадает в аргументы процесса, которые видны другим программам.

const PROTECT = `
Add-Type -AssemblyName System.Security
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
[Console]::Out.Write([Convert]::ToBase64String($protected))
`;

const UNPROTECT = `
Add-Type -AssemblyName System.Security
$protected = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, 'CurrentUser')
[Console]::Out.Write([Convert]::ToBase64String($bytes))
`;

/** Имя записи в Связке ключей; учётная запись — имя секрета («hirify»). */
export const KEYCHAIN_SERVICE = 'Job Finder';
/** Отметка в базе: сам ключ — в Связке ключей. */
const KEYCHAIN_MARK = 'keychain:v1';

function run(command: string, args: string[], input: string, label: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`${label}: ${stderr.trim() || code}`))));
    child.stdin.end(input, 'utf8');
  });
}

const powershell = (script: string, input: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], input, 'DPAPI');

/** Команда записи для `security -i`: значение — base64, без кавычек и спецсимволов внутри. */
export function keychainAddScript(name: string, value: string): string {
  if (!/^[\w.-]+$/.test(name)) throw new Error(`недопустимое имя секрета: ${name}`);
  return `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${name}" -w "${Buffer.from(value, 'utf8').toString('base64')}"\n`;
}

/** Ответ `security find-generic-password -w`: последняя строка base64 — сохранённое значение. */
export function keychainValue(stdout: string): string | null {
  const line = stdout
    .replace(/security>\s*/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9+/]+=*$/.test(l))
    .at(-1);
  return line ? Buffer.from(line, 'base64').toString('utf8') : null;
}

const key = (name: string) => `secret:${name}`;

function unsupported(): never {
  throw new Error('ключи хранятся только на Windows и macOS');
}

export async function saveSecret(db: Db, name: string, value: string): Promise<void> {
  if (process.platform === 'win32') {
    setSetting(db, key(name), await powershell(PROTECT, Buffer.from(value, 'utf8').toString('base64')));
  } else if (process.platform === 'darwin') {
    await run('security', ['-i'], keychainAddScript(name, value), 'Связка ключей');
    setSetting(db, key(name), KEYCHAIN_MARK);
  } else unsupported();
}

export function deleteSecret(db: Db, name: string): void {
  if (process.platform === 'darwin' && getSetting<string>(db, key(name)) === KEYCHAIN_MARK) {
    // Запись в Связке ключей убирается в фоне; отметка в базе — сразу: ключа для приложения больше нет.
    run('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', name], '', 'Связка ключей').catch(() => undefined);
  }
  setSetting(db, key(name), undefined);
}

export function hasSecret(db: Db, name: string): boolean {
  return getSetting<string>(db, key(name)) !== undefined;
}

export async function readSecret(db: Db, name: string): Promise<string | null> {
  const stored = getSetting<string>(db, key(name));
  if (!stored) return null;
  if (stored === KEYCHAIN_MARK) {
    if (process.platform !== 'darwin') return null;
    return keychainValue(await run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', name, '-w'], '', 'Связка ключей'));
  }
  if (process.platform !== 'win32') unsupported();
  return Buffer.from(await powershell(UNPROTECT, stored), 'base64').toString('utf8');
}
