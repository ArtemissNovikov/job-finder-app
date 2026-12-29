import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TITLE_DECISIONS } from '../src/server/analysis/title-screen.ts';
import { MIGRATIONS, migrate, openDb } from '../src/server/db.ts';
import type { OpenDb } from '../src/server/db.ts';
import { brokenRows, databaseReport } from '../src/server/db-check.ts';
import { KIND_LABEL, LEVEL_LABEL } from '../src/server/profile.ts';
import { RESUME_LANGS } from '../src/shared/resume.ts';
import { CHANNEL_LABEL, CONTACT_TYPE_LABEL, INTERVIEW_STAGES, MESSAGE_FORMAT_LABEL, STATUS_LABEL, VERDICTS } from '../src/shared/types.ts';
import type { ChatMessage, InterviewOutcome, TaskKind } from '../src/shared/types.ts';

// Неверное значение не принимает сама база; старые строки обновление не теряет.

type Row = Record<string, string | number | null>;

const AT = '2026-01-01T00:00:00.000Z';
const REFUSED = /база не принимает/;
const TASKS = { message: 1, contacts: 1, resume: 1, review: 1 } satisfies Record<TaskKind, 1>;
const OUTCOMES = { next: 1, declined: 1 } satisfies Record<InterviewOutcome, 1>;
const ROLES = { user: 1, agent: 1, app: 1, event: 1 } satisfies Record<ChatMessage['role'], 1>;
const SYSTEM_SETS = ['new', 'to_decide', 'rejected'];

/** По одной верной строке на таблицу. */
const ROWS: Record<string, Row> = {
  vacancies: { title: 'Аналитик', status: 'new', created_at: AT, updated_at: AT },
  publications: { vacancy_id: 1, source_id: 'demo', external_id: '1', url: 'u', title: 't', description: 'd', match_key: 'm', fingerprint: 'f', first_seen_at: AT, last_seen_at: AT },
  analyses: { vacancy_id: 1, verdict: 'ok', reasons_json: '[]', analyzer: 'claude', created_at: AT },
  status_events: { vacancy_id: 1, status: 'new', actor: 'system', at: AT },
  jobs: { vacancy_id: 1, state: 'pending', next_attempt_at: AT, created_at: AT, updated_at: AT },
  check_runs: { started_at: AT },
  settings: { key: 'settings', value: '{}' },
  proximity_map: { subject: 'Kafka', kind: 'tool', level: 'have', source: 'seeker', updated_at: AT },
  contacts: { vacancy_id: 1, type: 'email', value: 'a@example.com', normalized: 'a@example.com', created_at: AT },
  messages: { vacancy_id: 1, format: 'email', text: 't', created_at: AT, updated_at: AT },
  disagreements: { vacancy_id: 1, system_verdict: 'ok', correct_verdict: 'no', created_at: AT },
  company_searches: { company_key: 'acme', company_label: 'Acme', searched_at: AT },
  company_people: { company_key: 'acme', name: 'Анна', source_url: 'u', found_at: AT },
  source_seen: { source_id: 'demo', external_id: '1', seen_at: AT },
  llm_calls: { kind: 'analysis', model: 'sonnet', effort: 'low', duration_ms: 1, outcome: 'ok', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, at: AT },
  conversations: { vacancy_id: null, scope: null, created_at: AT, updated_at: AT },
  conversation_messages: { conversation_id: 1, role: 'user', text: 't', created_at: AT },
  edits: { kind: 'settings', summary: 's', created_at: AT },
  profile_docs: { name: 'stories', text: 't', updated_at: AT },
  interviews: { vacancy_id: 1, stage: 'screen', starts_at: AT, duration_min: 60, employer_tz: 'UTC', created_at: AT, updated_at: AT },
  interview_reviews: { interview_id: 1, created_at: AT, updated_at: AT },
  resumes: { vacancy_id: 1, lang: 'ru', kind: 'version', doc_json: '{}', current: 1, created_at: AT, updated_at: AT },
  title_decisions: { source_id: 'demo', external_id: '1', title: 't', decision: 'keep', decided_at: AT },
};

const each = (column: string, values: readonly (string | number | null)[], rest: Row = {}): Row[] => values.map((value) => ({ ...rest, [column]: value }));
const statusRow = (status: string): Row => ({ status, status_owner: SYSTEM_SETS.includes(status) ? 'system' : 'user' });

/** Списки взяты из кода: новое значение без миграции роняет этот тест. */
const RULES: { table: string; good: Row[]; bad: Row[] }[] = [
  {
    table: 'vacancies',
    good: [
      ...Object.keys(STATUS_LABEL).map(statusRow),
      ...each('status', ['to_decide', 'rejected'], { status_owner: 'user' }),
      ...each('verdict', [...VERDICTS, null]),
      ...each('channel', [...Object.keys(CHANNEL_LABEL), null]),
      ...each('ready_result', [...Object.keys(TASKS), null]),
    ],
    bad: [
      { status: 'хрень', status_owner: 'user' },
      { status: 'to_decide', status_owner: 'агент' },
      ...each('status', ['skipped', 'applied', 'ignored', 'reply', 'offer', 'declined'], { status_owner: 'system' }),
      { status: 'new', status_owner: 'user' },
      { verdict: 'match' },
      { channel: 'почта' },
      { ready_result: 'constructor' },
    ],
  },
  {
    table: 'status_events',
    good: [...each('status', Object.keys(STATUS_LABEL), { actor: 'user' }), ...each('status', [...SYSTEM_SETS, 'ignored'], { actor: 'system' })],
    bad: [{ status: 'хрень', actor: 'user' }, { status: 'new', actor: 'агент' }, { status: 'offer', actor: 'system' }],
  },
  { table: 'analyses', good: each('verdict', VERDICTS), bad: each('verdict', ['stop', '']) },
  {
    table: 'disagreements',
    good: [...each('system_verdict', [...VERDICTS, null]), ...each('correct_verdict', VERDICTS)],
    bad: [{ system_verdict: 'stop' }, { correct_verdict: 'toString' }],
  },
  { table: 'publications', good: each('is_copy', [0, 1]), bad: each('is_copy', [2, 'да']) },
  { table: 'jobs', good: each('state', ['pending', 'running', 'done', 'failed']), bad: each('state', ['paused']) },
  {
    table: 'proximity_map',
    good: [...each('kind', Object.keys(KIND_LABEL)), ...each('level', Object.keys(LEVEL_LABEL)), ...each('level', ['have', 'near'], { kind: 'domain' }), ...each('source', ['seeker', 'agent'])],
    bad: [{ kind: 'soft' }, { level: 'medium' }, { source: 'модель' }, { kind: 'domain', level: 'far' }],
  },
  { table: 'contacts', good: each('type', Object.keys(CONTACT_TYPE_LABEL)), bad: each('type', ['constructor']) },
  { table: 'messages', good: each('format', Object.keys(MESSAGE_FORMAT_LABEL)), bad: each('format', ['sms']) },
  { table: 'conversation_messages', good: each('role', Object.keys(ROLES)), bad: each('role', ['system']) },
  {
    table: 'interviews',
    good: [...each('stage', INTERVIEW_STAGES), ...each('outcome', [...Object.keys(OUTCOMES), null]), ...each('duration_min', [5, 480])],
    bad: [{ stage: 'final' }, { outcome: 'maybe' }, ...each('duration_min', [4, 481, 30.5, 'час'])],
  },
  {
    table: 'resumes',
    good: [...each('lang', RESUME_LANGS), { kind: 'error', doc_json: null }, ...each('current', [0, 1])],
    bad: [{ lang: 'de' }, { kind: 'draft' }, { kind: 'version', doc_json: null }, { current: 2 }],
  },
  { table: 'interview_reviews', good: each('error_kind', ['limit', 'error', null]), bad: each('error_kind', ['сбой']) },
  { table: 'title_decisions', good: each('decision', TITLE_DECISIONS), bad: each('decision', ['drop']) },
];

const fresh = (upTo?: number): OpenDb => {
  const db = openDb(':memory:');
  migrate(db, upTo);
  return db;
};

/** Правила о значениях проверяются по одной таблице, без её родителей. */
const loose = (upTo?: number): OpenDb => {
  const db = fresh(upTo);
  db.exec('PRAGMA foreign_keys = OFF');
  return db;
};

function insert(db: OpenDb, table: string, row: Row = {}): number {
  const full = { ...ROWS[table], ...row };
  const columns = Object.keys(full);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(full)).lastInsertRowid);
}

const update = (db: OpenDb, table: string, row: Row) =>
  db.prepare(`UPDATE ${table} SET ${Object.keys(row).map((c) => `${c} = ?`).join(', ')}`).run(...Object.values(row));

const all = (db: OpenDb, sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));

const tables = (db: OpenDb) => all(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((row) => String(row.name));

const countRows = (db: OpenDb) => Object.fromEntries(tables(db).map((name) => [name, all(db, `SELECT COUNT(*) AS n FROM ${name}`)[0].n]));

test('значения из списков кода база принимает, остальные — нет, ни новой строкой, ни правкой', () => {
  for (const { table, good, bad } of RULES) {
    const db = loose();
    const tryRow = (row: Row, check: (write: () => unknown, what: string) => void) => {
      const what = `${table} ${JSON.stringify(row)}`;
      check(() => insert(db, table, row), `новая строка: ${what}`);
      db.exec(`DELETE FROM ${table}`);
      insert(db, table);
      check(() => update(db, table, row), `правка: ${what}`);
      db.exec(`DELETE FROM ${table}`);
    };
    for (const row of good) tryRow(row, (write, what) => assert.doesNotThrow(write, what));
    for (const row of bad) tryRow(row, (write, what) => assert.throws(write, REFUSED, what));
  }
});

test('в колонке JSON — только настоящий JSON своего вида; проверены все колонки *_json', () => {
  const db = loose();
  const anyKind = new Set(['edits.before_json', 'edits.after_json', 'settings.value']);
  let checked = 0;
  for (const table of tables(db)) {
    for (const { name } of all(db, `PRAGMA table_info(${table})`)) {
      const column = String(name);
      if (!column.endsWith('_json') && `${table}.${column}` !== 'settings.value') continue;
      checked++;
      const kinds = ['{}', '[]', '"строка"', '1'];
      const fits = (value: string) => {
        try {
          insert(db, table, { [column]: value });
          return true;
        } catch {
          return false;
        } finally {
          db.exec(`DELETE FROM ${table}`);
        }
      };
      assert.equal(kinds.filter(fits).length, anyKind.has(`${table}.${column}`) ? kinds.length : 1, `${table}.${column}: один вид — объект или список`);
      for (const value of ['', '{', 'строка']) {
        assert.throws(() => insert(db, table, { [column]: value }), REFUSED, `новая строка: ${table}.${column} = ${value}`);
        insert(db, table);
        assert.throws(() => update(db, table, { [column]: value }), REFUSED, `правка: ${table}.${column} = ${value}`);
        db.exec(`DELETE FROM ${table}`);
      }
    }
  }
  assert.equal(checked, 13);
});

test('у вакансии один оригинал и одна текущая версия резюме, общий разговор один', () => {
  const db = fresh();
  const id = insert(db, 'vacancies');
  const other = insert(db, 'vacancies');
  insert(db, 'publications', { vacancy_id: id });
  assert.throws(() => insert(db, 'publications', { vacancy_id: id, external_id: '2' }), /UNIQUE/);
  insert(db, 'publications', { vacancy_id: id, external_id: '2', is_copy: 1, copy_reason: 'повтор' });
  insert(db, 'publications', { vacancy_id: id, external_id: '3', is_copy: 1, copy_reason: 'повтор' });
  insert(db, 'publications', { vacancy_id: other, external_id: '4' });

  insert(db, 'resumes', { vacancy_id: id });
  assert.throws(() => insert(db, 'resumes', { vacancy_id: id }), /UNIQUE/);
  insert(db, 'resumes', { vacancy_id: id, current: 0 });
  insert(db, 'resumes', { vacancy_id: other });

  insert(db, 'conversations');
  assert.throws(() => insert(db, 'conversations'), /UNIQUE/);
  insert(db, 'conversations', { vacancy_id: id });
  insert(db, 'conversations', { scope: 'onboarding:role' });
  insert(db, 'conversations', { scope: 'onboarding:did' });
});

/** База до миграции 20 со всем, что прежние версии могли в ней оставить. */
function oldBase() {
  const db = fresh(19);
  const id = insert(db, 'vacancies', { status: 'ignored', status_owner: 'system' });
  const same = insert(db, 'vacancies', { status: 'to_decide', status_owner: 'system' });
  const first = insert(db, 'publications', { vacancy_id: id });
  const second = insert(db, 'publications', { vacancy_id: id, external_id: '2' });
  const copy = insert(db, 'publications', { vacancy_id: id, external_id: '3', is_copy: 1, copy_reason: 'повтор', similarity: 0.9 });
  const versions = [1, 1, 0].map((current) => insert(db, 'resumes', { vacancy_id: id, current }));
  insert(db, 'resumes', { vacancy_id: same });
  const talks = [insert(db, 'conversations'), insert(db, 'conversations'), insert(db, 'conversations', { vacancy_id: id })];
  talks.forEach((conversation_id, i) => insert(db, 'conversation_messages', { conversation_id, text: `реплика ${i}` }));
  insert(db, 'edits', { conversation_id: talks[1] });
  insert(db, 'proximity_map', { subject: 'Страхование', kind: 'domain', level: 'far' });
  insert(db, 'proximity_map', { subject: 'SAP', kind: 'tool', level: 'far' });
  return { db, id, same, first, second, copy, versions, talks };
}

test('миграция 20: старые нарушения исправлены, строк столько же', () => {
  const { db, id, same, first, second, copy, versions, talks } = oldBase();
  const before = countRows(db);
  migrate(db);
  assert.deepEqual(countRows(db), { ...before, conversations: 2 }, 'пропал только пустой второй общий разговор');
  assert.deepEqual(all(db, 'SELECT id, status, status_owner FROM vacancies ORDER BY id'), [
    { id, status: 'ignored', status_owner: 'user' },
    { id: same, status: 'to_decide', status_owner: 'system' },
  ]);
  assert.deepEqual(all(db, 'SELECT id, is_copy, copy_reason FROM publications ORDER BY id'), [
    { id: first, is_copy: 0, copy_reason: null },
    { id: second, is_copy: 1, copy_reason: 'исправлено при обновлении' },
    { id: copy, is_copy: 1, copy_reason: 'повтор' },
  ]);
  assert.deepEqual(all(db, `SELECT id FROM resumes WHERE current = 1 AND vacancy_id = ${id}`), [{ id: versions[1] }]);
  assert.equal(all(db, `SELECT id FROM resumes WHERE current = 1 AND vacancy_id = ${same}`).length, 1);
  assert.deepEqual(all(db, 'SELECT conversation_id, text FROM conversation_messages ORDER BY id'), [
    { conversation_id: talks[0], text: 'реплика 0' },
    { conversation_id: talks[0], text: 'реплика 1' },
    { conversation_id: talks[2], text: 'реплика 2' },
  ]);
  assert.deepEqual(all(db, 'SELECT conversation_id FROM edits'), [{ conversation_id: talks[0] }]);
  assert.deepEqual(all(db, 'SELECT subject, level FROM proximity_map ORDER BY id'), [{ subject: 'Страхование', level: 'near' }, { subject: 'SAP', level: 'far' }]);
  assert.deepEqual(brokenRows(db), {});
});

test('миграция 20: незнакомое не трогает — строка остаётся и живёт дальше, новую такую база не примет', () => {
  const db = loose(19);
  insert(db, 'vacancies', { status: 'хрень', verdict: 'stop' });
  insert(db, 'resumes', { doc_json: '"строка"' });
  insert(db, 'interviews', { duration_min: 0 });
  insert(db, 'messages', { stories_json: '{битый' });
  const before = countRows(db);
  migrate(db);
  assert.deepEqual(countRows(db), before);
  assert.deepEqual(all(db, 'SELECT status, verdict FROM vacancies'), [{ status: 'хрень', verdict: 'stop' }]);
  assert.deepEqual(brokenRows(db), { interviews: 1, messages: 1, resumes: 1, vacancies: 1 });

  update(db, 'vacancies', { title: 'другое', verdict: 'stop' });
  update(db, 'interviews', { duration_min: 0, outcome: 'next' });
  update(db, 'messages', { text: 'новый текст', stories_json: '{битый' });
  update(db, 'vacancies', { status: 'to_decide' });
  assert.throws(() => update(db, 'vacancies', { status: 'хрень' }), REFUSED, 'обратно — уже нельзя');
});

test('npm run doctor считает строки против правил, не показывает содержимого и ничего не оставляет рядом с базой', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jf-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const path = join(root, 'jobfinder.db');
  const write = (change: (db: OpenDb) => void) => {
    const db = openDb(path);
    change(db);
    db.close();
  };
  assert.equal(databaseReport(path).level, 'ok', 'базы ещё нет');
  assert.deepEqual(readdirSync(root), []);

  write((db) => {
    migrate(db, 19);
    insert(db, 'vacancies', { title: 'Секретная вакансия', status: 'хрень' });
  });
  assert.match(databaseReport(path).detail, /обновится при запуске/);
  write((db) => void migrate(db));
  const report = databaseReport(path);
  assert.equal(report.level, 'warn');
  assert.match(report.detail, /vacancies — 1/);
  assert.doesNotMatch(JSON.stringify(report), /Секретная|хрень/);
  assert.deepEqual(readdirSync(root), ['jobfinder.db']);

  write((db) => db.exec("UPDATE vacancies SET status = 'new'"));
  assert.equal(databaseReport(path).level, 'ok');

  const running = openDb(path);
  running.exec("DROP TRIGGER vacancies_update; UPDATE vacancies SET status = 'хрень'");
  assert.equal(databaseReport(path).level, 'warn', 'приложение запущено: последние записи ещё в -wal');
  running.close();

  write((db) => db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`));
  assert.equal(databaseReport(path).level, 'fail');
});

test('таблица, которой не было в версии 21, создаётся строгой: база сама не примет текст в числовую колонку', () => {
  const old = new Set(tables(fresh(21)));
  const db = fresh();
  const strict = new Map(all(db, 'PRAGMA table_list').map((row) => [String(row.name), row.strict]));
  assert.deepEqual(tables(db).filter((name) => !old.has(name) && strict.get(name) !== 1), [], 'допишите STRICT в CREATE TABLE');
});
