import type { Turn } from '../shared/review.ts';
import { isRecord } from '../shared/read.ts';

export class TranscriptError extends Error {}

export interface Parsed {
  turns: Turn[];
  diarized: boolean;
  speakers: { name: string; turns: number }[];
}

interface Raw {
  speaker: string | null;
  marked: boolean;
  t: number | null;
  text: string;
}

export const MAX_CHARS = 600_000;
export const MAX_FILE_CHARS = 3_000_000;
const MIN_CHARS = 300;
const TIME = String.raw`(\d{1,2}:\d{2}(?::\d{2})?)(?:[.,]\d{1,3})?`;

function seconds(value: string): number {
  return value
    .split(':')
    .map(Number)
    .reduce((sum, part) => sum * 60 + part, 0);
}

const PARTICLE = '(?:van|von|der|den|de|da|di|del|la|le|bin|ibn|al)';
const FAMILY_FIRST = new RegExp(`^(?:${PARTICLE} ){0,2}\\p{Lu}[\\p{L}'’-]+(?: \\p{Lu}[\\p{L}'’-]+)?, \\p{Lu}[\\p{L}'’.-]*(?: \\p{Lu}[\\p{L}'’.-]*)?$`, 'u');
const FULL_NAME = `\\p{Lu}[\\p{L}'’.-]*(?: (?:${PARTICLE} )*\\p{Lu}[\\p{L}'’.-]*){1,3}`;
const WITH_COMPANY = new RegExp(`^${FULL_NAME}(?: ?[(/|[]| [-–—] |, (?=\\p{Ll})).{1,60}$`, 'u');

const CLAUSE = /\s(?:это|этот|эта|эти|где|когда|котор\p{L}+|что|чтобы|как|мы|он|она|они|у нас|был[аио]?|is|was|are|were|where|when|which|that|we|they|it)(?!\p{L})/u;

function isName(value: string): boolean {
  const label = value.trim();
  if (CLAUSE.test(label)) return false;
  const s = /^\p{Lu}/u.test(label) ? label.replace(/\s+[(/|[].*$/, '') : label;
  if (FAMILY_FIRST.test(s) || WITH_COMPANY.test(label)) return true;
  if (!s || s.length > 40) return false;
  if (/[?!,;"«»/\\]/.test(s) || /^\d/.test(s) || /^https?$/i.test(s)) return false;
  return s.split(/\s+/).length <= 4;
}

function cleanName(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/^[-–—*>\s]+|[\s*]+$/g, '').trim();
}

const TEXT_KEYS = ['text', 'sentence', 'raw_text', 'content', 'transcript'];
const SPEAKER_KEYS = ['speaker_name', 'speakerName', 'speaker', 'name', 'user'];
const TIME_KEYS = ['start_time', 'startTime', 'start', 'time', 'timestamp'];

function findSentences(value: unknown, depth = 0): Record<string, unknown>[] | null {
  if (Array.isArray(value)) {
    const objects = value.filter(isRecord);
    if (objects.length && objects.some((o) => TEXT_KEYS.some((k) => typeof o[k] === 'string'))) return objects;
    for (const item of value.slice(0, 5)) {
      const found = depth < 4 ? findSentences(item, depth + 1) : null;
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object' && depth < 4) {
    for (const child of Object.values(value)) {
      const found = findSentences(child, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function fromJson(text: string): Raw[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const items = findSentences(value);
  if (!items) return null;
  return items.map((item) => {
    const body = TEXT_KEYS.map((k) => item[k]).find((v) => typeof v === 'string');
    let speaker = SPEAKER_KEYS.map((k) => item[k]).find((v) => v !== undefined && v !== null && v !== '');
    if (isRecord(speaker)) speaker = speaker.name;
    if (typeof speaker === 'number') speaker = `Говорящий ${speaker + 1}`;
    const time = TIME_KEYS.map((k) => item[k]).find((v) => typeof v === 'number' || typeof v === 'string');
    let t: number | null = null;
    if (typeof time === 'number') t = time > 36_000 ? time / 1000 : time;
    else if (typeof time === 'string' && new RegExp(`^${TIME}$`).test(time.trim())) t = seconds(time.trim().replace(/[.,]\d+$/, ''));
    else if (typeof time === 'string' && time.trim() && !Number.isNaN(Number(time))) t = Number(time);
    return { speaker: typeof speaker === 'string' ? cleanName(speaker) || null : null, marked: true, t: t === null ? null : Math.round(t), text: body ?? '' };
  });
}

function fromCues(text: string): Raw[] {
  const out: Raw[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const lines = block.split('\n').map((l) => l.trim());
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0) continue;
    const start = new RegExp(`^${TIME}`).exec(lines[at]);
    let body = lines.slice(at + 1).join(' ').trim();
    let speaker: string | null = null;
    const voice = /^<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(body);
    if (voice) speaker = cleanName(voice[1]);
    body = body.replace(/<[^>]+>/g, '').trim();
    if (!speaker) {
      const named = /^(.+?):\s+(.+)$/.exec(body);
      if (named && isName(named[1])) {
        speaker = cleanName(named[1]);
        body = named[2];
      }
    }
    out.push({ speaker, marked: voice !== null, t: start ? seconds(start[1]) : null, text: body });
  }
  return out;
}

const LINE_TIME_NAME = new RegExp(`^\\[?${TIME}\\]?\\s*[-–—|]?\\s*(.+?):\\s*(.*)$`);
const LINE_NAME_TIME = new RegExp(`^(.+?)\\s*[\\[(]${TIME}[\\])]\\s*:?\\s*(.*)$`);
const LINE_HEAD = new RegExp(`^(.+?)\\s*[-–—|,]?\\s+\\[?${TIME}\\]?$`);
const LINE_TIME_ONLY = new RegExp(`^\\[?${TIME}\\]?$`);
const LINE_NAME = /^(.+?):\s+(.+)$/;
const LINE_NAME_ONLY = /^(.+?):$/;
const ATTENDEES = /^(?:participants|attendees|invitees|speakers|invited|guests|участники|участвовали|присутствовали|присутствующие|приглаш[её]нные|приглашены)(?: [\p{L} ]{1,20})?\s*(?:\(\d+\)\s*)?(?::|$)/iu;
const ATTENDEE = new RegExp(`^[-•*\\d.) ]*(?:${FULL_NAME}(?:[,;(<[|/ ].{0,120})?|\\p{Lu}[\\p{L}'’.-]*(?:[,;(<].{0,120})?)$`, 'u');
const SENTENCE = /^\S+, \p{Ll}\S*(?: \S+){4}/u;
const MAX_ROSTER = 40;
const LONG_LINE_WORDS = 12;

function fromLines(text: string): Raw[] {
  const out: Raw[] = [];
  let pendingTime: number | null = null;
  let blank = true;
  let roster = 0;
  let heading = true;
  const known = new Set<string>();
  const open = (speaker: string | null, t: number | null, body: string) => {
    const turn: Raw = { speaker: speaker ? cleanName(speaker) : null, marked: t !== null, t: t ?? pendingTime, text: body.trim() };
    if (turn.speaker) known.add(turn.speaker);
    pendingTime = null;
    out.push(turn);
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) {
      blank = true;
      if (roster > 1) roster = 0;
      continue;
    }
    if (line.split(/\s+/).length > LONG_LINE_WORDS && !ATTENDEES.test(line)) heading = false;
    if (heading && !known.size && ATTENDEES.test(line)) {
      roster = line.endsWith(':') || !line.includes(':') ? 1 : 2;
      continue;
    }
    if (roster && roster < MAX_ROSTER && !line.includes(':') && ATTENDEE.test(line) && !SENTENCE.test(line)) {
      roster++;
      continue;
    }
    roster = 0;
    const current = out.at(-1);
    let m: RegExpExecArray | null;
    if ((m = LINE_TIME_ONLY.exec(line))) pendingTime = seconds(m[1]);
    else if ((m = LINE_TIME_NAME.exec(line)) && isName(m[2])) open(m[2], seconds(m[1]), m[3]);
    else if ((m = LINE_NAME_TIME.exec(line)) && isName(m[1])) open(m[1], seconds(m[2]), m[3]);
    else if ((m = LINE_HEAD.exec(line)) && isName(m[1]) && (blank || known.has(cleanName(m[1])))) open(m[1], seconds(m[2]), '');
    else if (!(current?.marked && !current.text) && (m = LINE_NAME.exec(line)) && isName(m[1])) open(m[1], null, m[2]);
    else if ((m = LINE_NAME_ONLY.exec(line)) && isName(m[1]) && blank) open(m[1], null, '');
    else if (current && (current.speaker !== null || !blank)) current.text = `${current.text} ${line}`.trim();
    else open(null, null, line);
    blank = false;
  }
  return out;
}

// Чего здесь нет, считается именем: лишний говорящий лучше имени, ушедшего модели.
const SPEECH = /^(?:note|important|question|answer|example|summary|p\.? ?s\.?|важно|вопрос|ответ|пример|например|кстати|примечание|внимание|итог|итого|плюс|минус|цель|задача|результат|проблема|решение|первое|второе|третье|во-первых|во-вторых|в-третьих)$/iu;
const isSpeech = (label: string) => /^\p{Ll}/u.test(label) || SPEECH.test(label);

function foldStray(turns: Raw[]): Raw[] {
  const count = new Map<string, number>();
  for (const t of turns) if (t.speaker) count.set(t.speaker, (count.get(t.speaker) ?? 0) + 1);
  const real = new Set([...count].filter(([, n]) => n >= 3).map(([name]) => name));
  if (real.size < 2) return turns;
  const realMarked = turns.every((t) => t.marked || !t.speaker || !real.has(t.speaker));
  const fromSpeech = (t: Raw, label: string) => !t.marked && ((realMarked && t.t === null) || isSpeech(label));
  const out: Raw[] = [];
  for (const t of turns) {
    const prev = out.at(-1);
    if (t.speaker && count.get(t.speaker) === 1 && fromSpeech(t, t.speaker) && prev) prev.text = `${prev.text} ${t.speaker}: ${t.text}`.trim();
    else out.push({ ...t });
  }
  return out;
}

function chunk(text: string, size = 500): string[] {
  const sentences = text.match(/[^.!?…]+[.!?…]+["»)]?\s*|[^.!?…]+$/g) ?? [text];
  const out: string[] = [];
  let buffer = '';
  for (const s of sentences) {
    if (buffer && buffer.length + s.length > size) {
      out.push(buffer.trim());
      buffer = '';
    }
    buffer += s;
  }
  if (buffer.trim()) out.push(buffer.trim());
  return out;
}

export function parseTranscript(input: string): Parsed {
  const text = input.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const broken = (text.match(/�/g) ?? []).length;
  if (text.includes('\u0000') || text.startsWith('PK') || text.startsWith('%PDF') || broken > text.length / 100) {
    throw new TranscriptError('файл не текстовый: нужен .txt, .vtt, .srt или .json — docx и pdf сохраните как текст');
  }
  if (!text.trim()) throw new TranscriptError('файл пустой');
  if (text.length > MAX_FILE_CHARS) throw new TranscriptError('файл слишком большой для транскрипта — больше 3 миллионов знаков');

  const first = text.trimStart()[0];
  let raw = (first === '[' || first === '{' ? fromJson(text) : null) ?? (text.includes('-->') ? fromCues(text) : fromLines(text));
  raw = foldStray(raw.map((r) => ({ ...r, text: r.text.replace(/\s+/g, ' ').trim() })).filter((r) => r.text));

  const count = new Map<string, number>();
  for (const r of raw) if (r.speaker) count.set(r.speaker, (count.get(r.speaker) ?? 0) + 1);
  const diarized = [...count.values()].filter((n) => n >= 2).length >= 2;

  let merged: Omit<Raw, 'marked'>[] = [];
  if (diarized) {
    let speaker: string | null = null;
    for (const r of raw.slice(raw.findIndex((turn) => turn.speaker))) {
      speaker = r.speaker ?? speaker;
      const prev = merged.at(-1);
      if (prev && prev.speaker === speaker) prev.text = `${prev.text} ${r.text}`;
      else merged.push({ ...r, speaker });
    }
  } else {
    merged = raw.map((r) => ({ ...r, speaker: null }));
    if (merged.length < 6) merged = merged.flatMap((r) => chunk(r.text).map((part, i) => ({ speaker: null, t: i === 0 ? r.t : null, text: part })));
  }

  const spoken = merged.reduce((sum, r) => sum + r.text.length, 0);
  if (spoken < MIN_CHARS) throw new TranscriptError('в файле слишком мало текста для разбора');
  if (spoken > MAX_CHARS) throw new TranscriptError('транскрипт слишком длинный — больше 600 тысяч знаков');

  const turns = merged.map((r, i) => ({ n: i + 1, speaker: r.speaker, t: r.t, text: r.text }));
  const speakers = new Map<string, number>();
  for (const t of turns) if (t.speaker) speakers.set(t.speaker, (speakers.get(t.speaker) ?? 0) + 1);
  return { turns, diarized, speakers: [...speakers].map(([name, n]) => ({ name, turns: n })).sort((a, b) => b.turns - a.turns) };
}

export function guessMe(speakers: string[], names: string[]): string | null {
  const tokens = new Set(names.flatMap((n) => n.toLowerCase().split(/[^\p{L}]+/u)).filter((t) => t.length >= 3));
  const mine = speakers.filter((s) => /^(я|me|you|соискатель)$/i.test(s.trim()) || s.toLowerCase().split(/[^\p{L}]+/u).some((t) => tokens.has(t)));
  return mine.length === 1 ? mine[0] : null;
}
