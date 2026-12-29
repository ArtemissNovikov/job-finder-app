// Установка у другого человека.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findWhisper } from '../src/server/config.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';

test('у нового профиля ни один источник не включён — hirify необязателен', () => {
  assert.deepEqual(DEFAULT_SETTINGS.enabledSources, []);
  assert.deepEqual(DEFAULT_SETTINGS.filters, []);
});

test('у нового профиля — не больше 50 вакансий за окно', () => {
  assert.equal(DEFAULT_SETTINGS.perWindowCap, 50);
});

test('у нового профиля дешёвое делает дешёвая модель: отбор — Haiku, анализ, резюме и поиск людей — Sonnet, а не Opus; за проверку — не больше 50 вакансий и не старше 14 дней', () => {
  const s = DEFAULT_SETTINGS;
  assert.deepEqual(
    {
      отбор: [s.prefilterModel, s.prefilterEffort], анализ: [s.claudeModel, s.claudeEffort], резюме: [s.resumeModel, s.resumeEffort], 'поиск людей': [s.contactSearchModel, s.contactSearchEffort],
      письма: [s.messageModel, s.messageEffort], агент: [s.agentModel, s.agentEffort],
    },
    {
      отбор: ['haiku', 'low'], анализ: ['sonnet', 'medium'], резюме: ['sonnet', 'medium'], 'поиск людей': ['sonnet', 'medium'],
      письма: ['opus', 'medium'], агент: ['opus', 'medium'],
    },
  );
  assert.deepEqual([s.concurrency, s.hirifyMaxReads, s.linkedinMaxReads, s.maxAgeDays], [1, 50, 50, 14]);
});

test('любая сборка whisper.cpp и любая модель в папке whisper; turbo — первой, иначе самая большая', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-whisper-'));
  const put = (path: string, size = 1) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), Buffer.alloc(size));
  };
  assert.deepEqual(findWhisper(dir, '', 'win32'), { exe: join(dir, 'bin', 'Release', 'whisper-cli.exe'), model: join(dir, 'models', 'ggml-large-v3-turbo.bin') }, 'пусто — прежние пути');
  put('whisper-cublas-12.4.0-bin-x64/Release/whisper-cli.exe');
  put('models/ggml-small.bin', 10);
  put('models/ggml-medium.bin', 20);
  put('models/ggml-silero-v5.1.2.bin', 30);
  let found = findWhisper(dir, '', 'win32');
  assert.equal(found.exe, join(dir, 'whisper-cublas-12.4.0-bin-x64', 'Release', 'whisper-cli.exe'));
  assert.equal(found.model, join(dir, 'models', 'ggml-medium.bin'), 'самая большая модель распознавания, не VAD');
  put('ggml-large-v3-turbo.bin', 5);
  found = findWhisper(dir, '', 'win32');
  assert.equal(found.model, join(dir, 'ggml-large-v3-turbo.bin'));
});
