import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from './api.ts';
import { notify, subscribe } from './drafts.ts';
import { MAX_RECORD_MS, Recorder, micError } from './voice.ts';

export const WAVE_BARS = 60;

export function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const recordings = new Map<string, Blob>();
const hearing = new Set<string>();

function keepRecording(name: string, wav: Blob | null): void {
  if (wav) recordings.set(name, wav);
  else recordings.delete(name);
  notify();
}

export function useDictation(name: string, onText: (text: string) => void, onError: (error: string | null) => void) {
  const [recording, setRecording] = useState(false);
  const heard = useSyncExternalStore(subscribe, () => hearing.has(name));
  const state = recording ? 'rec' : heard ? 'stt' : 'idle';
  const [elapsed, setElapsed] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const unheard = useSyncExternalStore(subscribe, () => recordings.get(name) ?? null);
  const starting = useRef(false);
  const recorder = useRef<Recorder | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const hear = async (recorded: Promise<Blob>) => {
    hearing.add(name);
    setRecording(false);
    notify();
    try {
      const wav = await recorded;
      keepRecording(name, wav);
      onText((await api.transcribe(wav)).text);
      keepRecording(name, null);
    } finally {
      hearing.delete(name);
      notify();
    }
  };
  const finish = async () => {
    window.clearInterval(timer.current);
    const running = recorder.current;
    recorder.current = null;
    if (running) await hear(running.stop());
  };
  const shown = (action: Promise<void>) => action.catch((e: unknown) => onError(e instanceof Error ? e.message : String(e)));

  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      void finish();
    };
  }, []);

  const start = async () => {
    if (starting.current) return;
    starting.current = true;
    onError(null);
    const next = new Recorder();
    try {
      await next.start();
    } catch (e) {
      next.cancel();
      return onError(micError(e));
    } finally {
      starting.current = false;
    }
    if (gone.current) return next.cancel();
    recorder.current = next;
    keepRecording(name, null);
    setRecording(true);
    setElapsed(0);
    setLevels([]);
    const started = Date.now();
    timer.current = window.setInterval(() => {
      const ms = Date.now() - started;
      setElapsed(ms);
      setLevels((list) => [...list.slice(1 - WAVE_BARS), next.level()]);
      if (ms >= MAX_RECORD_MS) void shown(finish());
    }, 80);
  };

  return {
    state,
    elapsed,
    levels,
    toggle: () => (state === 'rec' ? shown(finish()) : state === 'idle' ? start() : undefined),
    retry: unheard && state === 'idle' ? () => (onError(null), shown(hear(Promise.resolve(unheard)))) : null,
  };
}
