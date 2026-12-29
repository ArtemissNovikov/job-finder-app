// Короткие правила, которые больше ничем не держались.
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from '@playwright/test';
import { createClaudeAnalyzer } from '../src/server/analysis/claude.ts';
import * as applications from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import { generateMessage } from '../src/server/messages.ts';
import { setStoriesDoc, upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import * as resume from '../src/server/resume.ts';
import { closeBrowser, fitCurrent, savePdf } from '../src/server/resume-pdf.ts';
import { DEFAULT_CONDITIONS } from '../src/shared/conditions.ts';
import { RESUME_RULE_MAX, cleanRules } from '../src/shared/resume.ts';
import { DEFAULT_ROLE } from '../src/shared/role.ts';
import { launches } from './fake-claude.ts';

const root = join(import.meta.dirname, '..');
const memory = () => {
  const db = openDb(':memory:');
  migrate(db);
  return db;
};
const header = { name: 'Alex Demin', city: 'Yerevan', email: 'alex.demo@example.com', phone: '', linkedin: '', telegram: '', availability: '', languages: 'English', education: '' };
const doc = (bullets: string[] = []) => ({ summary: 'Six years', skills: [], places: [{ title: 'Business Analyst', company: 'Lumen Pay', domain: 'payments', dates: '2024', bullets }], languages: 'English', education: '', coverage: [] });

function vacancy(db: Db, n: number, company: string, facts: object = {}): number {
  ingest(db, 'demo', { externalId: String(n), url: `https://example.com/${n}`, title: `Business Analyst ${n}`, company, description: `Вакансия ${n}: свой текст ${'x'.repeat(n)}.`, publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1, details: { facts } });
  return job.vacancyId;
}

test('в отпечатке правил учтены условия и роль человека', async () => {
  const db = memory();
  upsertMapEntry(db, { subject: 'SQL', kind: 'tool', level: 'have', evidence: null, aliases: null, source: 'seeker', section: 'Навыки' });
  const input = { title: 'BA', company: 'Acme', description: 'Business analyst with SQL.', hints: null };
  const answer = { is_error: false, result: '', usage: {}, structured_output: { requirements: [{ quote: 'SQL', mandatory: true, assessment: 'covered', map_entry: 1, rationale: 'есть', needs_caveat: false }], map_proposals: [], summary: 'ок', facts: {} } };
  const hashes: string[] = [];
  const hash = () =>
    launches(async (sandboxDir) => {
      const outcome = await createClaudeAnalyzer({ db, sandboxDir, rulesPath: join(root, 'rules', 'vacancy.md') }).analyze(input, repo.getSettings(db));
      assert.equal(outcome.kind, 'ok', JSON.stringify(outcome));
      hashes.push(outcome.kind === 'ok' ? (outcome.versions?.rulesHash ?? '') : '');
    }, answer);
  await hash();
  await hash();
  repo.updateSettings(db, { conditions: { ...DEFAULT_CONDITIONS, languages: ['ru'] } });
  await hash();
  repo.updateSettings(db, { role: { ...DEFAULT_ROLE, memoRules: ['гемблинг — не подходит'] } });
  await hash();
  assert.equal(hashes[0], hashes[1], 'ничего не менялось');
  assert.equal(new Set(hashes).size, 3);
});

test('канал отклика ставится сам — по публикатору из анализа', () => {
  const db = memory();
  for (const [n, publisher, channel] of [[1, 'agency', 'agency'], [2, 'employer', 'direct'], [3, 'unknown', null]] as const) {
    const id = vacancy(db, n, `Компания ${n}`, { publisher });
    applications.apply(db, id, []);
    assert.equal(repo.findVacancy(db, id)?.channel, channel);
  }
});

test('копия — от 0,9 сходства текста, чуть меньше — отдельная вакансия', () => {
  const words = (n: number, last: string) => [...Array.from({ length: n - 1 }, (_, i) => `слово${i}`), last].join(' ');
  for (const [n, outcome] of [[23, 'copy'], [22, 'new']] as const) {
    const db = memory();
    const offer = (externalId: string, last: string) => ingest(db, 'demo', { externalId, url: `https://example.com/${externalId}`, title: 'BA', company: 'Acme', description: words(n, last), publishedAt: null });
    assert.equal(offer('1', 'конец'), 'new');
    assert.equal(offer('2', 'финал'), outcome, `${n} слова, отличается последнее`);
  }
});

test('письму переданы истории резюме этой вакансии — в порядке резюме и с просьбой брать их первыми', async () => {
  const db = memory();
  setStoriesDoc(db, `# Истории\n\n## Lumen Pay · Business Analyst · март 2024 — сейчас\n\n${['PR-01', 'PR-02', 'PR-03'].map((code) => `### ${code}. История\n\n- **Коротко:** ${code}.\n- **Пункты резюме:**\n  1. EN: Bullet of ${code}.\n     RU: Пункт ${code}.\n`).join('\n')}`);
  const id = vacancy(db, 1, 'Acme');
  const ask = async () => {
    const { calls } = await launches((sandboxDir) => {
      const stylePath = join(sandboxDir, '..', 'style.md');
      writeFileSync(stylePath, 'стиль');
      return generateMessage({ db, sandboxDir, stylePath }, id, { format: 'email', maxChars: null, wishes: null }, repo.getSettings(db));
    });
    return calls[0].prompt;
  };
  assert.doesNotMatch(await ask(), /<resume_stories>/);
  resume.saveDraft(db, id, 'en', doc(['Bullet of PR-03.', 'Bullet of PR-01.']));
  assert.match(await ask(), /<resume_stories>\nРезюме этой вакансии уже собрано на историях: PR-03, PR-01\. Бери истории сначала из них/);
});

/** Подставной Chrome и буфер обмена: настоящие не трогаются. */
function fakePrinter(t: TestContext, print: () => Promise<unknown>) {
  t.mock.method(chromium, 'launch', print);
  t.mock.method(child, 'spawn', () => ({ on: (event: string, done: (code: number) => void) => event === 'exit' && done(0) }));
  syncBuiltinESMExports();
  t.after(async () => {
    await closeBrowser();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test('в имени PDF — клиент агентства, а не агентство', async (t) => {
  const page = { goto: async () => null, waitForSelector: async () => null, evaluate: async () => ({ overflow: false, doc: null }), pdf: async () => Buffer.from('%PDF') };
  fakePrinter(t, async () => ({ isConnected: () => true, close: async () => undefined, newContext: async () => ({ newPage: async () => page, close: async () => undefined }) }));
  const dir = mkdtempSync(join(tmpdir(), 'jf-pdf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = memory();
  repo.updateSettings(db, { resumeDir: dir, resumeHeaders: { en: header, ru: header } });
  const names: string[] = [];
  for (const [n, company, facts] of [[1, 'Talent Hub', { publisher: 'agency', agencyClient: 'Redwood' }], [2, 'Acme', { publisher: 'employer' }]] as const) {
    const id = vacancy(db, n, company, facts);
    resume.saveDraft(db, id, 'en', doc());
    const { path } = await savePdf(db, 'http://127.0.0.1:0', id);
    assert.ok(existsSync(path) && readFileSync(path, 'utf8') === '%PDF');
    names.push(basename(path));
  }
  assert.deepEqual(names, ['Alex_Demin_Redwood_Business_Analyst_1.pdf', 'Alex_Demin_Acme_Business_Analyst_2.pdf']);
});

test('браузер не запустился — резюме остаётся как собрано', async (t) => {
  fakePrinter(t, () => Promise.reject(new Error('нет браузера')));
  const db = memory();
  const id = vacancy(db, 1, 'Acme');
  resume.saveDraft(db, id, 'en', doc(['Built refund flow.']));
  const before = resume.getView(db, id);
  await fitCurrent(db, 'http://127.0.0.1:0', id);
  assert.deepEqual(resume.getView(db, id), before);
  assert.equal(before.draft?.doc.places[0].bullets.length, 1);
});

test('подгонка под страницу меняет собранное резюме, но не правку, которую человек сохранил, пока она шла', async (t) => {
  const db = memory();
  const id = vacancy(db, 1, 'Acme');
  let during: () => void = () => undefined;
  const page = {
    goto: async () => during(), waitForSelector: async () => null,
    evaluate: async () => ({ overflow: false, doc: { ...doc(['Built refund flow.']), summary: 'подогнано' } }),
  };
  fakePrinter(t, async () => ({ isConnected: () => true, close: async () => undefined, newContext: async () => ({ newPage: async () => page, close: async () => undefined }) }));
  const summary = () => resume.getView(db, id).draft?.doc.summary;
  resume.saveDraft(db, id, 'en', doc(['Built refund flow.', 'Migrated.']));
  await fitCurrent(db, 'http://127.0.0.1:0', id);
  assert.equal(summary(), 'подогнано');

  resume.saveDraft(db, id, 'en', doc(['Built refund flow.', 'Migrated.']));
  during = () => resume.editDraft(db, id, { ...doc(['Built refund flow.']), summary: 'правка человека' });
  await fitCurrent(db, 'http://127.0.0.1:0', id);
  assert.equal(summary(), 'правка человека');
});

test('правил резюме до 30 — лишние, пустые и повторы отбрасываются', () => {
  const rules = Array.from({ length: 40 }, (_, i) => `Правило ${i + 1}`);
  assert.deepEqual(cleanRules([' ', rules[0], ...rules], RESUME_RULE_MAX), rules.slice(0, 30));
});

test('верхняя строка: «Проверено» — конец последней проверки, хотя началась она раньше соседней; порядок источников прежний', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-04T10:00:00Z') });
  const db = memory();
  const result = (sourceId: string) => ({ sourceId, name: sourceId, newCount: 0, copies: 0, error: null });
  const [long, short] = [repo.startCheckRun(db), repo.startCheckRun(db)];
  t.mock.timers.tick(60_000);
  repo.finishCheckRun(db, short, [result('linkedin')]);
  t.mock.timers.tick(540_000);
  repo.finishCheckRun(db, long, [result('hirify'), result('linkedin')]);
  const last = repo.latestSourceResults(db);
  assert.equal(last?.finishedAt, '2027-01-04T10:10:00.000Z');
  assert.deepEqual(last?.results.map((r) => [r.sourceId, r.checkedAt]), [['linkedin', '2027-01-04T10:01:00.000Z'], ['hirify', '2027-01-04T10:10:00.000Z']]);
});

test('за одну проверку открывается не больше 200 вакансий LinkedIn и 1000 hirify, разом — не больше пяти анализов: большее число настройка не принимает', async () => {
  const { sanitizeSettings } = await import('../src/server/settings.ts');
  for (const [key, most] of [['linkedinMaxReads', 200], ['hirifyMaxReads', 1000], ['concurrency', 5]] as const) {
    const kept = [1, most, most + 1, 0, 1.5].map((n) => sanitizeSettings({ [key]: n })[key]);
    assert.deepEqual(kept, [1, most, undefined, undefined, undefined], key);
  }
});

test('Google Chrome не запустился — PDF делает Chromium из Playwright', async (t) => {
  const page = { goto: async () => null, waitForSelector: async () => null, evaluate: async () => ({ overflow: false, doc: null }), pdf: async () => Buffer.from('%PDF') };
  const tried: unknown[] = [];
  fakePrinter(t, async (...options: unknown[]) => {
    tried.push(...options);
    if (tried.length === 1) throw new Error('Chrome не найден');
    return { isConnected: () => true, close: async () => undefined, newContext: async () => ({ newPage: async () => page, close: async () => undefined }) };
  });
  const dir = mkdtempSync(join(tmpdir(), 'jf-pdf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = memory();
  repo.updateSettings(db, { resumeDir: dir, resumeHeaders: { en: header, ru: header } });
  const id = vacancy(db, 1, 'Acme');
  resume.saveDraft(db, id, 'en', doc());
  assert.equal(readFileSync((await savePdf(db, 'http://127.0.0.1:0', id)).path, 'utf8'), '%PDF');
  assert.deepEqual(tried, [{ channel: 'chrome', headless: true }, { headless: true }]);
});
