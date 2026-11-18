import { mkdirSync, readdirSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface Config {
  port: number;
  dataDir: string;
  dbPath: string;
  backupDir: string;
  logPath: string;
  /** Пустая папка, из которой запускается `claude -p` (07, ADR 0005). */
  sandboxDir: string;
  webDir: string;
  /** Правила оценки вакансии для модели: памятка анализа и инструкция отсева (rules/vacancy.md; правила — 06). */
  rulesPath: string;
  /** Папка профиля в папке данных: выгрузка карты и историй, резюме текстом, начальные настройки (20, ADR 0008). */
  profileDir: string;
  /** Прежнее место профиля — в репозитории; при запуске файлы переносятся в profileDir (profile.ts — moveLegacyProfile). */
  legacyProfileDir: string;
  /** Выгрузка карты близости; при первом запуске с пустой картой — источник (ADR 0008, пересмотр 2026-11-04). */
  proximityMapPath: string;
  /** Общие правила сообщений для генератора (rules/messages.md; BR-08, 16). */
  stylePath: string;
  resumePath: string;
  /** Начальная роль профиля — загружается один раз, если роль в базе не задана (06 RL-07). */
  rolePath: string;
  /** Начальные «Правила сообщений» — загружаются один раз, если в базе их нет (16 MS-03). */
  messageRulesPath: string;
  storiesPath: string;
  /** Распознавание речи (ADR 0012, П-9): whisper.cpp и модель large-v3-turbo вне репозитория. */
  whisperExe: string;
  whisperModel: string;
  /** Временные записи голоса — удаляются сразу после распознавания (NFR-33). */
  sttDir: string;
  /** Профиль браузера с входом в LinkedIn (ADR 0014): вне папки приложения. */
  linkedinProfileDir: string;
}

/** Файлы в папке и вложенных (до 4 уровней) — без ошибок, если папки нет. */
function filesIn(dir: string, depth = 4): { path: string; name: string; size: number }[] {
  if (depth < 0) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return filesIn(path, depth - 1);
    try {
      return [{ path, name: e.name, size: statSync(path).size }];
    } catch {
      return [];
    }
  });
}

/**
 * whisper.cpp в папке whisper: whisper-cli.exe любой сборки (CPU, CUDA, Vulkan — вызов одинаковый) и модель ggml-*.bin.
 * Модель — large-v3-turbo, если есть (на ней проверено распознавание), иначе самая большая. Ничего нет — прежние пути,
 * по ним проверка установки и журнал скажут, чего не хватает.
 */
export function findWhisper(dir: string, pathEnv = '', platform: NodeJS.Platform = process.platform): { exe: string; model: string } {
  const files = filesIn(dir);
  // Windows — whisper-cli.exe; Mac и Linux — whisper-cli (у старых сборок Homebrew — whisper-cpp).
  const isExe = (name: string) => ['whisper-cli.exe', 'whisper-cli', 'whisper-cpp'].includes(name.toLowerCase());
  let exes = files.filter((f) => isExe(f.name));
  // Нет в папке whisper — ищем в PATH: Homebrew ставит whisper-cli в /opt/homebrew/bin (20, срез 8).
  if (!exes.length) {
    for (const part of pathEnv.split(platform === 'win32' ? ';' : ':').filter(Boolean)) {
      for (const name of platform === 'win32' ? ['whisper-cli.exe'] : ['whisper-cli', 'whisper-cpp']) {
        const path = join(part, name);
        try {
          if (statSync(path).isFile()) exes.push({ path, name, size: 0 });
        } catch {
          // нет такого файла
        }
      }
    }
  }
  const models = files.filter((f) => /^ggml-.*\.bin$/i.test(f.name) && !/silero|vad/i.test(f.name));
  const exe = exes.find((f) => /[\\/]release[\\/]/i.test(f.path)) ?? exes[0];
  const model = models.find((f) => f.name.toLowerCase() === 'ggml-large-v3-turbo.bin') ?? models.sort((a, b) => b.size - a.size)[0];
  return {
    exe: exe?.path ?? (platform === 'win32' ? join(dir, 'bin', 'Release', 'whisper-cli.exe') : join(dir, 'whisper-cli')),
    model: model?.path ?? join(dir, 'models', 'ggml-large-v3-turbo.bin'),
  };
}

/**
 * Папки приложения по системе (20, срез 8): `data` — база, профиль, журнал; `local` — вход LinkedIn и whisper.
 * Windows — %APPDATA% и %LOCALAPPDATA%; macOS — обе в ~/Library/Application Support; прочие — XDG.
 */
export function platformDirs(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): { data: string; local: string } {
  if (platform === 'win32') {
    return {
      data: join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'JobFinder'),
      local: join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'JobFinder'),
    };
  }
  if (platform === 'darwin') {
    const base = join(home, 'Library', 'Application Support', 'JobFinder');
    return { data: base, local: base };
  }
  const base = join(env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'JobFinder');
  return { data: base, local: base };
}

/** Пути без побочных действий — для проверки установки (scripts/doctor.mjs; 20, срез 6). */
export function configPaths(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Config {
  const dirs = platformDirs(env, platform);
  const dataDir = env.JOBFINDER_DATA_DIR ?? dirs.data;
  const profileDir = join(dataDir, 'profile');
  const config: Config = {
    profileDir,
    legacyProfileDir: join(import.meta.dirname, '..', '..', 'docs', 'profile'),
    port: Number(env.JOBFINDER_PORT ?? 47821),
    dataDir,
    dbPath: join(dataDir, 'jobfinder.db'),
    backupDir: join(dataDir, 'backups'),
    logPath: join(dataDir, 'jobfinder.log'),
    sandboxDir: join(dataDir, 'claude-sandbox'),
    // Сквозные тесты раздают сборку для разработки — с предупреждениями React (14 «Тестирование»).
    webDir: env.JOBFINDER_WEB_DIR ?? join(import.meta.dirname, '..', '..', 'dist', 'web'),
    // Тексты для модели — в папке rules, без фактов о человеке; документы проекта приложение не читает (20, срез 4).
    rulesPath: join(import.meta.dirname, '..', '..', 'rules', 'vacancy.md'),
    proximityMapPath: join(profileDir, 'proximity-map.md'),
    stylePath: join(import.meta.dirname, '..', '..', 'rules', 'messages.md'),
    // Резюме и список историй — только для сообщений (ADR 0008, 2026-10-29).
    resumePath: join(profileDir, 'resume.md'),
    storiesPath: join(profileDir, 'stories.md'),
    rolePath: join(profileDir, 'role.json'),
    messageRulesPath: join(profileDir, 'message-rules.json'),
    // Любая сборка whisper.cpp и любая модель в папке whisper (20, срез 7): находим сами, переменные — сильнее.
    whisperExe: env.JOBFINDER_WHISPER_EXE ?? findWhisper(join(dirs.local, 'whisper'), env.PATH).exe,
    whisperModel: env.JOBFINDER_WHISPER_MODEL ?? findWhisper(join(dirs.local, 'whisper'), env.PATH).model,
    sttDir: join(dataDir, 'stt'),
    linkedinProfileDir: join(dirs.local, 'linkedin-profile'),
  };
  return config;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = configPaths(env);
  for (const dir of [config.dataDir, config.profileDir, config.backupDir, config.sandboxDir, config.sttDir]) {
    mkdirSync(dir, { recursive: true });
  }
  return config;
}
