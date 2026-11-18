import { appendFileSync } from 'node:fs';

// Журнал запусков и ошибок (NFR-17): одна строка на событие.

let logPath: string | null = null;

export function initLog(path: string): void {
  logPath = path;
}

export function log(level: 'info' | 'warn' | 'error', message: string, extra?: unknown): void {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}${
    extra === undefined ? '' : ' ' + (extra instanceof Error ? extra.stack ?? extra.message : JSON.stringify(extra))
  }\n`;
  if (logPath) {
    try {
      appendFileSync(logPath, line, 'utf8');
    } catch {
      // журнал не должен ронять приложение
    }
  }
  if (process.stdout.isTTY) process.stdout.write(line);
}
