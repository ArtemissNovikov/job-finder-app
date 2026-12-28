import { appendFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';

let logPath: string | null = null;

export function initLog(path: string): void {
  logPath = path;
}

function traceOf(error: NodeJS.ErrnoException & { dest?: unknown }): string {
  return [error.path, error.dest].reduce<string>((trace, path) => (typeof path === 'string' && path ? trace.replaceAll(path, '<файл>') : trace), error.stack ?? error.message);
}

function withoutHome(line: string): string {
  const folders = [tmpdir(), homedir()].flatMap((path) => {
    const slashed = path.replaceAll('\\', '/');
    return [path, path.replaceAll('\\', '\\\\'), slashed, encodeURI(slashed)];
  });
  return line.replace(new RegExp(folders.map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi'), '~');
}

export function log(level: 'info' | 'warn' | 'error', message: string, extra?: unknown): void {
  const line = withoutHome(`${new Date().toISOString()} ${level.toUpperCase()} ${message}${
    extra === undefined ? '' : ' ' + (extra instanceof Error ? traceOf(extra) : JSON.stringify(extra))
  }\n`);
  if (logPath) {
    try {
      appendFileSync(logPath, line, 'utf8');
    } catch {
      // журнал не должен ронять приложение
    }
  }
  if (process.stdout.isTTY) process.stdout.write(line);
}
