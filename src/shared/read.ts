export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

export const orNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
export const text = (value: unknown): string => orNull(value) ?? '';
export const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
export const booleanOrNull = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

export const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null => values.find((v) => v === value) ?? null;

export function listOf<T>(value: unknown, read: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const items = readable(value, read);
  return items.length === value.length ? items : null;
}

export function readable<T>(value: unknown, read: (item: unknown) => T | null): T[] {
  return Array.isArray(value) ? value.map(read).filter((item) => item !== null) : [];
}

export const strings = (value: unknown): string[] => readable(value, orNull);
export const records = (value: unknown): Record<string, unknown>[] => readable(value, (item) => (isRecord(item) ? item : null));
