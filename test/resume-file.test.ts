// Резюме файлом при первичной настройке (08 ON-04, NFR-35): текст без модели, контакты регулярными выражениями,
// подтверждённое — в шапку и вырезается из текста для агента. Данные — вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import { decodeText, docxText, extractResume, findContacts, resumeLang, stripContacts } from '../src/server/resume-file.ts';
import * as resumeUpload from '../src/server/resume-upload.ts';

const RESUME = `Alex Demin
Yerevan, Armenia · alex.demo@example.com · +374 55 000 000
linkedin.com/in/demo-alex · Telegram: @demo_alex

SUMMARY
Business analyst with 6 years in payments.

EXPERIENCE
Lumen Pay — Business Analyst, 2021–2024
- Designed payment reconciliation with three partner banks.`;

/** Минимальный PDF с текстом по строкам — без внешних инструментов. */
function pdfOf(lines: string[]): Uint8Array {
  const stream = `BT /F1 12 Tf 50 780 Td 14 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, '\\$&')}) '`).join(' ')} ET`;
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

/** DOCX — zip с word/document.xml (сжатие deflate), без внешних библиотек. */
function docxOf(paragraphs: string[]): Uint8Array {
  const xml = Buffer.from(`<?xml version="1.0"?><w:document><w:body>${paragraphs.map((p) => `<w:p><w:r><w:t>${p.replace(/&/g, '&amp;')}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`, 'utf8');
  const data = deflateRawSync(xml);
  const name = Buffer.from('word/document.xml');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(xml.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(xml.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralAt = local.length + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralAt, 16);
  return new Uint8Array(Buffer.concat([local, name, data, central, name, end]));
}

test('ON-04: контакты находятся без модели — почта, телефон, LinkedIn, Telegram, имя; годы работы — не телефон', () => {
  assert.deepEqual(findContacts(RESUME), {
    name: 'Alex Demin',
    email: 'alex.demo@example.com',
    phone: '+374 55 000 000',
    linkedin: 'linkedin.com/in/demo-alex',
    telegram: '@demo_alex',
  });
  const ru = 'РЕЗЮМЕ\nАлекс Демин\nОпыт: 2019 — 2023, Lumen Pay\nt.me/demo_alex';
  assert.deepEqual(findContacts(ru), { name: 'Алекс Демин', email: '', phone: '', linkedin: '', telegram: 't.me/demo_alex' });
  assert.equal(resumeLang(ru), 'ru');
  assert.equal(resumeLang(RESUME), 'en');
});

test('ON-04, NFR-35: подтверждённые контакты вырезаются из текста; строки из одних подписей убираются', () => {
  const found = findContacts(RESUME);
  const text = stripContacts(RESUME, Object.values(found));
  for (const value of Object.values(found)) assert.ok(!text.includes(value), `в тексте нет «${value}»`);
  assert.match(text, /^Yerevan, Armenia/, 'город остаётся — он не контакт');
  assert.doesNotMatch(text, /Telegram/, 'строка с одной подписью убрана');
  assert.match(text, /Designed payment reconciliation/);
});

test('ON-04: текст из PDF, DOCX и текстового файла в любой кодировке', async () => {
  const pdf = await extractResume(pdfOf(['Alex Demin', 'alex.demo@example.com', 'Business Analyst']), 'cv.pdf');
  assert.equal(pdf.kind, 'pdf');
  assert.equal(pdf.pages, 1);
  assert.deepEqual(pdf.text.split('\n'), ['Alex Demin', 'alex.demo@example.com', 'Business Analyst']);
  assert.equal(pdf.lines[1].text, 'alex.demo@example.com');
  assert.ok(pdf.lines[0].y > pdf.lines[1].y, 'координаты строк — сверху вниз');

  assert.equal(docxText(docxOf(['Алекс Демин', 'Lumen Pay & Shopline'])), 'Алекс Демин\nLumen Pay & Shopline');
  assert.equal((await extractResume(docxOf(['x']), 'cv.docx')).kind, 'docx');

  const cp1251 = new Uint8Array([0xc0, 0xeb, 0xe5, 0xea, 0xf1]); // «Алекс» в Windows-1251
  assert.equal(decodeText(cp1251), 'Алекс');
  assert.equal(decodeText(new Uint8Array(Buffer.from('﻿Alex', 'utf8'))), 'Alex');
});

test('ON-04: загрузка → проверка контактов → шапка резюме и реплика агенту без контактов; файл — в папке профиля', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-upload-'));
  const brief = await resumeUpload.receive(dir, new Uint8Array(Buffer.from(RESUME, 'utf8')), 'cv.txt');
  assert.equal(brief.lang, 'en');
  assert.equal(brief.found.email, 'alex.demo@example.com');
  assert.ok(existsSync(join(dir, 'resume-source.txt')));

  // Человек поправил телефон и дописал LinkedIn с протоколом — в шапку уходит видимым текстом.
  const { message } = resumeUpload.confirm(db, brief.id, { ...brief.found, phone: '+374 55 000-000', linkedin: 'https://www.linkedin.com/in/demo-alex/' }, 'en');
  const header = repo.getSettings(db).resumeHeaders.en!;
  assert.equal(header.name, 'Alex Demin');
  assert.equal(header.phone, '+374 55 000-000');
  assert.equal(header.linkedin, 'linkedin.com/in/demo-alex');
  assert.equal(header.city, '', 'город и языки человек дописывает в форме шапки');
  assert.match(message, /^Моё резюме — файл «cv\.txt», контакты убраны приложением:/);
  for (const value of ['Alex Demin', 'alex.demo@example.com', '+374 55 000 000', 'demo-alex', '@demo_alex']) assert.ok(!message.includes(value), `агенту не уходит «${value}»`);

  await assert.rejects(resumeUpload.receive(dir, new Uint8Array(Buffer.from('скан', 'utf8')), 'scan.txt'), /почти нет текста/);
  assert.throws(() => resumeUpload.confirm(db, 'нет-такой', brief.found, 'en'), /устарела/);
});
