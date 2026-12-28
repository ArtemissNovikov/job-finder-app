// Проверка установки (NFR-26) показывает подписку, но не то, чей это вход. Claude подставной, папка данных — временная.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';

const OWNER = { email: 'alex.demo@example.com', orgId: 'demo-org-0001', orgName: "Alex Demin's Organization" };

/** Windows запускает только claude.exe: копия node, которой `auth` — файл в папке запуска. */
function fakeClaude(dir: string, status: unknown): void {
  const answer = `process.stdout.write(${JSON.stringify(typeof status === 'string' ? status : JSON.stringify(status))});`;
  if (process.platform === 'win32') {
    copyFileSync(process.execPath, join(dir, 'claude.exe'));
    writeFileSync(join(dir, 'auth.js'), answer);
  } else {
    writeFileSync(join(dir, 'claude'), `#!${process.execPath}\nif (process.argv[2] === 'auth') ${answer} else console.log('2.0.0');`, { mode: 0o755 });
  }
}

async function doctor(t: TestContext, status: unknown): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'jf-doctor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  mkdirSync(join(dir, 'local'));
  fakeClaude(dir, status);
  const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, APPDATA: join(dir, 'local'), LOCALAPPDATA: join(dir, 'local'), JOBFINDER_DATA_DIR: join(dir, 'data'), JOBFINDER_PORT: '47299' };
  return new Promise((resolve) => execFile(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'doctor.mjs')], { cwd: dir, env }, (_error, stdout, stderr) => resolve(stdout + stderr)));
}

const CASES: [string, unknown, RegExp][] = [
  ['вход подпиской', { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', ...OWNER }, /✓ Вход в Claude: подписка max\n/],
  ['вход ключом API', { loggedIn: true, authMethod: 'api_key', ...OWNER }, /✗ Вход в Claude: вход не подпиской \(api_key\)\n/],
  ['вход не выполнен', { loggedIn: false, ...OWNER }, /✗ Вход в Claude: не выполнен\n/],
  ['ответ не разобран', `Logged in as ${Object.values(OWNER).join(', ')}`, /✗ Вход в Claude: не удалось прочитать claude auth status\n/],
];
for (const [name, status, line] of CASES) {
  test(`NFR-26: ${name} — почта и организация не печатаются`, async (t) => {
    const out = await doctor(t, status);
    assert.match(out, line);
    assert.doesNotMatch(out, /alex|demin|demo-org|example\.com/i);
  });
}
