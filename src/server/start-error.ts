import { existsSync, readFileSync } from 'node:fs';

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function lastStartError(logPath: string): string | null {
  if (!existsSync(logPath)) return null;
  const lines = readFileSync(logPath, 'utf8').split('\n');
  const started = lines.findLastIndex((line) => / INFO запуск, данные: /.test(line));
  const errors = lines.slice(started + 1).flatMap((line) => /^\S+ ERROR (.+)$/.exec(line)?.[1] ?? []);
  return errors.at(-1) ?? null;
}

export function startErrorPage(logPath: string): string {
  const reason = lastStartError(logPath);
  return `<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<title>Job Finder не запустился</title>
<style>body { font: 16px/1.5 system-ui, sans-serif; max-width: 640px; margin: 80px auto; padding: 0 20px; }</style>
<h1>Job Finder не запустился</h1>
<p>${escape(reason ?? 'причина не записана')}</p>
<p>Проверка установки — в папке приложения: <code>npm run doctor</code>. Журнал: <code>${escape(logPath)}</code></p>
</html>
`;
}
