import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function freshDataDir(name: string, port: number | string): string {
  const dir = join(tmpdir(), `jobfinder-${name}-${port}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  mkdirSync(dir);
  return dir;
}
