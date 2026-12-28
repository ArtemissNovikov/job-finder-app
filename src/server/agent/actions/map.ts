import { KIND_LABEL, LEVEL_LABEL, deleteMapEntry, findMapEntry, levelFor, upsertMapEntry } from '../../profile.ts';
import type { MapEntryInput } from '../../profile.ts';
import { orNull, readable, record } from '../../../shared/read.ts';
import { MAP_SECTIONS } from '../../../shared/setup.ts';
import type { ProximityKind, ProximityLevel } from '../../../shared/types.ts';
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
    const subject = after?.subject ?? before?.subject ?? '';
    requireLeft(`запись карты «${subject}»`, storedEntry(findMapEntry(db, subject)), after);
    const renamed = before && after && before.subject.toLowerCase() !== after.subject.toLowerCase();
    if (renamed && findMapEntry(db, before.subject)) throw touched(`запись карты «${before.subject}»`);
    if (before) upsertMapEntry(db, before, subject);
    else deleteMapEntry(db, subject);
    return [() => exportFile(deps, 'map')];
  },
};

const details = (e: MapEntryInput) => ({ Тип: KIND_LABEL[e.kind], 'Чем подтверждается': e.evidence, Синонимы: e.aliases, Раздел: e.section });
const entryText = (e: MapEntryInput) => [`${LEVEL_LABEL[e.level]} [${KIND_LABEL[e.kind]}]`, e.section, e.evidence && `«${e.evidence}»`, e.aliases && `синонимы: ${e.aliases}`].filter(Boolean).join(' · ');

function mapInput(params: Params): { entry: MapEntryInput; replaces: string | null } {
  const subject = str(params.subject);
  const kind = KIND_IN[str(params.kind).toLowerCase()];
  const level = LEVEL_IN[str(params.level).toLowerCase()];
  if (!subject) throw new ActionFailure('у записи карты нет названия');
  if (!kind) throw new ActionFailure(`неизвестный тип записи карты: ${String(params.kind)}`);
  if (!level) throw new ActionFailure(`неизвестный уровень: ${String(params.level)}`);
  if (levelFor(kind, level) !== level) throw new ActionFailure('домен не бывает «далеко» (06 MR-11) — «близко» с оговоркой');
  return {
    entry: { subject, kind, level, evidence: optStr(params.evidence), aliases: optStr(params.aliases), source: 'seeker', section: optStr(params.section) },
    replaces: optStr(params.replaces),
  };
}

export const mapSet = defineAction({
  help: '- map_set {"subject", "kind": "skill|tool|domain|role", "level": "have|near|far", "evidence", "section", "aliases": null, "replaces": прежнее название или null} — добавить или изменить запись карты.',
  mode: 'confirm',
  parse({ db }, params) {
    const { entry, replaces } = mapInput(params);
    const old = findMapEntry(db, replaces ?? entry.subject);
    if (replaces && !old) throw new ActionFailure(`в карте нет записи «${replaces}»`);
    const next = { ...entry, section: entry.section ?? old?.section ?? 'Открыто' };
    if (old && old.subject === next.subject && entryText(old) === entryText(next)) throw new ActionFailure(`в записи карты «${old.subject}» ничего не меняется`);
    return { entry: next, replaces, old };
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

function filledEntry(value: unknown): MapEntryInput | null {
  const e = record(value);
  const subject = str(e.subject);
  if (!subject) return null;
  const section = MAP_SECTIONS.find((x) => x.toLowerCase() === str(e.section).toLowerCase()) ?? 'Навыки';
  const kind = KIND_IN[str(e.kind).toLowerCase()] ?? (section === 'Инструменты' ? 'tool' : section === 'Домены' ? 'domain' : 'skill');
  return { subject, kind, level: 'have', evidence: optStr(e.evidence), aliases: optStr(e.aliases), source: 'seeker', section };
}

export const mapFill = defineAction({
  help: '- map_fill {"entries": [{"subject": "что умеет", "section": "Общее" | "Навыки" | "Инструменты" | "Домены", "evidence": "где и сколько — из резюме"}]} — записи карты уровня «есть» из резюме, все одним действием. В «Общее» — стаж в роли (по датам мест работы), образование, уровень английского, если они есть в резюме. Запись, которая есть только в списке навыков, без места и срока, — evidence: "только в списке навыков".',
  mode: 'setup',
  parse(_ctx, params) {
    const entries = readable(params.entries, filledEntry);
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
  apply({ db }, entries) {
    for (const entry of entries) upsertMapEntry(db, entry);
    return { mapSubjects: entries.map((e) => e.subject), file: 'map' };
  },
  undo: { none: 'черновик шага настройки: записи правятся там же, списком' },
});
