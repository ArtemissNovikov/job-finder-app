import { join } from 'node:path';
import { freshDataDir } from './data-dir.ts';

process.env.JOBFINDER_PORT ??= '47823';
const dataDir = freshDataDir('prototype-empty', process.env.JOBFINDER_PORT);
process.env.JOBFINDER_DATA_DIR = dataDir;
process.env.JOBFINDER_CLAUDE = join(import.meta.dirname, 'fake-claude.ts');
process.env.JOBFINDER_SOURCES = join(import.meta.dirname, 'sources.ts');
process.env.JOBFINDER_WEB_DIR = join(import.meta.dirname, '..', 'dist', 'web-prototype');

console.log(`макет с пустым профилем: данные во временной папке ${dataDir}`);
await import('../src/server/main.ts');
