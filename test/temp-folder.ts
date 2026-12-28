// Временные папки всех тестов — в одной, она удаляется после прогона (`--test-global-setup`).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let root = '';
export function globalSetup(): void {
  root = mkdtempSync(join(tmpdir(), 'jf-test-'));
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = root;
}
export function globalTeardown(): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.error(`не убрана временная папка ${root}: ${String(error)}`);
  }
}
