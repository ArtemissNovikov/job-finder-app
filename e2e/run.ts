// Каждому файлу — свои серверы и база: вакансии, которые изменил один файл, другому не видны.
// npm run test:ui -- card.spec.ts — один файл; остальные доводы идут Playwright как есть.
import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { E2E_PORT } from './data.ts';

const root = join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const named = args.filter((arg) => arg.includes('.spec.ts'));
const size = (file: string) => statSync(join(import.meta.dirname, file)).size;
const files = named.length ? named : readdirSync(import.meta.dirname).filter((name) => name.endsWith('.spec.ts')).sort((a, b) => size(b) - size(a));
const options = args.filter((arg) => !named.includes(arg));

function check(file: string, k: number): Promise<boolean> {
  const cli = join(root, 'node_modules', '@playwright', 'test', 'cli.js');
  const env = { ...process.env, E2E_PORT: String(E2E_PORT - 2 * k) };
  const child = spawn(process.execPath, [cli, 'test', file, `--output=test-results/${k}`, ...options], { cwd: root, env });
  let out = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
  return new Promise((done) => {
    child.on('close', (code) => {
      console.log(`${code === 0 ? '✔' : '✖'} ${file}\n${out}`);
      done(code === 0);
    });
  });
}

const failed: string[] = [];
const queue = files.entries();
const jobs = Math.max(1, Math.floor(availableParallelism() / 2));
await Promise.all(
  Array.from({ length: jobs }, async () => {
    for (const [k, file] of queue) if (!(await check(file, k))) failed.push(file);
  }),
);
console.log(failed.length ? `Не прошли: ${failed.join(', ')}` : `Прошли все файлы: ${files.length}`);
process.exitCode = failed.length ? 1 : 0;
