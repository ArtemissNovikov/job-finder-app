// Оформление резюме (19 RS-19; ADR 0015, дополнение 2026-11-18; 08 ON-08). Данные — вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import * as agent from '../src/server/agent.ts';
import { STYLE_PRESETS, nextStyle, styleCss, styleOf } from '../src/shared/resume-style.ts';
import { analyzeDesign, getDesign, maskedFirstPage } from '../src/server/resume-design.ts';
import { streamResult } from '../src/server/analysis/claude.ts';
import { setupState } from '../src/server/setup.ts';

/** Минимальный PDF с текстом по строкам (как в test/resume-file.test.ts). */
function pdfOf(lines: string[]): Uint8Array {
  const stream = `BT /F1 12 Tf 50 780 Td 14 TL ${lines.map((l) => `(${l}) '`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, 'latin1'));
}

test('RS-19: не выбрано — «Классическое»; вариант целиком, поля поверх; неверное отбрасывается, числа — в пределах', () => {
  assert.deepEqual(styleOf(null), STYLE_PRESETS.classic);
  const modern = nextStyle(STYLE_PRESETS.classic, { preset: 'modern', fontSize: 30, nameColor: '#AA0000', font: 'comic', align: 'diagonal' })!;
  assert.equal(modern.preset, 'modern');
  assert.equal(modern.font, STYLE_PRESETS.modern.font, 'неизвестный шрифт — без изменений');
  assert.equal(modern.fontSize, 14, 'размер текста — не больше 14');
  assert.equal(modern.nameColor, '#aa0000');
  assert.equal(modern.align, 'left');
  assert.equal(nextStyle(STYLE_PRESETS.classic, { font: 'comic' }), null, 'менять нечего');
  const css = styleCss({ ...STYLE_PRESETS.classic, datesPosition: 'below', layout: 'flow' });
  assert.equal(css.vars['--r-rule'], '1.5px');
  assert.deepEqual(css.classes, ['dates-below', 'layout-flow']);
});

test('ON-08: ответ stream-json сводится к событию result — как у --output-format json', () => {
  const out = [
    JSON.stringify({ type: 'system' }),
    JSON.stringify({ type: 'assistant' }),
    JSON.stringify({ type: 'result', is_error: false, structured_output: { a: 1 }, usage: { input_tokens: 2 } }),
  ].join('\n');
  assert.deepEqual(JSON.parse(streamResult(out)), { type: 'result', is_error: false, structured_output: { a: 1 }, usage: { input_tokens: 2 } });
  assert.deepEqual(JSON.parse(streamResult(JSON.stringify({ structured_output: { b: 2 } }))), { structured_output: { b: 2 } }, 'подставной CLI — один объект');
});

test('ON-08, NFR-35: первая страница PDF — картинкой, строка с контактами закрашена', async () => {
  const pdf = pdfOf(['Alex Demin', 'alex.demo@example.com', 'Business Analyst']);
  const plain = await maskedFirstPage(pdf, []);
  const masked = await maskedFirstPage(pdf, ['alex.demo@example.com']);
  assert.ok(plain && masked, 'страница отрисована');
  assert.equal(masked.png.subarray(1, 4).toString('latin1'), 'PNG');
  assert.ok(Math.abs(masked.scale - 794 / 595) < 0.01, 'ширина картинки — как лист приложения');
  assert.ok(!plain.png.equals(masked.png), 'закраска меняет картинку');
});

test('ON-08: оформление из резюме — картинка уходит модели, параметры проверяются и видны агенту; резюме не меняется без «да»', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-design-'));
  const sandboxDir = join(dir, 'sandbox');
  const path = join(dir, 'resume-source.pdf');
  writeFileSync(path, pdfOf(['Alex Demin', 'alex.demo@example.com', 'EXPERIENCE']));
  let sent: { images?: { mediaType: string; base64: string }[]; prompt: string } | null = null;
  const design = await analyzeDesign(
    {
      db,
      sandboxDir,
      run: async (options) => {
        sent = options;
        return { kind: 'ok', stdout: JSON.stringify({ structured_output: { style: { ...STYLE_PRESETS.modern, fontSize: 99, nameColor: 'синий' }, notes: 'Две колонки: слева навыки.' } }) };
      },
    },
    { path, fileName: 'cv.pdf', mask: ['alex.demo@example.com'] },
  );
  assert.equal(sent!.images?.length, 1);
  assert.equal(sent!.images![0].mediaType, 'image/png');
  assert.equal(design!.style.font, 'calibri');
  assert.equal(design!.style.fontSize, 14, 'размер — в пределах');
  assert.equal(design!.style.nameColor, STYLE_PRESETS.classic.nameColor, 'не цвет — отброшено');
  assert.equal(getDesign(db)!.notes, 'Две колонки: слева навыки.');
  assert.equal(repo.getSettings(db).resumeStyle, null, 'оформление резюме не меняется без согласия');

  // Агент видит описание и меняет оформление только предложением и «да»; отмена — из журнала.
  const prompts: string[] = [];
  const replies: unknown[] = [
    { reply: 'Предлагаю как у вас.', actions: [{ op: 'do', type: 'resume_style_set', proposal: null, summary: 'Оформление', params_json: JSON.stringify(design!.style) }] },
    { reply: 'Готово.', actions: [{ op: 'apply', type: 'resume_style_set', proposal: 1, summary: 'Оформление', params_json: '{}' }] },
  ];
  const deps: agent.AgentDeps = {
    db,
    sandboxDir,
    dataDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    storiesPath: join(dir, 'stories.md'),
    hirifyKey: async () => null,
    wake: () => undefined,
    run: async (options) => {
      prompts.push(readFileSync(options.systemPromptFile, 'utf8'));
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  type Conv = { conversation: { messages: { proposals: { id: number; detail: string }[]; applied: { editId: number | null }[] }[] } };
  let conv = (await agent.sendMessage(deps, null, 'Хочу как в моём резюме')) as Conv;
  assert.match(prompts[0], /<resume_design>[\s\S]*Две колонки/);
  assert.match(prompts[0], /<resume_style>[\s\S]*не выбрано — действует «Классическое»/);
  const proposal = conv.conversation.messages.at(-1)!.proposals[0];
  assert.match(proposal.detail, /^Оформление резюме · .*Шрифт: Georgia — с засечками → Calibri — без засечек/);
  assert.equal(repo.getSettings(db).resumeStyle, null, '«сразу» стало предложением');
  assert.equal(setupState(db, repo.getSettings(db), false).steps.find((s) => s.id === 'design')!.done, false);

  conv = (await agent.sendMessage(deps, null, 'да')) as Conv;
  assert.equal(repo.getSettings(db).resumeStyle!.font, 'calibri');
  assert.equal(setupState(db, repo.getSettings(db), false).steps.find((s) => s.id === 'design')!.done, true, 'шаг «Резюме: пункты и оформление» сделан');
  await agent.undoEdit(deps, conv.conversation.messages.at(-1)!.applied[0].editId!);
  assert.equal(repo.getSettings(db).resumeStyle, null);
});
