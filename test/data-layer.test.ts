import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb } from '../src/server/db.ts';
import type { OpenDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import { initLog } from '../src/server/log.ts';
import { readStructured } from '../src/server/analysis/claude.ts';
import { Worker } from '../src/server/worker.ts';
import * as repo from '../src/server/repo.ts';

// Строки базы читаются в типы в одном месте. Старые строки проверку базы не проходили — чтение к ним готово.

const AT = '2026-12-01T10:00:00.000Z';

/** База, какой она была до проверок: неверное значение в неё ещё ложится. */
function oldDb(): OpenDb {
  const db = openDb(':memory:');
  migrate(db);
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) db.exec(`DROP TRIGGER "${String(name)}"`);
  return db;
}

function vacancyIn(db: OpenDb, externalId: string): number {
  ingest(db, 'test', { externalId, url: `https://example.com/${externalId}`, title: `Повар ${externalId}`, company: `Кафе ${externalId}`, description: `Кухня номер ${externalId}, смены и меню.`, publishedAt: null });
  return Number(db.prepare('SELECT MAX(id) AS id FROM vacancies').get()?.id);
}

test('одна нечитаемая строка не прячет остальные', () => {
  const db = oldDb();
  const id = vacancyIn(db, '1');
  for (const [format, text] of [['fax', 'старое'], ['email', 'письмо']]) db.prepare('INSERT INTO messages (vacancy_id, format, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, format, text, AT, AT);
  assert.deepEqual(repo.messagesOf(db, id).map((m) => m.text), ['письмо']);

  db.prepare("INSERT INTO contacts (vacancy_id, type, value, normalized, created_at) VALUES (?, 'pager', '123', '123', ?)").run(id, AT);
  assert.deepEqual(repo.contactsOf(db, id).map((c) => [c.type, c.value]), [['other', '123']], 'контакт незнакомого вида остаётся виден');
});

test('битый JSON разбора не прячет вакансию', () => {
  const db = oldDb();
  const [broken, whole] = [vacancyIn(db, '1'), vacancyIn(db, '2')];
  const reasons = [{ level: 'refusal', requirement: 'Печь', quote: 'печь' }, { level: 'неизвестно' }, null];
  const insert = db.prepare("INSERT INTO analyses (vacancy_id, analyzer, verdict, reasons_json, result_json, created_at) VALUES (?, 'claude', 'no', ?, ?, ?)");
  insert.run(broken, '[{', '{', AT);
  insert.run(whole, JSON.stringify(reasons), JSON.stringify({ summary: 'Кухня' }), AT);
  const read = repo.listVacancies(db, 'new').map((v) => [v.id, v.reasons.map((r) => r.requirement), v.summary]);
  assert.deepEqual(read.toSorted((a, b) => Number(a[0]) - Number(b[0])), [[broken, [], null], [whole, ['Печь'], 'Кухня']]);
  assert.deepEqual(repo.getAnalysisDetails(db, broken)?.mapProposals, []);
});

test('битая настройка — ошибка, а не «настроек нет»: запись не заменяет её значением по умолчанию', () => {
  const db = oldDb();
  repo.updateSettings(db, { timeZone: 'Asia/Yerevan' });
  db.prepare("UPDATE settings SET value = '{' WHERE key = 'settings'").run();
  assert.throws(() => repo.getSettings(db), SyntaxError);
  assert.throws(() => repo.updateSettings(db, { concurrency: 2 }), SyntaxError);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'settings'").get()?.value, '{');
});

test('настройка, которую записала более новая версия, переживает запись', () => {
  const db = oldDb();
  repo.updateSettings(db, { concurrency: 2 });
  const stored = () => String(db.prepare("SELECT value FROM settings WHERE key = 'settings'").get()?.value);
  db.prepare("UPDATE settings SET value = ? WHERE key = 'settings'").run(stored().replace('{', '{"fromFuture":7,'));
  repo.updateSettings(db, { concurrency: 3 });
  assert.match(stored(), /"fromFuture":7/);
  assert.equal(repo.getSettings(db).concurrency, 3);
});

test('импорт карты из файла не стирает синонимы, которые добавил агент', () => {
  const db = oldDb();
  const entry = { subject: 'Гриль', kind: 'skill', level: 'near', evidence: 'год', section: 'Навыки' } as const;
  repo.addMapEntry(db, { ...entry, aliases: 'grill', source: 'agent' });
  repo.replaceSeekerMap(db, [{ ...entry, level: 'have', aliases: null, source: 'seeker' }]);
  assert.deepEqual(repo.proximityMap(db).map((e) => [e.level, e.aliases, e.source]), [['have', 'grill', 'seeker']]);
});

test('смена статуса и событие истории — одной операцией', () => {
  const db = oldDb();
  const id = vacancyIn(db, '1');
  const event = repo.moveStatus(db, id, { actor: 'user', status: 'skipped', note: 'не моё', at: AT });
  assert.deepEqual([repo.vacancyState(db, id)?.status, repo.vacancyState(db, id)?.statusOwner], ['skipped', 'user']);
  assert.equal(repo.lastStatusEvent(db, id), event);

  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON status_events BEGIN SELECT RAISE(ABORT, 'нет'); END");
  assert.throws(() => repo.moveStatus(db, id, { actor: 'user', status: 'applied', note: null, at: AT }));
  assert.equal(repo.vacancyState(db, id)?.status, 'skipped', 'событие не записалось — статус прежний');
});

test('повторная постановка в очередь не сбивает идущий разбор, а законченный начинает заново', () => {
  const db = oldDb();
  const id = vacancyIn(db, '1');
  const job = () => ({ ...db.prepare('SELECT state, attempts FROM jobs WHERE vacancy_id = ?').get(id) });
  db.prepare("UPDATE jobs SET state = 'running', attempts = 2").run();
  repo.enqueue(db, id, AT);
  assert.deepEqual(job(), { state: 'running', attempts: 2 });
  db.prepare("UPDATE jobs SET state = 'done'").run();
  repo.enqueue(db, id, AT);
  assert.deepEqual(job(), { state: 'pending', attempts: 0 });
});

test('ответ модели, который не читается, в журнал и в базу не попадает: в нём могут быть слова из резюме', async () => {
  const db = oldDb();
  vacancyIn(db, '1');
  const log = join(mkdtempSync(join(tmpdir(), 'jf-answer-')), 'app.log');
  initLog(log);
  for (const answer of ['Demo Person six years at Lumen Pay fits this role', 'Demo Person: rate limit of the API was my task']) {
    const read = readStructured(answer);
    assert.ok(read.kind !== 'ok');
    assert.doesNotMatch(JSON.stringify(read), /Demo Person|Lumen/);
    const worker = new Worker(db, { analyzer: { name: 'fake', analyze: async () => read } });
    db.prepare("UPDATE jobs SET state = 'pending', attempts = 0, next_attempt_at = '2026-01-01T00:00:00.000Z'").run();
    worker.step();
    await new Promise((resolve) => setTimeout(resolve, 50));
    worker.stop();
  }
  const jobs = JSON.stringify(db.prepare('SELECT last_error FROM jobs').all());
  assert.match(jobs + readFileSync(log, 'utf8'), /ответ Claude не читается/, 'причина названа');
  assert.doesNotMatch(jobs + readFileSync(log, 'utf8'), /Demo Person|Lumen/);
});

test('нечитаемая строка базы попадает в журнал названием колонки, без значения: в нём могут быть личные данные', () => {
  const db = oldDb();
  const id = vacancyIn(db, '1');
  const log = join(mkdtempSync(join(tmpdir(), 'jf-rows-')), 'app.log');
  initLog(log);
  db.prepare('INSERT INTO messages (vacancy_id, format, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, 'письмо для Demo Person', 'text of Demo Person', AT, AT);
  db.prepare("INSERT INTO resumes (vacancy_id, lang, kind, doc_json, current, created_at, updated_at) VALUES (?, 'Demo Person', 'version', '{}', 1, ?, ?)").run(id, AT, AT);
  assert.deepEqual([repo.messagesOf(db, id), repo.resumeVersions(db, id)], [[], []]);
  const written = readFileSync(log, 'utf8');
  assert.match(written, /не читается: format/);
  assert.match(written, /не читается: lang/);
  assert.doesNotMatch(written, /Demo Person/);
});
