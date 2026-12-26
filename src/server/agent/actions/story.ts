import { getStoriesDoc, replaceStoryBlock, setStoriesDoc, storyBlock } from '../../profile.ts';
import { checkBullets, parseBullets, renderBullets } from '../../resume-bank.ts';
import { orNull, record, text } from '../../../shared/read.ts';
import { ActionFailure, defineAction, exportFile, messageOf, optStr, str } from '../action.ts';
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

interface Story {
  doc: string;
  code: string;
  before: string | null;
  block: string;
  section: string | null;
  /** Пункты резюме есть в правке — их число; нет — остаются прежние. */
  bullets: number | null;
}

/** Новая запись истории поверх прежней: поля, которых нет в правке (в том числе «Уроки» и пункты резюме), сохраняются. */
function storyInput(doc: string, params: Params): Story {
  const code = str(params.code).toUpperCase();
  if (!/^PR-\d+$/.test(code)) throw new ActionFailure(`номер истории — PR-NN, а не «${String(params.code)}»`);
  const old = storyBlock(doc, code);
  const fields = new Map<string, string>();
  for (const m of (old ?? '').matchAll(/^- \*\*(.+?):\*\*\s*(.*)$/gm)) if (m[1] !== 'Пункты резюме') fields.set(m[1], m[2]);
  for (const [key, label] of FIELDS) if (str(params[key])) fields.set(label, str(params[key]));
  const title = str(params.title) || (/^### PR-\d+\.\s*(.*)$/m.exec(old ?? '')?.[1] ?? '');
  const given = params.bullets !== undefined && params.bullets !== null;
  const bullets = given ? bulletsInput(code, params.bullets) : parseBullets(old ?? '');
  const missing = [...(title ? [] : ['название']), ...REQUIRED.filter((label) => !fields.get(label))];
  if (missing.length) throw new ActionFailure(`в истории ${code} не заполнено: ${missing.join(', ')}`);
  const order = [...new Set([...FIELDS.map(([, label]) => label), ...fields.keys()])];
  const block = [`### ${code}. ${title}`, '', ...order.filter((l) => fields.has(l)).map((l) => `- **${l}:** ${fields.get(l)}`), ...renderBullets(bullets)].join('\n');
  return { doc, code, before: old, block, section: optStr(params.section), bullets: given ? bullets.length : null };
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
  describe: (_ctx, { before, block, bullets }) =>
    `Истории · ${before ? 'изменить' : 'новая'} ${block.split('\n')[0].replace(/^### /, '')}${bullets === null ? '' : ` · пунктов резюме: ${bullets}`}`,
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
