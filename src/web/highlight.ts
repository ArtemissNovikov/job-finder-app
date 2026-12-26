import type { Reason, ReasonLevel } from '../shared/types.ts';

export interface Segment {
  text: string;
  reason: Reason | null;
}

const SEVERITY: ReasonLevel[] = ['refusal', 'caveat', 'covered'];

const LINE_MAX = 300;

function lineAround(text: string, start: number, end: number): { start: number; end: number } {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const next = text.indexOf('\n', end);
  const lineEnd = next === -1 ? text.length : next;
  return lineEnd - lineStart <= LINE_MAX ? { start: lineStart, end: lineEnd } : { start, end };
}

function quotePattern(quote: string): RegExp | null {
  const words = quote.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(escaped.join('\\s+'), 'iu');
}

export function highlight(text: string, reasons: Reason[]): Segment[] {
  const ranges: { start: number; end: number; reason: Reason }[] = [];
  const ordered = [...reasons].sort((a, b) => SEVERITY.indexOf(a.level) - SEVERITY.indexOf(b.level));
  for (const reason of ordered) {
    const pattern = quotePattern(reason.quote);
    if (!pattern) continue;
    const match = pattern.exec(text);
    if (!match) continue;
    const { start, end } = lineAround(text, match.index, match.index + match[0].length);
    if (ranges.some((r) => start < r.end && end > r.start)) continue;
    ranges.push({ start, end, reason });
  }
  ranges.sort((a, b) => a.start - b.start);

  const segments: Segment[] = [];
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor) segments.push({ text: text.slice(cursor, r.start), reason: null });
    segments.push({ text: text.slice(r.start, r.end), reason: r.reason });
    cursor = r.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), reason: null });
  return segments;
}
