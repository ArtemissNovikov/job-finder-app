// Макет с пустым профилем (13; 08 TP-0): первый запуск глазами нового человека — экран первичной настройки по шагам
// с подставным агентом и источниками без сети. Временная папка данных, рабочая база не трогается.
// Запуск: npm run prototype:empty → http://127.0.0.1:47823
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dataDir = mkdtempSync(join(tmpdir(), 'jobfinder-prototype-empty-'));
process.env.JOBFINDER_DATA_DIR = dataDir;
process.env.JOBFINDER_PORT = process.env.JOBFINDER_PORT ?? '47823';
process.env.JOBFINDER_CLAUDE = join(import.meta.dirname, 'fake-claude.ts');
process.env.JOBFINDER_SOURCES = join(import.meta.dirname, 'sources.ts');
process.env.JOBFINDER_WEB_DIR = join(import.meta.dirname, '..', 'dist', 'web-prototype');

console.log(`макет с пустым профилем: данные во временной папке ${dataDir}`);
await import('../src/server/main.ts');
