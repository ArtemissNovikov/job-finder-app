import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { MUTATIONS } from '../test/mutations.ts';
import type { Mutation } from '../test/mutations.ts';

type Verdict = { ok: boolean; unclear?: true; by: string };
type Result = { what: string; caught: boolean; by: string };

const ROOT = join(import.meta.dirname, '..');
const NOT_COPIED = new Set(['.git', 'node_modules', 'dist', 'private', 'test-results', 'playwright-report']);
const TIMEOUT_MS = 180_000;

const copies = new Set<string>();
function removeCopy(dir: string): void {
  rmSync(join(dir, 'node_modules'), { force: true });
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  copies.delete(dir);
}
process.on('SIGINT', () => {
  for (const dir of copies) removeCopy(dir);
  process.exit(130);
});

const run = (cwd: string, args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((resolve) =>
    execFile(process.execPath, args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 1e8 }, (error, out, err) => resolve({ ok: !error, out: error?.killed ? '' : out + err })),
  );

function failed(out: string, line: RegExp, kind = ''): Verdict {
  const by = line.exec(out)?.[0];
  return by ? { ok: false, by: kind + by } : { ok: false, unclear: true, by: `непонятно, что упало: ${out.slice(-300).trim() || 'время вышло'}` };
}

async function check(dir: string, tests: string[]): Promise<Verdict> {
  const types = await run(dir, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit']);
  if (!types.ok) return failed(types.out, /error TS\d+: .*/, 'типы: ');
  const result = await run(dir, ['--test', '--test-global-setup=./test/temp-folder.ts', '--disable-warning=ExperimentalWarning', ...tests.map((name) => `test/${name}.test.ts`)]);
  return result.ok ? { ok: true, by: '' } : failed(result.out, /^✖ (?!failing).*/m);
}

async function inCopy<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'jf-mutate-'));
  copies.add(dir);
  try {
    for (const name of readdirSync(ROOT)) if (!NOT_COPIED.has(name)) cpSync(join(ROOT, name), join(dir, name), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'junction');
    return await use(dir);
  } finally {
    removeCopy(dir);
  }
}

async function mutated(dir: string, { what, file, from, to, tests }: Mutation): Promise<Result> {
  const path = join(dir, file);
  if (!existsSync(path)) return { what, caught: false, by: `нет файла ${file} — обновите test/mutations.ts` };
  const body = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const places = body.split(from).length - 1;
  if (places !== 1) return { what, caught: false, by: `нет места: вхождений ${places} — обновите test/mutations.ts` };
  writeFileSync(path, body.replace(from, () => to));
  const { ok, unclear, by } = await check(dir, tests);
  writeFileSync(path, body);
  return { what, caught: !ok && !unclear, by };
}

const wanted = new RegExp(process.argv[2] ?? '.', 'i');
const todo = MUTATIONS.filter((m) => wanted.test(`${m.what} ${m.file} ${m.tests.join(' ')}`));
if (!todo.length) {
  console.error(`Поломок по запросу «${process.argv[2]}» нет.`);
  process.exit(1);
}
const started = Date.now();
const clean = await inCopy((dir) => check(dir, [...new Set(todo.flatMap((m) => m.tests))]));
if (!clean.ok) {
  console.error(`Без поломок уже красное — прогон ничего не докажет.\n${clean.by}`);
  process.exit(1);
}
const results: Result[] = [];
const workers = Math.min(todo.length, Math.max(2, Math.floor(availableParallelism() / 2)));
await Promise.all(
  Array.from({ length: workers }, () =>
    inCopy(async (dir) => {
      for (let next = todo.shift(); next; next = todo.shift()) results.push(await mutated(dir, next));
    }),
  ),
);
for (const r of results.sort((a, b) => Number(a.caught) - Number(b.caught))) console.log(`${r.caught ? 'поймана' : 'НЕ ПОЙМАНА'} | ${r.what} | ${r.by}`);
const missed = results.filter((r) => !r.caught).length;
console.log(`\nПоломок ${results.length}, не поймано ${missed}, ${Math.round((Date.now() - started) / 1000)} с`);
process.exitCode = missed ? 1 : 0;
