// Оформление резюме (19 RS-19; ADR 0015, дополнение 2026-11-18; 08 ON-08). Данные — вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { migrate, openDb } from '../src/server/db.ts';
import type { Db } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import * as agent from '../src/server/agent.ts';
import { STYLE_PRESETS, nextStyle, styleCss, styleOf } from '../src/shared/resume-style.ts';
import { analyzeDesign, getDesign, maskedFirstPage } from '../src/server/resume-design.ts';
import { buildApp } from '../src/server/app.ts';
import { launches } from './fake-claude.ts';
import { idleWorker } from './support.ts';
import { streamResult } from '../src/server/analysis/claude.ts';

/** Минимальный PDF с текстом по строкам (как в test/resume-file.test.ts). */
const pdfOf = (lines: string[], place = '50 780 Td') => pdfWith(`BT /F1 12 Tf ${place} 14 TL ${lines.map((l) => `(${l}) '`).join(' ')} ET`);

/** `more` — объекты с шестого: таблица символов шрифта, поле формы, вставленная картинка. */
function pdfWith(stream: string, more: string[] = [], { page = '', resources = '', font = '' } = {}): Uint8Array {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${resources} >> ${page} >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ${font} >>`,
    ...more,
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

function serverOf(db: Db, dir: string, sandboxDir: string) {
  return buildApp({
    db,
    worker: idleWorker(db),
    sources: [],
    webDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    stylePath: join(dir, 'style.md'),
    resumePath: join(dir, 'resume.md'),
    storiesPath: join(dir, 'stories.md'),
    profileDir: dir,
    sandboxDir,
    dataDir: dir,
    whisper: { exe: '', model: '', dir },
    selfUrl: 'http://127.0.0.1:0',
    onShutdown: () => undefined,
  });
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

const RESUME_PAGE = {
  open: ['Business Analyst', 'Lumen Pay, 01.2019 - 03.2021: payment reconciliation and SQL reports', 'Checked in/out flows, 15 000 users, 40% outbound'],
  contacts: [
    'Alex Demin',
    'A L E X  D E M I N',
    'Email: alex.demo@example.com',
    'Phone: +374 55 000 000',
    'Work email: second.demo@example.com',
    'Second phone: 0374 / 77 111 222',
    '8 (900) 123-45-67  8 (900) 765-43-21',
    'LinkedIn: in/demo-alex',
    'Yerevan | in/demo-second | English',
    'Yerevan   in/demo-third   English',
    'Telegram: demo_alex',
    'd e m o - a l e x',
  ],
};
const line = (x: number, y: number, said: string, size = 12) => `BT /F1 ${size} Tf ${x} ${y} Td (${said}) Tj ET\n`;

/** Есть ли на картинке тёмные точки в полосе от `bottom` до `top` — в пунктах PDF. */
async function inked(png: Buffer | undefined, bottom: number, top: number): Promise<boolean> {
  assert.ok(png, 'картинка есть');
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const image = await loadImage(png);
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const scale = image.width / 595;
  const { data } = ctx.getImageData(0, Math.round((842 - top) * scale), image.width, Math.round((top - bottom) * scale));
  return data.some((light, i) => i % 4 === 0 && light < 140);
}

const PAGE_LINES = [...RESUME_PAGE.contacts, ...RESUME_PAGE.open];

/** Строки страницы pdfOf, которые на картинке видны целиком — точка в точку как на странице, где контактов нет вовсе. */
async function untouched(png: Buffer): Promise<string[]> {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const clean = await maskedFirstPage(pdfOf(PAGE_LINES.map((line) => (RESUME_PAGE.open.includes(line) ? line : ''))), []);
  assert.ok(clean);
  const strips = async (picture: Buffer) => {
    const image = await loadImage(picture);
    const ctx = createCanvas(image.width, image.height).getContext('2d');
    ctx.drawImage(image, 0, 0);
    const scale = image.width / 595;
    return PAGE_LINES.map((_, i) => Buffer.from(ctx.getImageData(0, Math.floor((62 + 14 * (i + 1) - 9) * scale), image.width, Math.floor(9 * scale)).data));
  };
  const [shown, wanted] = [await strips(png), await strips(clean.png)];
  return PAGE_LINES.filter((line, i) => RESUME_PAGE.open.includes(line) && shown[i].equals(wanted[i]));
}

/** Строки, где на картинке есть хоть одна тёмная точка: закрашенная полоса — серая. */
async function readable(png: Buffer): Promise<string[]> {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const image = await loadImage(png);
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const scale = image.width / 595;
  return PAGE_LINES.filter((_, i) => {
    const { data } = ctx.getImageData(0, Math.floor((62 + 14 * (i + 1) - 9) * scale), image.width, Math.floor(9 * scale));
    for (let p = 0; p < data.length; p += 4) if (data[p] < 140) return true;
    return false;
  });
}

test('ON-08, NFR-35: первая страница PDF — картинкой; закрашен каждый контакт, а не только подтверждённые, остальное видно', async () => {
  const page = await maskedFirstPage(pdfOf(PAGE_LINES), [{ name: 'Alex Demin', email: 'alex.demo@example.com', linkedin: 'linkedin.com/in/demo-alex' }]);
  assert.ok(page, 'страница отрисована');
  assert.equal(page.png.subarray(1, 4).toString('latin1'), 'PNG');
  assert.ok(Math.abs(page.scale - 794 / 595) < 0.01, 'ширина картинки — как лист приложения');
  assert.deepEqual(await readable(page.png), RESUME_PAGE.open);
  assert.deepEqual(await untouched(page.png), RESUME_PAGE.open);
});

test('NFR-35: на странице повёрнутый текст — закрасить его нельзя, картинка не отправляется', async () => {
  assert.equal(await maskedFirstPage(pdfOf(['Alex Demin', 'alex.demo@example.com'], '0 1 -1 0 300 100 Tm'), []), null);
});

test('NFR-35: на картинке нет полей формы, вставленных картинок и контактов, разорванных колонками', async () => {
  const known = [{ name: 'Alex Demin', email: 'alex.demo@example.com', phone: '+374 55 000 000', linkedin: 'linkedin.com/in/demo-second-1a2b3c' }];
  const open = line(50, 500, 'Business Analyst, SQL reports');
  const look = async (bytes: Uint8Array) => (await maskedFirstPage(bytes, known))?.png;
  const fieldText = 'BT /F1 12 Tf 2 5 Td (alex.demo@example.com) Tj ET';
  const cases: Record<string, Uint8Array> = {
    'поле формы': pdfWith(line(50, 780, 'Alex Demin') + open, [
      '<< /Type /Annot /Subtype /Widget /FT /Tx /T (mail) /F 4 /Rect [50 700 400 720] /AP << /N 7 0 R >> >>',
      `<< /Type /XObject /Subtype /Form /BBox [0 0 350 20] /Resources << /Font << /F1 5 0 R >> >> /Length ${fieldText.length} >>\nstream\n${fieldText}\nendstream`,
    ], { page: '/Annots [6 0 R]' }),
    'вставленная картинка': pdfWith(`${line(50, 780, 'Alex Demin')}q 350 0 0 20 50 700 cm /Im1 Do Q\n${open}`, [
      '<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\0\0\0\0\nendstream',
    ], { resources: '/XObject << /Im1 6 0 R >>' }),
    колонки: pdfWith([
      line(50, 780, 'A L E X', 20), line(300, 780, 'Business Analyst'), line(50, 755, 'D E M I N', 20), line(50, 735, '+374 55'), line(300, 735, 'Lumen Pay'), line(50, 720, '000 000'), line(300, 720, 'Yerevan'),
      line(50, 705, 'example.com'), line(300, 705, 'SQL'), line(50, 690, 'second-1a2b3c'), line(50, 675, 'github.com/demo-second-1a2b3c'), line(50, 660, '+374 * 55 * 000 * 000, room 7'), open,
    ].join('')),
    'дефис без ширины': pdfWith(line(50, 780, 'Alex Demin') + line(50, 700, '8-900-123-45-67', 14) + line(50, 620, 'gyp@example.com', 40) + open, [
      ((map) => `<< /Length ${map.length} >>\nstream\n${map}\nendstream`)('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <00> <ff> endcodespacerange 1 beginbfchar <2d> <00ad> endbfchar endcmap end end'),
    ], { font: '/Encoding /WinAnsiEncoding /ToUnicode 6 0 R' }),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const png = await look(bytes);
    assert.equal(await inked(png, 600, 842), false, `${name}: контакты не видны`);
    assert.equal(await inked(png, 495, 515), true, `${name}: опыт виден`);
  }
  for (const [why, bytes] of Object.entries({
    'имя нарисовано, а не написано': pdfWith(open),
    'текст отражён': pdfWith(`1 0 0 -1 0 842 cm\n${line(50, 100, 'Alex Demin')}${line(50, 200, 'alex.demo@example.com')}`),
    'страница повёрнута': pdfWith(line(50, 780, 'Alex Demin') + open, [], { page: '/Rotate 90' }),
  })) assert.equal(await look(bytes), undefined, why);
});

test('NFR-35: из загруженного PDF в Claude не доходит ни один контакт — ни текстом, ни картинкой', async () => {
  const db = openDb(':memory:');
  migrate(db);
  repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, done: true } });
  const dir = mkdtempSync(join(tmpdir(), 'jf-design-'));
  const { calls } = await launches(
    async (sandboxDir) => {
      const app = serverOf(db, dir, sandboxDir);
      const headers = { host: '127.0.0.1' };
      const brief = await app.inject({ method: 'POST', url: '/api/resume-upload?name=cv.pdf', headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(pdfOf(PAGE_LINES)) });
      const { id, found } = brief.json<{ id: string; found: Record<string, string> }>();
      await app.inject({ method: 'POST', url: `/api/resume-upload/${id}/confirm`, headers, payload: { contacts: { ...found, name: 'Sasha Demo' }, lang: 'en' } });
      for (let i = 0; i < 200 && !getDesign(db); i++) await setTimeout(25);
      await app.inject({ method: 'POST', url: '/api/agent/settings', headers, payload: { text: 'Как тебе оформление?' } });
      await app.close();
    },
    { structured_output: { reply: 'Вижу.', actions: [], style: {}, notes: 'Одна колонка.' } },
  );
  assert.equal(calls.length, 3, 'реплика агенту, разбор оформления и вопрос о нём');
  assert.match(calls[2].system, /<resume_design>[\s\S]*Одна колонка/);
  const image = calls.map(({ prompt }) => /"data":"([^"]+)"/.exec(prompt)?.[1]).find((data) => data !== undefined);
  assert.ok(image, 'картинка ушла');
  assert.deepEqual(await readable(Buffer.from(image, 'base64')), RESUME_PAGE.open);
  const said = calls.map(({ system, prompt }) => system + prompt).join('\n');
  for (const secret of [/A L E X/, /Alex Demin/i, /\.demo@/, /55 000 000/, /demo-alex/, /d e m o/, /demo-second/, /cv\.pdf/]) assert.doesNotMatch(said, secret);
  for (const line of RESUME_PAGE.open) assert.ok(said.includes(line), line);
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
    { path, fileName: 'cv.pdf', contacts: [{ email: 'alex.demo@example.com' }] },
  );
  assert.equal(sent!.images?.length, 1);
  assert.equal(sent!.images[0].mediaType, 'image/png');
  assert.equal(design!.style.font, 'calibri');
  assert.equal(design!.style.fontSize, 14, 'размер — в пределах');
  assert.equal(design!.style.nameColor, STYLE_PRESETS.classic.nameColor, 'не цвет — отброшено');
  assert.equal(getDesign(db)!.notes, 'Две колонки: слева навыки.');
  assert.equal(repo.getSettings(db).resumeStyle, null, 'оформление резюме не меняется без согласия');

  // Агент видит описание и меняет оформление только предложением и «да»; отмена — из журнала.
  const prompts: string[] = [];
  const replies: unknown[] = [
    { reply: 'Предлагаю как у вас.', actions: [{ op: 'do', type: 'resume_style_set', proposal: null, summary: 'Оформление', params_json: JSON.stringify(design!.style) }] },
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
      prompts.push(options.systemPrompt!);
      return { kind: 'ok', stdout: JSON.stringify({ structured_output: replies.shift() }) };
    },
  };
  let conv = await agent.sendMessage(deps, null, 'Хочу как в моём резюме');
  assert.match(prompts[0], /<resume_design>[\s\S]*Две колонки/);
  assert.match(prompts[0], /<resume_style>[\s\S]*не выбрано — действует «Классическое»/);
  const proposal = conv.conversation.messages.at(-1)!.proposals[0];
  assert.match(proposal.detail, /^Оформление резюме · .*Шрифт: Georgia — с засечками → Calibri — без засечек/);
  assert.equal(repo.getSettings(db).resumeStyle, null, '«сразу» стало предложением');

  conv = await agent.sendMessage(deps, null, 'да');
  assert.equal(repo.getSettings(db).resumeStyle!.font, 'calibri');
  await agent.undoEdit(deps, conv.conversation.messages.at(-1)!.applied[0].editId!);
  assert.equal(repo.getSettings(db).resumeStyle, null);
});
