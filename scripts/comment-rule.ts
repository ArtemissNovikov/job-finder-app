interface Comment {
  type: string;
  value: string;
  loc: { start: { line: number } };
}

interface Context {
  filename: string;
  sourceCode: { getAllComments(): Comment[] };
  report(problem: { message: string; loc: { line: number; column: number } }): void;
}

const DIRECTIVE = /^\/?\s*(?:<reference\s|(?:oxlint|eslint)-(?:disable|enable)|@ts-)/;
const JS_TYPES = /@(?:type|typedef|param|returns)\b/;
const MESSAGE = 'Комментарий. Правило запишите типом, ограничением базы или тестом; неочевидное «почему» — одной строкой вместо другого комментария';

const counts = ({ type, value }: Comment, file: string): boolean =>
  type !== 'Shebang' && !DIRECTIVE.test(value) && !(file.endsWith('.mjs') && JS_TYPES.test(value));

export function commentLines(comments: Comment[], file: string): number[] {
  return comments.filter((c) => counts(c, file)).flatMap((c) => c.value.split('\n').map((_, i) => c.loc.start.line + i));
}

export default {
  meta: { name: 'job-finder' },
  rules: {
    comment: {
      create: (context: Context) => ({
        Program() {
          for (const line of commentLines(context.sourceCode.getAllComments(), context.filename)) context.report({ message: MESSAGE, loc: { line, column: 0 } });
        },
      }),
    },
  },
};
