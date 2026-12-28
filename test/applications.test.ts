import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';
import * as app from '../src/server/applications.ts';
import { highlight } from '../src/web/highlight.ts';
import type { Reason, Verdict } from '../src/shared/types.ts';
import { generateMessage } from '../src/server/messages.ts';
import * as resume from '../src/server/resume.ts';
import { launches } from './fake-claude.ts';
import { undoLast } from './support.ts';

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

/** Вакансия, уже разобранная анализом, с заданным вердиктом. */
function analyzed(db: ReturnType<typeof freshDb>, n: number, verdict: Verdict, company = `Компания ${n}`) {
  ingest(db, 'demo', {
    externalId: String(n),
    url: `https://example.com/${n}`,
    title: `Аналитик ${n}`,
    company,
    description: `Вакансия номер ${n}: требования, обязанности и условия работы — текст ${n}.`,
    publishedAt: null,
  });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict, reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  return job.vacancyId;
}

const status = (db: ReturnType<typeof freshDb>, id: number) =>
  ({ ...db.prepare('SELECT status, status_owner FROM vacancies WHERE id = ?').get(id) });

test('пропуск и отмена: статус соискателя, затем возврат к системному (ST-01)', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  app.skip(db, id);
  assert.deepEqual(status(db, id), { status: 'skipped', status_owner: 'user' });
  undoLast(db, id);
  assert.deepEqual(status(db, id), { status: 'to_decide', status_owner: 'system' });
  assert.throws(() => undoLast(db, id), app.ActionError);
});

test('08 ST-02: «Отменить» касается своего действия: после него сделали другое — отказ, ничего не меняется', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  const applied = app.apply(db, id, [{ type: 'telegram', value: '@first' }]);
  const wrote = app.addContact(db, id, { type: 'telegram', value: '@second' });
  const kept = () => [status(db, id).status, app.getCard(db, id).contacts.map((c) => c.value), app.getCard(db, id).history.length];
  const before = kept();
  assert.throws(() => app.undoStatus(db, id, applied), (e) => e instanceof app.ActionError && /уже/.test(e.message));
  assert.throws(() => app.undoStatus(db, analyzed(db, 2, 'ok'), wrote), app.ActionError, 'событие чужой вакансии');
  assert.deepEqual(kept(), before);
  app.undoStatus(db, id, wrote);
  app.undoStatus(db, id, applied);
  assert.deepEqual(kept().slice(0, 2), ['to_decide', []]);
});

test('08 IV-05: отклик с записанным интервью не отменяется — интервью осталось бы без отклика', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  const applied = app.apply(db, id, []);
  repo.insertInterview(db, id, { stage: 'other', stageName: 'Знакомство', startsAt: '2026-11-12T06:00:00.000Z', durationMin: 30, employerTz: 'UTC', link: null, inCalendar: false });
  assert.throws(() => app.undoStatus(db, id, applied), (e) => e instanceof app.ActionError && /интервью/.test(e.message));
  assert.equal(status(db, id).status, 'applied');
});

test('BR-09: несогласие переносит системную вакансию и пишет журнал; отмена убирает запись', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  assert.notEqual(app.disagree(db, id, 'no', 'нужен SAP').statusEvent, null);
  assert.deepEqual(status(db, id), { status: 'rejected', status_owner: 'user' });
  const journal = () => db.prepare('SELECT system_verdict, correct_verdict FROM disagreements').all().map((r) => ({ ...r }));
  assert.deepEqual(journal(), [{ system_verdict: 'ok', correct_verdict: 'no' }]);

  // Статус уже поставил соискатель — вакансия остаётся на месте, но журнал пополняется.
  assert.equal(app.disagree(db, id, 'no', null).statusEvent, null);
  assert.equal(journal().length, 2);

  undoLast(db, id); // отменяет перенос из первого несогласия
  assert.deepEqual(status(db, id), { status: 'to_decide', status_owner: 'system' });
  assert.equal(journal().length, 1);
});

test('отклик: контакты, предупреждения D-9 (по компании) и CR-04, поиск по нику (CR-03)', () => {
  const db = freshDb();
  const first = analyzed(db, 1, 'ok', 'ООО Acme');
  const second = analyzed(db, 2, 'caveats', 'Acme');
  app.apply(db, first, [{ type: 'telegram', value: 'https://t.me/Recruiter_Anna', name: 'Анна' }]);
  assert.deepEqual(status(db, first), { status: 'applied', status_owner: 'user' });

  const warnings = app.applyWarnings(db, second, ['@recruiter_anna']);
  assert.deepEqual(
    warnings.map((w) => w.kind),
    ['company', 'contact'],
  );
  assert.match(warnings[0].text, /уже есть ваш отклик от \d\d\.\d\d/);

  const found = app.listApplications(db, 'active', '@RECRUITER_ANNA');
  assert.deepEqual(
    found.map((r) => r.id),
    [first],
  );
  assert.equal(found[0].daysWithoutReply, 0);
});

test('отмена отклика убирает контакты и канал; канал — по публикатору, без выбора (D-10)', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  app.apply(db, id, [{ type: 'email', value: 'hr@acme.example' }]);
  undoLast(db, id);
  assert.equal(status(db, id).status, 'to_decide');
  assert.equal(app.getCard(db, id).contacts.length, 0);
  assert.equal(app.getCard(db, id).row.channel, null);
});

test('«Игнор» через 14 дней; новый контакт возвращает «Отклик» и сбрасывает счётчик (CR-07)', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  app.apply(db, id, [{ type: 'telegram', value: '@hr' }]);
  const day = 86_400_000;
  assert.equal(app.sweepIgnored(db, new Date(Date.now() + 13 * day)), 0);
  assert.equal(app.sweepIgnored(db, new Date(Date.now() + 15 * day)), 1);
  assert.deepEqual(status(db, id), { status: 'ignored', status_owner: 'user' });
  const history = () => app.getCard(db, id).history.map((h) => [h.status, h.actor]);
  assert.deepEqual(history().at(-1), ['ignored', 'system']);

  app.addContact(db, id, { type: 'telegram', value: '@hr2' });
  assert.equal(status(db, id).status, 'applied');
  assert.equal(app.sweepIgnored(db, new Date(Date.now() + 13 * day)), 0);
  assert.equal(app.getCard(db, id).contacts.length, 2);
});

test('ручная смена статуса после отклика попадает в «Завершённые»', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  app.apply(db, id, []);
  app.setStatus(db, id, 'offer');
  assert.deepEqual(
    app.listApplications(db, 'finished', '').map((r) => r.status),
    ['offer'],
  );
  assert.throws(() => app.setStatus(db, id, 'new'), app.ActionError);
});

test('подсветка: цитата находится несмотря на пробелы и регистр, подсвечивается строка, при пересечении побеждает более тяжёлая', () => {
  const text = 'Требования:\nKafka   обязательна.\nЖелательно знание Camunda.';
  const reason = (quote: string, level: Reason['level']): Reason => ({ level, quote, requirement: quote });
  const segments = highlight(text, [
    reason('kafka обязательна', 'covered'),
    reason('Kafka обязательна.', 'refusal'),
    reason('знание Camunda', 'caveat'),
    reason('нет такой фразы', 'refusal'),
  ]);
  assert.equal(segments.map((s) => s.text).join(''), text, 'текст не теряется');
  const marked = segments.filter((s) => s.reason).map((s) => [s.text, s.reason!.level]);
  assert.deepEqual(marked, [
    ['Kafka   обязательна.', 'refusal'],
    ['Желательно знание Camunda.', 'caveat'],
  ]);

  // Сплошной абзац длиннее 300 символов — подсвечивается только фрагмент.
  const long = `${'слово '.repeat(60)}знание Camunda ${'слово '.repeat(10)}`;
  const part = highlight(long, [reason('знание Camunda', 'caveat')]).filter((s) => s.reason);
  assert.deepEqual(part.map((s) => s.text), ['знание Camunda']);
});

test('BR-09: «не согласен» после отклика — запись в журнал, вакансия остаётся в «Моих откликах»', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  app.apply(db, id, []);
  assert.equal(app.disagree(db, id, 'no', 'понял после интервью').statusEvent, null);
  assert.deepEqual(status(db, id), { status: 'applied', status_owner: 'user' });
  const rows = db.prepare('SELECT system_verdict, correct_verdict, comment FROM disagreements').all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ system_verdict: 'ok', correct_verdict: 'no', comment: 'понял после интервью' }]);
});

test('сообщение: истории генерации сохраняются, ручная правка их не стирает (16, 2026-11-03)', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  app.saveMessage(db, id, { format: 'telegram', subject: null, text: 'первый', maxChars: 1000, stories: ['PR-13. Проверка вакансий'], gaps: ['кредитный скоринг'] });
  const edited = app.saveMessage(db, id, { format: 'telegram', subject: null, text: 'правка', maxChars: 1000 });
  assert.equal(edited.text, 'правка');
  assert.deepEqual(edited.stories, ['PR-13. Проверка вакансий']);
  assert.deepEqual(edited.gaps, ['кредитный скоринг']);
  assert.deepEqual([app.channelOf('employer'), app.channelOf('agency'), app.channelOf('unknown')], ['direct', 'agency', null]);
});

test('08 UI-01: огонёк задачи — «идёт» в памяти, «готово» до открытия вакансии; неудача не зажигает', async () => {
  const { track } = await import('../src/server/tasks.ts');
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  const row = () => repo.listVacancies(db, 'to_decide').find((r) => r.id === id)!;
  let finish!: (ok: boolean) => void;
  const pending = track(db, id, 'message', () => new Promise<boolean>((resolve) => (finish = resolve)), (ok) => ok);
  assert.deepEqual(row().working, ['message']);
  finish(true);
  await pending;
  assert.deepEqual(row().working, []);
  assert.equal(row().ready, 'message');
  app.markSeen(db, id);
  assert.equal(row().ready, null);
  await track(db, id, 'contacts', async () => false, (ok) => ok);
  assert.equal(row().ready, null);
});

test('08 S-10: перепроверка сорвалась после трёх ошибок — «Перепроверить» ставит вакансию в очередь снова', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  for (let again = 0; again < 2; again++) {
    assert.deepEqual(app.recheck(db, [id]), [id]);
    for (let i = 0; i < 3; i++) {
      const [job] = repo.claimJobs(db, 1);
      assert.equal(job?.vacancyId, id, `круг ${again + 1}, попытка ${i + 1}`);
      repo.failJob(db, job, 'сбой', 0);
    }
    assert.equal(repo.isQueued(db, id), false);
  }
});

test('08 ST-01: перепроверка не трогает статус, который соискатель поставил, пока вакансия ждала разбора', () => {
  const db = freshDb();
  const skipped = analyzed(db, 1, 'ok');
  const appliedId = analyzed(db, 2, 'caveats');
  const failing = analyzed(db, 3, 'ok');
  assert.deepEqual(app.recheck(db, [skipped, appliedId, failing]), [skipped, appliedId, failing]);
  // Пока ждут анализа, соискатель решает сам.
  app.skip(db, skipped);
  app.apply(db, appliedId, [{ type: 'email', value: 'hr@acme.example' }]);
  app.setStatus(db, failing, 'screen');

  const jobs = repo.claimJobs(db, 3);
  repo.saveAnalysis(db, jobs.find((j) => j.vacancyId === skipped)!, { verdict: 'no', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  repo.saveAnalysis(db, jobs.find((j) => j.vacancyId === appliedId)!, { verdict: 'no', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  const fail = jobs.find((j) => j.vacancyId === failing)!;
  repo.failJob(db, { ...fail, attempts: repo.MAX_ATTEMPTS - 1 }, 'сбой', 0);

  assert.deepEqual(status(db, skipped), { status: 'skipped', status_owner: 'user' });
  assert.equal(app.getCard(db, skipped).row.verdict, 'no', 'вердикт обновлён');
  assert.deepEqual(status(db, appliedId), { status: 'applied', status_owner: 'user' });
  assert.equal(app.listApplications(db, 'active', '').some((r) => r.id === appliedId), true, 'отклик остался в «Моих откликах»');
  const card = app.getCard(db, failing).row;
  assert.deepEqual([card.status, card.verdict, card.analysisError], ['screen', 'ok', 'сбой'], 'неудачный разбор не стирает вердикт и статус');
  // Системный статус перепроверка по-прежнему пересчитывает.
  const system = analyzed(db, 4, 'ok');
  app.recheck(db, [system]);
  repo.saveAnalysis(db, repo.claimJobs(db, 1)[0], { verdict: 'no', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  assert.deepEqual(status(db, system), { status: 'rejected', status_owner: 'system' });
});

test('08 ST-03: ручной перевод в «Отклик» ставит время контакта — «Игнор» через 14 дней; отмена его убирает', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'no');
  app.setStatus(db, id, 'applied');
  const row = () => app.getCard(db, id).row;
  assert.ok(row().lastContactAt, 'время контакта записано');
  assert.equal(app.listApplications(db, 'active', '')[0].daysWithoutReply, 0);
  const day = 86_400_000;
  assert.equal(app.sweepIgnored(db, new Date(Date.now() + 15 * day)), 1);
  assert.equal(status(db, id).status, 'ignored');

  const other = analyzed(db, 2, 'ok');
  app.setStatus(db, other, 'screen');
  assert.ok(app.getCard(db, other).row.lastContactAt, 'и сразу в этап интервью');
  undoLast(db, other);
  assert.deepEqual([app.getCard(db, other).row.status, app.getCard(db, other).row.lastContactAt], ['to_decide', null]);
});

test('08 ST-01: после несогласия новый разбор меняет вердикт, но не статус', () => {
  const db = freshDb();
  const id = analyzed(db, 1, 'ok');
  app.disagree(db, id, 'no', 'не подходит');
  assert.deepEqual(status(db, id), { status: 'rejected', status_owner: 'user' });
  assert.deepEqual(app.recheck(db, [id]), [id]);
  repo.saveAnalysis(db, repo.claimJobs(db, 1)[0], { verdict: 'caveats', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  assert.deepEqual(status(db, id), { status: 'rejected', status_owner: 'user' });
  assert.equal(db.prepare('SELECT verdict FROM vacancies WHERE id = ?').get(id)?.verdict, 'caveats');
});

test('08 ST-02: у вакансии с первого дня есть история, и последнее событие равно статусу', () => {
  const db = freshDb();
  const events = (id: number) => db.prepare('SELECT status, actor FROM status_events WHERE vacancy_id = ? ORDER BY id').all(id).map((e) => [e.status, e.actor].join('/'));
  const id = analyzed(db, 1, 'ok');
  assert.deepEqual(events(id), ['new/system', 'to_decide/system']);
  const steps: (() => unknown)[] = [() => app.disagree(db, id, 'no', null), () => undoLast(db, id), () => app.apply(db, id, []), () => app.setStatus(db, id, 'reply'), () => undoLast(db, id)];
  for (const step of steps) {
    step();
    assert.equal(events(id).at(-1)?.split('/')[0], status(db, id).status, String(step));
  }
});

test('08 ST-04: перепроверка — только «К решению» и «Отсеянные»', () => {
  const db = freshDb();
  const [open, rejected, skipped] = [analyzed(db, 1, 'ok'), analyzed(db, 2, 'no'), analyzed(db, 3, 'ok')];
  app.skip(db, skipped);
  assert.deepEqual(app.recheck(db, [open, rejected, skipped, 999]), [open, rejected]);
});

/** Вакансия с фактами из анализа: публикатор и клиент агентства. */
function published(db: ReturnType<typeof freshDb>, n: number, company: string | null, agencyClient: string | null) {
  ingest(db, 'demo', { externalId: String(n), url: `https://example.com/${n}`, title: `Аналитик ${n}`, company, description: `Вакансия номер ${n}, свой текст ${'y'.repeat(n)}.`, publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1, details: { facts: { publisher: agencyClient ? 'agency' : 'employer', agencyClient } } });
  return job.vacancyId;
}

test('BR-08, BR-09: отметили «Подходит» — письмо и резюме доступны; отметили «Не подходит» — нет', async () => {
  const db = freshDb();
  const [right, wrong] = [analyzed(db, 1, 'no'), analyzed(db, 2, 'ok')];
  app.disagree(db, right, 'ok', 'подходит');
  app.disagree(db, wrong, 'no', 'не подходит');
  const letter = (id: number) =>
    launches((sandboxDir) => generateMessage({ db, sandboxDir, stylePath: 'rules/messages.md' }, id, { format: 'email', maxChars: null, wishes: '' }, repo.getSettings(db)), {
      is_error: false, result: '', usage: {}, structured_output: { subject: 'Отклик', text: 'Добрый день!', stories: [], gaps: [] },
    });
  assert.equal((await letter(right)).calls.length, 1);
  assert.equal((await letter(wrong)).calls.length, 0, 'модель не вызвана');
  assert.notEqual(resume.getView(db, right).status, 'not_applicable');
  assert.equal(resume.getView(db, wrong).status, 'not_applicable');
});

test('CR-03: поиск — по всем откликам, какая бы вкладка ни была открыта, и по клиенту агентства', () => {
  const db = freshDb();
  const [active, declined, skipped, inbox] = [published(db, 1, 'Redwood', null), published(db, 2, 'Talent Hub', 'Redwood'), analyzed(db, 3, 'ok', 'Redwood'), analyzed(db, 4, 'ok', 'Redwood')];
  app.apply(db, active, []);
  app.apply(db, declined, []);
  app.setStatus(db, declined, 'declined');
  app.skip(db, skipped);
  const ids = (filter: app.ApplicationFilter, query: string) => app.listApplications(db, filter, query).map((r) => r.id).sort((a, b) => a - b);
  for (const filter of ['active', 'finished', 'skipped'] as const) assert.deepEqual(ids(filter, 'redwood'), [active, declined, skipped]);
  assert.deepEqual([ids('active', ' '), ids('finished', ''), ids('skipped', '')], [[active], [declined], [skipped]]);
  assert.equal(repo.findVacancy(db, inbox)?.status, 'to_decide');
});

test('D-9: предупреждение об отклике видит и клиента агентства — в обе стороны', () => {
  const db = freshDb();
  const direct = published(db, 1, 'ООО Redwood', null);
  const agency = published(db, 2, 'Talent Hub', 'Redwood');
  const other = published(db, 3, 'Other Agency', 'Redwood');
  const nobody = published(db, 4, 'Other Agency', null);
  app.apply(db, direct, []);
  assert.deepEqual(app.applyWarnings(db, agency).map((w) => w.kind), ['company']);
  app.undoStatus(db, direct, repo.lastStatusEvent(db, direct) ?? 0);
  app.apply(db, agency, []);
  assert.match(app.applyWarnings(db, direct)[0].text, /^В Talent Hub · для Redwood уже есть ваш отклик/);
  assert.equal(app.applyWarnings(db, other).length, 1, 'тот же клиент у другого агентства');
  assert.deepEqual(app.applyWarnings(db, nobody), []);
});
