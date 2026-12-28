// Второй сервер сквозных тестов (14 «Тестирование»): пустой профиль — первичная настройка по шагам (25). Временная папка
// данных, подставной Claude и источники макета — без сети и браузера LinkedIn.
import { join } from 'node:path';
import { freshDataDir } from '../prototype/data-dir.ts';
import { E2E_EMPTY_PORT } from './data.ts';

process.env.JOBFINDER_DATA_DIR = freshDataDir('e2e-empty', E2E_EMPTY_PORT);
process.env.JOBFINDER_PORT = String(E2E_EMPTY_PORT);
process.env.JOBFINDER_CLAUDE = join(import.meta.dirname, '..', 'prototype', 'fake-claude.ts');
process.env.JOBFINDER_SOURCES = join(import.meta.dirname, '..', 'prototype', 'sources.ts');
process.env.JOBFINDER_WEB_DIR = join(import.meta.dirname, '..', 'dist', 'web-e2e');
await import('../src/server/main.ts');
