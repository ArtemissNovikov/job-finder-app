import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { ReviewBrief } from '../shared/review.ts';
import type { ApplicationMessage, MessageFormat } from '../shared/types.ts';
import { oneOf, orNull, readable, record, text } from '../shared/read.ts';
import { api } from './api.ts';

const PREFIX = 'jf.draft.';
const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

export const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const notify = () => listeners.forEach((listener) => listener());

window.addEventListener('storage', (e) => {
  if (!e.key?.startsWith(PREFIX)) return;
  const name = e.key.slice(PREFIX.length);
  const mine = readEdit(drafts.get(name) ?? '');
  const theirs = e.newValue ?? '';
  if (mine && (writtenAt(theirs) < mine.at || (mine.state === 'saved' && !readEdit(theirs)))) {
    if (mine.state !== 'saved') keep(name, JSON.stringify(mine));
    return;
  }
  drafts.set(name, theirs);
  notify();
});

function stored(name: string): string {
  try {
    return localStorage.getItem(PREFIX + name) ?? '';
  } catch {
    return '';
  }
}

export function readDraft(name: string): string {
  const draft = drafts.get(name) ?? stored(name);
  drafts.set(name, draft);
  return draft;
}

function keep(name: string, draft: string): void {
  try {
    if (draft) localStorage.setItem(PREFIX + name, draft);
    else localStorage.removeItem(PREFIX + name);
  } catch {}
}

function dropEdit(name: string): void {
  keep(name, JSON.stringify({ at: writtenAt(readDraft(name)) }));
  writeDraft(name, '');
}

export function writeDraft(name: string, draft: string): void {
  drafts.set(name, draft);
  keep(name, draft);
  notify();
}

export function addToDraft(name: string, more: string, gap = ' '): void {
  const draft = readDraft(name);
  writeDraft(name, draft.trim() ? `${draft.trimEnd()}${gap}${more}` : more);
}

export function useDraft(name: string): string {
  return useSyncExternalStore(subscribe, () => readDraft(name));
}

const sentName = (name: string) => `${name}.sent`;
const CLOCK_SLACK_MS = 1000;

function readSent(name: string): { said: string; at: number } {
  const draft = readDraft(sentName(name));
  const { said, at } = readJson(draft);
  return { said: orNull(said) ?? draft, at: Number(at) || 0 };
}

function returnToDraft(name: string): void {
  const { said } = readSent(name);
  const typed = readDraft(name);
  writeDraft(sentName(name), '');
  if (said) writeDraft(name, typed.trim() ? `${said}\n${typed}` : said);
}

export async function sendDraft<T>(name: string, said: string, send: () => Promise<T>): Promise<T> {
  // Замок виден всем вкладкам и снимается вместе со страницей: пока он есть, реплику ещё отправляют.
  return navigator.locks.request(sentName(name), async () => {
    writeDraft(sentName(name), JSON.stringify({ said, at: Date.now() }));
    writeDraft(name, '');
    const answer = await send();
    writeDraft(sentName(name), '');
    return answer;
  });
}

export function settleSent(name: string, messages: { role: string; text: string; createdAt: string }[]): void {
  if (!readDraft(sentName(name))) return;
  void navigator.locks.request(sentName(name), { ifAvailable: true }, (lock) => {
    const { said, at } = readSent(name);
    if (!lock || !said) return;
    const last = messages.findLast((m) => m.role === 'user');
    if (last?.text === said && Date.parse(last.createdAt) >= at - CLOCK_SLACK_MS) writeDraft(sentName(name), '');
    else returnToDraft(name);
  });
}

const transcriptName = (interviewId: number) => `transcript.${interviewId}`;

export async function sendTranscript(interviewId: number, fileName: string, text: string): Promise<void> {
  const why = await api.uploadTranscript(interviewId, fileName, text).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
  writeDraft(transcriptName(interviewId), why === null ? '' : JSON.stringify({ fileName, text, why }));
}

export function useUnsentTranscript(interviewId: number, brief: ReviewBrief | null) {
  const name = transcriptName(interviewId);
  const { fileName, text: said, why } = readJson(useDraft(name));
  const unsent = typeof fileName === 'string' && typeof said === 'string' ? { fileName, text: said, why: text(why) } : null;
  const settle = (now: ReviewBrief | null) => {
    if (unsent && now && now.state !== 'none' && now.state !== 'unparsed') writeDraft(name, '');
  };
  useEffect(() => settle(brief), [name, brief?.state, unsent !== null]);
  return { unsent, settle };
}

const EDIT_STATES = ['typed', 'failed', 'saved'] as const;

interface Written {
  text: string;
  subject: string | null;
}
interface MessageEdit extends Written {
  base: string;
  state: (typeof EDIT_STATES)[number];
  sent: Written[];
  at: number;
}

const messageName = (vacancyId: number, format: MessageFormat) => `message.${vacancyId}.${format}`;
const lostName = (name: string) => `${name}.lost`;
const same = (a: Written | null, b: Written | null) => a !== null && b !== null && a.text === b.text && (a.subject ?? '') === (b.subject ?? '');

function readWritten(value: unknown): Written | null {
  const written = record(value);
  return typeof written.text === 'string' ? { text: written.text, subject: orNull(written.subject) } : null;
}

function readJson(draft: string): Record<string, unknown> {
  try {
    return record(JSON.parse(draft || 'null'));
  } catch {
    return {};
  }
}

function readEdit(draft: string): MessageEdit | null {
  const edit = readJson(draft);
  const state = oneOf(EDIT_STATES, edit.state);
  const written = readWritten(edit);
  return state && written && { ...written, base: text(edit.base), state, sent: readable(edit.sent, readWritten), at: writtenAt(draft) };
}

const writtenAt = (draft: string) => Number(readJson(draft).at) || 0;

const saving = new Map<string, Promise<void>>();

function saveEdit(vacancyId: number, format: MessageFormat): Promise<void> {
  const name = messageName(vacancyId, format);
  const patch = (change: (now: MessageEdit) => Partial<MessageEdit>) => {
    const now = readEdit(readDraft(name));
    if (now) writeDraft(name, JSON.stringify({ ...now, ...change(now) }));
  };
  const save = async () => {
    for (let edit = readEdit(readDraft(name)); edit && edit.state !== 'saved'; edit = readEdit(readDraft(name))) {
      const sent: Written = { text: edit.text, subject: edit.subject };
      patch((now) => ({ sent: [...now.sent.filter((s) => !same(s, sent)), sent] }));
      try {
        const { updatedAt } = await api.saveMessage(vacancyId, format, sent.text, sent.subject);
        patch((now) => ({ base: updatedAt, sent: [], state: same(now, sent) ? 'saved' : 'typed' }));
      } catch (error) {
        patch(() => ({ state: 'failed' }));
        throw error;
      }
    }
  };
  const running = saving.get(name) ?? save().finally(() => saving.delete(name));
  saving.set(name, running);
  return running;
}

export function useMessageEdit(vacancyId: number, saved: ApplicationMessage | null, format: MessageFormat, onSaved: () => Promise<void>) {
  const name = messageName(vacancyId, format);
  const edit = readEdit(useDraft(name));
  const lost = readWritten(readJson(useDraft(lostName(name))));
  const [typing, setTyping] = useState(false);
  const base = saved?.updatedAt ?? '';
  const older = edit !== null && edit.base < base;
  const ownCopy = older && edit.sent.some((sent) => same(sent, saved));
  const outdated = older && !ownCopy;
  const current = edit && !outdated ? edit : null;

  const save = useCallback(async () => {
    if ((readEdit(readDraft(name))?.state ?? 'saved') === 'saved') return;
    await saveEdit(vacancyId, format);
    await onSaved();
  }, [name]);

  useEffect(() => {
    if (!edit || !saved) return;
    if (same(edit, saved) || (edit.state === 'saved' && edit.base <= base)) dropEdit(name);
    else if (ownCopy) writeDraft(name, JSON.stringify({ ...edit, base }));
    else if (outdated) {
      writeDraft(lostName(name), JSON.stringify({ text: edit.text, subject: edit.subject }));
      dropEdit(name);
    }
  }, [name, edit?.state, edit?.base, base]);
  useEffect(() => {
    if (current && current.state !== 'saved') save().catch(() => undefined);
  }, [name]);

  return {
    message: saved && current ? { ...saved, text: current.text, subject: current.subject } : saved,
    failed: current?.state === 'failed' && !typing,
    lost,
    change: (patch: Partial<Written>) => {
      if (saved) writeDraft(name, JSON.stringify({ text: saved.text, subject: saved.subject, base, ...current, ...patch, state: 'typed', at: Date.now() }));
    },
    onFocus: () => setTyping(true),
    onBlur: () => {
      setTyping(false);
      return save();
    },
    save,
    restore: () => {
      const mine = current && current.state !== 'saved' ? JSON.stringify({ text: current.text, subject: current.subject }) : '';
      if (lost) writeDraft(name, JSON.stringify({ ...lost, base, state: 'typed', at: Date.now() }));
      writeDraft(lostName(name), mine);
      return save();
    },
    forget: () => writeDraft(lostName(name), ''),
  };
}
