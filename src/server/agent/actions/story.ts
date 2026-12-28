import { getStoriesDoc, replaceStoryBlock, setStoriesDoc, storyBlock } from '../../profile.ts';
import { checkBullets, parseBullets, renderBullets } from '../../resume-bank.ts';
import type { BulletInput } from '../../resume-bank.ts';
import { orNull, record, text } from '../../../shared/read.ts';
import { headline } from '../../../shared/text.ts';
import { ActionFailure, defineAction, exportFile, fieldLines, messageOf, optStr, str } from '../action.ts';
import type { Params } from '../action.ts';
import { requireLeft } from '../undo.ts';

const FIELDS = [
  ['short', 'Коротко'],
  ['context', 'Контекст'],
  ['did', 'Что делал я'],
  ['result', 'Результат'],
  ['tech', 'Технологии и артефакты'],
  ['when', 'Когда упоминать'],
] as const;
const REQUIRED = ['Коротко', 'Что делал я', 'Результат'];
const BULLETS = 'Пункты резюме';

interface Story {
  doc: string;
  code: string;
  before: string | null;
  block: string;
  section: string | null;
  changes: string[];
}

function storyFields(block: string): Map<string, string> {
  const fields = new Map<string, string>();
  let label = '';
  for (const line of block.split('\n').slice(1)) {
    const field = /^- \*\*(.+?):\*\*\s*(.*)$/.exec(line);
    if (field) label = field[1];
    if (field) fields.set(label, field[2]);
    else if (line.trim()) fields.set(label, [fields.get(label), line].filter((x) => x !== undefined).join('\n'));
  }
  return fields;
}

const titleOf = (block: string) => /^### PR-\d+\.\s*(.*)$/m.exec(block)?.[1] ?? '';
const bulletText = (b: BulletInput) => `EN: ${b.en} · RU: ${b.ru}${b.only ? ` · только с: ${b.only}` : ''}`;

function bulletLines(before: BulletInput[], after: BulletInput[]): string[] {
  const [was, will] = [before.map(bulletText), after.map(bulletText)];
  const stay = (list: string[], other: string[]) => list.filter((b) => other.includes(b));
  const moved = stay(was, will).join('\n') !== stay(will, was).join('\n');
  return [
    ...was.flatMap((b, i) => (will.includes(b) ? [] : [`− Пункт ${i + 1}: ${b}`])),
    ...will.flatMap((b, i) => (was.includes(b) ? [] : [`+ Пункт ${i + 1}: ${b}`])),
    ...(moved ? [`Новый порядок пунктов: ${will.map((b, i) => `${i + 1} — ${was.includes(b) ? `прежний ${was.indexOf(b) + 1}` : 'новый'}`).join(', ')}`] : []),
  ];
}

function shownFields(block: string): Record<string, string> {
  const shown: Record<string, string> = { Название: titleOf(block) };
  for (const [label, value] of storyFields(block)) if (label !== BULLETS) shown[label || 'Перед полями'] = value.replace(/\s*\n\s*/g, ' ');
  return shown;
}

function storyInput(doc: string, params: Params): Story {
  const code = str(params.code).toUpperCase();
  if (!/^PR-\d+$/.test(code)) throw new ActionFailure(`номер истории — PR-NN, а не «${String(params.code)}»`);
  const old = storyBlock(doc, code);
  const fields = storyFields(old ?? '');
  const intro = fields.get('');
  for (const label of ['', BULLETS]) fields.delete(label);
  for (const [key, label] of FIELDS) if (str(params[key])) fields.set(label, str(params[key]));
  const title = str(params.title) || titleOf(old ?? '');
  const given = params.bullets !== undefined && params.bullets !== null;
  const bullets = given ? bulletsInput(code, params.bullets) : parseBullets(old ?? '');
  const missing = [...(title ? [] : ['название']), ...REQUIRED.filter((label) => !fields.get(label))];
  if (missing.length) throw new ActionFailure(`в истории ${code} не заполнено: ${missing.join(', ')}`);
  const order = [...new Set([...FIELDS.map(([, label]) => label), ...fields.keys()])];
  const block = [`### ${code}. ${title}`, '', ...(intro ? [intro, ''] : []), ...order.filter((l) => fields.has(l)).map((l) => `- **${l}:** ${fields.get(l)}`), ...renderBullets(bullets)].join('\n');
  const section = optStr(params.section);
  const changes = [
    ...(old === null ? [`Место работы: ${section ?? 'Без компании'}`] : []),
    ...fieldLines(old === null ? null : shownFields(old), shownFields(block)),
    ...bulletLines(parseBullets(old ?? ''), bullets),
  ];
  if (!changes.length) throw new ActionFailure(`в истории ${code} ничего не меняется`);
  return { doc, code, before: old, block, section, changes };
}

function bulletsInput(code: string, value: unknown): ReturnType<typeof checkBullets> {
  try {
    return checkBullets(value);
  } catch (error) {
    throw new ActionFailure(`история ${code}: ${messageOf(error)}`);
  }
}

export const storySet = defineAction<Story, { before: { code: string; block: string | null }; after: { code: string; block: string } }>({
  help: '- story_set {"code": "PR-NN", "section": "компания", "title", "short", "context", "did", "result", "tech", "when", "bullets": [{"en", "ru", "only": номер или null}]} — добавить или изменить историю; у новой истории — следующий свободный номер, обязательны title, short, did, result; у существующей — только меняемые поля, остальные сохранятся. bullets — пункты резюме истории (19 RS-16) целиком новым списком в нужном порядке: было + добавленное − убранное; не меняешь пункты — не передавай.',
  mode: 'confirm',
  parse: ({ db }, params) => storyInput(getStoriesDoc(db), params),
  describe: (_ctx, { before, block, changes }) => [`Истории · ${before ? 'изменить' : 'новая'} ${headline(block).replace(/^### /, '')}`, ...changes].join('\n'),
  apply({ db }, { doc, code, before, block, section }) {
    setStoriesDoc(db, replaceStoryBlock(doc, code, block, section ?? undefined));
    return { change: { before: { code, block: before }, after: { code, block } }, file: 'stories' };
  },
  undo: {
    read(edit) {
      const before = record(edit.before);
      const after = record(edit.after);
      return { before: { code: text(before.code), block: orNull(before.block) }, after: { code: text(after.code), block: text(after.block) } };
    },
    places: ({ after }) => [`story:${after.code.trim().toLowerCase()}`],
    revert(deps, { before, after: { code, block } }) {
      const doc = getStoriesDoc(deps.db);
      requireLeft(`историю ${code}`, storyBlock(doc, code)?.trim(), block.trim());
      setStoriesDoc(deps.db, replaceStoryBlock(doc, code, before.block));
      return [() => exportFile(deps, 'stories')];
    },
  },
});
