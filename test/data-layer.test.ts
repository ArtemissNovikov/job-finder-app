import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, openDb } from '../src/server/db.ts';
import type { OpenDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';

// ADR 0017: строки базы читаются в типы в одном месте. Старые строки проверку базы не проходили — чтение к ним готово.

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

test('ADR 0017: одна нечитаемая строка не прячет остальные', () => {
  const db = oldDb();
  const id = vacancyIn(db, '1');
  for (const [format, text] of [['fax', 'старое'], ['email', 'письмо']]) db.prepare('INSERT INTO messages (vacancy_id, format, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, format, text, AT, AT);
  assert.deepEqual(repo.messagesOf(db, id).map((m) => m.text), ['письмо']);

  db.prepare("INSERT INTO contacts (vacancy_id, type, value, normalized, created_at) VALUES (?, 'pager', '123', '123', ?)").run(id, AT);
  assert.deepEqual(repo.contactsOf(db, id).map((c) => [c.type, c.value]), [['other', '123']], 'контакт незнакомого вида остаётся виден');
});

test('ADR 0017: битый JSON разбора не прячет вакансию', () => {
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

test('ADR 0017: битая настройка — ошибка, а не «настроек нет»: запись не заменяет её значением по умолчанию', () => {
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

test('ADR 0012: импорт карты из файла не стирает синонимы, которые добавил агент', () => {
  const db = oldDb();
  const entry = { subject: 'Гриль', kind: 'skill', level: 'near', evidence: 'год', section: 'Навыки' } as const;
  repo.addMapEntry(db, { ...entry, aliases: 'grill', source: 'agent' });
  repo.replaceSeekerMap(db, [{ ...entry, level: 'have', aliases: null, source: 'seeker' }]);
  assert.deepEqual(repo.proximityMap(db).map((e) => [e.level, e.aliases, e.source]), [['have', 'grill', 'seeker']]);
});

test('ST-02: смена статуса и событие истории — одной операцией', () => {
  const db = oldDb();
  const id = vacancyIn(db, '1');
  const event = repo.moveStatus(db, id, { actor: 'user', status: 'skipped', note: 'не моё', at: AT });
  assert.deepEqual([repo.vacancyState(db, id)?.status, repo.vacancyState(db, id)?.statusOwner], ['skipped', 'user']);
  assert.equal(repo.lastStatusEvent(db, id), event);

  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON status_events BEGIN SELECT RAISE(ABORT, 'нет'); END");
  assert.throws(() => repo.moveStatus(db, id, { actor: 'user', status: 'applied', note: null, at: AT }));
  assert.equal(repo.vacancyState(db, id)?.status, 'skipped', 'событие не записалось — статус прежний');
});

test('ST-04: повторная постановка в очередь не сбивает идущий разбор, а законченный начинает заново', () => {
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
