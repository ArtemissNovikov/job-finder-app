import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as agent from '../src/server/agent.ts';
import * as app from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { migrate, openDb, transaction } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import * as filters from '../src/server/filters.ts';
import * as interviews from '../src/server/interviews.ts';
import * as review from '../src/server/interview-review.ts';
import { findMapEntry, getStoriesDoc, setStoriesDoc, upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import type { FilterBase } from '../src/shared/filters.ts';
import type { AgentActionType } from '../src/shared/types.ts';
import { undoLast } from './support.ts';

const grades = { intern: false, junior: false, middle: true, senior: true, lead: false };
const cook = { name: 'Line cook', aliases: ['cook'], grades };
const baker = { name: 'Baker', aliases: [], grades };
const linkedin = (role: string, place: string) => ({ source: 'linkedin', role, keywords: role.toLowerCase(), place, remote: false });
const bpmn = (level: string, evidence: string) => ({ subject: 'BPMN', kind: 'skill', level, evidence, section: 'Процессы', aliases: null, replaces: null });

function setup() {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { timeZone: 'Asia/Yerevan' });
  setStoriesDoc(db, '# Истории\n\n## Lumen Pay · Analyst · 2024\n\n### PR-01. Возврат\n\n- **Коротко:** возврат.\n- **Что делал я:** BPMN.\n- **Результат:** быстрее.\n\n---\n');
  const dir = mkdtempSync(join(tmpdir(), 'jf-edits-'));
  const deps: agent.AgentDeps = {
    db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null, wake: () => undefined, filterNumbers: () => ({ found: 1, kept: 1, notRole: 0, notGrade: 0 }),
  };
  const conv = repo.openConversation(db, null);
  const act = (type: AgentActionType, params: unknown, vacancyId: number | null = null) =>
    agent.handleActions(deps, { convId: conv, vacancyId }, [{ op: 'do', type, proposal: null, summary: type, params_json: JSON.stringify(params) }], { allowed: [type], immediate: [type] });
  const edit = async (type: AgentActionType, params: unknown, vacancyId: number | null = null): Promise<number> => {
    const done = await act(type, params, vacancyId);
    assert.deepEqual(done.errors, []);
    return done.applied![0].editId!;
  };
  return { db, dir, deps, act, edit, undo: (id: number) => agent.undoEdit(deps, id) };
}

const refused = (pattern: RegExp) => (error: unknown) => error instanceof app.ActionError && pattern.test(error.message);

function vacancy(db: Db, n: number, verdict: 'ok' | 'no' = 'ok'): number {
  ingest(db, 'demo', { externalId: String(n), url: `https://example.com/${n}`, title: `Аналитик ${n}`, company: `Компания ${n}`, description: `Вакансия номер ${n}, свой текст ${'x'.repeat(n)}.`, publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict, reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  return job.vacancyId;
}

const statusOf = (db: Db, id: number) => app.getCard(db, id).row.status;
const historyOf = (db: Db, id: number) => app.getCard(db, id).history.map((h) => h.status);
const interview = (vacancyId: number, stage: string, local: string, interviewId: number | null = null) => ({ vacancy_id: vacancyId, interview_id: interviewId, stage, local, tz: 'Asia/Yerevan', duration_min: 60, link: null, in_calendar: false });

test('«Отмена»: «Мои условия» и состав региона — одно место, поздняя правка не стирается', async () => {
  const { db, edit, undo } = setup();
  const conditions = await edit('conditions_set', { languages: ['en'] });
  const region = await edit('region_edit', { region: 'EMEA', country: 'Ирак', op: 'remove' });
  const edited = repo.getSettings(db).conditions;
  await assert.rejects(undo(conditions), refused(/сначала отмените/));
  assert.deepEqual(repo.getSettings(db).conditions, edited);
  await undo(region);
  await undo(conditions);
  assert.deepEqual(repo.getSettings(db).conditions.languages, []);
});

test('«Отмена»: правка, сделанная щелчком или формой, не стирается — отказ называет место', async () => {
  const { db, edit, undo } = setup();
  const settings = await edit('settings', { patch: { concurrency: 3 } });
  repo.updateSettings(db, { concurrency: 5 });
  await assert.rejects(undo(settings), refused(/concurrency.*меняли/));
  assert.equal(repo.getSettings(db).concurrency, 5);

  const map = await edit('map_set', bpmn('have', 'Lumen Pay'));
  const entry = findMapEntry(db, 'BPMN');
  assert.ok(entry);
  upsertMapEntry(db, { ...entry, evidence: 'вписано при настройке' });
  await assert.rejects(undo(map), refused(/BPMN.*меняли/));
  assert.equal(findMapEntry(db, 'BPMN')?.evidence, 'вписано при настройке');

  const languages = await edit('conditions_set', { languages: ['en'] });
  const now = repo.getSettings(db).conditions;
  repo.updateSettings(db, { conditions: { ...now, anyFormat: [...now.anyFormat, 'GE'] } });
  await undo(languages);
  assert.deepEqual([repo.getSettings(db).conditions.languages, repo.getSettings(db).conditions.anyFormat], [[], ['GE']], 'другое поле — другая правка: она остаётся');
  assert.equal(agent.listEdits(db).filter((e) => e.undoneAt).length, 1, 'отказанные правки в журнале — действующие');
});

test('«Отмена»: отмена роли оставляет фильтры, созданные позже, и возвращает отметку сброшенному', async () => {
  const { db, edit, undo } = setup();
  await edit('role_set', { roles: [cook, baker] });
  await edit('filters_set', { filters: [linkedin('Line cook', 'Сербия')] });
  const patch = (id: string, change: Partial<FilterBase>) => repo.updateSettings(db, { filters: repo.getSettings(db).filters.map((f) => (f.id === id ? { ...f, ...change } : f)) });
  patch('f1', { approved: true, enabled: true, countryFlagged: true });
  const before = repo.getSettings(db);
  const [cookRow, bakerRow] = before.role.roles;
  const role = await edit('role_set', { roles: [{ ...cookRow, grades: { ...grades, junior: true } }, bakerRow, { name: 'Waiter', aliases: [], grades }] });
  assert.deepEqual(repo.getSettings(db).filters.map((f) => [f.approved, f.reset?.reason]), [[false, 'grade']]);
  await edit('filters_set', { filters: [linkedin('Baker', 'Армения'), linkedin('Waiter', 'Армения')] });
  filters.toggleFilter(db, 'f1', false);

  await undo(role);
  const after = repo.getSettings(db);
  assert.deepEqual(after.role, before.role);
  assert.deepEqual(after.filters.map((f) => [f.id, f.keywords, f.approved, f.enabled, f.reset?.reason ?? null]), [
    ['f1', 'line cook', true, false, null],
    ['f2', 'baker', after.filters[1].approved, after.filters[1].enabled, null],
    ['f3', 'waiter', false, after.filters[2].enabled, 'role_deleted'],
  ]);
});

test('«Отмена»: старая запись журнала, где одна роль без фильтров, отменяется и фильтры не трогает', async () => {
  const { db, edit, undo } = setup();
  await edit('role_set', { roles: [cook] });
  await edit('filters_set', { filters: [linkedin('Line cook', 'Сербия')] });
  const before = repo.getSettings(db);
  const recorded = await edit('role_set', { foreignProfessions: ['pastry chef'] });
  db.prepare('UPDATE edits SET before_json = ?, after_json = ? WHERE id = ?').run(JSON.stringify(before.role), JSON.stringify(repo.getSettings(db).role), recorded);
  await undo(recorded);
  assert.deepEqual([repo.getSettings(db).role, repo.getSettings(db).filters], [before.role, before.filters]);
});

test('«Отмена»: старая запись о переносе интервью, где нет нового времени, возвращает прежнее', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  await edit('interview_set', interview(id, 'screen', '2026-11-12T10:00'));
  const [planned] = interviews.interviewsOf(db, id);
  const moved = await edit('interview_set', interview(id, 'screen', '2026-11-13T15:00', planned.id));
  db.prepare("UPDATE edits SET after_json = json_remove(after_json, '$.saved') WHERE id = ?").run(moved);
  await undo(moved);
  assert.equal(interviews.interviewsOf(db, id)[0].startsAt, planned.startsAt);
});

test('«Отмена»: фильтры отменяются по одному — другой фильтр и щелчок «включён» остаются', async () => {
  const { db, edit, undo } = setup();
  await edit('role_set', { roles: [cook, baker] });
  await edit('filters_set', { filters: [linkedin('Line cook', 'Сербия'), linkedin('Line cook', 'Армения')] });
  const change = await edit('filters_set', { filters: [{ id: 'f1', keywords: 'chef' }, { id: 'f2', delete: true }] });
  const created = await edit('filters_set', { filters: [linkedin('Baker', 'Кипр')] });
  assert.deepEqual(repo.getSettings(db).filters.map((f) => f.id), ['f1', 'f2'], 'освободившийся номер занял новый фильтр');
  await assert.rejects(undo(change), refused(/сначала отмените/));
  await undo(created);
  const enabled = repo.getSettings(db).filters[0].enabled;
  filters.toggleFilter(db, 'f1', !enabled);
  const late = await edit('filters_set', { filters: [{ ...linkedin('Baker', 'Кипр'), keywords: 'pastry' }] });
  assert.equal(late > change, true);
  await undo(late);
  await undo(change);
  assert.deepEqual(repo.getSettings(db).filters.map((f) => [f.id, f.keywords, f.enabled]), [['f1', 'line cook', !enabled], ['f2', 'line cook', enabled]]);
});

test('«Отмена»: в аккаунте hirify отмена убирает только свой поиск; щелчок во время запроса не теряется', async (t) => {
  const { db, deps, edit, undo } = setup();
  deps.hirifyKey = async () => 'ключ';
  const account = new Map<string, unknown>();
  let duringRequest = (): void => undefined;
  t.mock.method(globalThis, 'fetch', async (_: unknown, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') {
      const { name, state, filters: criteria }: { name: string; state: string; filters?: unknown } = JSON.parse(init.body ?? '{}');
      if (state === 'absent') account.delete(name);
      else account.set(name, criteria);
      duringRequest();
    }
    return new Response(JSON.stringify({ ok: true, data: [...account].map(([name, criteria], i) => ({ id: i + 1, name, criteria })) }), { headers: { 'content-type': 'application/json' } });
  });
  const search = (role: string) => ({ source: 'hirify', role, keywords: role.toLowerCase(), place: 'Сербия', remote: false, criteria: { q: role } });
  await edit('role_set', { roles: [cook, baker] });
  await edit('filters_set', { filters: [linkedin('Line cook', 'Сербия')] });
  const mine = await edit('filters_set', { filters: [search('Line cook')] });
  account.set('Поиск соискателя', { q: 'сам' });
  await filters.syncHirify(db, 'ключ');
  assert.equal(account.size, 2);

  const enabled = repo.getSettings(db).filters[0].enabled;
  duringRequest = () => filters.toggleFilter(db, 'f1', !enabled);
  await undo(mine);
  assert.deepEqual([...account.keys()], ['Поиск соискателя']);
  assert.deepEqual(repo.getSettings(db).filters.map((f) => [f.keywords, f.enabled]), [['line cook', !enabled], ['Поиск соискателя', false]]);
});

test('два интервью — отмена первого не меняет статус второго', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  const first = await edit('interview_set', interview(id, 'screen', '2026-11-12T10:00'));
  const second = await edit('interview_set', interview(id, 'tech', '2026-11-19T10:00'));
  await undo(first);
  assert.equal(statusOf(db, id), 'tech');
  assert.deepEqual(historyOf(db, id).slice(-2), ['applied', 'tech'], 'события отменённого интервью в истории нет');
  assert.deepEqual(interviews.interviewsOf(db, id).map((i) => i.stage), ['tech']);
  await undo(second);
  assert.equal(statusOf(db, id), 'applied');
});

test('статус держится, пока есть второе интервью того же этапа', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { db, edit, undo } = setup();
    const id = vacancy(db, 1);
    app.apply(db, id, []);
    const edits = [await edit('interview_set', interview(id, 'screen', '2026-11-12T10:00')), await edit('interview_set', interview(id, 'screen', '2026-11-13T10:00'))];
    await undo(edits[order[0]]);
    assert.equal(statusOf(db, id), 'screen');
    await undo(edits[order[1]]);
    assert.equal(statusOf(db, id), 'applied');
  }
});

test('статус, поставленный соискателем позже, отмена интервью не трогает', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  const recorded = await edit('interview_set', interview(id, 'screen', '2026-11-12T10:00'));
  app.setStatus(db, id, 'offer');
  await undo(recorded);
  assert.equal(statusOf(db, id), 'offer');
});

test('запись журнала до обновления — событие статуса находится по времени правки', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  const recorded = await edit('interview_set', interview(id, 'screen', '2026-11-12T10:00'));
  const row = db.prepare('SELECT vacancy_id FROM edits WHERE id = ?').get(recorded);
  assert.equal(row?.vacancy_id, id);
  db.prepare('UPDATE edits SET before_json = ?, after_json = ? WHERE id = ?').run(JSON.stringify({ before: null, statusChanged: true }), JSON.stringify({ id: 1, vacancyId: id }), recorded);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await edit('interview_set', interview(id, 'tech', '2026-11-19T10:00'));
  await undo(recorded);
  assert.deepEqual([statusOf(db, id), historyOf(db, id).slice(-2)], ['tech', ['applied', 'tech']]);
});

test('отмена старой правки не возвращает домену «далеко»', async () => {
  const { db, edit, undo } = setup();
  const insurance = { subject: 'Страхование', kind: 'domain', evidence: null, aliases: null, section: 'Домены' };
  const recorded = await edit('map_set', { ...insurance, level: 'have', replaces: null });
  db.prepare('UPDATE edits SET before_json = ? WHERE id = ?').run(JSON.stringify({ ...insurance, level: 'far', source: 'seeker' }), recorded);
  await undo(recorded);
  assert.equal(findMapEntry(db, 'Страхование')?.level, 'near');

  const old = await edit('map_set', { ...insurance, level: 'near', evidence: 'курс', replaces: null });
  db.prepare('UPDATE edits SET after_json = ? WHERE id = ?').run(JSON.stringify({ ...insurance, level: 'far', evidence: 'курс', source: 'seeker' }), old);
  await undo(old);
  assert.equal(findMapEntry(db, 'Страхование')?.evidence, null, 'уровень исправило обновление, а не человек: отменить можно');
});

test('«Отмена»: интервью с транскриптом или исходом не удаляется; перенос возвращает время, а не щелчки', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  const created = await edit('interview_set', interview(id, 'screen', '2026-11-12T10:00'));
  const [{ id: interviewId }] = interviews.interviewsOf(db, id);
  const moved = await edit('interview_set', interview(id, 'screen', '2026-11-14T10:00', interviewId));
  interviews.setInCalendar(db, interviewId, true);
  await undo(moved);
  assert.deepEqual(interviews.interviewsOf(db, id).map((i) => [i.startsAt, i.inCalendar]), [['2026-11-12T06:00:00.000Z', true]]);

  interviews.setOutcome(db, interviewId, 'next');
  await assert.rejects(undo(created), refused(/Как прошло/));
  interviews.undoOutcome(db, interviewId);
  review.upload(db, interviewId, 'talk.txt', '00:01 Анна: Здравствуйте, расскажите о себе.\n00:05 Борис: Я аналитик, работал в банке.\n');
  await assert.rejects(undo(created), refused(/транскрипт/));
  assert.equal(interviews.interviewsOf(db, id).length, 1);
});

test('«Как прошло?» — «Дальше»: статус отклика прежний на любом этапе, меняет его только человек или следующее интервью', () => {
  for (const [stage, status] of [['screen', 'screen'], ['tech', 'tech'], ['fit', 'fit'], ['manager', 'applied'], ['other', 'applied']] as const) {
    const { db } = setup();
    const id = vacancy(db, 1);
    app.apply(db, id, []);
    const { id: interviewId } = interviews.saveInterview(db, { interviewId: null, vacancyId: id, stage, stageName: 'с командой', startsAt: new Date('2026-11-01T10:00:00Z'), durationMin: 30, employerTz: 'UTC', link: null, inCalendar: false });
    const history = historyOf(db, id);
    interviews.setOutcome(db, interviewId, 'next');
    assert.deepEqual([statusOf(db, id), historyOf(db, id), interviews.getInterview(db, interviewId).outcome], [status, history, 'next'], stage);
    interviews.undoOutcome(db, interviewId);
    assert.deepEqual([statusOf(db, id), historyOf(db, id), interviews.getInterview(db, interviewId).outcome], [status, history, null], stage);
  }
});

test('«Отказ» снимается, только когда он не отмечен у другого интервью', () => {
  const { db } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  const record = (startsAt: string) => interviews.saveInterview(db, { interviewId: null, vacancyId: id, stage: 'screen', startsAt: new Date(startsAt), durationMin: 30, employerTz: 'UTC', link: null, inCalendar: false }).id;
  const [a, b] = [record('2026-11-01T10:00:00Z'), record('2026-11-02T10:00:00Z')];
  interviews.setOutcome(db, a, 'declined');
  interviews.setOutcome(db, b, 'declined');
  interviews.undoOutcome(db, b);
  assert.equal(statusOf(db, id), 'declined', 'у первого интервью отказ остался');
  interviews.undoOutcome(db, a);
  assert.equal(statusOf(db, id), 'screen');
});

test('«Отмена»: отмена «Моих условий» возвращает отметку «Подходит», которую сняла правка, но не изменённому с тех пор фильтру', async () => {
  const { db, edit, undo } = setup();
  await edit('conditions_set', { anyFormat: { add: ['Сербия'], remove: [] } });
  await edit('role_set', { roles: [cook, baker] });
  await edit('filters_set', { filters: [linkedin('Line cook', 'Сербия'), linkedin('Baker', 'Сербия')] });
  const change = (patch: (id: string) => object) => repo.updateSettings(db, { filters: repo.getSettings(db).filters.map((f) => ({ ...f, ...patch(f.id) })) });
  change(() => ({ approved: true }));
  const removed = await edit('conditions_set', { anyFormat: { add: [], remove: ['Сербия'] } });
  const marks = () => repo.getSettings(db).filters.map((f) => [f.approved, f.countryFlagged]);
  assert.deepEqual(marks(), [[false, true], [false, true]]);
  change((id) => (id === 'f2' ? { keywords: 'pastry' } : { enabled: false }));
  await undo(removed);
  assert.deepEqual(marks(), [[true, false], [false, false]]);
});

test('отказ на одном интервью, ответили, отказ на другом — отмена второго возвращает «Ответили»', () => {
  const { db } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  const record = (startsAt: string) => interviews.saveInterview(db, { interviewId: null, vacancyId: id, stage: 'screen', startsAt: new Date(startsAt), durationMin: 30, employerTz: 'UTC', link: null, inCalendar: false }).id;
  const [a, b] = [record('2026-11-01T10:00:00Z'), record('2026-11-02T10:00:00Z')];
  interviews.setOutcome(db, a, 'declined');
  app.setStatus(db, id, 'reply');
  interviews.setOutcome(db, b, 'declined');
  interviews.undoOutcome(db, b);
  assert.equal(statusOf(db, id), 'reply');
});

test('отмена переезда убирает своё несогласие, а не последнее', async () => {
  const { db, edit, undo } = setup();
  const comments = () => db.prepare('SELECT comment FROM disagreements ORDER BY id').all().map((r) => r.comment);
  const id = vacancy(db, 1);
  app.disagree(db, id, 'no', 'первое');
  await new Promise((resolve) => setTimeout(resolve, 5));
  app.disagree(db, id, 'caveats', 'второе');
  undoLast(db, id);
  assert.deepEqual([statusOf(db, id), comments()], ['to_decide', ['второе']]);

  const other = vacancy(db, 2);
  const first = await edit('disagree', { verdict: 'no', comment: 'третье' }, other);
  await edit('disagree', { verdict: 'caveats', comment: 'четвёртое' }, other);
  await undo(first);
  assert.deepEqual([statusOf(db, other), comments()], ['to_decide', ['второе', 'четвёртое']]);

  const older = vacancy(db, 3);
  app.disagree(db, older, 'no', 'пятое');
  db.prepare("UPDATE disagreements SET created_at = '2026-01-01T00:00:00.000Z' WHERE vacancy_id = ?").run(older);
  undoLast(db, older);
  assert.deepEqual(comments(), ['второе', 'четвёртое'], 'прежние версии записывали несогласие чуть раньше события');
});

test('«Отмена»: номер удалённого события достался новому — правка агента чужое событие и контакт не трогает', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  const recorded = await edit('interview_set', interview(id, 'screen', '2026-11-12T10:00'));
  const event = repo.lastStatusEvent(db, id);
  undoLast(db, id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  app.addContact(db, id, { type: 'telegram', value: '@demo_recruiter' });
  assert.equal(repo.lastStatusEvent(db, id), event, 'новое событие получило номер удалённого');
  await undo(recorded);
  assert.deepEqual([interviews.interviewsOf(db, id).length, statusOf(db, id)], [0, 'applied']);
  assert.deepEqual(app.getCard(db, id).contacts.map((c) => c.value), ['@demo_recruiter']);
  assert.deepEqual(app.getCard(db, id).history.at(-1)?.note, 'написали @demo_recruiter');

  await edit('interview_set', interview(id, 'screen', '2026-11-13T10:00'));
  const later = repo.lastStatusEvent(db, id);
  db.prepare("UPDATE edits SET undone_at = NULL, before_json = json_set(before_json, '$.statusEvent', ?), created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(later, recorded);
  await undo(agent.listEdits(db)[0].id);
  assert.equal(statusOf(db, id), 'applied', 'старая правка с тем же номером событие не держит');
});

test('номер удалённого несогласия достался новому — отмена правки агента новое не стирает', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  const recorded = await edit('disagree', { verdict: 'no', comment: 'агенту' }, id);
  undoLast(db, id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  app.disagree(db, id, 'caveats', 'моё');
  await undo(recorded);
  assert.deepEqual(db.prepare('SELECT comment FROM disagreements').all().map((r) => r.comment), ['моё']);
});

test('отмена интервью возвращает статус, даже если потом «написали» ещё одному', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  const recorded = await edit('interview_set', interview(id, 'screen', '2026-11-12T10:00'));
  app.addContact(db, id, { type: 'telegram', value: '@demo_recruiter' });
  await undo(recorded);
  assert.deepEqual([statusOf(db, id), historyOf(db, id).slice(-2)], ['applied', ['applied', 'applied']]);
  assert.deepEqual(app.getCard(db, id).contacts.map((c) => c.value), ['@demo_recruiter']);
  undoLast(db, id);
  assert.deepEqual([statusOf(db, id), app.getCard(db, id).contacts.length], ['applied', 0], '«написали» отменяется и после этого');

  const moved = vacancy(db, 2);
  app.apply(db, moved, []);
  const other = await edit('interview_set', interview(moved, 'screen', '2026-11-12T10:00'));
  app.addContact(db, moved, { type: 'telegram', value: '@demo_second' });
  app.setStatus(db, moved, 'offer');
  await undo(other);
  assert.deepEqual([statusOf(db, moved), historyOf(db, moved).slice(-3)], ['offer', ['applied', 'applied', 'offer']]);
});

test('отклик был в «Игноре», записали интервью, написали ещё одному, интервью отменили — «Отклик», а не «Игнор»', async () => {
  const { db, edit, undo } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, []);
  db.prepare("UPDATE vacancies SET last_contact_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(id);
  assert.equal(app.sweepIgnored(db), 1);
  const recorded = await edit('interview_set', interview(id, 'tech', '2026-11-12T10:00'));
  app.addContact(db, id, { type: 'telegram', value: '@demo_second' });
  await undo(recorded);
  assert.deepEqual([statusOf(db, id), historyOf(db, id).slice(-2)], ['applied', ['ignored', 'applied']]);
  undoLast(db, id);
  assert.equal(statusOf(db, id), 'ignored', '«написали» отменили тоже');
});

test('отмена «написали» убирает контакт и время; после «Игнора» вакансия остаётся соискателя', () => {
  const { db } = setup();
  const id = vacancy(db, 1);
  app.apply(db, id, [{ type: 'telegram', value: '@first' }]);
  db.prepare("UPDATE vacancies SET last_contact_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(id);
  db.prepare("UPDATE contacts SET created_at = '2026-01-01T00:00:00.000Z'").run();
  db.prepare("UPDATE status_events SET at = '2026-01-01T00:00:00.000Z'").run();
  assert.equal(app.sweepIgnored(db), 1);
  app.addContact(db, id, { type: 'telegram', value: '@second' });
  undoLast(db, id);
  assert.deepEqual(app.getCard(db, id).contacts.map((c) => c.value), ['@first']);
  assert.equal(app.getCard(db, id).row.lastContactAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual({ ...db.prepare('SELECT status, status_owner FROM vacancies WHERE id = ?').get(id) }, { status: 'ignored', status_owner: 'user' });
});

test('«Отмена»: журнал не записался — нет и правки', async () => {
  const { db, act } = setup();
  const id = vacancy(db, 1);
  const declined = vacancy(db, 2);
  app.apply(db, id, []);
  await act('role_set', { roles: [cook] });
  await act('map_set', bpmn('near', 'курс'));
  const tables = ['settings', 'proximity_map', 'profile_docs', 'interviews', 'status_events', 'vacancies', 'disagreements', 'edits'];
  const snapshot = () => JSON.stringify(tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
  db.exec("CREATE TRIGGER no_journal BEFORE INSERT ON edits BEGIN SELECT RAISE(ABORT, 'журнал недоступен'); END");
  const before = snapshot();
  const attempts: [AgentActionType, unknown, number | null][] = [
    ['settings', { patch: { concurrency: 4 } }, null],
    ['disagree', { verdict: 'no', comment: 'x' }, declined],
    ['map_set', bpmn('have', 'Lumen Pay'), null],
    ['map_delete', { subject: 'BPMN' }, null],
    ['story_set', { code: 'PR-01', result: 'втрое быстрее' }, null],
    ['place_set', { company: 'Lumen Pay', official: 'Analyst', domain_en: 'fintech', domain_ru: 'финтех', functions: 'analysis', banned: 'PM' }, null],
    ['conditions_set', { languages: ['en'] }, null],
    ['region_edit', { region: 'EMEA', country: 'Ирак', op: 'remove' }, null],
    ['role_set', { roles: [baker] }, null],
    ['filters_set', { filters: [linkedin('Line cook', 'Сербия')] }, null],
    ['resume_rules_set', { rules: ['коротко'] }, null],
    ['message_rules_set', { rules: ['на «вы»'] }, null],
    ['resume_style_set', { preset: 'compact' }, null],
    ['interview_set', interview(id, 'screen', '2026-11-12T10:00'), null],
  ];
  for (const [type, params, vacancyId] of attempts) {
    const done = await act(type, params, vacancyId);
    assert.match(done.errors![0] ?? '', /журнал недоступен/, type);
    assert.equal(snapshot(), before, `${type}: в базе ничего не изменилось`);
  }
});

test('«Отмена»: файл выгрузки недоступен — правка записана, видна в журнале и отменяется', async () => {
  const { db, dir, deps, act, undo } = setup();
  const path = deps.proximityMapPath;
  mkdirSync(path);
  const done = await act('map_set', bpmn('have', 'Lumen Pay'));
  assert.equal(done.applied?.length, 1);
  assert.match(done.errors![0], /файл/);
  assert.equal(agent.listEdits(db).length, 1);
  await undo(done.applied[0].editId!);
  assert.equal(findMapEntry(db, 'BPMN'), null);
  deps.proximityMapPath = join(dir, 'map2.md');
  await act('map_set', bpmn('near', 'курс'));
  assert.match(readFileSync(deps.proximityMapPath, 'utf8'), /BPMN.*близко/);
});

test('«Отмена»: сбой посреди отмены ничего не меняет, а повтор проходит', async () => {
  const { db, edit, undo } = setup();
  const story = await edit('story_set', { code: 'PR-01', result: 'втрое быстрее' });
  const written = getStoriesDoc(db);
  db.exec("CREATE TRIGGER no_undo BEFORE UPDATE ON edits BEGIN SELECT RAISE(ABORT, 'диск полон'); END");
  await assert.rejects(undo(story));
  assert.equal(getStoriesDoc(db), written);
  db.exec('DROP TRIGGER no_undo');
  await undo(story);
  assert.match(getStoriesDoc(db), /быстрее/);
  assert.doesNotMatch(getStoriesDoc(db), /втрое/);
  await assert.rejects(undo(story), refused(/уже отменена/));
});

test('транзакция внутри транзакции: внутренняя откатывается отдельно, внешняя — вместе с ней', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE t (x INTEGER)');
  const put = (x: number) => db.prepare('INSERT INTO t VALUES (?)').run(x);
  const all = () => db.prepare('SELECT x FROM t ORDER BY x').all().map((r) => r.x);
  const fail = () => {
    throw new Error('стоп');
  };
  transaction(db, () => {
    put(1);
    assert.throws(() => transaction(db, () => (put(2), fail())));
    transaction(db, () => put(3));
  });
  assert.deepEqual(all(), [1, 3]);
  assert.throws(() => transaction(db, () => (transaction(db, () => put(4)), fail())));
  assert.deepEqual(all(), [1, 3]);
});
