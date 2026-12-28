import { closeBrowser } from './resume-pdf.ts';
import { loadConfig } from './config.ts';
import { backupOnStart, closeDb, migrate, openDb } from './db.ts';
import type { Db } from './db.ts';
import { initLog, log } from './log.ts';
import { buildApp } from './app.ts';
import { Worker } from './worker.ts';
import { createSources, loadSources } from './sources/registry.ts';
import { cleanSystemPrompts, createClaudeAnalyzer, setCallRecorder, stopCalls } from './analysis/claude.ts';
import { createPrefilter } from './analysis/prefilter.ts';
import { createTitleScreen } from './analysis/title-screen.ts';
import { recordCall } from './repo.ts';
import { sweepIgnored } from './applications.ts';
import { moveLegacyProfile, seedProfile } from './profile.ts';
import { seedMessageRules, seedRole } from './role.ts';
import { sttMissing } from './stt.ts';
import { restoreInterrupted } from './tasks.ts';

const config = loadConfig();
initLog(config.logPath);
log('info', `запуск, данные: ${config.dataDir}`);
const sttProblem = sttMissing({ exe: config.whisperExe, model: config.whisperModel });
log(sttProblem ? 'warn' : 'info', `распознавание речи: ${sttProblem ?? `готово (${config.whisperExe})`}`);

const failStart = (what: string, error: unknown): never => {
  log('error', `${what}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
};

async function prepareDatabase(): Promise<Db> {
  const backupPath = await backupOnStart(config.dbPath, config.backupDir);
  if (backupPath) log('info', `бэкап базы: ${backupPath}`);
  const opened = openDb(config.dbPath);
  migrate(opened);
  return opened;
}

const db = await prepareDatabase().catch((error: unknown) => failStart('база не открылась', error));
const leftovers = cleanSystemPrompts(config.dataDir);
if (leftovers) log('info', `убраны старые файлы инструкций Claude: ${leftovers}`);

const interrupted = restoreInterrupted(db);
if (interrupted) log('info', `прервано закрытием приложения: ${interrupted}`);

setCallRecorder((call) => recordCall(db, call));
if (!process.env.JOBFINDER_DATA_DIR) for (const name of moveLegacyProfile(config)) log('info', `профиль перенесён в папку данных: ${name}`);
for (const seeded of seedProfile(db, config)) log('info', `профиль загружен из файла: ${seeded}`);
if (seedRole(db, config.rolePath)) log('info', 'роль загружена из файла');
if (seedMessageRules(db, config.messageRulesPath)) log('info', 'правила сообщений загружены из файла');

const sources = process.env.JOBFINDER_SOURCES ? await loadSources(process.env.JOBFINDER_SOURCES, db) : createSources(db);
const worker = new Worker(db, {
  analyzer: createClaudeAnalyzer({ db, sandboxDir: config.sandboxDir, rulesPath: config.rulesPath }),
  prefilter: createPrefilter({ sandboxDir: config.sandboxDir, rulesPath: config.rulesPath }),
  sourceFlags: Object.fromEntries(sources.map((s) => [s.id, { prefilter: s.prefilter }])),
});

const titleScreen = createTitleScreen({ sandboxDir: config.sandboxDir, rulesPath: config.rulesPath });

async function stop(): Promise<void> {
  log('info', 'остановка');
  worker.stop();
  await closeBrowser();
  await app.close().catch(() => undefined);
  closeDb(db);
  stopCalls();
  process.exit(0);
}
const shutdown = (): void => {
  stop().catch((error) => log('error', 'остановка: сбой', error));
};

const app = buildApp({
  db,
  worker,
  sources,
  titleScreen,
  webDir: config.webDir,
  proximityMapPath: config.proximityMapPath,
  stylePath: config.stylePath,
  resumePath: config.resumePath,
  storiesPath: config.storiesPath,
  profileDir: config.profileDir,
  sandboxDir: config.sandboxDir,
  dataDir: config.dataDir,
  whisper: { exe: config.whisperExe, model: config.whisperModel, dir: config.sttDir },
  selfUrl: `http://127.0.0.1:${config.port}`,
  onShutdown: shutdown,
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (error) => log('error', 'необработанная ошибка', error));
process.on('unhandledRejection', (error) => log('error', 'необработанный отказ промиса', error));

try {
  await app.listen({ host: '127.0.0.1', port: config.port });
} catch (error) {
  failStart(`не удалось занять порт ${config.port}`, error);
}
worker.start();
const sweep = () => {
  const n = sweepIgnored(db);
  if (n) log('info', `статус «Игнор»: ${n}`);
};
sweep();
setInterval(sweep, 60 * 60 * 1000).unref();
log('info', `слушаю http://127.0.0.1:${config.port}`);
