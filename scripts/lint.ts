import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export type Counts = Record<string, Record<string, number>>;
export interface Problem {
  rule: string;
  file: string;
  line: number;
  message: string;
}

const ROOT = join(import.meta.dirname, '..');
const BASELINE = 'lint-baseline.json';
const SOURCE = /\.(ts|tsx|mjs)$/;
const DIRECTIVE = /(?:\/\/|\/\*)\s*(?:(?:eslint|oxlint)-disable[\w-]*|@ts-(?:ignore|expect-error|nocheck))(.*)/;
const REASON = /(?:--|—)\s*\S.{9,}/;

export function count(problems: Problem[]): Counts {
  const counts: Counts = {};
  for (const p of problems) {
    const files = (counts[p.rule] ??= {});
    files[p.file] = (files[p.file] ?? 0) + 1;
  }
  return counts;
}

export function compare(now: Counts, baseline: Counts): { worse: string[]; better: string[] } {
  const worse: string[] = [];
  const better: string[] = [];
  for (const rule of new Set([...Object.keys(now), ...Object.keys(baseline)])) {
    const a = now[rule] ?? {};
    const b = baseline[rule] ?? {};
    for (const file of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const diff = (a[file] ?? 0) - (b[file] ?? 0);
      if (diff > 0) worse.push(`${rule}\t${file}`);
      if (diff < 0) better.push(`${rule}\t${file}`);
    }
  }
  return { worse, better };
}

const total = (files: Record<string, number>): number => Object.values(files).reduce((sum, n) => sum + n, 0);

export function raised(now: Counts, before: Counts): string[] {
  return Object.keys(now)
    .filter((rule) => rule in before && total(now[rule]) > total(before[rule]))
    .map((rule) => `${rule}: было ${total(before[rule])}, стало ${total(now[rule])}`);
}

export function tightened(now: Counts, baseline: Counts): Counts {
  const rules = [...new Set([...Object.keys(now), ...Object.keys(baseline)])].sort();
  return Object.fromEntries(rules.map((rule) => [rule, Object.fromEntries(Object.entries(now[rule] ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)))]));
}

export const grown = (now: Counts, baseline: Counts): string[] => raised(now, { ...tightened({}, now), ...baseline });

export function withoutReason(file: string, text: string): Problem[] {
  return text.split('\n').flatMap((content, i) => {
    const found = DIRECTIVE.exec(content);
    return found && !REASON.test(found[1]) ? [{ rule: 'disable-without-reason', file, line: i + 1, message: 'Правило отключено без причины: допишите « -- почему»' }] : [];
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isFiles = (value: unknown): value is Record<string, number> => isRecord(value) && Object.values(value).every((n) => Number.isInteger(n) && Number(n) > 0);

export function parseCounts(text: string): Counts {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new Error(`${BASELINE}: ожидался объект «правило → файл → число»`);
  return Object.fromEntries(
    Object.entries(value).map(([rule, files]) => {
      if (!isFiles(files)) throw new Error(`${BASELINE}: ${rule} — ожидались положительные числа по файлам`);
      return [rule, files];
    }),
  );
}

export function parseReport(text: string): Problem[] {
  const report: unknown = JSON.parse(text);
  if (!isRecord(report) || !Array.isArray(report.diagnostics)) throw new Error('Oxlint: незнакомый формат отчёта');
  if (!Number(report.number_of_files)) throw new Error('Oxlint не проверил ни одного файла');
  return report.diagnostics.map((d: unknown) => {
    if (!isRecord(d) || typeof d.filename !== 'string') throw new Error('Oxlint: незнакомый формат нарушения');
    const label: unknown = Array.isArray(d.labels) ? d.labels[0] : null;
    const span = isRecord(label) && isRecord(label.span) ? label.span : {};
    return {
      rule: typeof d.code === 'string' ? d.code : 'unused-directive',
      file: relative(ROOT, resolve(ROOT, d.filename)).replaceAll('\\', '/'),
      line: Number(span.line ?? 0),
      message: typeof d.message === 'string' ? d.message : '',
    };
  });
}

function runOxlint(): Problem[] {
  const bin = join(ROOT, 'node_modules', 'oxlint', 'bin', 'oxlint');
  const run = spawnSync(process.execPath, [bin, '-f', 'json', '.'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (!run.stdout?.trimStart().startsWith('{')) throw new Error(`Oxlint не отработал: ${run.stderr || run.stdout || String(run.error)}`);
  return parseReport(run.stdout);
}

const git = (...args: string[]) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function main(args: string[]): number {
  const listed = git('ls-files', '--cached', '--others', '--exclude-standard');
  if (listed.status !== 0) throw new Error(`git ls-files: ${listed.stderr}`);
  const sources = listed.stdout.split('\n').filter((f) => SOURCE.test(f) && existsSync(join(ROOT, f)));
  const problems = [...runOxlint(), ...sources.flatMap((f) => withoutReason(f, readFileSync(join(ROOT, f), 'utf8')))];
  const now = count(problems);
  const path = join(ROOT, BASELINE);
  const update = args.includes('--update');
  if (!existsSync(path) && !update) throw new Error(`Нет ${BASELINE}`);
  const baseline = existsSync(path) ? parseCounts(readFileSync(path, 'utf8')) : now;
  const { worse, better } = compare(now, baseline);
  const more = grown(now, baseline);

  if (update ? more.length : worse.length) {
    console.error('Новые нарушения:');
    for (const key of worse) {
      const [rule, file] = key.split('\t');
      const here = problems.filter((p) => p.rule === rule && p.file === file);
      console.error(`\n${file} — ${rule}: было ${baseline[rule]?.[file] ?? 0}, стало ${here.length}`);
      for (const p of here) console.error(`  ${p.file}:${p.line} ${p.message}`);
    }
    if (!more.length) console.error('\nВсего нарушений не больше прежнего. Если это перенос или замена, закрепите: npm run lint:update');
    return 1;
  }
  if (update) {
    writeFileSync(path, `${JSON.stringify(tightened(now, baseline), null, 2)}\n`);
    console.log(`${BASELINE}: осталось ${problems.length}.`);
    return 0;
  }
  if (better.length) {
    console.error(`Нарушений стало меньше. Закрепите: npm run lint:update\n${better.map((k) => `  ${k.replace('\t', '  ')}`).join('\n')}`);
    return 1;
  }
  const at = args.indexOf('--base');
  if (at >= 0) {
    const before = git('show', `${args[at + 1]}:${BASELINE}`);
    if (before.status !== 0) console.log(`В ${args[at + 1]} ещё нет ${BASELINE} — сравнивать не с чем.`);
    else {
      const up = raised(baseline, parseCounts(before.stdout));
      if (up.length) {
        console.error(`${BASELINE} ослаблен:\n${up.map((l) => `  ${l}`).join('\n')}`);
        return 1;
      }
    }
  }
  console.log(`Новых нарушений нет. Старых: ${problems.length}.`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
