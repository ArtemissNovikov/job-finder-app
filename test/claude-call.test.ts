import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cleanSystemPrompts, quoteInVacancy, readStructured, runClaude } from '../src/server/analysis/claude.ts';
import { createPrefilter } from '../src/server/analysis/prefilter.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';

// Вызов `claude -p` (07): признак лимита, проверка цитаты, файл системной инструкции.

test('LM-02: «429» — лимит, только если это код ответа, а не часть номера или числа', () => {
  const kind = (result: string) => readStructured(JSON.stringify({ is_error: true, result })).kind;
  assert.equal(kind('API Error: 429 Too Many Requests'), 'limit');
  assert.equal(kind("You've hit your session limit · resets 3pm"), 'limit');
  assert.equal(kind('API Error: 500 Internal server error, request_id req_01Hx429abc'), 'error');
  assert.equal(kind('Prompt is too long: 4290 tokens over the limit of context'), 'error');
});

test('06 PF-03: цитата отсева ищется как у анализа — в названии и тексте, без учёта регистра и пробелов', () => {
  const input = { title: 'Аналитик (офис, Москва)', description: 'Работа в офисе\nв Москве, гибрид не предлагаем.' };
  assert.equal(quoteInVacancy(input, 'офис, москва'), true, 'цитата из названия');
  assert.equal(quoteInVacancy(input, 'Работа в офисе в Москве'), true, 'перевод строки в тексте');
  assert.equal(quoteInVacancy(input, 'Работа в офисе в Москве, гибрид не предлагаем. И ещё много слов', 30), true, 'длинная — по началу');
  assert.equal(quoteInVacancy(input, 'удалённо из Берлина'), false);
  assert.equal(quoteInVacancy(input, '  '), false, 'пустая цитата — не цитата');
});

test('20, 2026-11-22: инструкция Claude — свой файл на вызов, удаляется после; остатки убираются при запуске', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-prompt-'));
  const sandboxDir = join(dir, 'claude-sandbox');
  mkdirSync(sandboxDir);
  const fake = join(dir, 'fake-claude.mjs');
  writeFileSync(
    fake,
    `import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const system = readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
process.stdin.resume();
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ is_error: false, structured_output: { system } })));
`,
  );
  const previous = process.env.JOBFINDER_CLAUDE;
  process.env.JOBFINDER_CLAUDE = fake;
  try {
    const call = (systemPrompt: string) =>
      runClaude({ command: 'claude', sandboxDir, timeoutMs: 20_000, systemPrompt, schema: {}, settings: { claudeModel: 'haiku', claudeEffort: 'low' }, prompt: 'вакансия' });
    const runs = await Promise.all([call('первая инструкция'), call('вторая инструкция')]);
    const seen = runs.map((r) => {
      const read = r.kind === 'ok' ? readStructured(r.stdout) : r;
      return read.kind === 'ok' ? (read.output as { system: string }).system : read.kind;
    });
    assert.deepEqual(seen, ['первая инструкция', 'вторая инструкция'], 'параллельные вызовы не путают инструкции');
  } finally {
    if (previous === undefined) delete process.env.JOBFINDER_CLAUDE;
    else process.env.JOBFINDER_CLAUDE = previous;
  }
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('system-prompt')), [], 'после вызова файлов инструкции нет');

  writeFileSync(join(dir, 'agent-system-prompt-0a1b2c.txt'), 'прежняя версия');
  writeFileSync(join(dir, 'system-prompt-5f0e.txt'), 'сбой посреди вызова');
  writeFileSync(join(dir, 'jobfinder.log'), '');
  assert.equal(cleanSystemPrompts(dir), 2);
  assert.deepEqual(readdirSync(dir).sort(), ['claude-sandbox', 'fake-claude.mjs', 'jobfinder.log']);
});

async function withFakeClaude<T>(output: string, use: (sandboxDir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'jf-fake-'));
  const sandboxDir = join(dir, 'claude-sandbox');
  mkdirSync(sandboxDir);
  const fake = join(dir, 'fake-claude.mjs');
  writeFileSync(fake, `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ is_error: false, structured_output: ${output} })));`);
  const previous = process.env.JOBFINDER_CLAUDE;
  process.env.JOBFINDER_CLAUDE = fake;
  try {
    return await use(sandboxDir);
  } finally {
    if (previous === undefined) delete process.env.JOBFINDER_CLAUDE;
    else process.env.JOBFINDER_CLAUDE = previous;
  }
}

test('07: ключи API не доходят до процесса Claude — иначе расход идёт с оплаты по API, а не из подписки', async () => {
  const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY'];
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) process.env[key] = 'вымышленный';
  try {
    const run = await withFakeClaude('{ keys: Object.keys(process.env) }', (sandboxDir) =>
      runClaude({ command: 'claude', sandboxDir, timeoutMs: 20_000, systemPrompt: 'инструкция', schema: {}, settings: { claudeModel: 'haiku', claudeEffort: 'low' }, prompt: 'вакансия' }),
    );
    assert.equal(run.kind, 'ok');
    const read = readStructured(run.kind === 'ok' ? run.stdout : '');
    assert.equal(read.kind, 'ok');
    const seen = JSON.stringify(read.kind === 'ok' ? read.output : null);
    assert.match(seen, /"PATH"/i, 'окружение процесса прочитано');
    assert.doesNotMatch(seen, /API_KEY|AUTH_TOKEN/i);
  } finally {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
});

test('06 PF-03: дешёвый отсев без дословной цитаты из вакансии не отсеивает', async () => {
  const input = { title: 'Аналитик', company: 'Acme', description: 'Работа в офисе в Москве.', hints: null };
  const check = (quote: string) =>
    withFakeClaude(JSON.stringify({ stop: true, factor: 'remote_only', quote, reason: 'офис' }), (sandboxDir) =>
      createPrefilter({ sandboxDir, rulesPath: join(import.meta.dirname, '..', 'rules', 'vacancy.md') }).check(input, DEFAULT_SETTINGS),
    );
  const [real, invented] = [await check('в офисе в Москве'), await check('только с гражданством')];
  assert.equal(real.kind === 'ok' && real.stop, true);
  assert.equal(invented.kind === 'ok' && !invented.stop, true, 'цитаты в тексте нет');
});
