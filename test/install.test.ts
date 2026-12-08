// Установка у другого человека и чистая копия (20 — срез 6): работа без hirify, выгрузка без личных данных.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findWhisper } from '../src/server/config.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';
import { CLAUDE_STUB, INCLUDE, distributionProblem, findLeaks, remoteOwners, selectFiles, stripDevOnly } from '../scripts/export-clean.ts';
import { execFileSync } from 'node:child_process';

const ROOT = join(import.meta.dirname, '..');
test('05 DS-10: у нового профиля ни один источник не включён — hirify необязателен', () => {
  assert.deepEqual(DEFAULT_SETTINGS.enabledSources, []);
  assert.deepEqual(DEFAULT_SETTINGS.filters, []);
});

test('20, срез 6: чистая копия — только список разрешённого, без docs/, CLAUDE.md и проб', () => {
  const picked = selectFiles(['docs/README.md', 'docs/profile/role.json', 'CLAUDE.md', '.claude/launch.json', '.gitlab-ci.yml', 'scripts/message-eval.ts', 'scripts/doctor.mjs', 'src/server/main.ts', 'rules/vacancy.md', 'README.md', 'srcx/a.ts']);
  assert.deepEqual(picked, ['README.md', 'rules/vacancy.md', 'scripts/doctor.mjs', 'src/server/main.ts']);
  assert.ok(INCLUDE.every((rule) => !rule.startsWith('docs')));
  assert.ok(INCLUDE.includes('AGENTS.md') && INCLUDE.includes('CODEX.md'), 'инструкции для агента установки входят в копию');
});

test('20, срез 6: README копии — без блоков «только для разработки»', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const clean = stripDevOnly(readme);
  assert.doesNotMatch(clean, /\]\(docs\/|`docs\/`|только для разработки|export:clean/, 'ссылок на документы проекта нет');
  assert.match(clean, /## Установка[\s\S]*npm run doctor/);
  assert.throws(() => stripDevOnly('<!-- только для разработки -->\nбез конца'), /1 открывающих и 0 закрывающих/);
});

test('20, срез 6: проверка копии находит маркеры и чужие почты, но не печатает их', () => {
  const files = [
    // Чужие адреса собираются из частей: иначе их нашла бы проверка самой копии, в которую входит этот тест.
    { path: 'src/a.ts', text: `const who = "Иван Петров"; // ${['pay', 'realbank.com'].join('@')}` },
    { path: 'src/b.ts', text: 'hr@acme.example, alex.demo@example.com, noreply@anthropic.com, a@b.test' },
  ];
  const leaks = findLeaks(files, [{ label: 'маркер №1', text: 'иван петров' }, { label: 'пусто', text: ' ' }]);
  assert.deepEqual(leaks, ['src/a.ts: маркер №1', 'src/a.ts: почта на домене realbank.com']);
  assert.deepEqual(findLeaks([{ path: 'docs/x.md', text: '' }], []), ['docs/x.md: файл не должен входить в копию']);
  assert.deepEqual(findLeaks([{ path: 'CLAUDE.md', text: CLAUDE_STUB }], []), [], 'заглушка CLAUDE.md — можно');
  assert.deepEqual(findLeaks([{ path: 'CLAUDE.md', text: '# инструкции разработки' }], []), ['CLAUDE.md: файл не должен входить в копию']);
  assert.deepEqual(remoteOwners([`${'git'}@${'gitlab.com'}:SomeOwner/job-finder.git`, 'https://github.com/org/team/job-finder.git']), ['SomeOwner', 'org', 'team']);
});

test('08 ON-12: у нового профиля — не больше 50 вакансий за окно', () => {
  assert.equal(DEFAULT_SETTINGS.perWindowCap, 50);
});

test('20, срез 7: любая сборка whisper.cpp и любая модель в папке whisper; turbo — первой, иначе самая большая', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-whisper-'));
  const put = (path: string, size = 1) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), Buffer.alloc(size));
  };
  assert.deepEqual(findWhisper(dir), { exe: join(dir, 'bin', 'Release', 'whisper-cli.exe'), model: join(dir, 'models', 'ggml-large-v3-turbo.bin') }, 'пусто — прежние пути');
  put('whisper-cublas-12.4.0-bin-x64/Release/whisper-cli.exe');
  put('models/ggml-small.bin', 10);
  put('models/ggml-medium.bin', 20);
  put('models/ggml-silero-v5.1.2.bin', 30);
  let found = findWhisper(dir);
  assert.equal(found.exe, join(dir, 'whisper-cublas-12.4.0-bin-x64', 'Release', 'whisper-cli.exe'));
  assert.equal(found.model, join(dir, 'models', 'ggml-medium.bin'), 'самая большая модель распознавания, не VAD');
  put('ggml-large-v3-turbo.bin', 5);
  found = findWhisper(dir);
  assert.equal(found.model, join(dir, 'ggml-large-v3-turbo.bin'));
});

test('20, срез 7: обновление раздачи — только в git-репозиторий Job Finder без docs/ и без несохранённых правок', () => {
  const plain = mkdtempSync(join(tmpdir(), 'jf-dist-'));
  writeFileSync(join(plain, 'x.txt'), 'x');
  assert.equal(distributionProblem(plain), 'это не git-репозиторий');
  const repoDir = mkdtempSync(join(tmpdir(), 'jf-dist-'));
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  assert.equal(distributionProblem(repoDir), 'в нём не Job Finder');
});
