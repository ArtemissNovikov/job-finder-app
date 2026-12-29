import type { Db } from '../../db.ts';
import { KIND_LABEL, LEVEL_LABEL, deleteMapEntry, findMapEntry, findMapSubject, levelFor, upsertMapEntry } from '../../profile.ts';
import type { MapEntryInput } from '../../profile.ts';
import * as repo from '../../repo.ts';
import { orNull, readable, record, strings } from '../../../shared/read.ts';
import { MAP_SECTIONS } from '../../../shared/setup.ts';
import type { ProximityEntry, ProximityKind, ProximityLevel } from '../../../shared/types.ts';
import { ActionFailure, defineAction, exportFile, fieldLines, optStr, str } from '../action.ts';
import type { Params, Undo } from '../action.ts';
import { requireLeft, touched } from '../undo.ts';

const KIND_IN: Record<string, ProximityKind> = { skill: 'skill', tool: 'tool', domain: 'domain', role: 'role', навык: 'skill', инструмент: 'tool', домен: 'domain', роль: 'role' };
const LEVEL_IN: Record<string, ProximityLevel> = { have: 'have', near: 'near', far: 'far', есть: 'have', близко: 'near', далеко: 'far' };

const isKind = (value: unknown): value is ProximityKind => typeof value === 'string' && Object.hasOwn(KIND_LABEL, value);
const isLevel = (value: unknown): value is ProximityLevel => typeof value === 'string' && Object.hasOwn(LEVEL_LABEL, value);

interface MapChange {
  before: MapEntryInput | null;
  after: MapEntryInput | null;
}

function storedEntry(value: unknown): MapEntryInput | null {
  const e = record(value);
  if (typeof e.subject !== 'string' || !isKind(e.kind) || !isLevel(e.level)) return null;
  return { subject: e.subject, kind: e.kind, level: levelFor(e.kind, e.level), evidence: orNull(e.evidence), aliases: orNull(e.aliases), source: e.source === 'agent' ? 'agent' : 'seeker', section: orNull(e.section) };
}

const undo: Undo<MapChange> = {
  read: (edit) => ({ before: storedEntry(edit.before), after: storedEntry(edit.after) }),
  places: ({ before, after }) => [after, before].flatMap((entry) => (entry ? [`map:${entry.subject.trim().toLowerCase()}`] : [])),
  revert(deps, { before, after }) {
    const { db } = deps;
    const taken = before && findMapSubject(db, before.subject)?.subject === before.subject;
    if (before && !after) {
      if (taken) throw touched(`запись карты «${before.subject}»`);
      repo.addMapEntry(db, before);
      return [() => exportFile(deps, 'map')];
    }
    const subject = after?.subject ?? '';
    requireLeft(`запись карты «${subject}»`, storedEntry(findMapEntry(db, subject)), after);
    const renamed = before && after && before.subject.toLowerCase() !== after.subject.toLowerCase();
    if (renamed && taken) throw touched(`запись карты «${before.subject}»`);
    if (before) upsertMapEntry(db, before, subject);
    else deleteMapEntry(db, subject);
    return [() => exportFile(deps, 'map')];
  },
};

const details = (e: MapEntryInput) => ({ Тип: KIND_LABEL[e.kind], 'Чем подтверждается': e.evidence, Синонимы: e.aliases, Раздел: e.section });
const entryText = (e: MapEntryInput) => [`${LEVEL_LABEL[e.level]} [${KIND_LABEL[e.kind]}]`, e.section, e.evidence && `«${e.evidence}»`, e.aliases && `синонимы: ${e.aliases}`].filter(Boolean).join(' · ');

const aliasesOf = ({ aliases }: Params, old: ProximityEntry | null): string | null =>
  aliases === undefined || aliases === null ? (old?.aliases ?? null) : optStr(Array.isArray(aliases) ? strings(aliases).join(', ') : aliases);

function mapInput(db: Db, params: Params): { entry: MapEntryInput; replaces: string | null; old: ProximityEntry | null } {
  const subject = str(params.subject);
  const kind = KIND_IN[str(params.kind).toLowerCase()];
  const level = LEVEL_IN[str(params.level).toLowerCase()];
  if (!subject) throw new ActionFailure('у записи карты нет названия');
  if (!kind) throw new ActionFailure(`неизвестный тип записи карты: ${String(params.kind)}`);
  if (!level) throw new ActionFailure(`неизвестный уровень: ${String(params.level)}`);
  if (levelFor(kind, level) !== level) throw new ActionFailure('домен не бывает «далеко» — «близко» с оговоркой');
  const replaces = optStr(params.replaces);
  const old = findMapEntry(db, replaces ?? subject);
  if (replaces && !old) throw new ActionFailure(`в карте нет записи «${replaces}»`);
  const taken = findMapSubject(db, subject);
  if (old && taken && taken.id !== old.id) throw new ActionFailure(`запись «${taken.subject}» в карте уже есть: поправь её саму, а «${old.subject}» удали`);
  const section = optStr(params.section) ?? old?.section ?? 'Открыто';
  return { entry: { subject, kind, level, evidence: optStr(params.evidence), aliases: aliasesOf(params, old), source: 'seeker', section }, replaces, old };
}

export const mapSet = defineAction({
  help: '- map_set {"subject", "kind": "skill|tool|domain|role", "level": "have|near|far", "evidence", "section", "aliases": ["синоним", …], "replaces": прежнее название или null} — добавить или изменить запись карты. aliases — синонимы целиком новым списком; не меняешь — не передавай, прежние останутся; [] — убрать все.',
  mode: 'confirm',
  parse({ db }, params) {
    const input = mapInput(db, params);
    const { entry, old } = input;
    if (old && old.subject === entry.subject && entryText(old) === entryText(entry)) throw new ActionFailure(`в записи карты «${old.subject}» ничего не меняется`);
    return input;
  },
  describe(_ctx, { entry, old }) {
    const was = !old ? 'новая · ' : old.level === entry.level ? '' : `${LEVEL_LABEL[old.level]} → `;
    const renamed = old && old.subject !== entry.subject ? ` (было «${old.subject}»)` : '';
    return [`Карта · ${entry.subject}${renamed}: ${was}${LEVEL_LABEL[entry.level]} [${KIND_LABEL[entry.kind]}]`, ...fieldLines(old && details(old), old ? details(entry) : { ...details(entry), Тип: null })].join('\n');
  },
  apply({ db }, { entry, replaces, old }) {
    upsertMapEntry(db, entry, replaces);
    return { change: { before: old, after: entry }, mapSubjects: [entry.subject, ...(old ? [old.subject] : [])], file: 'map' };
  },
  undo,
});

export const mapDelete = defineAction({
  help: '- map_delete {"subject"} — удалить запись карты.',
  mode: 'confirm',
  parse({ db }, params) {
    const old = findMapEntry(db, str(params.subject));
    if (!old) throw new ActionFailure(`в карте нет записи «${String(params.subject)}»`);
    return old;
  },
  describe: (_ctx, old) => [`Карта · удалить «${old.subject}» (${LEVEL_LABEL[old.level]})`, ...fieldLines(details(old), null)].join('\n'),
  apply({ db }, old) {
    deleteMapEntry(db, old.subject);
    return { change: { before: old, after: null }, mapSubjects: [old.subject], file: 'map' };
  },
  undo,
});

const filledEntry = (db: Db) => (value: unknown): MapEntryInput | null => {
  const e = record(value);
  const subject = str(e.subject);
  if (!subject) return null;
  const section = MAP_SECTIONS.find((x) => x.toLowerCase() === str(e.section).toLowerCase()) ?? 'Навыки';
  const kind = KIND_IN[str(e.kind).toLowerCase()] ?? (section === 'Инструменты' ? 'tool' : section === 'Домены' ? 'domain' : 'skill');
  return { subject, kind, level: 'have', evidence: optStr(e.evidence), aliases: aliasesOf(e, findMapEntry(db, subject)), source: 'seeker', section };
};

export const mapFill = defineAction({
  help: '- map_fill {"entries": [{"subject": "что умеет", "section": "Общее" | "Навыки" | "Инструменты" | "Домены", "evidence": "где и сколько — из резюме"}]} — записи карты уровня «есть» из резюме, все одним действием. В «Общее» — стаж в роли (по датам мест работы), образование, уровень английского, если они есть в резюме. Запись, которая есть только в списке навыков, без места и срока, — evidence: "только в списке навыков". Меняет запись, которая уже есть, — приложение само сделает из него предложение и дождётся «Да»: так и скажи.',
  mode: 'setup',
  parse({ db }, params) {
    const entries = readable(params.entries, filledEntry(db));
    if (!entries.length) throw new ActionFailure('entries — записи карты, хотя бы одна');
    return entries;
  },
  describe: ({ db }, entries) =>
    [
      `Карта · записи из резюме: ${entries.length}`,
      ...entries.map((e) => {
        const old = findMapEntry(db, e.subject);
        return `${e.subject}: ${old ? `${entryText(old)} → ` : ''}${entryText(e)}`;
      }),
    ].join('\n'),
  asks: ({ db }, entries) =>
    entries.some((e) => {
      const old = findMapEntry(db, e.subject);
      return old !== null && entryText(old) !== entryText(e);
    }),
  apply({ db }, entries) {
    for (const entry of entries) upsertMapEntry(db, entry);
    return { mapSubjects: entries.map((e) => e.subject), file: 'map' };
  },
  undo: { none: 'черновик шага настройки: записи правятся там же, списком' },
});
