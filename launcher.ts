import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { configPaths } from './src/server/config.ts';

// Лаунчер для ярлыка (NFR-25, ADR 0010): если приложение уже запущено — просто открыть браузер,
// иначе запустить сервер отдельным процессом без окна, дождаться готовности и открыть браузер.

const port = Number(process.env.JOBFINDER_PORT ?? 47821);
const url = `http://127.0.0.1:${port}`;

async function isUp(): Promise<boolean> {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
    const body = (await response.json()) as { app?: string };
    return body.app === 'job-finder';
  } catch {
    return false;
  }
}

function openBrowser(): void {
  const child =
    process.platform === 'win32'
      ? spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.unref();
}

// macOS (20, срез 8): у программы, запущенной из Finder, PATH короткий — сервер не нашёл бы claude и whisper-cli.
if (process.platform !== 'win32') {
  const extra = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  process.env.PATH = [...extra, ...(process.env.PATH ?? '').split(':').filter((p) => p && !extra.includes(p))].join(':');
}

if (!(await isUp())) {
  // Интерфейс собирается при каждом запуске сервера: сборка всегда той же версии, что и сервер.
  // Макет и сквозные тесты собирают свой интерфейс в свои папки и рабочую сборку не трогают.
  process.chdir(import.meta.dirname);
  try {
    const { build } = await import('vite');
    await build({ logLevel: 'warn' });
  } catch (error) {
    console.error('Интерфейс не собран, запускаю с прежней сборкой:', error);
  }
  const server = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'src', 'server', 'main.ts')],
    { cwd: import.meta.dirname, detached: true, stdio: 'ignore', windowsHide: true },
  );
  server.unref();
  const deadline = Date.now() + 15_000;
  while (!(await isUp())) {
    if (Date.now() > deadline) {
      console.error(`Сервер не ответил за 15 с. Журнал: ${configPaths().logPath}`);
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}
openBrowser();
