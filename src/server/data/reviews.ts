import type { Db } from '../db.ts';
import type { Grade, ReviewAnalysis, ReviewNote, ReviewQuestion, Turn } from '../../shared/review.ts';
import * as read from '../../shared/read.ts';
import { choiceOrNull, flag, json, now, number, one, run, textOrNull } from './sql.ts';
import type { Row } from './sql.ts';

export const GRADES: Grade[] = ['strong', 'ok', 'weak'];

export type ReviewErrorKind = 'limit' | 'error';
const ERROR_KINDS: ReviewErrorKind[] = ['limit', 'error'];

/** Транскрипт интервью и его разбор. */
export interface StoredReview {
  interviewId: number;
  fileName: string | null;
  parseError: string | null;
  /** `null` — файл не разобран. */
  turns: Turn[] | null;
  /** Реплики тем текстом, каким записаны: от него считается хэш разбора. */
  turnsText: string;
  diarized: boolean;
  me: string | null;
  analysis: ReviewAnalysis | null;
  analysisHash: string | null;
  error: string | null;
  errorKind: ReviewErrorKind | null;
}

function toTurn(value: unknown): Turn | null {
  const { n, speaker, t, text } = read.record(value);
  if (typeof n !== 'number' || typeof text !== 'string') return null;
  return { n, speaker: read.orNull(speaker), t: read.numberOrNull(t), text };
}

function toQuestion(value: unknown): ReviewQuestion | null {
  const q = read.record(value);
  if (typeof q.aFrom !== 'number') return null;
  return {
    question: read.text(q.question),
    qTurn: read.numberOrNull(q.qTurn),
    aFrom: q.aFrom,
    aTo: read.numberOrNull(q.aTo) ?? q.aFrom,
    grade: read.oneOf(GRADES, q.grade) ?? 'ok',
    good: read.text(q.good),
    improve: read.text(q.improve),
    story: read.orNull(q.story),
  };
}

function toNote(value: unknown): ReviewNote | null {
  const { text, turn } = read.record(value);
  return typeof text === 'string' ? { text, turn: read.numberOrNull(turn) } : null;
}

function toAnalysis(value: unknown): ReviewAnalysis | null {
  if (!read.isRecord(value)) return null;
  return {
    summary: read.text(value.summary),
    questions: read.readable(value.questions, toQuestion),
    mismatches: read.readable(value.mismatches, toNote),
    learned: read.readable(value.learned, toNote),
    nextSteps: read.readable(value.nextSteps, toNote),
    proposals: read.readable(value.proposals, toNote),
  };
}

function toReview(row: Row): StoredReview {
  const turns = json(row, 'turns_json');
  return {
    interviewId: number(row, 'interview_id'),
    fileName: textOrNull(row, 'file_name'),
    parseError: textOrNull(row, 'parse_error'),
    turns: Array.isArray(turns) ? read.readable(turns, toTurn) : null,
    turnsText: textOrNull(row, 'turns_json') ?? '',
    diarized: flag(row, 'diarized'),
    me: textOrNull(row, 'me'),
    analysis: toAnalysis(json(row, 'analysis_json')),
    analysisHash: textOrNull(row, 'analysis_hash'),
    error: textOrNull(row, 'error'),
    errorKind: choiceOrNull(row, 'error_kind', ERROR_KINDS),
  };
}

export function findReview(db: Db, interviewId: number): StoredReview | null {
  const row = one(
    db,
    'SELECT interview_id, file_name, parse_error, turns_json, diarized, me, analysis_json, analysis_hash, error, error_kind FROM interview_reviews WHERE interview_id = ?',
    interviewId,
  );
  return row ? toReview(row) : null;
}

/** Прежний разбор остаётся в строке, но по хэшу уже «устарел» (IR-11): номера реплик другие. */
export function saveTranscript(db: Db, interviewId: number, transcript: { fileName: string; turns: Turn[]; diarized: boolean; me: string | null }): void {
  const at = now();
  run(
    db,
    `INSERT INTO interview_reviews (interview_id, file_name, turns_json, diarized, me, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(interview_id) DO UPDATE SET file_name = excluded.file_name, parse_error = NULL, turns_json = excluded.turns_json,
       diarized = excluded.diarized, me = excluded.me, error = NULL, error_kind = NULL, updated_at = excluded.updated_at`,
    interviewId,
    transcript.fileName,
    JSON.stringify(transcript.turns),
    transcript.diarized ? 1 : 0,
    transcript.me,
    at,
    at,
  );
}

export function saveTranscriptError(db: Db, interviewId: number, fileName: string, message: string): void {
  const at = now();
  run(
    db,
    `INSERT INTO interview_reviews (interview_id, file_name, parse_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(interview_id) DO UPDATE SET file_name = excluded.file_name, parse_error = excluded.parse_error, updated_at = excluded.updated_at`,
    interviewId,
    fileName,
    message,
    at,
    at,
  );
}

export function saveSpeaker(db: Db, interviewId: number, me: string): void {
  run(db, 'UPDATE interview_reviews SET me = ?, error = NULL, error_kind = NULL, updated_at = ? WHERE interview_id = ?', me, now(), interviewId);
}

/** `null` — прежняя ошибка снята: разбор начался заново. */
export function saveReviewError(db: Db, interviewId: number, error: { message: string; kind: ReviewErrorKind } | null): void {
  run(db, 'UPDATE interview_reviews SET error = ?, error_kind = ?, updated_at = ? WHERE interview_id = ?', error?.message ?? null, error?.kind ?? null, now(), interviewId);
}

export function saveReviewResult(db: Db, interviewId: number, analysis: ReviewAnalysis, hash: string): void {
  run(
    db,
    'UPDATE interview_reviews SET analysis_json = ?, analysis_hash = ?, error = NULL, error_kind = NULL, updated_at = ? WHERE interview_id = ?',
    JSON.stringify(analysis),
    hash,
    now(),
    interviewId,
  );
}
