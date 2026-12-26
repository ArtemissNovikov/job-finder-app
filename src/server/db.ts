import { DatabaseSync, backup } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sealed: unique symbol = Symbol('sealed');

/** База у того, кто её открыл: запуск, миграции, восстановление, тесты. */
export class OpenDb extends DatabaseSync {
  readonly [sealed] = 'Db';
}

/** База у остального кода: ни запроса, ни закрытия — только передать дальше, в `repo.ts`. */
export type Db = Pick<OpenDb, typeof sealed>;

/** Запросы пишутся только в `data/`: туда `raw` и отдаёт базу (ADR 0017). */
export function raw(db: Db): OpenDb {
  if (!(db instanceof OpenDb)) throw new TypeError('это не база приложения');
  return db;
}

export const closeDb = (db: Db): void => raw(db).close();

export type Row = Record<string, SQLOutputValue>;
export type Param = SQLInputValue;

/** Колонки, от которых зависит правило, и условие, при котором новое значение не годится. */
type Rule = [columns: string, broken: string];

const oneOf = (column: string, ...values: string[]): Rule => [column, `NEW.${column} NOT IN (${values.map((v) => `'${v}'`).join(', ')})`];
const json = (column: string, kind: 'object' | 'array'): Rule => [column, `iif(json_valid(NEW.${column}), json_type(NEW.${column}) <> '${kind}', NEW.${column} IS NOT NULL)`];
const anyJson = (column: string): Rule => [column, `NOT json_valid(NEW.${column})`];

/** Правка проверяет только то, что меняет: старая строка, которая нарушает правило, остаётся рабочей. */
function guard(table: string, ...rules: Rule[]): string {
  const checks = (condition: (rule: Rule) => string) =>
    rules.map((rule) => `    SELECT RAISE(ABORT, '${table}.${rule[0]}: такого значения база не принимает') WHERE ${condition(rule)};\n`).join('');
  const changed = (columns: string) => columns.split(', ').map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ');
  return `
  CREATE TRIGGER ${table}_insert AFTER INSERT ON ${table} BEGIN
${checks(([, broken]) => broken)}  END;
  CREATE TRIGGER ${table}_update AFTER UPDATE ON ${table} BEGIN
${checks(([columns, broken]) => `CASE WHEN ${changed(columns)} THEN ${broken} END`)}  END;
  `;
}

const STATUSES_20 = ['new', 'to_decide', 'rejected', 'skipped', 'applied', 'ignored', 'reply', 'screen', 'tech', 'fit', 'offer', 'declined'];
const VERDICTS_20 = ['ok', 'caveats', 'no'];

/** Миграции применяются по порядку; уже выпущенные не правятся — только новые в конец. */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE vacancies (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    company TEXT,
    status TEXT NOT NULL,
    verdict TEXT,
    analysis_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX vacancies_status ON vacancies(status);

  CREATE TABLE publications (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL REFERENCES vacancies(id),
    source_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    company TEXT,
    description TEXT NOT NULL,
    published_at TEXT,
    match_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    is_copy INTEGER NOT NULL DEFAULT 0,
    copy_reason TEXT,
    similarity REAL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    UNIQUE (source_id, external_id)
  );
  CREATE INDEX publications_vacancy ON publications(vacancy_id);
  CREATE INDEX publications_match_key ON publications(match_key);
  CREATE INDEX publications_fingerprint ON publications(fingerprint);

  CREATE TABLE analyses (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL REFERENCES vacancies(id),
    verdict TEXT NOT NULL,
    reasons_json TEXT NOT NULL,
    analyzer TEXT NOT NULL,
    model TEXT,
    duration_ms INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE INDEX analyses_vacancy ON analyses(vacancy_id);

  CREATE TABLE status_events (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL REFERENCES vacancies(id),
    status TEXT NOT NULL,
    actor TEXT NOT NULL,
    note TEXT,
    at TEXT NOT NULL
  );
  CREATE INDEX status_events_vacancy ON status_events(vacancy_id);

  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL UNIQUE REFERENCES vacancies(id),
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX jobs_state ON jobs(state, next_attempt_at);

  CREATE TABLE check_runs (
    id INTEGER PRIMARY KEY,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    results_json TEXT
  );

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE proximity_map (
    id INTEGER PRIMARY KEY,
    subject TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    level TEXT NOT NULL,
    evidence TEXT,
    aliases TEXT,
    source TEXT NOT NULL,
    section TEXT,
    updated_at TEXT NOT NULL
  );

  ALTER TABLE analyses ADD COLUMN result_json TEXT;
  ALTER TABLE analyses ADD COLUMN effort TEXT;
  ALTER TABLE analyses ADD COLUMN prompt_hash TEXT;
  ALTER TABLE analyses ADD COLUMN rules_hash TEXT;
  ALTER TABLE analyses ADD COLUMN map_hash TEXT;

  ALTER TABLE publications ADD COLUMN hints_json TEXT;
  `,
  `
  ALTER TABLE vacancies ADD COLUMN status_owner TEXT NOT NULL DEFAULT 'system';
  ALTER TABLE vacancies ADD COLUMN seen_at TEXT;
  ALTER TABLE vacancies ADD COLUMN channel TEXT;
  ALTER TABLE vacancies ADD COLUMN last_contact_at TEXT;

  CREATE TABLE contacts (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL REFERENCES vacancies(id),
    type TEXT NOT NULL,
    value TEXT NOT NULL,
    normalized TEXT NOT NULL,
    name TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX contacts_vacancy ON contacts(vacancy_id);
  CREATE INDEX contacts_normalized ON contacts(normalized);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL REFERENCES vacancies(id),
    format TEXT NOT NULL,
    subject TEXT,
    text TEXT NOT NULL,
    max_chars INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (vacancy_id, format)
  );

  CREATE TABLE disagreements (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL REFERENCES vacancies(id),
    system_verdict TEXT,
    correct_verdict TEXT NOT NULL,
    comment TEXT,
    created_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE company_searches (
    company_key TEXT PRIMARY KEY,
    company_label TEXT NOT NULL,
    searched_at TEXT NOT NULL,
    notes TEXT,
    model TEXT,
    duration_ms INTEGER
  );

  CREATE TABLE company_people (
    id INTEGER PRIMARY KEY,
    company_key TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT,
    priority INTEGER,
    why TEXT,
    linkedin_url TEXT,
    email TEXT,
    email_kind TEXT,
    email_evidence_url TEXT,
    email_pattern TEXT,
    telegram TEXT,
    source_url TEXT NOT NULL,
    confidence TEXT,
    found_at TEXT NOT NULL
  );
  CREATE INDEX company_people_key ON company_people(company_key);
  `,
  `
  ALTER TABLE company_searches ADD COLUMN company_linkedin_url TEXT;
  `,
  `
  CREATE TABLE source_seen (
    source_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (source_id, external_id)
  );
  `,
  `
  CREATE TABLE llm_calls (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    vacancy_id INTEGER,
    model TEXT NOT NULL,
    effort TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_creation_tokens INTEGER NOT NULL,
    cost_usd REAL,
    turns INTEGER,
    at TEXT NOT NULL
  );
  CREATE INDEX llm_calls_at ON llm_calls(at);
  `,
  `
  ALTER TABLE messages ADD COLUMN projects_json TEXT;
  `,
  `
  ALTER TABLE messages ADD COLUMN gaps_json TEXT;
  `,
  `
  CREATE TABLE conversations (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER UNIQUE REFERENCES vacancies(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE conversation_messages (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    data_json TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX conversation_messages_conversation ON conversation_messages(conversation_id);

  CREATE TABLE edits (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    conversation_id INTEGER,
    vacancy_id INTEGER,
    created_at TEXT NOT NULL,
    undone_at TEXT
  );

  CREATE TABLE profile_docs (
    name TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE vacancies ADD COLUMN ready_result TEXT;
  `,
  `
  ALTER TABLE messages RENAME COLUMN projects_json TO stories_json;
  UPDATE profile_docs SET name = 'stories' WHERE name = 'projects';
  UPDATE profile_docs SET text = REPLACE(REPLACE(REPLACE(REPLACE(text,
    '# Проекты соискателя', '# Истории соискателя'),
    'Что соискатель делал на каждом проекте и чего добился — источник пунктов',
    'Истории соискателя: что он делал на проектах и чего добился, по эпизодам (в одном проекте их бывает несколько) — источник пунктов'),
    'Из приложения — в чате агента настройки (ADR 0012): проекты хранятся в базе',
    'Из приложения — в чате агента настройки (ADR 0012): истории хранятся в базе'),
    '«Коротко» у каждого проекта', '«Коротко» у каждой истории')
  WHERE name = 'stories';
  UPDATE edits SET kind = 'story_set' WHERE kind = 'project_set';
  UPDATE edits SET summary = 'Истории · ' || substr(summary, 11) WHERE summary LIKE 'Проекты · %';
  UPDATE conversation_messages SET data_json = REPLACE(REPLACE(data_json, '"project_set"', '"story_set"'), 'Проекты · ', 'Истории · ') WHERE data_json LIKE '%"project_set"%';
  `,
  `
  UPDATE vacancies SET seen_at = NULL WHERE status = 'rejected' AND status_owner = 'system';
  `,
  `
  CREATE TABLE IF NOT EXISTS interviews (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL REFERENCES vacancies(id),
    stage TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    duration_min INTEGER NOT NULL,
    employer_tz TEXT NOT NULL,
    link TEXT,
    in_calendar INTEGER NOT NULL DEFAULT 0,
    outcome TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS interviews_vacancy ON interviews(vacancy_id);
  CREATE INDEX IF NOT EXISTS interviews_start ON interviews(starts_at);
  `,
  // 15 — резюме под вакансию (08 TP-3b, ADR 0015): история версий (каждая сборка и правка), одна текущая; ошибка сборки без версий.
  `
  CREATE TABLE IF NOT EXISTS resumes (
    id INTEGER PRIMARY KEY,
    vacancy_id INTEGER NOT NULL REFERENCES vacancies(id),
    lang TEXT NOT NULL,
    kind TEXT NOT NULL,
    doc_json TEXT,
    edited INTEGER NOT NULL DEFAULT 0,
    current INTEGER NOT NULL DEFAULT 0,
    data_hash TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS resumes_vacancy ON resumes(vacancy_id, lang, kind);
  `,
  // 16 — разбор интервью по транскрипту (08 TP-5c): своё название этапа «другое» (IV-02); транскрипт и разбор — по одному на интервью.
  `
  ALTER TABLE interviews ADD COLUMN stage_name TEXT;
  CREATE TABLE IF NOT EXISTS interview_reviews (
    interview_id INTEGER PRIMARY KEY REFERENCES interviews(id) ON DELETE CASCADE,
    file_name TEXT,
    parse_error TEXT,
    turns_json TEXT,
    diarized INTEGER NOT NULL DEFAULT 0,
    me TEXT,
    analysis_json TEXT,
    analysis_hash TEXT,
    error TEXT,
    error_kind TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 17 — три вердикта вместо четырёх (06 раздел 2, 2026-11-25): мэтч → ok, слабый гэп → caveats, сильный гэп и стоп-фактор → no;
  // уровни причин: stop и strong_gap → refusal, weak_gap → caveat; оценка stop → condition. Записи пишет JSON.stringify — без пробелов.
  `
  UPDATE vacancies SET verdict = CASE verdict WHEN 'match' THEN 'ok' WHEN 'weak_gap' THEN 'caveats' WHEN 'strong_gap' THEN 'no' WHEN 'stop' THEN 'no' ELSE verdict END
    WHERE verdict IS NOT NULL;
  UPDATE analyses SET verdict = CASE verdict WHEN 'match' THEN 'ok' WHEN 'weak_gap' THEN 'caveats' WHEN 'strong_gap' THEN 'no' WHEN 'stop' THEN 'no' ELSE verdict END;
  UPDATE disagreements SET
    system_verdict = CASE system_verdict WHEN 'match' THEN 'ok' WHEN 'weak_gap' THEN 'caveats' WHEN 'strong_gap' THEN 'no' WHEN 'stop' THEN 'no' ELSE system_verdict END,
    correct_verdict = CASE correct_verdict WHEN 'match' THEN 'ok' WHEN 'weak_gap' THEN 'caveats' WHEN 'strong_gap' THEN 'no' WHEN 'stop' THEN 'no' ELSE correct_verdict END;
  UPDATE analyses SET reasons_json = REPLACE(REPLACE(REPLACE(REPLACE(reasons_json,
      '"level":"stop"', '"level":"refusal"'),
      '"level":"strong_gap"', '"level":"refusal"'),
      '"level":"weak_gap"', '"level":"caveat"'),
      '"assessment":"stop"', '"assessment":"condition"')
    WHERE reasons_json LIKE '%"level":"%';
  `,
  `
  CREATE TABLE IF NOT EXISTS title_decisions (
    source_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    title TEXT NOT NULL,
    company TEXT,
    url TEXT,
    decision TEXT NOT NULL,
    role TEXT,
    grade TEXT,
    decided_at TEXT NOT NULL,
    restored_at TEXT,
    PRIMARY KEY (source_id, external_id)
  );
  CREATE INDEX IF NOT EXISTS title_decisions_dropped ON title_decisions(decision, decided_at);
  `,
  `
  ALTER TABLE conversations ADD COLUMN scope TEXT;
  CREATE UNIQUE INDEX conversations_scope ON conversations(scope) WHERE scope IS NOT NULL;
  `,
  `
  UPDATE vacancies SET status_owner = 'user' WHERE status_owner = 'system'
    AND status IN ('skipped', 'applied', 'ignored', 'reply', 'screen', 'tech', 'fit', 'offer', 'declined');
  UPDATE publications SET is_copy = 1, copy_reason = 'исправлено при обновлении'
    WHERE is_copy = 0 AND id NOT IN (SELECT MIN(id) FROM publications WHERE is_copy = 0 GROUP BY vacancy_id);
  UPDATE resumes SET current = 0
    WHERE kind = 'version' AND current = 1 AND id NOT IN (SELECT MAX(id) FROM resumes WHERE kind = 'version' AND current = 1 GROUP BY vacancy_id);
  UPDATE proximity_map SET level = 'near' WHERE kind = 'domain' AND level = 'far';
  UPDATE conversation_messages SET conversation_id = (SELECT MIN(id) FROM conversations WHERE vacancy_id IS NULL AND scope IS NULL)
    WHERE conversation_id IN (SELECT id FROM conversations WHERE vacancy_id IS NULL AND scope IS NULL);
  UPDATE edits SET conversation_id = (SELECT MIN(id) FROM conversations WHERE vacancy_id IS NULL AND scope IS NULL)
    WHERE conversation_id IN (SELECT id FROM conversations WHERE vacancy_id IS NULL AND scope IS NULL);
  DELETE FROM conversations WHERE vacancy_id IS NULL AND scope IS NULL
    AND id <> (SELECT MIN(id) FROM conversations WHERE vacancy_id IS NULL AND scope IS NULL);

  CREATE UNIQUE INDEX publications_original ON publications(vacancy_id) WHERE is_copy = 0;
  CREATE UNIQUE INDEX resumes_current ON resumes(vacancy_id) WHERE kind = 'version' AND current = 1;
  CREATE UNIQUE INDEX conversations_general ON conversations((vacancy_id IS NULL)) WHERE vacancy_id IS NULL AND scope IS NULL;
  ` +
    guard(
      'vacancies',
      oneOf('status', ...STATUSES_20),
      oneOf('status_owner', 'system', 'user'),
      ['status, status_owner', "iif(NEW.status_owner = 'system', NEW.status NOT IN ('new', 'to_decide', 'rejected'), NEW.status = 'new')"],
      oneOf('verdict', ...VERDICTS_20),
      oneOf('channel', 'direct', 'agency'),
      oneOf('ready_result', 'message', 'contacts', 'resume', 'review'),
    ) +
    guard('status_events', oneOf('status', ...STATUSES_20), oneOf('actor', 'system', 'user'), [
      'status, actor',
      "NEW.actor = 'system' AND NEW.status NOT IN ('new', 'to_decide', 'rejected', 'ignored')",
    ]) +
    guard('analyses', oneOf('verdict', ...VERDICTS_20), json('reasons_json', 'array'), json('result_json', 'object')) +
    guard('disagreements', oneOf('system_verdict', ...VERDICTS_20), oneOf('correct_verdict', ...VERDICTS_20)) +
    guard('publications', ['is_copy', 'NEW.is_copy NOT IN (0, 1)'], json('hints_json', 'object')) +
    guard('jobs', oneOf('state', 'pending', 'running', 'done', 'failed')) +
    guard('proximity_map', oneOf('kind', 'skill', 'tool', 'domain', 'role'), oneOf('level', 'have', 'near', 'far'), oneOf('source', 'seeker', 'agent'), [
      'kind, level',
      "NEW.kind = 'domain' AND NEW.level = 'far'",
    ]) +
    guard('contacts', oneOf('type', 'telegram', 'linkedin', 'email', 'phone', 'other')) +
    guard('messages', oneOf('format', 'email', 'telegram', 'linkedin', 'site'), json('stories_json', 'array'), json('gaps_json', 'array')) +
    guard('conversation_messages', oneOf('role', 'user', 'agent', 'app', 'event'), json('data_json', 'object')) +
    guard('interviews', oneOf('stage', 'screen', 'tech', 'fit', 'manager', 'other'), oneOf('outcome', 'next', 'declined'), [
      'duration_min',
      "typeof(NEW.duration_min) <> 'integer' OR NEW.duration_min NOT BETWEEN 5 AND 480",
    ]) +
    guard('resumes', oneOf('lang', 'en', 'ru'), oneOf('kind', 'version', 'error'), ['current', 'NEW.current NOT IN (0, 1)'], json('doc_json', 'object'), [
      'kind, doc_json',
      "NEW.kind = 'version' AND NEW.doc_json IS NULL",
    ]) +
    guard('interview_reviews', oneOf('error_kind', 'limit', 'error'), json('turns_json', 'array'), json('analysis_json', 'object')) +
    guard('edits', anyJson('before_json'), anyJson('after_json')) +
    guard('check_runs', json('results_json', 'array')) +
    guard('settings', anyJson('value')) +
    guard('title_decisions', oneOf('decision', 'keep', 'drop_role', 'drop_grade')),
];

export function openDb(path: string): OpenDb {
  const db = new OpenDb(path);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** Не оставляет рядом файлов: `-wal` нет — базу никто не держит, и SQLite не нужно заводить его ради чтения. */
export function openReadOnly(path: string): OpenDb {
  const url = pathToFileURL(path);
  if (!existsSync(`${path}-wal`)) url.searchParams.set('immutable', '1');
  return new OpenDb(url, { readOnly: true });
}

export class NewerDatabaseError extends Error {
  constructor(version: number) {
    super(
      `база новее приложения: версия базы ${version}, приложение знает ${MIGRATIONS.length}. База не изменена. ` +
        'Обновите приложение (git pull, затем npm install) или верните копию, сделанную до обновления: npm run restore',
    );
  }
}

/** NFR-38: версия базы; база новее приложения — отказ. */
export function knownVersion(db: OpenDb): number {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version > MIGRATIONS.length) throw new NewerDatabaseError(version);
  return version;
}

export function migrate(db: OpenDb, upTo = MIGRATIONS.length): number {
  const current = knownVersion(db);
  for (let version = current; version < upTo; version++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
  }
  return MIGRATIONS.length;
}

type Sync<T> = T extends PromiseLike<unknown> ? never : T;

/** Внутри другой транзакции — её часть: откатывается отдельно, а вместе с внешней — целиком. */
export function transaction<T>(sealedDb: Db, fn: () => Sync<T>): Sync<T> {
  const db = raw(sealedDb);
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT nested' : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(nested ? 'RELEASE nested' : 'COMMIT');
    return result;
  } catch (error) {
    // Полный диск SQLite откатывает сам: второй ROLLBACK скрыл бы настоящую ошибку.
    if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO nested; RELEASE nested' : 'ROLLBACK');
    throw error;
  }
}

export const backupStamp = (at = new Date()): string => at.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/** NFR-09: копия базы при запуске, до миграций; хранятся последние `keep` копий. */
export async function backupOnStart(dbPath: string, backupDir: string, keep = 10): Promise<string | null> {
  if (!existsSync(dbPath)) return null;
  const target = join(backupDir, `jobfinder-${backupStamp()}.db`);
  const source = new OpenDb(dbPath, { readOnly: true });
  try {
    knownVersion(source);
    await backup(source, target);
  } finally {
    source.close();
  }
  const old = readdirSync(backupDir)
    .filter((name) => /^jobfinder-\d{8}-\d{6}\.db$/.test(name))
    .sort()
    .reverse()
    .slice(keep);
  for (const name of old) rmSync(join(backupDir, name), { force: true });
  return target;
}
