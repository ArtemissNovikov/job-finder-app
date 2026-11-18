import { spawn } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { log } from './log.ts';

// Распознавание речи для чата агента настройки (ADR 0012, NFR-33): whisper.cpp на видеокарте соискателя,
// модель large-v3-turbo. Голос в сеть не уходит; запись удаляется сразу после распознавания.
// Интерфейс присылает WAV 16 кГц моно — whisper-cli читает его без ffmpeg; длинную запись он режет сам.

export interface SttOptions {
  exe: string;
  model: string;
  dir: string;
  timeoutMs?: number;
}

export type SttResult = { kind: 'ok'; text: string } | { kind: 'error'; message: string };

/** Чего не хватает для распознавания — с путём, который проверялся; null — всё на месте. */
export function sttMissing(options: Pick<SttOptions, 'exe' | 'model'>): string | null {
  if (!existsSync(options.exe)) return `нет программы ${options.exe}`;
  if (!existsSync(options.model)) return `нет модели ${options.model}`;
  return null;
}

/** Пометки Whisper вместо речи: «[BLANK_AUDIO]», «(музыка)» — это не текст соискателя. */
export function cleanTranscript(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/\[[^\]]*\]|\([^)]*(музык|music|шум|noise|silence|тишин)[^)]*\)/gi, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Подсказка Whisper — английские слова и названия (всё, что латиницей) из карты и историй (ADR 0012),
 * чаще встречающиеся — первыми. Длина подсказки у Whisper ограничена (~224 токена) — берём до 600 символов.
 */
export function termHints(...texts: string[]): string {
  const counts = new Map<string, number>();
  for (const text of texts) {
    for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9]*(?:[-.+#/][A-Za-z0-9]+)*\+*/g)) {
      const term = match[0];
      if (term.length < 2 || /^(the|and|or|of|to|in|on|for|with|a|an|is|by|vs)$/i.test(term)) continue;
      counts.set(term, (counts.get(term) ?? 0) + 1);
    }
  }
  const terms = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  const picked: string[] = [];
  let length = 0;
  for (const term of terms) {
    if (length + term.length + 2 > 600) break;
    picked.push(term);
    length += term.length + 2;
  }
  return picked.join(', ');
}

export function transcribe(options: SttOptions, wav: Buffer, prompt: string): Promise<SttResult> {
  const missing = sttMissing(options);
  if (missing) {
    log('warn', `распознавание речи: ${missing}`);
    return Promise.resolve({ kind: 'error', message: `распознавание речи не установлено: ${missing}` });
  }
  const file = join(options.dir, `${randomUUID()}.wav`);
  writeFileSync(file, wav);
  const args = ['-m', options.model, '-f', file, '-l', 'ru', '-nt', '-np'];
  if (prompt) args.push('--prompt', prompt);
  return new Promise<SttResult>((resolve) => {
    const done = (result: SttResult) => {
      rmSync(file, { force: true });
      resolve(result);
    };
    const child = spawn(options.exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 180_000);
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ kind: 'error', message: `не удалось запустить распознавание: ${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return done({ kind: 'error', message: `распознавание завершилось с кодом ${code}: ${stderr.trim().slice(-300)}` });
      const text = cleanTranscript(stdout);
      done(text ? { kind: 'ok', text } : { kind: 'error', message: 'ничего не расслышал — скажите ещё раз' });
    });
  });
}
