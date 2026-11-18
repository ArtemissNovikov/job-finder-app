import { closeBrowser } from './resume-pdf.ts';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.ts';
import { backupOnStart, migrate, openDb } from './db.ts';
import { initLog, log } from './log.ts';
import { buildApp } from './app.ts';
import { Worker } from './worker.ts';
import { createSources } from './sources/registry.ts';
import { createClaudeAnalyzer, setCallRecorder } from './analysis/claude.ts';
import { createPrefilter } from './analysis/prefilter.ts';
import { recordCall } from './usage.ts';
import { sweepIgnored } from './applications.ts';
import { moveLegacyProfile, seedProfile } from './profile.ts';
import { seedMessageRules, seedRole } from './role.ts';
import { sttMissing } from './stt.ts';

const config = loadConfig();
initLog(config.logPath);
log('info', `запуск, данные: ${config.dataDir}`);
// ADR 0012: что видит процесс для голоса — в журнале с самого старта.
const sttProblem = sttMissing({ exe: config.whisperExe, model: config.whisperModel });
log(sttProblem ? 'warn' : 'info', `распознавание речи: ${sttProblem ?? `готово (${config.whisperExe})`}`);

const backupPath = await backupOnStart(config.dbPath, config.backupDir);
if (backupPath) log('info', `бэкап базы: ${backupPath}`);

const db = openDb(config.dbPath);
migrate(db);
// Учёт расхода каждого вызова Claude (П-5).
setCallRecorder((call) => recordCall(db, call));
// Профиль — в папке данных, не в репозитории (20): файлы из прежнего места переносятся один раз.
// Только в рабочую папку данных: в макет и тесты (своя JOBFINDER_DATA_DIR) профиль владельца не попадает.
if (!process.env.JOBFINDER_DATA_DIR) for (const name of moveLegacyProfile(config)) log('info', `профиль перенесён в папку данных: ${name}`);
// Мастер карты и историй — база (ADR 0008, пересмотр 2026-11-04): при первом запуске — из файлов папки профиля.
for (const seeded of seedProfile(db, config)) log('info', `профиль загружен из файла: ${seeded}`);
// Роль — данные профиля (06 раздел 6b): не задана в базе — один раз из файла папки профиля.
if (seedRole(db, config.rolePath)) log('info', 'роль загружена из файла');
if (seedMessageRules(db, config.messageRulesPath)) log('info', 'правила сообщений загружены из файла');

// Макет (13) подставляет свои источники — без сети и браузера.
const sources = process.env.JOBFINDER_SOURCES
  ? ((await import(pathToFileURL(process.env.JOBFINDER_SOURCES).href)) as { createSources: typeof createSources }).createSources(db)
  : createSources(db);
const worker = new Worker(db, {
  analyzer: createClaudeAnalyzer({ db, sandboxDir: config.sandboxDir, rulesPath: config.rulesPath }),
  // 06 раздел 9 и GR-01: отсев и пометка грейда — по флагам модуля источника.
  prefilter: createPrefilter({ sandboxDir: config.sandboxDir, rulesPath: config.rulesPath }),
  sourceFlags: Object.fromEntries(sources.map((s) => [s.id, { prefilter: s.prefilter, gradeUnfiltered: s.gradeUnfiltered }])),
});

const shutdown = async () => {
  log('info', 'остановка');
  worker.stop();
  await closeBrowser();
  await app.close().catch(() => undefined);
  db.close();
  process.exit(0);
};

const app = buildApp({
  db,
  worker,
  sources,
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
  // Только локальный адрес (NFR-02).
  await app.listen({ host: '127.0.0.1', port: config.port });
} catch (error) {
  log('error', `не удалось занять порт ${config.port}`, error);
  process.exit(1);
}
worker.start();
// «Игнор» через 14 дней без ответа (CR-07): при запуске и раз в час, пока приложение открыто (NFR-03).
const sweep = () => {
  const n = sweepIgnored(db);
  if (n) log('info', `статус «Игнор»: ${n}`);
};
sweep();
setInterval(sweep, 60 * 60 * 1000).unref();
log('info', `слушаю http://127.0.0.1:${config.port}`);
