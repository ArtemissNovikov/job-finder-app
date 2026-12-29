// Каждый вызов Claude: как запущен процесс, что он услышал и что осталось в журнале. Данные вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import child from 'node:child_process';
import { existsSync, globSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as agent from '../src/server/agent.ts';
import { resetTurns, stepTurn } from '../src/server/agent-setup.ts';
import { createClaudeAnalyzer, runClaude, setCallRecorder } from '../src/server/analysis/claude.ts';
import type { LaunchKind } from '../src/server/analysis/claude.ts';
import { createPrefilter } from '../src/server/analysis/prefilter.ts';
import { createTitleScreen } from '../src/server/analysis/title-screen.ts';
import * as applications from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { searchForVacancy } from '../src/server/contacts.ts';
import { migrate, openDb } from '../src/server/db.ts';
import * as review from '../src/server/interview-review.ts';
import * as interviews from '../src/server/interviews.ts';
import { initLog } from '../src/server/log.ts';
import { generateMessage } from '../src/server/messages.ts';
import { setStoriesDoc, upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import * as resume from '../src/server/resume.ts';
import { analyzeDesign, setDesign } from '../src/server/resume-design.ts';
import * as resumeUpload from '../src/server/resume-upload.ts';
import type { ResumeHeader } from '../src/shared/resume.ts';
import { launches } from './fake-claude.ts';
import { pdfOf } from './pdf.ts';

const EN: ResumeHeader = { name: 'Alex Demin', city: 'Yerevan', email: 'alex.demo@example.com', phone: '+374 55 000 000', linkedin: 'linkedin.com/in/demo-alex', telegram: '@demo_alex', availability: '', languages: 'English (C1)', education: '' };
const EXPERIENCE = /payment reconciliation/;
const RESUME = 'Aleksandr Deminov\nalex.demo@example.com · +374 55 000 000 · linkedin.com/in/demo-alex · @demo_alex\n\nLumen Pay, 01.2019 - 03.2021: payment reconciliation.\nReferences: Aleksandr Deminov';
const KEY = 'demo-hirify-key-0001';
const FILE = 'call-with-alex-demin-recruiter.txt';
const SECRETS = [/alex[ _]demin/i, /deminov/i, /alex\.demo/i, /55 ?000 ?000/, /demo-alex/i, /demo_alex/i, new RegExp(KEY), /call-with/i];
const root = join(import.meta.dirname, '..');
const rulesPath = join(root, 'rules', 'vacancy.md');
const vacancy = { vacancyId: 1, title: 'BA', company: 'Acme', description: 'Business analyst with SQL. '.repeat(20), hints: null };

async function world() {
  resetTurns();
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-calls-'));
  const brief = await resumeUpload.receive(dir, new Uint8Array(Buffer.from(RESUME, 'utf8')), 'Alex_Demin_CV.txt', db);
  // Имя в форме заменили: вырезаться должно и найденное в файле.
  resumeUpload.confirm(db, brief.id, { ...brief.found, name: 'Alex Demin' }, 'en');
  repo.updateSettings(db, {
    resumeHeaders: { en: EN, ru: EN }, enabledSources: ['hirify'],
    claudeModel: 'model-analysis', prefilterModel: 'model-prefilter', messageModel: 'model-message', contactSearchModel: 'model-contacts', agentModel: 'model-agent', resumeModel: 'model-resume',
  });
  setDesign(db, { style: {}, notes: 'Одна колонка', fileName: 'Alex_Demin_CV.pdf', file: '', at: '2026-12-01T10:00:00.000Z' });
  setStoriesDoc(db, readFileSync(join(root, 'prototype', 'profile', 'stories.md'), 'utf8'));
  upsertMapEntry(db, { subject: 'SQL', kind: 'tool', level: 'have', evidence: 'год', aliases: null, source: 'seeker', section: 'Навыки' });
  repo.setSetting(db, 'secret:hirify', KEY);
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: vacancy.title, company: vacancy.company, description: vacancy.description, publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  resume.saveDraft(db, job.vacancyId, 'en', { summary: 'Six years in payments', skills: [], places: [], languages: '', education: '', coverage: [] });
  return { db, dir, id: job.vacancyId };
}
type World = Awaited<ReturnType<typeof world>>;
interface Call {
  model: string;
  /** Записан в расход не под своим именем. */
  kind?: LaunchKind;
  tools?: string;
  picture?: true;
  call: (w: World, sandboxDir: string) => Promise<unknown>;
}
const deps = ({ db }: World, sandboxDir: string): agent.AgentDeps => ({ db, sandboxDir, dataDir: join(sandboxDir, '..'), proximityMapPath: join(sandboxDir, '..', 'map.md'), storiesPath: join(sandboxDir, '..', 'stories.md'), hirifyKey: async () => KEY, wake: () => undefined });

const step = (name: 'role' | 'did' | 'didnt' | 'conditions' | 'sources'): Call => ({ model: 'model-agent', kind: 'agent', call: (w, sandboxDir) => stepTurn(deps(w, sandboxDir), name, 'open') });

/** Новый вид вызова без строки здесь не скомпилируется. */
const CALLS: Record<LaunchKind, Call> & Record<string, Call> = {
  analysis: { model: 'model-analysis', call: ({ db }, sandboxDir) => createClaudeAnalyzer({ db, sandboxDir, rulesPath }).analyze(vacancy, repo.getSettings(db)) },
  prefilter: { model: 'model-prefilter', call: ({ db }, sandboxDir) => createPrefilter({ sandboxDir, rulesPath }).check(vacancy, repo.getSettings(db)) },
  titles: { model: 'model-prefilter', call: ({ db }, sandboxDir) => createTitleScreen({ sandboxDir, rulesPath }).screen(['Business Analyst'], repo.getSettings(db)) },
  message: {
    model: 'model-message',
    call: ({ db, dir, id }, sandboxDir) => {
      const stylePath = join(dir, 'style.md');
      writeFileSync(stylePath, 'стиль');
      return generateMessage({ db, sandboxDir, stylePath }, id, { format: 'email', maxChars: null, wishes: null }, repo.getSettings(db));
    },
  },
  resume: { model: 'model-resume', call: ({ db, id }, sandboxDir) => resume.buildResume({ db, sandboxDir }, id, { lang: 'en' }) },
  contacts: { model: 'model-contacts', tools: 'WebSearch,WebFetch', call: ({ db, id }, sandboxDir) => searchForVacancy({ db, sandboxDir }, id, repo.getSettings(db)) },
  agent: { model: 'model-agent', call: (w, sandboxDir) => agent.sendMessage(deps(w, sandboxDir), null, 'привет') },
  review: {
    model: 'model-agent',
    call: ({ db, id }, sandboxDir) => {
      applications.apply(db, id, []);
      const interview = interviews.addPast(db, { vacancyId: id, stage: 'screen', stageName: null, startsAt: new Date(Date.now() - 86_400_000), employerTz: 'UTC' });
      review.upload(db, interview, FILE, 'Расскажите о себе. Я системный аналитик, шесть лет в платежах. Какие вопросы к нам? '.repeat(8));
      return review.analyze({ db, sandboxDir }, interview);
    },
  },
  'агент у вакансии': { model: 'model-agent', kind: 'agent', call: (w, sandboxDir) => agent.sendMessage(deps(w, sandboxDir), w.id, 'привет') },
  'шаг «Роль»': step('role'),
  'шаг «Что делали»': step('did'),
  'шаг «Чего не делали»': step('didnt'),
  'шаг «Условия»': step('conditions'),
  'шаг «Источники»': step('sources'),
  'оформление резюме': {
    model: 'model-resume', kind: 'resume', picture: true,
    call: ({ db, dir }, sandboxDir) => {
      const path = join(dir, 'resume-source.pdf');
      writeFileSync(path, pdfOf(['Alex Demin', 'alex.demo@example.com', 'Business Analyst']));
      return analyzeDesign({ db, sandboxDir }, { path, fileName: 'Alex_Demin_CV.pdf', contacts: [EN] });
    },
  },
  'оформление резюме при настройке': {
    model: 'model-resume', kind: 'resume', picture: true,
    call: async (w, sandboxDir) => {
      const bytes = pdfOf(['Aleksandr Deminov', 'alex.demo@example.com', 'Business Analyst, payments and reporting']);
      const brief = await resumeUpload.receive(w.dir, bytes, 'Alex_Demin_CV.pdf', w.db);
      const { upload, known } = resumeUpload.confirm(w.db, brief.id, brief.found, 'en');
      return agent.offerDesign(deps(w, sandboxDir), upload, known);
    },
  },
};

/** Команда целиком: лишний флаг — «пропустить разрешения», чужие серверы, прошлый разговор — виден так же, как недостающий. */
const command = (args: string[], { model, tools = '', picture }: Call) => [
  '-p', '--system-prompt-file', args[2], '--json-schema', args[4],
  ...(picture ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json']),
  '--tools', tools, ...(tools ? ['--allowedTools', tools] : []),
  '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--permission-mode', 'dontAsk', '--model', model, '--effort', args.at(-1),
];
const FULL_ANSWER = { is_error: false, result: '', usage: {}, structured_output: { reply: 'Готово.', actions: [], style: {}, notes: 'Одна колонка.' } };

for (const [name, row] of Object.entries(CALLS)) for (const [outcome, answer] of [['ошибка', undefined], ['ответ', FULL_ANSWER]] as const) {
  const { call, kind = name } = row;
  test(`${name}, ${outcome} — запуск без чужих файлов, ключей и лишних инструментов; контактов, ключа и имени файла нет ни в запросе, ни в журнале`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => new Response('{"ok":true,"data":[],"meta":{}}'));
    const w = await world();
    const log = join(w.dir, 'app.log');
    initLog(log);
    const recorded: string[] = [];
    setCallRecorder((c) => recorded.push(c.kind));
    const { sandboxDir, calls } = await launches((dir) => call(w, dir).catch(() => undefined), answer);
    setCallRecorder(null);
    assert.equal(calls.length, 1, 'вызов один');
    const [{ args, cwd, files, env, system, prompt }] = calls;

    assert.deepEqual([realpathSync(cwd), files], [realpathSync(sandboxDir), []], 'папка — пустая песочница');
    assert.deepEqual(args, command(args, row));
    assert.deepEqual(env.filter((k) => /ANTHROPIC|OPENAI|JF_/i.test(k)), [], 'ключ оплаты по API и чужие переменные не передаются');
    assert.deepEqual(recorded, [kind], 'вызов записан в расход');

    const said = `${args.join(' ')}\n${system}\n${row.picture ? prompt.replace(/"data":"[^"]+"/, '') : prompt}`;
    const written = existsSync(log) ? readFileSync(log, 'utf8') : '';
    for (const secret of SECRETS) {
      assert.doesNotMatch(said, secret, 'дошло до Claude');
      assert.doesNotMatch(written, secret, 'попало в журнал');
    }
    assert.doesNotMatch(written, EXPERIENCE, 'текст резюме в журнале');
    if (name === 'contacts') assert.doesNotMatch(said, EXPERIENCE, 'опыт соискателя в поиск контактов не уходит');
  });
}

test('настоящий claude запускается тем же способом, что и подставной, — без ключей и чужих переменных', async (t) => {
  const seen: { command: string; env: NodeJS.ProcessEnv | undefined }[] = [];
  const { spawn } = child;
  t.mock.method(child, 'spawn', (command: string, _args: string[], options: child.SpawnOptionsWithoutStdio) => {
    seen.push({ command, env: options.env });
    return spawn(process.execPath, ['-e', ''], options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const before = { ...process.env };
  t.after(() => void (process.env = before));
  process.env = { ...before, JOBFINDER_CLAUDE: undefined, ANTHROPIC_API_KEY: 'demo-not-a-key', JF_OTHER: '1' };
  delete process.env.JOBFINDER_CLAUDE;
  await runClaude({ command: 'claude-demo', sandboxDir: mkdtempSync(join(tmpdir(), 'jf-real-')), timeoutMs: 5000, systemPromptFile: 'нет', schema: {}, settings: { claudeModel: 'm', claudeEffort: 'low' }, prompt: '', label: { kind: 'agent' } });
  assert.equal(seen[0]?.command, 'claude-demo');
  assert.deepEqual(Object.keys(seen[0].env ?? process.env).filter((k) => /ANTHROPIC|OPENAI|JF_|JOBFINDER/i.test(k)), []);
});

test('CODEX.md называет каждый файл, который запускает Claude, — иначе при переводе на ChatGPT вызов забудут', () => {
  const guide = readFileSync(join(root, 'CODEX.md'), 'utf8');
  const callers = globSync('src/server/**/*.ts', { cwd: root }).map((path) => path.replaceAll('\\', '/')).filter((path) => /import \{[^}]*\brunClaude\b[^}]*\} from|export (async )?function runClaude\b/.test(readFileSync(join(root, path), 'utf8')));
  assert.ok(callers.includes('src/server/analysis/claude.ts') && callers.length > 5, callers.join());
  assert.deepEqual(callers.filter((path) => !guide.includes(`\`${path}\``)), []);
});
