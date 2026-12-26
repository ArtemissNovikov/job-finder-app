/** Реплика транскрипта; номера ставит приложение — по ним ссылается разбор (IR-07). */
export interface Turn {
  n: number;
  speaker: string | null;
  t: number | null;
  text: string;
}

export function dateFromName(fileName: string): string | null {
  const iso = /(20\d{2})[-_.](\d{2})[-_.](\d{2})/.exec(fileName);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const ru = /(\d{2})[-_.](\d{2})[-_.](20\d{2})/.exec(fileName);
  return ru ? `${ru[3]}-${ru[2]}-${ru[1]}` : null;
}

/**
 * Байты файла транскрипта → текст (IR-02): UTF-8, UTF-16 с меткой порядка байтов (Блокнот «Юникод») и Windows-1251
 * (старые русские .txt и .srt). Без этого такие файлы читались бы мусором и выглядели бы «не текстовыми».
 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Двоичный файл (docx, pdf) тоже попадёт сюда — его отсеет проверка содержимого на сервере.
    return bytes.includes(0) ? new TextDecoder('utf-8').decode(bytes) : new TextDecoder('windows-1251').decode(bytes);
  }
}

export const GRADES = ['strong', 'ok', 'weak'] as const;
export type Grade = (typeof GRADES)[number];
export const GRADE_LABEL: Record<Grade, string> = { strong: 'сильно', ok: 'нормально', weak: 'слабо' };

export interface ReviewQuestion {
  question: string;
  qTurn: number | null;
  aFrom: number;
  aTo: number;
  grade: Grade;
  good: string;
  improve: string;
  story: string | null;
}

export interface ReviewNote {
  text: string;
  turn: number | null;
}

export interface ReviewAnalysis {
  summary: string;
  questions: ReviewQuestion[];
  mismatches: ReviewNote[];
  learned: ReviewNote[];
  nextSteps: ReviewNote[];
  proposals: ReviewNote[];
}

/** `analysis` — разбор этого транскрипта с этим «кто вы». Пока повторный идёт или не удался, виден прежний (IR-10). */
export type ReviewStage =
  | { state: 'none' | 'who' | 'loaded' | 'stale'; message: null; analysis: null }
  | { state: 'unparsed'; message: string | null; analysis: null }
  | { state: 'running'; message: null; analysis: ReviewAnalysis | null }
  | { state: 'limit' | 'error'; message: string; analysis: ReviewAnalysis | null }
  | { state: 'ready'; message: null; analysis: ReviewAnalysis };

type WithoutAnalysis<T> = T extends unknown ? Omit<T, 'analysis'> : never;

interface ReviewFile {
  interviewId: number;
  fileName: string | null;
  diarized: boolean;
  speakers: { name: string; turns: number }[];
  me: string | null;
  hasAnalysis: boolean;
  questions: number;
  weak: number;
}

export type ReviewBrief = ReviewFile & WithoutAnalysis<ReviewStage>;

export type ReviewView = ReviewFile & ReviewStage & { turns: Turn[]; durationSec: number | null; myShare: number | null };
