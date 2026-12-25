import { relative } from 'node:path';
import type { TestEvent } from 'node:test/reporters';

const escape = (s: string): string => s.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const title = (s: string): string => escape(s).replaceAll(',', '%2C').replaceAll(':', '%3A');

export default async function* annotations(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    if (event.type !== 'test:fail' || event.data.details.type === 'suite') continue;
    const { name, file, line, details } = event.data;
    const cause: unknown = details.error.cause ?? details.error;
    const text = cause instanceof Error ? (cause.stack ?? cause.message) : JSON.stringify(cause);
    const place = file ? relative(process.cwd(), file).replaceAll('\\', '/') : '';
    yield `::error file=${place},line=${line ?? 1},title=${title(name)}::${escape(text.slice(0, 1500))}\n`;
  }
}
