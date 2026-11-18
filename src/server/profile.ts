import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { ProximityEntry, ProximityKind, ProximityLevel, StoriesView, StoryView } from '../shared/types.ts';
import { parseBullets } from './resume-bank.ts';

// Карта близости (06 MR-09, ADR 0008): хранится в таблице, агенту передаётся целиком компактным текстом.
// Мастер — база (ADR 0008, пересмотр 2026-11-04): правит агент настройки, docs/profile/proximity-map.md — выгрузка.

const KINDS: Record<string, ProximityKind> = { навык: 'skill', инструмент: 'tool', домен: 'domain', роль: 'role' };
const LEVELS: Record<string, ProximityLevel> = { есть: 'have', близко: 'near', далеко: 'far' };

export const KIND_LABEL: Record<ProximityKind, string> = { skill: 'навык', tool: 'инструмент', domain: 'домен', role: 'роль' };
export const LEVEL_LABEL: Record<ProximityLevel, string> = { have: 'есть', near: 'близко', far: 'далеко' };

/** Строки таблиц «Что | Тип | Уровень | Чем подтверждается» под заголовками «## Раздел». */
export function parseProximityMarkdown(markdown: string): Omit<ProximityEntry, 'id' | 'updatedAt'>[] {
  const entries: Omit<ProximityEntry, 'id' | 'updatedAt'>[] = [];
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
    if (!kind || !level) continue; // заголовок таблицы, разделитель и посторонние таблицы
    const evidence = cells[3] === '—' ? null : cells[3];
    entries.push({ subject: cells[0], kind, level, evidence, aliases: null, source: 'seeker', section });
  }
  return entries;
}

/** Импорт заменяет записи соискателя целиком; подтверждённые предложения агента (source = agent) не трогаются. */
export function importProximityMap(db: Db, markdown: string): number {
  const entries = parseProximityMarkdown(markdown);
  if (entries.length === 0) throw new Error('в файле не найдено ни одной записи карты');
  const at = new Date().toISOString();
  transaction(db, () => {
    db.prepare("DELETE FROM proximity_map WHERE source = 'seeker'").run();
    const insert = db.prepare(
      `INSERT INTO proximity_map (subject, kind, level, evidence, aliases, source, section, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subject) DO UPDATE SET kind = excluded.kind, level = excluded.level, evidence = excluded.evidence,
         source = excluded.source, section = excluded.section, updated_at = excluded.updated_at`,
    );
    for (const e of entries) insert.run(e.subject, e.kind, e.level, e.evidence, e.aliases, e.source, e.section, at);
  });
  return entries.length;
}

export function listProximityMap(db: Db): ProximityEntry[] {
  const rows = db
    .prepare('SELECT id, subject, kind, level, evidence, aliases, source, section, updated_at FROM proximity_map ORDER BY id')
    .all() as {
    id: number;
    subject: string;
    kind: ProximityKind;
    level: ProximityLevel;
    evidence: string | null;
    aliases: string | null;
    source: 'seeker' | 'agent';
    section: string | null;
    updated_at: string;
  }[];
  return rows.map((r) => ({ ...r, updatedAt: r.updated_at }));
}

/** Компактный текст для промпта: одна строка на запись, сгруппировано по разделам. */
/** `numbered` — с номерами записей: агент анализа ссылается на запись номером, а не текстом (ADR 0004, 2026-10-28). */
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

// --- База — мастер карты и списка историй (ADR 0008, пересмотр 2026-11-04; ADR 0012) ---
// Правит их агент настройки; файлы docs/profile/ — выгрузка для просмотра и git после каждой правки.

/** Хеш карты в том виде, в каком она уходит агенту анализа: по нему видно, что карта изменилась после разбора. */
export function mapHashOf(db: Db): string {
  return hashText(renderProximityMap(listProximityMap(db), true));
}

export type MapEntryInput = Omit<ProximityEntry, 'id' | 'updatedAt'>;

export function findMapEntry(db: Db, subject: string): ProximityEntry | null {
  return listProximityMap(db).find((e) => e.subject.toLowerCase() === subject.trim().toLowerCase()) ?? null;
}

/** Записать запись карты; `replaces` — прежнее название, если запись переименована. */
export function upsertMapEntry(db: Db, entry: MapEntryInput, replaces?: string | null): void {
  const at = new Date().toISOString();
  const old = findMapEntry(db, replaces ?? entry.subject);
  if (old) {
    db.prepare(
      'UPDATE proximity_map SET subject = ?, kind = ?, level = ?, evidence = ?, aliases = ?, source = ?, section = ?, updated_at = ? WHERE id = ?',
    ).run(entry.subject, entry.kind, entry.level, entry.evidence, entry.aliases, entry.source, entry.section, at, old.id);
  } else {
    db.prepare(
      'INSERT INTO proximity_map (subject, kind, level, evidence, aliases, source, section, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(entry.subject, entry.kind, entry.level, entry.evidence, entry.aliases, entry.source, entry.section, at);
  }
}

export function deleteMapEntry(db: Db, subject: string): void {
  const old = findMapEntry(db, subject);
  if (old) db.prepare('DELETE FROM proximity_map WHERE id = ?').run(old.id);
}

function mapRow(e: MapEntryInput): string {
  const cell = (s: string | null) => (s ?? '—').replace(/\|/g, '/').replace(/\r?\n/g, ' ');
  return `| ${cell(e.subject)} | ${KIND_LABEL[e.kind]} | ${LEVEL_LABEL[e.level]} | ${cell(e.evidence)} |`;
}

const TABLE_HEAD = ['| Что | Тип | Уровень | Чем подтверждается |', '|---|---|---|---|'];

/**
 * Выгрузка карты в markdown: текст файла вокруг таблиц сохраняется, строки таблиц каждого раздела
 * заменяются записями из базы; разделы, которых в файле нет, дописываются в конец.
 */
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
    // Раздел без таблицы в файле, но с записями в базе — таблица в конце раздела.
    if (section && bySection.has(section) && !written.has(section)) {
      while (out.length && out[out.length - 1].trim() === '') out.pop();
      out.push('', ...TABLE_HEAD, ...bySection.get(section)!.map(mapRow), '');
      written.add(section);
    }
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
    // файла нет — выгрузка с нуля
  }
  writeFileSync(path, renderMapMarkdown(current, listProximityMap(db)), 'utf8');
}

// --- Список историй: документ целиком в базе, записи «### PR-NN. Название» ---

export function getStoriesDoc(db: Db): string {
  const row = db.prepare("SELECT text FROM profile_docs WHERE name = 'stories'").get() as { text: string } | undefined;
  return row?.text ?? '';
}

export function setStoriesDoc(db: Db, text: string): void {
  db.prepare(
    `INSERT INTO profile_docs (name, text, updated_at) VALUES ('stories', ?, ?)
     ON CONFLICT(name) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
  ).run(text, new Date().toISOString());
}

/** Границы записи истории: от «### PR-NN.» до следующего заголовка или «---». */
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

/** Документ историй → места работы, истории и разделы «Общее» / «Открытые вопросы» (08 UI-04). */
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
  const row = db.prepare("SELECT text, updated_at FROM profile_docs WHERE name = 'stories'").get() as { text: string; updated_at: string } | undefined;
  return { updatedAt: row?.updated_at ?? null, ...parseStoriesDoc(row?.text ?? '') };
}

/** Заменить запись истории (`block = null` — убрать) или вставить новую в конец раздела компании; нет раздела — новый перед «## Общее». */
export function replaceStoryBlock(doc: string, code: string, block: string | null, section?: string): string {
  const range = blockRange(doc, code);
  if (range) {
    const head = doc.slice(0, range.start);
    const tail = doc.slice(range.end).replace(/^\n+/, '');
    return block === null ? `${head}${tail}` : `${head}${block}\n\n${tail}`;
  }
  if (block === null) return doc;
  const wanted = (section ?? '').trim().toLowerCase();
  const found = wanted ? [...doc.matchAll(/^## (.+)$/gm)].find((m) => m[1].toLowerCase().includes(wanted)) : undefined;
  if (found) {
    const from = found.index! + found[0].length;
    const next = /^(## |---)/m.exec(doc.slice(from));
    const at = from + (next ? next.index : doc.length - from);
    return `${doc.slice(0, at).trimEnd()}\n\n${block}\n\n${doc.slice(at)}`;
  }
  const insert = `## ${section?.trim() || 'Без компании'}\n\n${block}\n\n---\n\n`;
  const general = /^## Общее/m.exec(doc);
  if (general) return `${doc.slice(0, general.index)}${insert}${doc.slice(general.index)}`;
  return `${doc.trimEnd()}\n\n${insert}`;
}

/**
 * Профиль раньше лежал в репозитории (docs/profile/); теперь — в папке данных (20, ADR 0008, пересмотр 2026-11-16).
 * Файлы, которых в новой папке ещё нет, копируются из прежней; прежняя не трогается.
 */
export function moveLegacyProfile(paths: { profileDir: string; legacyProfileDir: string }): string[] {
  const moved: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(paths.legacyProfileDir).filter((n) => n.endsWith('.md') || n.endsWith('.json'));
  } catch {
    return moved; // прежней папки нет — переносить нечего
  }
  for (const name of names) {
    const to = join(paths.profileDir, name);
    if (existsSync(to)) continue;
    copyFileSync(join(paths.legacyProfileDir, name), to);
    moved.push(name);
  }
  return moved;
}

/** Первый запуск: карта и истории — из файлов в папке профиля, если они там есть; дальше мастер — база. */
export function seedProfile(db: Db, paths: { proximityMapPath: string; storiesPath: string }): string[] {
  const done: string[] = [];
  if (listProximityMap(db).length === 0) {
    try {
      done.push(`карта близости: ${importProximityMap(db, readFileSync(paths.proximityMapPath, 'utf8'))} записей`);
    } catch {
      // файла нет — карта пустая, анализ скажет об этом
    }
  }
  if (!getStoriesDoc(db)) {
    try {
      setStoriesDoc(db, readFileSync(paths.storiesPath, 'utf8'));
      done.push('список историй');
    } catch {
      // файла нет
    }
  }
  return done;
}

export function exportStories(db: Db, path: string): void {
  writeFileSync(path, getStoriesDoc(db), 'utf8');
}
