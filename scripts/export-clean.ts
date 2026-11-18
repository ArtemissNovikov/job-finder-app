// Чистая копия приложения для других людей (20 — срез 6; 14 «Чистая копия»): только то, что нужно для установки и работы,
// без документов проекта, без истории коммитов и с проверкой, что в ней нет личных данных владельца.
// Запуск — у владельца репозитория: npm run export:clean -- [папка] [--no-git]; по умолчанию папка — ../job-finder-clean.
// Папка пустая — новый репозиторий из одного коммита. Папка — уже выгруженный репозиторий раздачи — обновление новым
// коммитом поверх: у людей, которые его склонировали, обычный `git pull` (20, срез 7).
// Список маркеров личных данных — docs/profile/private-markers.txt (вне git, как у test/no-personal-data.test.ts);
// к нему добавляются имя и почта автора коммитов и владелец удалённого репозитория из настроек git.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const MARKERS = join(ROOT, 'docs', 'profile', 'private-markers.txt');

/**
 * Что входит в копию — список разрешённого: всё остальное (docs/, CLAUDE.md, .claude/, CI, пробы в scripts/) не входит.
 * Новая папка или файл в корне попадают в копию, только когда их добавили сюда.
 */
export const INCLUDE = [
  'src/',
  'rules/',
  'test/',
  'e2e/',
  'prototype/',
  'launcher.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'playwright.config.ts',
  '.gitignore',
  'README.md',
  'scripts/create-shortcut.ps1',
  'scripts/shortcut.mjs',
  'scripts/doctor.mjs',
  'scripts/export-clean.ts',
  // Инструкции для агента, который ставит приложение человеку (20, «Путь нового пользователя»).
  'AGENTS.md',
  'CODEX.md',
];

export function selectFiles(paths: string[]): string[] {
  return paths
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => INCLUDE.some((rule) => (rule.endsWith('/') ? p.startsWith(rule) : p === rule)))
    .sort();
}

/**
 * `CLAUDE.md` разработки в копию не входит. Вместо него — заглушка: Claude Code читает `CLAUDE.md`, а инструкции
 * для агента установки — в `AGENTS.md` (его читают Codex и другие агенты).
 */
export const CLAUDE_STUB = ['Инструкции для агента — в AGENTS.md.', '', '@AGENTS.md', ''].join('\n');

/** Части README только для разработки — между метками; в копию не входят: там ссылки на docs/. */
export const DEV_START = '<!-- только для разработки -->';
export const DEV_END = '<!-- /только для разработки -->';

export function stripDevOnly(text: string): string {
  const starts = text.split(DEV_START).length - 1;
  const ends = text.split(DEV_END).length - 1;
  if (starts !== ends) throw new Error(`README: меток «только для разработки» — ${starts} открывающих и ${ends} закрывающих`);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(`${escape(DEV_START)}[\\s\\S]*?${escape(DEV_END)}\\n?`, 'g'), '')
    .replace(/\n{3,}/g, '\n\n');
}

export interface Marker {
  /** Как маркер назван в отчёте — сам маркер не печатается. */
  label: string;
  text: string;
}

/** Почты в коде — только служебные и вымышленные: example.com и зарезервированные зоны .example, .test, .invalid (RFC 2606). */
const ALLOWED_MAIL = /(^|\.)(example\.(com|org|net)|anthropic\.com)$|(^|\.)(example|test|invalid|localhost)$/i;

export function findLeaks(files: { path: string; text: string }[], markers: Marker[]): string[] {
  const found: string[] = [];
  const wanted = markers.filter((m) => m.text.trim().length >= 3).map((m) => ({ ...m, low: m.text.trim().toLowerCase() }));
  for (const file of files) {
    if (file.path.startsWith('docs/') || (file.path === 'CLAUDE.md' && file.text !== CLAUDE_STUB)) found.push(`${file.path}: файл не должен входить в копию`);
    const low = file.text.toLowerCase();
    for (const m of wanted) if (low.includes(m.low)) found.push(`${file.path}: ${m.label}`);
    for (const [, , domain] of file.text.matchAll(/[\w.+-]+@([\w-]+\.)*?([\w-]+(?:\.[\w-]+)+)\b/g)) {
      if (!ALLOWED_MAIL.test(domain)) found.push(`${file.path}: почта на домене ${domain}`);
    }
  }
  return [...new Set(found)];
}

const git = (args: string[], cwd = ROOT, env?: NodeJS.ProcessEnv) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
const gitOptional = (args: string[]) => {
  try {
    return git(args);
  } catch {
    return '';
  }
};

/** Владелец и группы удалённого репозитория: git@host:owner/repo.git, https://host/owner/sub/repo.git. */
export function remoteOwners(urls: string[]): string[] {
  const owners = new Set<string>();
  for (const url of urls) {
    const path = url.replace(/^[^@]+@[^:]+:/, '').replace(/^[a-z+]+:\/\/[^/]+\//i, '').replace(/\.git$/, '');
    for (const part of path.split('/').slice(0, -1)) if (part.length >= 3) owners.add(part);
  }
  return [...owners];
}

function ownerMarkers(): Marker[] {
  const list = readFileSync(MARKERS, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((text, i) => ({ label: `маркер №${i + 1}`, text }));
  const name = gitOptional(['config', 'user.name']);
  const email = gitOptional(['config', 'user.email']);
  const remotes = gitOptional(['remote', '-v']).split(/\s+/).filter((w) => /[:/]/.test(w) && !/^\(/.test(w));
  return [
    ...list,
    ...(name ? [{ label: 'имя автора коммитов из git', text: name }] : []),
    ...(email ? [{ label: 'почта автора коммитов из git', text: email }] : []),
    ...remoteOwners(remotes).map((text) => ({ label: 'владелец удалённого репозитория', text })),
  ];
}

/**
 * Годится ли папка для обновления: это git-репозиторий раздачи (Job Finder без docs/ и CLAUDE.md разработки)
 * без несохранённых правок. null — годится, иначе — почему нет.
 */
export function distributionProblem(dir: string): string | null {
  if (!existsSync(join(dir, '.git'))) return 'это не git-репозиторий';
  let tracked: string[];
  try {
    tracked = git(['ls-files'], dir).split(/\r?\n/).filter(Boolean);
  } catch {
    return 'git не читает репозиторий';
  }
  if (!tracked.includes('package.json') || !/"name":\s*"job-finder"/.test(readFileSync(join(dir, 'package.json'), 'utf8'))) return 'в нём не Job Finder';
  if (tracked.some((p) => p.startsWith('docs/'))) return 'в нём есть docs/ — это репозиторий разработки, а не раздачи';
  if (git(['status', '--porcelain'], dir)) return 'в нём несохранённые правки — закоммитьте или уберите их';
  return null;
}

const TEXT = /\.(ts|tsx|mjs|js|json|md|css|html|ps1|txt|ya?ml)$|^\.gitignore$|\/\.gitignore$/;

function main(): void {
  const args = process.argv.slice(2);
  const noGit = args.includes('--no-git');
  const target = resolve(ROOT, args.find((a) => !a.startsWith('--')) ?? join('..', 'job-finder-clean'));

  if (!existsSync(MARKERS)) {
    console.error(`Нет списка маркеров личных данных (${MARKERS}) — проверить копию нечем, выгрузка остановлена.`);
    process.exit(1);
  }
  const update = existsSync(target) && readdirSync(target).length > 0;
  if (update) {
    const problem = distributionProblem(target);
    if (problem) {
      console.error(`Папка ${target} не пустая и не годится для обновления: ${problem}.`);
      process.exit(1);
    }
  }

  // Рабочее дерево, а не последний коммит: несохранённые в git правки тоже попадают в копию — и проходят проверку.
  const listed = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
  const present = listed.filter((p) => existsSync(join(ROOT, p)));
  const files = selectFiles(present).map((path) => {
    const bytes = readFileSync(join(ROOT, path));
    let text: string | null = TEXT.test(path) ? bytes.toString('utf8') : null;
    if (path === 'README.md' && text !== null) text = stripDevOnly(text);
    return { path, bytes: text === null ? bytes : Buffer.from(text, 'utf8'), text };
  });
  const skipped = present.filter((p) => !files.some((f) => f.path === p.replace(/\\/g, '/')));
  files.push({ path: 'CLAUDE.md', bytes: Buffer.from(CLAUDE_STUB, 'utf8'), text: CLAUDE_STUB });

  const leaks = findLeaks(
    files.filter((f) => f.text !== null).map((f) => ({ path: f.path, text: f.text! })),
    ownerMarkers(),
  );
  if (leaks.length) {
    console.error('В копии нашлись личные данные — ничего не записано:');
    for (const l of leaks) console.error(`  ${l}`);
    console.error('Уберите их из файлов (или поправьте список маркеров, если это ложное срабатывание) и запустите снова.');
    process.exit(1);
  }

  // Обновление: файлы, которых в новой версии нет, убираются; .git и неотслеживаемое не трогаются.
  if (update) {
    const wanted = new Set(files.map((f) => f.path));
    for (const old of git(['ls-files', '-z'], target).split('\0').filter(Boolean)) if (!wanted.has(old)) rmSync(join(target, old), { force: true });
  }
  for (const f of files) {
    const to = join(target, f.path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, f.bytes);
  }
  const groups = new Map<string, number>();
  for (const p of skipped) {
    const top = p.includes('/') ? `${p.split('/')[0]}/` : p;
    groups.set(top, (groups.get(top) ?? 0) + 1);
  }
  console.log(`Чистая копия: ${target}`);
  console.log(`Файлов: ${files.length}. Не вошло: ${[...groups].map(([g, n]) => `${g} (${n})`).join(', ') || 'ничего'}.`);
  console.log('Личных данных по списку маркеров, имени и почте автора коммитов и владельцу удалённого репозитория не найдено.');

  if (noGit && !update) return;
  // Коммиты — от нейтрального автора: в копии нет ни прежних коммитов, ни имени и почты владельца.
  if (gitOptional(['config', '--get', 'commit.gpgsign']) === 'true') {
    console.log('Коммит не создан: в git включена подпись коммитов — подпись выдала бы ваш ключ. Закоммитьте в папке сами.');
    return;
  }
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Job Finder', GIT_AUTHOR_EMAIL: 'job-finder@example.com', GIT_COMMITTER_NAME: 'Job Finder', GIT_COMMITTER_EMAIL: 'job-finder@example.com' };
  if (update) {
    git(['add', '-A'], target);
    if (!git(['status', '--porcelain'], target)) {
      console.log('Изменений с прошлой выгрузки нет — коммит не нужен.');
      return;
    }
    const message = `Обновление ${new Date().toISOString().slice(0, 10)}`;
    git(['commit', '-q', '-m', message], target, env);
    console.log(`Git: коммит «${message}» поверх прежней истории раздачи. Отправьте: git push — у людей обновление придёт обычным git pull.`);
    return;
  }
  git(['init', '-q', '-b', 'main'], target);
  git(['add', '-A'], target);
  git(['commit', '-q', '-m', 'Job Finder'], target, env);
  console.log('Git: новый репозиторий, один коммит «Job Finder» от автора «Job Finder». Удалённого репозитория нет — добавьте свой и отправьте:');
  console.log('  git remote add origin <адрес>');
  console.log('  git push -u origin main');
}

if (import.meta.main) main();
