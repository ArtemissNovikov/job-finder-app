import { raw } from '../db.ts';
import type { Db, Param, Row } from '../db.ts';
import { log } from '../log.ts';
import { oneOf } from '../../shared/read.ts';

export type { Row } from '../db.ts';

export const all = (db: Db, sql: string, ...params: Param[]): Row[] => raw(db).prepare(sql).all(...params);
export const one = (db: Db, sql: string, ...params: Param[]): Row | undefined => raw(db).prepare(sql).get(...params);

export interface Written {
  id: number;
  changes: number;
}

export function run(db: Db, sql: string, ...params: Param[]): Written {
  const { lastInsertRowid, changes } = raw(db).prepare(sql).run(...params);
  return { id: Number(lastInsertRowid), changes: Number(changes) };
}

export const marks = (values: readonly unknown[]): string => values.map(() => '?').join(', ');
export const now = (): string => new Date().toISOString();

/** В базе старая строка с незнакомым значением (ADR 0002). Причина — имя колонки, без содержимого. */
export class UnreadableRow extends Error {
  constructor(column: string) {
    super(`строка базы не читается: ${column}`);
  }
}

function need<T>(value: T | null, column: string): T {
  if (value === null) throw new UnreadableRow(column);
  return value;
}

export function textOrNull(row: Row, column: string): string | null {
  const value = row[column];
  return typeof value === 'string' ? value : null;
}

export function numberOrNull(row: Row, column: string): number | null {
  const value = row[column];
  return typeof value === 'number' ? value : null;
}

export const text = (row: Row, column: string): string => need(textOrNull(row, column), column);
export const number = (row: Row, column: string): number => need(numberOrNull(row, column), column);
export const flag = (row: Row, column: string): boolean => row[column] === 1;

export const choiceOrNull = <T extends string>(row: Row, column: string, values: readonly T[]): T | null => oneOf(values, row[column]);
export const choice = <T extends string>(row: Row, column: string, values: readonly T[]): T => need(choiceOrNull(row, column, values), column);

/** Содержимое колонки `*_json`; пусто или битое — `null`. Вид проверяет вызывающий. */
export function json(row: Row, column: string): unknown {
  const value = textOrNull(row, column);
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Одна нечитаемая строка не прячет остальные. */
export function readAll<T>(rows: Row[], read: (row: Row) => T): T[] {
  return rows.flatMap((row) => {
    try {
      return [read(row)];
    } catch (error) {
      if (!(error instanceof UnreadableRow)) throw error;
      log('warn', error.message);
      return [];
    }
  });
}
