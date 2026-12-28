import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import { GRADES } from '../shared/role.ts';
import type { ProximityEntry, ProximityKind, ProximityLevel, Settings, StoriesView, StoryView } from '../shared/types.ts';
import * as repo from './repo.ts';
import type { MapEntryInput } from './repo.ts';
import { parseBullets } from './resume-bank.ts';

export type { MapEntryInput } from './repo.ts';

const KINDS: Record<string, ProximityKind> = { навык: 'skill', инструмент: 'tool', домен: 'domain', роль: 'role' };
const LEVELS: Record<string, ProximityLevel> = { есть: 'have', близко: 'near', далеко: 'far' };

export const levelFor = (kind: ProximityKind, level: ProximityLevel): ProximityLevel => (kind === 'domain' && level === 'far' ? 'near' : level);

export const KIND_LABEL: Record<ProximityKind, string> = { skill: 'навык', tool: 'инструмент', domain: 'домен', role: 'роль' };
export const LEVEL_LABEL: Record<ProximityLevel, string> = { have: 'есть', near: 'близко', far: 'далеко' };

export function parseProximityMarkdown(markdown: string): MapEntryInput[] {
  const entries: MapEntryInput[] = [];
  let section: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+)/);
    if (heading) {
      section = heading[1].trim();
      continue;
    }
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const kind = KINDS[cells[1].toLowerCase()];
    const level = LEVELS[cells[2].toLowerCase()];
    if (!kind || !level) continue;
    const evidence = cells[3] === '—' ? null : cells[3];
    entries.push({ subject: cells[0], kind, level: levelFor(kind, level), evidence, aliases: null, source: 'seeker', section });
  }
  return entries;
}

export function importProximityMap(db: Db, markdown: string): number {
  const entries = parseProximityMarkdown(markdown);
  if (entries.length === 0) throw new Error('в файле не найдено ни одной записи карты');
  repo.replaceSeekerMap(db, entries);
  return entries.length;
}

export function listProximityMap(db: Db): ProximityEntry[] {
  return repo.proximityMap(db);
}

export function renderProximityMap(entries: ProximityEntry[], numbered = false): string {
  const lines: string[] = [];
  let section: string | null | undefined;
  for (const [i, e] of entries.entries()) {
    if (e.section !== section) {
      section = e.section;
      lines.push(`\n### ${section ?? 'Без раздела'}`);
    }
    const aliases = e.aliases ? ` (синонимы: ${e.aliases})` : '';
    const evidence = e.evidence ? `: ${e.evidence}` : '';
    lines.push(`- ${numbered ? `[${i + 1}] ` : ''}${e.subject}${aliases} [${KIND_LABEL[e.kind]}] — ${LEVEL_LABEL[e.level]}${evidence}`);
  }
  return lines.join('\n').trim();
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

export function mapHashOf(db: Db): string {
  return hashText(renderProximityMap(listProximityMap(db), true));
}

export function termsHashOf({ conditions, role }: Pick<Settings, 'conditions' | 'role'>): string {
  const sorted = (list: string[]) => list.toSorted();
  const roles = role.roles.map((r) => JSON.stringify([r.name, sorted(r.aliases), GRADES.map((g) => [r.grades[g].fits, r.grades[g].condition])]));
  const lists = [conditions.anyFormat, conditions.remoteOnly, conditions.languages, role.foreignProfessions, role.memoRules, roles];
  return hashText(JSON.stringify(lists.map(sorted)));
}

function bySubject<T extends { subject: string }>(entries: T[], subject: string): T | null {
  const wanted = subject.trim();
  return entries.find((e) => e.subject === wanted) ?? entries.find((e) => e.subject.toLowerCase() === wanted.toLowerCase()) ?? null;
}

export const findMapEntry = (db: Db, subject: string): ProximityEntry | null => bySubject(listProximityMap(db), subject);
export const findMapSubject = (db: Db, subject: string): { id: number; subject: string } | null => bySubject(repo.mapSubjects(db), subject);

export function upsertMapEntry(db: Db, entry: MapEntryInput, replaces?: string | null): void {
  const old = findMapSubject(db, replaces ?? entry.subject);
  if (old) repo.updateMapEntry(db, old.id, entry);
  else repo.addMapEntry(db, entry);
}

export function deleteMapEntry(db: Db, subject: string): void {
  const old = findMapSubject(db, subject);
  if (old) repo.removeMapEntry(db, old.id);
}

function mapRow(e: MapEntryInput): string {
  const cell = (s: string | null) => (s ?? '—').replace(/\|/g, '/').replace(/\r?\n/g, ' ');
  return `| ${cell(e.subject)} | ${KIND_LABEL[e.kind]} | ${LEVEL_LABEL[e.level]} | ${cell(e.evidence)} |`;
}

const TABLE_HEAD = ['| Что | Тип | Уровень | Чем подтверждается |', '|---|---|---|---|'];

export function renderMapMarkdown(current: string, entries: MapEntryInput[]): string {
  const bySection = new Map<string, MapEntryInput[]>();
  for (const e of entries) {
    const key = e.section ?? 'Без раздела';
    bySection.set(key, [...(bySection.get(key) ?? []), e]);
  }
  const out: string[] = [];
  const written = new Set<string>();
  let section: string | null = null;
  const flush = () => {
    const list = section ? bySection.get(section) : undefined;
    if (!section || !list || written.has(section)) return;
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    out.push('', ...TABLE_HEAD, ...list.map(mapRow), '');
    written.add(section);
  };
  for (const line of current.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+)/);
    if (heading) {
      flush();
      section = heading[1].trim();
      out.push(line);
      continue;
    }
    if (line.startsWith('|') && section) {
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      const isEntry = cells.length >= 4 && KINDS[cells[1].toLowerCase()] && LEVELS[cells[2].toLowerCase()];
      if (!isEntry) {
        out.push(line);
        continue;
      }
      if (!written.has(section)) {
        out.push(...(bySection.get(section) ?? []).map(mapRow));
        written.add(section);
      }
      continue;
    }
    out.push(line);
  }
  flush();
  for (const [name, list] of bySection) {
    if (written.has(name)) continue;
    out.push('', `## ${name}`, '', ...TABLE_HEAD, ...list.map(mapRow));
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export function exportProximityMap(db: Db, path: string): void {
  let current = '# Карта близости\n';
  try {
    current = readFileSync(path, 'utf8');
  } catch {
  }
  writeFileSync(path, renderMapMarkdown(current, listProximityMap(db)), 'utf8');
}

export function getStoriesDoc(db: Db): string {
  return repo.profileDoc(db, 'stories')?.text ?? '';
}

export function setStoriesDoc(db: Db, text: string): void {
  repo.saveProfileDoc(db, 'stories', text);
}

function blockRange(doc: string, code: string): { start: number; end: number } | null {
  const head = new RegExp(`^### ${code}\\.[^\\n]*$`, 'm').exec(doc);
  if (!head) return null;
  const from = head.index + head[0].length;
  const next = /^(#{2,3} |---)/m.exec(doc.slice(from));
  return { start: head.index, end: from + (next ? next.index : doc.length - from) };
}

export function storyBlock(doc: string, code: string): string | null {
  const range = blockRange(doc, code);
  return range ? doc.slice(range.start, range.end).trimEnd() : null;
}

export function storyCodes(doc: string): string[] {
  return [...doc.matchAll(/^### (PR-\d+)\./gm)].map((m) => m[1]);
}

export function parseStoriesDoc(doc: string): Omit<StoriesView, 'updatedAt'> {
  const plain = (s: string) => s.replace(/\*\*/g, '').trim();
  const sections = doc.split(/^## /m).slice(1);
  const places: StoriesView['places'] = [];
  const general: StoriesView['general'] = [];
  for (const section of sections) {
    const [headLine, ...rest] = section.split('\n');
    const body = rest.join('\n').split(/^---\s*$/m)[0];
    const parts = body.split(/^### /m);
    const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (parts.length === 1) {
      general.push({ heading: plain(headLine), items: lines(body).map((l) => plain(l.replace(/^- /, ''))) });
      continue;
    }
    const stories = parts.slice(1).map((part): StoryView => {
      const [title, ...fieldLines] = part.split('\n');
      const head = /^(PR-\d+)\.\s*(.*)$/.exec(title.trim());
      const fields: StoryView['fields'] = [];
      let inBullets = false;
      for (const line of fieldLines.filter((l) => l.trim())) {
        const field = /^- \*\*([^*]+?):\*\*\s*(.*)$/.exec(line.trim());
        if (field && !/^\s/.test(line)) {
          inBullets = field[1].trim() === 'Пункты резюме';
          if (!inBullets) fields.push({ label: field[1].trim(), value: plain(field[2]) });
        } else if (!inBullets && fields.length) fields[fields.length - 1].value += ` ${plain(line.trim().replace(/^- /, ''))}`;
      }
      const short = fields.find((f) => f.label === 'Коротко')?.value ?? null;
      return {
        code: head?.[1] ?? '',
        title: plain(head?.[2] ?? title),
        short,
        fields: fields.filter((f) => f.label !== 'Коротко'),
        bullets: parseBullets(fieldLines.join('\n')),
      };
    });
    places.push({ heading: plain(headLine), intro: lines(parts[0]).map((l) => plain(l.replace(/^- /, ''))), stories });
  }
  return { places, general };
}

export function getStoriesView(db: Db): StoriesView {
  const doc = repo.profileDoc(db, 'stories');
  return { updatedAt: doc?.updatedAt ?? null, ...parseStoriesDoc(doc?.text ?? '') };
}

const NO_COMPANY = 'Без компании';
const EMPTY_SECTION = new RegExp(`^## ${NO_COMPANY}\\n+---\\n+`, 'm');

export function replaceStoryBlock(doc: string, code: string, block: string | null, section?: string): string {
  const range = blockRange(doc, code);
  if (range) {
    const head = doc.slice(0, range.start);
    const tail = doc.slice(range.end).replace(/^\n+/, '');
    return block === null ? `${head}${tail}`.replace(EMPTY_SECTION, '') : `${head}${block}\n\n${tail}`;
  }
  if (block === null) return doc;
  const wanted = (section ?? '').trim().toLowerCase();
  const found = wanted ? [...doc.matchAll(/^## (.+)$/gm)].find((m) => m[1].toLowerCase().includes(wanted)) : undefined;
  if (found) {
    const from = found.index + found[0].length;
    const next = /^(## |---)/m.exec(doc.slice(from));
    const at = from + (next ? next.index : doc.length - from);
    return `${doc.slice(0, at).trimEnd()}\n\n${block}\n\n${doc.slice(at)}`;
  }
  const insert = `## ${section?.trim() || NO_COMPANY}\n\n${block}\n\n---\n\n`;
  const general = /^## Общее/m.exec(doc);
  if (general) return `${doc.slice(0, general.index)}${insert}${doc.slice(general.index)}`;
  return `${doc.trimEnd()}\n\n${insert}`;
}

export function moveLegacyProfile(paths: { profileDir: string; legacyProfileDir: string }): string[] {
  const moved: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(paths.legacyProfileDir).filter((n) => n.endsWith('.md') || n.endsWith('.json'));
  } catch {
    return moved;
  }
  for (const name of names) {
    const to = join(paths.profileDir, name);
    if (existsSync(to)) continue;
    copyFileSync(join(paths.legacyProfileDir, name), to);
    moved.push(name);
  }
  return moved;
}

export function seedProfile(db: Db, paths: { proximityMapPath: string; storiesPath: string }): string[] {
  const done: string[] = [];
  if (repo.mapSubjects(db).length === 0) {
    try {
      done.push(`карта близости: ${importProximityMap(db, readFileSync(paths.proximityMapPath, 'utf8'))} записей`);
    } catch {
    }
  }
  if (!getStoriesDoc(db)) {
    try {
      setStoriesDoc(db, readFileSync(paths.storiesPath, 'utf8'));
      done.push('список историй');
    } catch {
    }
  }
  return done;
}

export function exportStories(db: Db, path: string): void {
  writeFileSync(path, getStoriesDoc(db), 'utf8');
}
