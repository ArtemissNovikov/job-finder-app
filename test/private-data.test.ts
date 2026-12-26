import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as agent from '../src/server/agent.ts';
import { resetTurns, stepTurn } from '../src/server/agent-setup.ts';
import { createClaudeAnalyzer } from '../src/server/analysis/claude.ts';
import { ingest } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import { generateMessage } from '../src/server/messages.ts';
import { upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import * as resumeUpload from '../src/server/resume-upload.ts';
import type { ResumeHeader } from '../src/shared/resume.ts';

const EN: ResumeHeader = {
  name: 'Alex Demin', city: 'Yerevan', email: 'alex.demo@example.com', phone: '+374 55 000 000', linkedin: 'linkedin.com/in/demo-alex',
  telegram: '@demo_alex', availability: '', languages: 'English (C1)', education: '',
};
const RU: ResumeHeader = { ...EN, name: 'Алекс Демин' };
const RAW = `Alex Demin / Алекс Демин
Mail: Alex.Demo@example.com, second.box@example.org · +374 (55) 000-000
https://www.linkedin.com/in/demo-alex/ · t.me/demo_alex

Lumen Pay, 01.2019 - 03.2021: payment reconciliation with three partner banks.`;
const CONTACTS = [/alex demin/i, /алекс демин/i, /@example/i, /374/, /demo-alex/i, /demo_alex/i];

const rules = join(import.meta.dirname, '..', 'rules');
const action = (op: string, type: string, params: unknown) => ({ op, type, proposal: null, summary: type, params_json: JSON.stringify(params) });

/** Подставной Claude: складывает всё, что ему передали, в файл. */
async function heard(use: (sandboxDir: string) => Promise<unknown>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'jf-heard-'));
  const sandboxDir = join(dir, 'claude-sandbox');
  mkdirSync(sandboxDir);
  const log = join(dir, 'heard.txt');
  const fake = join(dir, 'fake.mjs');
  writeFileSync(
    fake,
    `import { readFileSync, writeFileSync } from 'node:fs';
     const system = readFileSync(process.argv[process.argv.indexOf('--system-prompt-file') + 1], 'utf8');
     let prompt = '';
     process.stdin.on('data', (chunk) => (prompt += chunk));
     process.stdin.on('end', () => { writeFileSync(${JSON.stringify(log)}, system + prompt); process.stdout.write('{"is_error":true,"result":"хватит"}'); });`,
  );
  const previous = process.env.JOBFINDER_CLAUDE;
  process.env.JOBFINDER_CLAUDE = fake;
  try {
    await use(sandboxDir);
  } finally {
    if (previous === undefined) delete process.env.JOBFINDER_CLAUDE;
    else process.env.JOBFINDER_CLAUDE = previous;
  }
  return readFileSync(log, 'utf8');
}

function profile(replies: unknown[] = []) {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-private-'));
  repo.updateSettings(db, { resumeHeaders: { en: EN, ru: RU }, profileText: RAW });
  upsertMapEntry(db, { subject: 'SQL', kind: 'skill', level: 'have', evidence: 'Lumen Pay', aliases: null, source: 'seeker', section: 'Навыки' });
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Analyst', company: 'Acme', description: 'REST, SQL, BPMN.', publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  const asked: string[] = [];
  const deps: agent.AgentDeps = {
    db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null, wake: () => undefined,
    run: async (options) => {
      asked.push(`${options.systemPrompt}\n${options.prompt}`);
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() ?? { reply: 'Хорошо.', actions: [] } }) };
    },
  };
  return { db, dir, deps, asked, vacancyId: job.vacancyId };
}

function clean(where: string, text: string) {
  assert.match(text, /payment reconciliation/, `${where}: опыт из резюме на месте`);
  assert.match(text, /01\.2019 - 03\.2021/, `${where}: период работы — не телефон`);
  for (const contact of CONTACTS) assert.doesNotMatch(text, contact, where);
}

test('NFR-35: резюме, вставленное в форму настроек, уходит модели без контактов — в каждом вызове', async () => {
  const { db, deps, asked, vacancyId } = profile();
  const settings = repo.getSettings(db);
  const input = { title: 'Analyst', company: 'Acme', description: 'REST, SQL, BPMN.' };
  clean('анализ', await heard((sandboxDir) => createClaudeAnalyzer({ db, sandboxDir, rulesPath: join(rules, 'vacancy.md') }).analyze(input, settings)));
  clean('сообщение', await heard((sandboxDir) => generateMessage({ db, sandboxDir, stylePath: join(rules, 'messages.md') }, vacancyId, { format: 'telegram' }, settings)));

  await agent.sendMessage(deps, null, 'Что в моём резюме?');
  clean('агент', asked.at(-1) ?? '');
  resetTurns();
  await stepTurn(deps, 'role', 'open');
  clean('агент шага', asked.at(-1) ?? '');
});

test('NFR-35: резюме из файла в папке профиля — тоже без контактов', async () => {
  const { db, dir, vacancyId } = profile();
  repo.updateSettings(db, { profileText: '', resumeHeaders: { en: null, ru: null } });
  const resumePath = join(dir, 'resume.md');
  writeFileSync(resumePath, RAW.replace(' / Алекс Демин', ''));
  clean('сообщение', await heard((sandboxDir) => generateMessage({ db, sandboxDir, stylePath: join(rules, 'messages.md'), resumePath }, vacancyId, { format: 'telegram' }, repo.getSettings(db))));
});

test('NFR-35: название должности в начале резюме — не имя, если имя уже подтверждено', async () => {
  const { db, deps, asked } = profile();
  repo.updateSettings(db, { profileText: `Senior Business Analyst\n${RAW}`, resumeFile: { fileName: 'cv.pdf', lang: 'en', pages: 1, uploadedAt: 'x' } });
  await agent.sendMessage(deps, null, 'Что в моём резюме?');
  assert.match(asked.at(-1) ?? '', /Senior Business Analyst/);
});

test('NFR-35: агент не меняет шапку резюме и говорит об этом, остальные настройки — меняет', async () => {
  const { db, deps, asked } = profile([
    { reply: 'Поправил почту.', actions: [action('do', 'settings', { patch: { resumeHeaders: { en: { ...EN, email: 'new@example.com' } }, concurrency: 4 } })] },
    { reply: 'Поставил.', actions: [action('do', 'settings', { patch: { concurrency: 5 } })] },
  ]);
  const answer = (await agent.sendMessage(deps, null, 'Поменяй почту')).conversation.messages.at(-1);
  assert.deepEqual(repo.getSettings(db).resumeHeaders, { en: EN, ru: RU });
  assert.match(answer?.errors.join() ?? '', /шапк.*Настройки/i, 'молча пропустить нельзя: агент уже написал «поправил»');
  assert.equal(agent.listEdits(db).length, 0);

  await agent.sendMessage(deps, null, 'Анализируй по пять');
  assert.equal(repo.getSettings(db).concurrency, 5);
  assert.doesNotMatch(asked.at(-1) ?? '', /new@example\.com|Yerevan/, 'шапка в запрос не попала');
});

test('NFR-35: правка текста резюме агентом не возвращает контакты в разговор', async () => {
  const { deps, asked } = profile([{ reply: 'Записал.', actions: [action('do', 'settings', { patch: { profileText: 'Опыт: payment reconciliation, 01.2019 - 03.2021.' } })] }]);
  await agent.sendMessage(deps, null, 'Сократи резюме');
  await agent.sendMessage(deps, null, 'Что записал?');
  clean('следующая реплика', asked.at(-1) ?? '');
});

test('NFR-35: имя файла резюме в разговор не попадает — в нём часто имя человека', async () => {
  const { db, dir } = profile();
  const brief = await resumeUpload.receive(dir, new Uint8Array(Buffer.from(RAW, 'utf8')), 'Alex_Demin_CV.txt', db);
  const { message } = resumeUpload.confirm(db, brief.id, brief.found, 'en');
  assert.doesNotMatch(message, /Alex_Demin/);
  clean('реплика', message);
  assert.equal(repo.getSettings(db).resumeFile?.fileName, 'Alex_Demin_CV.txt', 'в настройках имя файла видно');
});
