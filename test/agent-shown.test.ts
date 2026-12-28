// ADR 0012: до «Да» человек видит всё, что запишется. Каждое действие меняет все свои поля, база до и после сверяется с текстом предложения.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as agent from '../src/server/agent.ts';
import * as applications from '../src/server/applications.ts';
import { ingest } from '../src/server/collector.ts';
import { migrate, openDb } from '../src/server/db.ts';
import { KIND_LABEL, LEVEL_LABEL, setStoriesDoc, upsertMapEntry } from '../src/server/profile.ts';
import * as repo from '../src/server/repo.ts';
import { LANGUAGE_LABEL } from '../src/shared/conditions.ts';
import { regionName } from '../src/shared/country-lists.ts';
import { countryName, countryNameEn } from '../src/shared/countries.ts';
import type { Filter } from '../src/shared/filters.ts';
import { isRecord, text } from '../src/shared/read.ts';
import { STYLE_KEYS, styleOf, styleValue } from '../src/shared/resume-style.ts';
import { gradeCellText, sanitizeRole } from '../src/shared/role.ts';
import { hhmm, zoneLabel } from '../src/shared/time.ts';
import { AGENT_ACTIONS, INTERVIEW_STAGE_LABEL, STATUS_LABEL, VERDICT_LABEL } from '../src/shared/types.ts';
import type { AgentActionType } from '../src/shared/types.ts';

type Db = ReturnType<typeof openDb>;
interface Case {
  what: string;
  /** Чего в предложении быть не должно: этого не запишется. */
  not?: RegExp;
  params: (id: number, interview: number) => unknown;
  prepare?: (db: Db) => void;
  inCard?: boolean;
}

const filterOf = (more: object): Filter => {
  const base = { id: 'f1', source: 'linkedin', roleIds: ['r1'], keywords: 'chef', place: { kind: 'country', code: 'RS' }, remote: false, level: null, approved: true, enabled: true, reset: null, countryFlagged: false, geoId: '101855366', feed: null } satisfies Filter;
  return Object.assign(base, more);
};
const grades = (word: string) => ({ intern: word, junior: word, middle: word, senior: word, lead: word });

/** Новое действие агента без случая здесь не скомпилируется; пустой список — только с причиной. */
const CASES: Record<AgentActionType, Case[] | string> = {
  settings: [{
    what: 'все настройки',
    params: () => ({ patch: {
      autoContinue: false, perWindowCap: 41, concurrency: 4, claudeModel: 'haiku', claudeEffort: 'max', profileText: 'Line cook with grill experience.', enabledSources: ['linkedin'], hirifyMaxReads: 123, maxAgeDays: 77,
      emailMaxChars: 777, telegramMaxChars: 333, linkedinMaxChars: 222, messageModel: 'msg-1', messageEffort: 'xhigh', contactSearchModel: 'find-1', contactSearchEffort: 'max', agentModel: 'agent-1', agentEffort: 'max',
      agentHistoryLimit: 66, resumeModel: 'cv-1', resumeEffort: 'max', resumeSummaryMaxChars: 555, timeZone: 'Asia/Tokyo', workHours: { days: [2, 6], from: 7, to: 21 }, resumeDir: '/tmp/cv',
    } }),
  }],
  disagree: [{ what: 'вердикт, комментарий, статус', inCard: true, params: () => ({ verdict: 'no', comment: 'нужен французский' }) }],
  recheck: [{ what: 'вакансия по номеру', params: (id) => ({ vacancy_ids: [id] }) }],
  filter_approve: [{ what: 'снять отметку', params: () => ({ ids: ['f1'], approved: false }) }],
  map_set: [
    { what: 'новая', params: () => ({ subject: 'Kafka', kind: 'tool', level: 'near', evidence: 'два года', aliases: 'Apache Kafka', section: 'Инструменты' }) },
    { what: 'все поля', params: () => ({ subject: 'PostgreSQL', replaces: 'SQL', kind: 'skill', level: 'far', evidence: 'читал', aliases: 'PG', section: 'Открыто' }) },
    { what: 'основание длиннее строки', params: () => ({ subject: 'SQL', kind: 'tool', level: 'have', evidence: 'новое длинное основание '.repeat(20).trim(), aliases: 'Postgres', section: 'Навыки' }) },
    { what: 'синонимы стёрты', params: () => ({ subject: 'SQL', kind: 'tool', level: 'have', evidence: 'год в банке', aliases: [], section: 'Навыки' }) },
  ],
  map_delete: [{ what: 'запись', params: () => ({ subject: 'SQL' }) }],
  map_fill: [{ what: 'новая и прежняя', params: () => ({ entries: [{ subject: 'Kafka', section: 'Инструменты', evidence: 'два года' }, { subject: 'SQL', section: 'Общее', evidence: 'три года' }] }) }],
  story_set: [
    { what: 'новая', params: () => ({ code: 'PR-90', section: 'Lumen Pay', title: 'Склад', short: 'Свёл остатки.', context: 'Два склада.', did: 'Описал сверку.', result: 'Расхождений нет.', tech: 'Excel', when: '2025', bullets: [{ en: 'Reconciled stock.', ru: 'Свёл остатки складов.', only: null }] }) },
    { what: 'все поля и пункты', params: () => ({ code: 'PR-01', title: 'Склад', short: 'Свёл остатки.', context: 'Два склада.', did: 'Описал сверку.', result: 'Расхождений нет.', tech: 'Excel', when: '2025', bullets: [{ en: 'Reconciled stock.', ru: 'Свёл остатки складов.', only: null }] }) },
  ],
  place_set: [{ what: 'все поля', params: () => ({ company: 'Lumen Pay', period: 'май 2023 — сейчас', official: 'Аналитик', grade: 'Senior', domain_en: 'Banking', domain_ru: 'Банки', functions: 'сбор требований', banned: 'Тимлид' }) }],
  resume_style_set: [{
    what: 'все поля',
    params: () => ({ preset: 'modern', font: 'verdana', fontSize: 13, lineHeight: 1.6, nameSize: 33, margin: 71, nameColor: '#111112', accentColor: '#111113', textColor: '#111114', align: 'left', headingCase: 'normal', headingRule: 'none', datesPosition: 'below', skillsLayout: 'inline', layout: 'flow' }),
  }],
  resume_rules_set: [{ what: 'добавить и убрать', params: () => ({ rules: ['Без воды'] }) }],
  message_rules_set: [{ what: 'добавить и убрать', params: () => ({ rules: ['Без воды'] }) }],
  role_set: [
    {
      what: 'все поля и сброс фильтра',
      params: () => ({
        name: 'пекарь', roles: [{ id: 'r1', name: 'Pastry chef', aliases: ['confectioner'], grades: grades('не подходит, если ночью') }], foreignProfessions: ['barista'], memoRules: { add: ['ночные смены — не подходит'], remove: ['гемблинг — не подходит'] },
        hiringManagers: 'шеф-кондитер', hiringManagerQueries: ['head of pastry'], skillGroups: ['Выпечка'],
      }),
    },
    { what: 'роль убрана', params: () => ({ roles: [{ name: 'Baker', aliases: [], grades: grades('подходит') }] }) },
  ],
  conditions_set: [
    {
      what: 'все поля и страны региона',
      params: () => ({ anyFormat: { add: ['Страны Балтии'], remove: ['Сербия'] }, remoteOnly: { add: ['Грузия'], remove: ['Армения'] }, languages: ['de', 'sr'] }),
    },
    { what: 'страна вернулась в списки', prepare: (db) => repo.updateSettings(db, { filters: [filterOf({ place: { kind: 'country', code: 'GE' }, approved: false, countryFlagged: true })] }), params: () => ({ anyFormat: { add: ['Грузия'], remove: [] } }) },
  ],
  region_edit: [{ what: 'страна в отмеченном регионе', prepare: (db) => markRegion(db), params: () => ({ region: 'Страны Персидского залива', country: 'Ирак', op: 'add' }) }],
  filters_set: [
    { what: 'новый, в стране не из списков', not: /Подходит/, params: () => ({ filters: [{ source: 'linkedin', roles: ['Line cook'], keywords: 'grill cook', place: 'Грузия', remote: true }] }) },
    { what: 'изменён', params: () => ({ filters: [{ id: 'f1', keywords: 'grill cook', place: 'Армения', remote: true, roles: ['Baker'] }] }) },
    { what: 'удалён', params: () => ({ filters: [{ id: 'f1', delete: true }] }) },
    { what: 'сброшенный изменён', prepare: (db) => repo.updateSettings(db, { filters: [filterOf({ approved: false, enabled: false, reset: { reason: 'grade', note: 'изменён грейд' } })] }), params: () => ({ filters: [{ id: 'f1', keywords: 'grill cook' }] }) },
  ],
  interview_set: [
    { what: 'новое', prepare: (db) => applications.apply(db, 1, []), params: (id) => ({ vacancy_id: id, interview_id: null, stage: 'tech', stage_name: null, local: '2027-02-01T12:00', tz: 'Europe/Belgrade', duration_min: 45, link: 'https://meet.example.com/a', in_calendar: true }) },
    { what: 'перенос: все поля и «Как прошло?»', prepare: (db) => applications.apply(db, 1, []), params: (id, interview) => ({ vacancy_id: id, interview_id: interview, stage: 'other', stage_name: 'Пробный день', local: '2027-02-03T09:30', tz: 'Asia/Tokyo', duration_min: 45, link: 'https://meet.example.com/b', in_calendar: true }) },
  ],
  resume_build: 'в базу пишет сама сборка, а не действие; пожелание стоит в предложении целиком',
  requirements_set: 'список частых требований показан целиком и правится на экране шага',
  requirements_mark: 'отметки показаны номерами списка, который у человека на экране рядом',
};

const ROLE = { name: 'повар', roles: [{ name: 'Line cook', aliases: ['cook'], grades: grades('подходит') }, { name: 'Baker', aliases: [], grades: grades('подходит') }], foreignProfessions: ['waiter'], memoRules: ['гемблинг — не подходит'], hiringManagers: 'шеф', hiringManagerQueries: ['head chef'], skillGroups: ['Гриль'] };

function markRegion(db: Db): void {
  const { conditions } = repo.getSettings(db);
  repo.updateSettings(db, { conditions: { ...conditions, regions: [{ region: 'gcc', list: 'remoteOnly' }], remoteOnly: ['BH', 'QA', 'KW', 'AE', 'OM', 'SA'] }, filters: [] });
}

function world({ prepare }: Case) {
  const db = openDb(':memory:');
  migrate(db);
  setStoriesDoc(db, readFileSync(join(import.meta.dirname, '..', 'prototype', 'profile', 'stories.md'), 'utf8'));
  upsertMapEntry(db, { subject: 'SQL', kind: 'tool', level: 'have', evidence: 'год в банке', aliases: 'Postgres', source: 'seeker', section: 'Навыки' });
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Повар горячего цеха', company: 'Acme Bistro', description: 'Line cook with grill. '.repeat(20), publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  const settings = repo.getSettings(db);
  const role = { ...settings.role, ...sanitizeRole(ROLE) };
  repo.updateSettings(db, {
    role: { ...role, roles: role.roles.map((row, i) => ({ ...row, id: `r${i + 1}` })) },
    filters: [filterOf({})], linkedinLoggedIn: true, resumeStyle: styleOf(null), resumeRules: ['Коротко'], messageRules: ['Коротко'],
    conditions: { ...settings.conditions, anyFormat: ['RS'], remoteOnly: ['AM'], languages: ['en'] },
  });
  prepare?.(db);
  repo.updateSettings(db, {});
  const interview = repo.insertInterview(db, job.vacancyId, { stage: 'screen', stageName: null, startsAt: '2027-01-11T09:00:00.000Z', durationMin: 30, employerTz: 'Europe/Belgrade', link: 'https://meet.example.com/old', inCalendar: false });
  db.prepare("UPDATE interviews SET outcome = 'next'").run();
  return { db, id: job.vacancyId, interview };
}

// Журнал, разговор и события статуса — след самой записи, а не поле, которое меняют.
const TRACE = ['edits', 'conversations', 'conversation_messages', 'status_events', 'llm_calls'];
/** Поля, о которых человеку не говорят: номера, время записи и то, что посчитано из показанного. */
const SERVICE = /(^|\.)(id|at|attempts|created_at|updated_at|next_attempt_at|last_error|geoId|source|source_id|status_owner|seen_at|system_verdict)$|\.reset\.reason$|\.place\.kind$|\.feed\.(id|name)$|^disagreements\..*\.vacancy_id$|^settings\.\[settings\]\.value\.conditions\.regionEdits\[\]\.op$/;

type Leaf = [path: string, value: string | null];

function leaves(value: unknown, path: string): Leaf[] {
  if (value === null || value === undefined || value === '' || value === false) return [[path, null]];
  if (/\.grades\.\w+$/.test(path) && isRecord(value)) return [[path, gradeCellText({ fits: value.fits === true, condition: text(value.condition) })]];
  if (Array.isArray(value)) return value.flatMap((item) => leaves(item, `${path}[${isRecord(item) && 'id' in item ? String(item.id) : ''}]`));
  if (isRecord(value)) return Object.entries(value).flatMap(([key, item]) => leaves(item, `${path}.${key}`));
  return [[path, typeof value === 'string' ? value : JSON.stringify(value)]];
}

const docLeaves = (doc: string, path: string): Leaf[] =>
  doc.split('\n').flatMap((line) => line.split(/ · (?=\*\*)/)).flatMap((part) => {
    const plain = part.replace(/^#+ (PR-\d+\. )?/, '').replace(/^\s*(\d+\. )?(EN|RU): /, '').replace(/^- /, '');
    const field = /^\*\*(.+?):\*\*\s*(.*)$/.exec(plain);
    const values = field?.[1].startsWith('домен') ? field[2].split(' / ') : [field ? field[2] : plain];
    return values.map((x) => x.trim()).filter((x) => x && x !== '—').map((x): Leaf => [path, x]);
  });

function snapshot(db: Db): Leaf[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name));
  return tables.filter((t) => !TRACE.includes(t) && !t.startsWith('sqlite_')).flatMap((table) =>
    db.prepare(`SELECT * FROM "${table}"`).all().flatMap((row) => {
      const at = `${table}.[${String(row.id ?? row.key ?? row.name)}]`;
      return Object.entries(row).flatMap(([column, value]) => {
        if (table === 'profile_docs' && column === 'text') return docLeaves(String(value), at);
        const json = table === 'settings' && column === 'value' && typeof value === 'string';
        return leaves(json ? JSON.parse(value) : value, `${at}.${column}`);
      });
    }),
  );
}

function minus(from: Leaf[], what: Leaf[]): Leaf[] {
  const left = new Map<string, number>();
  for (const leaf of what) left.set(JSON.stringify(leaf), (left.get(JSON.stringify(leaf)) ?? 0) + 1);
  return from.filter((leaf) => {
    const key = JSON.stringify(leaf);
    const n = left.get(key) ?? 0;
    if (n) left.set(key, n - 1);
    return n === 0;
  });
}

const label = (labels: Record<string, string>, value: string) => labels[value] ?? value;
/** Чем значение названо человеку; null — у пустого значения имени нет. */
function named(path: string, value: string | null, tz: string): string[] | null {
  const field = /([\w-]+)(\[[^\]]*\])?$/.exec(path)?.[1] ?? '';
  const flags: Record<string, string> = { enabled: 'Включён', remote: 'удалённо', countryFlagged: 'страны нет в «Моих условиях»', in_calendar: 'календаре' };
  if (value === null) return null;
  if (field === 'approved') return ['«Подходит»', 'снять отметку'];
  if (flags[field]) return value === '0' ? null : [flags[field]];
  if (path.includes('.resumeStyle.')) {
    const key = STYLE_KEYS.find((k) => k === field);
    return key ? [styleValue({ ...styleOf(null), [key]: value }, key)] : [value];
  }
  if (/conditions\.(anyFormat|remoteOnly)|\.country$|place\.code$/.test(path)) return [countryName(value), countryNameEn(value)];
  if (/regions\[\]\.region|regionEdits\[\]\.region/.test(path)) return [regionName(value)];
  if (path.endsWith('regions[].list')) return [value === 'anyFormat' ? 'В любом формате' : 'Только удалённо'];
  if (field === 'vacancy_id' || path.startsWith('jobs')) return ['Повар горячего цеха'];
  if (path.includes('.languages')) return [label(LANGUAGE_LABEL, value)];
  if (path.includes('.roleIds')) return [label({ r1: 'Line cook', r2: 'Baker' }, value)];
  if (path.startsWith('proximity_map') && field === 'level') return [label(LEVEL_LABEL, value)];
  if (path.startsWith('proximity_map') && field === 'kind') return [label(KIND_LABEL, value)];
  if (path.startsWith('vacancies') && field === 'status') return [label(STATUS_LABEL, value)];
  if (field === 'correct_verdict') return [label(VERDICT_LABEL, value)];
  if (path.startsWith('interviews')) {
    if (field === 'stage') return value === 'other' ? null : [label(INTERVIEW_STAGE_LABEL, value)];
    if (field === 'starts_at') return [hhmm(new Date(value), tz)];
    if (field === 'employer_tz') return [zoneLabel(value)];
    if (field === 'outcome') return [label({ next: 'дальше', declined: 'отказ' }, value)];
  }
  return [value];
}

const unseen = (leavesOf: Leaf[], detail: string, tz: string) =>
  leavesOf.filter(([path]) => !SERVICE.test(path)).filter(([path, value]) => named(path, value, tz)?.every((name) => !detail.includes(name)) ?? false).map(([path, value]) => `${path} = ${JSON.stringify(value)}`);

for (const type of AGENT_ACTIONS) {
  const cases = CASES[type];
  for (const item of typeof cases === 'string' ? [] : cases) {
    test(`ADR 0012: ${type}, ${item.what} — в предложении названо всё, что запишется`, async () => {
      const { db, id, interview } = world(item);
      const dir = mkdtempSync(join(tmpdir(), 'jf-shown-'));
      const deps: agent.AgentDeps = { db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'), hirifyKey: async () => null, wake: () => undefined };
      const vacancyId = item.inCard ? id : null;
      const convId = repo.openConversation(db, vacancyId);
      const data = await agent.handleActions(deps, { convId, vacancyId }, [{ op: 'propose', type, proposal: null, summary: type, params_json: JSON.stringify(item.params(id, interview)) }], { allowed: [type], immediate: [] });
      assert.deepEqual(data.errors, []);
      const [proposal] = data.proposals ?? [];
      repo.addMessage(db, convId, 'agent', 'Записать?', data);
      const tz = repo.getSettings(db).timeZone;
      const before = snapshot(db);
      const talk = await agent.confirmProposals(deps, vacancyId, [proposal]);
      assert.deepEqual(talk.messages.at(-1)?.errors, []);
      const after = snapshot(db);
      const [gone, came] = [minus(before, after), minus(after, before)];
      assert.ok(came.length || gone.length, 'записано');
      assert.deepEqual({ прежнее: unseen(gone, proposal.detail, tz), новое: unseen(came, proposal.detail, tz) }, { прежнее: [], новое: [] }, proposal.detail);
      if (item.not) assert.doesNotMatch(proposal.detail, item.not);
    });
  }
}

test('19 RS-16: пункты истории только переставлены — порядок назван; ничего не меняется — предлагать нечего', async () => {
  const { db } = world({ what: '', params: () => ({}) });
  const dir = mkdtempSync(join(tmpdir(), 'jf-shown-'));
  const deps: agent.AgentDeps = { db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'), hirifyKey: async () => null, wake: () => undefined };
  const propose = (type: AgentActionType, params: unknown) => agent.handleActions(deps, { convId: repo.openConversation(db, null), vacancyId: null }, [{ op: 'propose', type, proposal: null, summary: type, params_json: JSON.stringify(params) }]);
  const bullets = [...repo.profileDoc(db, 'stories')?.text.matchAll(/^ {2}\d\. EN: (.*)\n {5}RU: (.*)$/gm) ?? []].map((m) => ({ en: m[1], ru: m[2], only: null })).slice(2, 4);
  assert.match((await propose('story_set', { code: 'PR-03', bullets: bullets.toReversed() })).proposals?.[0]?.detail ?? '', /Новый порядок пунктов: 1 — прежний 2, 2 — прежний 1/);
  for (const [type, params] of [['story_set', { code: 'PR-03', bullets }], ['map_set', { subject: 'SQL', kind: 'tool', level: 'have', evidence: 'год в банке', aliases: 'Postgres' }], ['place_set', { company: 'Lumen Pay', banned: 'Project Manager, Lead и выше' }]] as const) {
    const { proposals, errors } = await propose(type, params);
    assert.deepEqual(proposals, [], type);
    assert.match(errors?.[0] ?? '', /ничего не меняется/);
  }
});
