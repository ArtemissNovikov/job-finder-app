// Установка у другого человека (20 — срезы 6 и 7).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findWhisper } from '../src/server/config.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';

test('05 DS-10: у нового профиля ни один источник не включён — hirify необязателен', () => {
  assert.deepEqual(DEFAULT_SETTINGS.enabledSources, []);
  assert.deepEqual(DEFAULT_SETTINGS.filters, []);
});

test('08 ON-12: у нового профиля — не больше 50 вакансий за окно', () => {
  assert.equal(DEFAULT_SETTINGS.perWindowCap, 50);
});

test('20, срез 7: любая сборка whisper.cpp и любая модель в папке whisper; turbo — первой, иначе самая большая', () => {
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
