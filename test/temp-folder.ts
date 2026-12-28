// Временные папки всех тестов — в одной, она удаляется после прогона; настоящий Claude тестам недоступен (`--test-global-setup`).
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let root = '';
export function globalSetup(): void {
  root = mkdtempSync(join(tmpdir(), 'jf-test-'));
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = root;
  process.env.JOBFINDER_CLAUDE = join(root, 'no-claude.mjs');
  writeFileSync(process.env.JOBFINDER_CLAUDE, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(root, 'asked'))}, ''); process.exit(1);`);
}
export function globalTeardown(): void {
  const asked = existsSync(join(root, 'asked'));
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.error(`не убрана временная папка ${root}: ${String(error)}`);
  }
  if (asked) {
    console.error('Тест позвал настоящий Claude: подставьте его через launches() из test/fake-claude.ts');
    process.exitCode = 1;
  }
}
