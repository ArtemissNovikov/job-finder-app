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
  sandboxDir: string;
  webDir: string;
  rulesPath: string;
  profileDir: string;
  legacyProfileDir: string;
  proximityMapPath: string;
  stylePath: string;
  resumePath: string;
  rolePath: string;
  messageRulesPath: string;
  storiesPath: string;
  whisperExe: string;
  whisperModel: string;
  /** Временные записи голоса — удаляются сразу после распознавания (NFR-33). */
  sttDir: string;
  /** Профиль браузера с входом в LinkedIn (ADR 0014): вне папки приложения. */
  linkedinProfileDir: string;
}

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

export function findWhisper(dir: string, pathEnv = '', platform: NodeJS.Platform = process.platform): { exe: string; model: string } {
  const files = filesIn(dir);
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
    webDir: env.JOBFINDER_WEB_DIR ?? join(import.meta.dirname, '..', '..', 'dist', 'web'),
    // Тексты для модели — в папке rules, без фактов о человеке; документы проекта приложение не читает (20, срез 4).
    rulesPath: join(import.meta.dirname, '..', '..', 'rules', 'vacancy.md'),
    proximityMapPath: join(profileDir, 'proximity-map.md'),
    stylePath: join(import.meta.dirname, '..', '..', 'rules', 'messages.md'),
    resumePath: join(profileDir, 'resume.md'),
    storiesPath: join(profileDir, 'stories.md'),
    rolePath: join(profileDir, 'role.json'),
    messageRulesPath: join(profileDir, 'message-rules.json'),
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
