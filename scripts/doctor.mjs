// Проверка установки (README, «Установка»; 11 NFR-26; 20 — срез 6): что нужно приложению на этом компьютере и чего не хватает.
// Запуск: npm run doctor. Ничего не создаёт и не меняет; почту и организацию входа Claude не печатает.
// Файл — .mjs, а не .ts: он должен запуститься и на старом Node, чтобы сказать, что Node старый.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TIMEOUT_MS = 20_000;

/** ok — есть; warn — нет необязательного; fail — без этого приложение не работает.
 * @typedef {'ok' | 'warn' | 'fail'} Level */
/** @type {{ level: Level, title: string, detail: string, fix?: string | null }[]} */
const results = [];

/** @type {(level: Level, title: string, detail: string, fix?: string | null) => void} */
const report = (level, title, detail, fix) => results.push({ level, title, detail, fix });

/** @type {(command: string, args: string[], env?: NodeJS.ProcessEnv) => { error?: Error, status: number | null, stdout: string, stderr: string }} */
const run = (command, args, env) => {
  const out = spawnSync(command, args, { encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true, env });
  return { error: out.error, status: out.status, stdout: (out.stdout ?? '').trim(), stderr: (out.stderr ?? '').trim() };
};

/** Не JSON или не объект (старая версия CLI, ошибка) — null.
 * @type {(json: string) => Record<string, unknown> | null} */
const readObject = (json) => {
  try {
    /** @type {unknown} */
    const value = JSON.parse(json);
    return value && typeof value === 'object' ? { ...value } : null;
  } catch {
    return null;
  }
};

// 0. Windows: приложение работает только на Windows (20, 2b).
if (process.platform === 'darwin') {
  // Проверялось на Apple Silicon; Intel работает, но голос там медленный.
  report(process.arch === 'arm64' ? 'ok' : 'warn', 'Система', process.arch === 'arm64' ? 'macOS, Apple Silicon' : 'macOS на Intel — приложение работает, но проверялось на Apple Silicon; голос будет медленным', null);
} else if (process.platform !== 'win32') {
  report('fail', 'Система', `${process.platform} — приложение работает на Windows 10 и 11 и на macOS`, 'Поставить его на этот компьютер нельзя.');
}

// 1. Node: сервер — TypeScript без сборки, нужен Node 24 (ADR 0010).
const nodeMajor = Number(process.versions.node.split('.')[0]);
const nodeOk = nodeMajor >= 24;
report(nodeOk ? 'ok' : 'fail', 'Node.js', process.versions.node, nodeOk ? null : process.platform === 'darwin' ? 'brew install node@24 или установщик с nodejs.org; затем новое окно терминала.' : 'Установите Node.js 24 LTS с nodejs.org и откройте новое окно терминала.');

// 1a. Git — для обновлений (git pull); приложению самому не нужен.
const gitVersion = run('git', ['--version']);
report(gitVersion.error ? 'warn' : 'ok', 'Git', gitVersion.error ? 'нет — обновления через git pull не получить' : gitVersion.stdout.replace(/^git version\s*/, ''), gitVersion.error ? 'winget install Git.Git или установщик с git-scm.com' : null);

// 2. Зависимости.
const deps = ['fastify', 'react', 'vite', '@playwright/test'].filter((name) => !existsSync(join(ROOT, 'node_modules', name, 'package.json')));
report(deps.length ? 'fail' : 'ok', 'Зависимости', deps.length ? `не установлены: ${deps.join(', ')}` : 'установлены', deps.length ? 'В папке приложения: npm install' : null);

const canImport = nodeOk && !deps.length;

// 3. Claude Code — с тем же окружением, что у приложения: ключи API ему не передаются (07).
let env = process.env;
if (canImport) env = (await import('../src/server/analysis/claude.ts')).cleanEnv();
const version = run('claude', ['--version'], env);
let claudeFound = false;
if (version.error) {
  const where = process.platform === 'win32' ? run('where', ['claude']).stdout : '';
  const npmOnly = /\.cmd\s*$/im.test(where) && !/\.exe\s*$/im.test(where);
  report(
    'fail',
    'Claude Code',
    npmOnly ? 'найден только claude.cmd (установка через npm) — приложение запускает claude.exe' : 'нет команды claude',
    process.platform === 'darwin'
      ? 'Установите Claude Code: curl -fsSL https://claude.ai/install.sh | bash — и откройте новое окно терминала.'
      : 'Установите Claude Code по инструкции code.claude.com/docs/en/setup (установщик для Windows) и откройте новое окно терминала.',
  );
} else {
  claudeFound = true;
  report('ok', 'Claude Code', version.stdout.split('\n')[0]);
}

// 4. Вход в Claude — подпиской (Pro или Max): анализ идёт из лимита подписки, а не с оплаты по API.
if (claudeFound) {
  const status = run('claude', ['auth', 'status'], env);
  const auth = readObject(status.stdout);
  if (!auth) report('fail', 'Вход в Claude', 'не удалось прочитать claude auth status', 'Обновите Claude Code (claude update) и войдите: claude auth login');
  else if (!auth.loggedIn) report('fail', 'Вход в Claude', 'не выполнен', 'В терминале: claude auth login — войдите своей подпиской Claude.');
  else if (auth.authMethod !== 'claude.ai') report('fail', 'Вход в Claude', `вход не подпиской (${String(auth.authMethod)})`, 'Приложению нужен вход подпиской Pro или Max: claude auth logout, затем claude auth login.');
  else report('ok', 'Вход в Claude', `подписка${typeof auth.subscriptionType === 'string' ? ` ${auth.subscriptionType}` : ''}`);
}
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
  if (process.env[name]) report('warn', `Переменная ${name}`, 'задана', 'Приложение её не передаёт, но claude в терминале будет списывать деньги с оплаты по API. Лучше удалить её из переменных среды Windows.');
}

if (canImport) {
  const { firefox, chromium } = await import('@playwright/test');
  // 5. Браузер для LinkedIn (ADR 0014): Firefox Playwright.
  const ff = existsSync(firefox.executablePath());
  report(ff ? 'ok' : 'warn', 'Браузер для LinkedIn', ff ? 'Firefox Playwright установлен' : 'нет Firefox Playwright — LinkedIn не соберётся', ff ? null : 'В папке приложения: npx playwright install firefox');

  // 6. PDF резюме (ADR 0015): установленный Google Chrome, иначе Chromium Playwright.
  const local = process.env.LOCALAPPDATA ?? '';
  const chromePaths =
    process.platform === 'darwin'
      ? ['/Applications', join(homedir(), 'Applications')].map((dir) => join(dir, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'))
      : [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], local].flatMap((dir) => (dir ? [join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []));
  const chrome = chromePaths.some((p) => existsSync(p));
  const chromiumOk = existsSync(chromium.executablePath());
  report(
    chrome || chromiumOk ? 'ok' : 'warn',
    'Браузер для PDF резюме',
    chrome ? 'Google Chrome' : chromiumOk ? 'Chromium Playwright' : 'нет ни Google Chrome, ни Chromium Playwright — «Скачать PDF» не сработает',
    chrome || chromiumOk ? null : 'Установите Google Chrome или в папке приложения: npx playwright install chromium',
  );

  // 6a. Отрисовка страницы PDF — для подбора оформления по файлу резюме (08 ON-08); ставится с npm install.
  let canvas = true;
  try {
    await import('@napi-rs/canvas');
  } catch {
    canvas = false;
  }
  report(canvas ? 'ok' : 'warn', 'Оформление по PDF резюме', canvas ? 'страница PDF рисуется' : 'нет @napi-rs/canvas — оформление по файлу резюме не предложится', canvas ? null : 'В папке приложения: npm install; не помогло — npm install @napi-rs/canvas');

  // 7. Голос (ADR 0012) — необязательно.
  const { configPaths } = await import('../src/server/config.ts');
  const { sttMissing } = await import('../src/server/stt.ts');
  const config = configPaths();
  const stt = sttMissing({ exe: config.whisperExe, model: config.whisperModel });
  const modelName = config.whisperModel.split(/[\\/]/).pop();
  report(stt ? 'warn' : 'ok', 'Голосовой ввод (необязательно)', stt ?? `whisper.cpp, модель ${modelName}`, stt ? 'Без него агенту пишут текстом. Установка — README, «Голосовой ввод».' : null);

  // 8. Приложение и порт.
  const url = `http://127.0.0.1:${config.port}/api/health`;
  try {
    /** @type {unknown} */
    const body = await fetch(url, { signal: AbortSignal.timeout(2000) }).then((r) => r.json());
    if (body && typeof body === 'object' && 'app' in body && body.app === 'job-finder') report('ok', 'Приложение', `запущено, порт ${config.port}`);
    else report('fail', 'Порт', `${config.port} занят другой программой`, 'Закройте её или задайте другой порт переменной JOBFINDER_PORT.');
  } catch (error) {
    const cause = error instanceof Error ? error.cause : null;
    const refused = cause instanceof Error && 'code' in cause && cause.code === 'ECONNREFUSED';
    if (refused) report('ok', 'Приложение', `не запущено, порт ${config.port} свободен`);
    else report('fail', 'Порт', `${config.port}: ответ не от Job Finder`, 'Закройте программу на этом порту или задайте другой порт переменной JOBFINDER_PORT.');
  }

  // 9. Данные.
  report('ok', 'Папка данных', existsSync(config.dataDir) ? config.dataDir : `${config.dataDir} — появится при первом запуске`);
  const { databaseReport } = await import('../src/server/db-check.ts');
  results.push({ title: 'База', ...databaseReport() });
}

// 10. Ярлык (NFR-25).
if (process.platform === 'win32') {
  const desktop = run('powershell', ['-NoProfile', '-Command', "[Environment]::GetFolderPath('Desktop')"]).stdout;
  const lnk = desktop ? join(desktop, 'Job Finder.lnk') : null;
  const has = !!lnk && existsSync(lnk);
  report(has ? 'ok' : 'warn', 'Ярлык на рабочем столе', has ? 'есть' : 'нет', has ? null : 'В папке приложения: npm run shortcut');
} else if (process.platform === 'darwin') {
  const has = existsSync(join(homedir(), 'Applications', 'Job Finder.app'));
  report(has ? 'ok' : 'warn', 'Приложение «Job Finder»', has ? 'есть в «Программах»' : 'нет', has ? null : 'В папке приложения: npm run shortcut');
}

const MARK = { ok: '✓', warn: '!', fail: '✗' };
console.log('\nПроверка установки Job Finder\n');
for (const r of results) {
  console.log(`${MARK[r.level]} ${r.title}: ${r.detail}`);
  if (r.fix) console.log(`    → ${r.fix}`);
}
const fails = results.filter((r) => r.level === 'fail').length;
const warns = results.filter((r) => r.level === 'warn').length;
console.log(
  fails
    ? `\nНе хватает обязательного: ${fails}. Исправьте пункты с ✗ и запустите проверку снова.`
    : `\nВсё обязательное на месте${warns ? `; необязательного не хватает: ${warns} (!)` : ''}. Запуск — ярлыком «Job Finder».`,
);
process.exitCode = fails ? 1 : 0;
