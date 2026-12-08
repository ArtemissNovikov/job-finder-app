// Второй сервер сквозных тестов (14 «Тестирование»): пустой профиль — первичная настройка по шагам (25). Временная папка
// данных, подставной Claude и источники макета — без сети и браузера LinkedIn.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { E2E_EMPTY_PORT } from './data.ts';

process.env.JOBFINDER_DATA_DIR = mkdtempSync(join(tmpdir(), 'jobfinder-e2e-empty-'));
process.env.JOBFINDER_PORT = String(E2E_EMPTY_PORT);
process.env.JOBFINDER_CLAUDE = join(import.meta.dirname, '..', 'prototype', 'fake-claude.ts');
process.env.JOBFINDER_SOURCES = join(import.meta.dirname, '..', 'prototype', 'sources.ts');
process.env.JOBFINDER_WEB_DIR = join(import.meta.dirname, '..', 'dist', 'web-e2e');
await import('../src/server/main.ts');
