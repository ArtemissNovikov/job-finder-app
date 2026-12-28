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
import { decodeText, docxText, extractResume, findContacts, resumeLang, stripContacts, withoutContacts } from '../src/server/resume-file.ts';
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
  const { email, linkedin, telegram } = findContacts('LinkedIn: demo-alex\nTelegram: demo_alex\nMail: alex.demo [at] example [dot] com');
  assert.deepEqual([email, linkedin, telegram], ['alex.demo@example.com', 'linkedin.com/in/demo-alex', '@demo_alex'], 'в форму — обычным написанием');
  assert.equal(findContacts('LinkedIn: in/demo-alex').linkedin, 'linkedin.com/in/demo-alex');
  for (const [line, name] of [
    ['Alex Demin — Senior Business Analyst', 'Alex Demin'], ['Alex Demin | Business Analyst', 'Alex Demin'], ['Alex Demin, PMP', 'Alex Demin'], ['Alex Demin (he/him)', 'Alex Demin'],
    ['Резюме: Алексей Демин', 'Алексей Демин'], ['Алексей Демин, 34 года', 'Алексей Демин'], ['Alex Demin Senior Business Analyst', 'Alex Demin'], ['Senior Business Analyst\nAlex Demin', 'Alex Demin'],
    ['Alex Demin — Senior Business Analyst\nYerevan, Armenia\nProfessional Summary', 'Alex Demin'], ['Alex Demin | Business Analyst\nYerevan\nWork Experience', 'Alex Demin'], ['Alex Demin, PMP\nNovi Sad\nKey Skills', 'Alex Demin'],
    ['Алексей Демин — бизнес-аналитик\nЕреван\nКлючевые Навыки', 'Алексей Демин'], ['Alex Demin — Business Analyst\nLumen Pay', 'Alex Demin'], ['Senior Business Analyst\nAlex Demin, CBAP', 'Alex Demin'],
    ['Đorđe Petrović\nNovi Sad', 'Đorđe Petrović'], ['Łukasz Nowak', 'Łukasz Nowak'], ['Євген Коваленко', 'Євген Коваленко'], ['Anna van der Berg', 'Anna van der Berg'],
    ['Professional Summary\nWork Experience\nОбо Мне', ''], ['Business Analyst — Fintech', ''], ['Системный аналитик, Senior', ''], ['demin alex\nLumen Pay, SQL', ''],
  ]) assert.equal(findContacts(`${line}\nОпыт: 2019 — 2023, Lumen Pay`).name, name, line);
  assert.equal(resumeLang(ru), 'ru');
  assert.equal(resumeLang(RESUME), 'en');
});

test('ON-04, NFR-35: подтверждённые контакты вырезаются из текста; строки из одних подписей убираются', () => {
  const found = findContacts(RESUME);
  const text = stripContacts(RESUME, [found]);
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
  for (const [bytes, file] of [[docxOf(['li\u2011an@second\u00admail.example.org']), 'cv.docx'], [Buffer.from('li\u2011an@second\u00admail.example.org', 'utf8'), 'cv.txt']] as const) {
    assert.equal((await extractResume(bytes, file)).text, 'li-an@second-mail.example.org', 'неразрывный и мягкий дефис — обычный: иначе контакт не найти');
  }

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
  assert.ok(!existsSync(join(dir, 'resume-source.txt')), 'до подтверждения файл в папку профиля не ложится (25 UC-06 AF-1)');
  assert.equal(brief.pages, null);
  assert.deepEqual(brief.kept, { en: {}, ru: {} });

  // Человек поправил телефон и дописал LinkedIn с протоколом — в шапку уходит видимым текстом.
  const { message } = resumeUpload.confirm(db, brief.id, { ...brief.found, phone: '+374 55 000-000', linkedin: 'https://www.linkedin.com/in/demo-alex/' }, 'en');
  assert.ok(existsSync(join(dir, 'resume-source.txt')));
  const header = repo.getSettings(db).resumeHeaders.en!;
  assert.equal(header.name, 'Alex Demin');
  assert.equal(header.phone, '+374 55 000-000');
  assert.equal(header.linkedin, 'linkedin.com/in/demo-alex');
  assert.equal(header.city, '', 'город и языки человек дописывает в форме шапки');
  assert.match(message, /^Моё резюме из файла, контакты убраны приложением:/);
  for (const value of ['Alex Demin', 'alex.demo@example.com', '+374 55 000 000', 'demo-alex', '@demo_alex']) assert.ok(!message.includes(value), `агенту не уходит «${value}»`);

  await assert.rejects(resumeUpload.receive(dir, new Uint8Array(Buffer.from('скан', 'utf8')), 'scan.txt'), /нет текста — похоже, это скан/);
  assert.throws(() => resumeUpload.confirm(db, 'нет-такой', brief.found, 'en'), /устарела/);
});

test('25 FL-06: период работы и круглое число — не телефон', () => {
  for (const line of ['01.2019 - 03.2021 Lumen Pay', '2019-01 - 2021-03 Lumen Pay', '01/2019 - 03/2021 Lumen Pay', 'Processed 1 500 000 000 payments']) assert.equal(findContacts(line).phone, '', line);
  for (const phone of ['8 (900) 123-45-67', '+374 55 000 000', '+1 500 000 0000', '374 55 012 345']) assert.equal(findContacts(`тел. ${phone}`).phone, phone);
  assert.equal(findContacts('01.2019 - 03.2021 Lumen Pay\n+374 55 000 000').phone, '+374 55 000 000', 'телефон ниже периода находится');
  for (const near of ['01.2019 - 03.2021 8 (900) 123-45-67', 'Lumen Pay, 03.2021\n8 (900) 123-45-67', '8 (900) 123-45-67\n2019 - 2021 Lumen Pay', '8 (900) 123-45-67 2019 - 2021', '03.2021 8 (900) 123-45-67']) {
    assert.equal(findContacts(near).phone, '8 (900) 123-45-67', `телефон рядом с датами: ${near}`);
  }
});

test('NFR-35: контакт вырезается и там, где его написание неудобно; опыт рядом остаётся целым', () => {
  const known = [{ name: 'Li An', email: 'li.an@example.com', linkedin: 'linkedin.com/in/demo-alex', telegram: '@demo_alex' }];
  const left = (text: string) => withoutContacts(text, known).text;
  for (const contact of [
    'LinkedIn: in/demo-second', '(in/demo-second)', '+374 55 000 000  li.an@example.com  in/demo-second  @demo_alex', 'L I  A N', 'd e m o - a l e x', 'd e m o _ a l e x',
    'linkedin.com/in/demo-\nalex', 'li.an@example.\ncom', '+374 55 000\n000', '+374 55 00‑00‑00', '8 (900) 123-45-67\n8 (900) 765-43-21', 'li.an@second.example.org', 'linkedin.com/in/lian-1a2b3c',
    'li.an@example.com@second_nick', '+374 55 000 000|@second_nick', '•@second_nick', '•@second-nick', `+374 55 123 456${' '.repeat(90)}`,
  ]) assert.equal(left(contact).replace(/[()\s]/g, ''), '', contact);
  for (const kept of [
    'Compliance and reliance on alliance', 'Calls: in/outbound\nLed outbound sales, outbound share 40%', 'Site: example.in/portfolio\nPortfolio management', 'Log in/sign up flow',
    'Credential 1234 5678 9012 3456', 'Growth 10 20 30 40 50 60 70 80 90', 'User base: 2022 - 15 000 users, 2023 - 40 000 users', '01.2019 - 03.2021 120 500 000 AMD', '05.2019 - 08.21 Lumen Pay',
    '2019-2020 2020-2021 2021-2022 2022-2023', '01.02.2019 31.12.2020 1234', 'In 2021 2 000 000 clients',
    'Обслуживал 15 000 — 20 000 клиентов', 'бюджет 100 000 — 150 000 AMD', 'Команда 12\n2019 — 2021 Lumen Pay', 'ГОСТ 34.602 — 2020', 'Cash flow (in/export), traffic (in/egress)',
    'ГОСТ 34.602 - 2020', 'ТЗ по ГОСТ 34.602-2020, тесты', 'ГОСТ Р 57580.1-2017', 'ГОСТ Р 56939-2016', 'ГОСТ Р ИСО/МЭК 12207-2010', 'Статья: habr.com/ru/articles/123', 'Angular (@angular/core)', 'GitHub, Node.js, React', 'GitHub: code review', 'GitHub: Actions', 'GitHub Copilot, GitLab CI/CD', 'LinkedIn: content, ads', 'Telegram: bot development', 'Skype:\nExperience', 'Счёт 40817 810 0 9991 0004312',
  ]) assert.equal(left(kept), kept);
  assert.equal(left(`+374 55 123 456${' '.repeat(90)}2019 Lumen Pay`).trim(), '2019 Lumen Pay', 'между телефоном и годом — отступ пробелами');
  for (const phone of ['415 555-2010', '(055) 12-2010-3', '055 123-2010', '12345-201055']) assert.equal(left(phone).replace(/[()\s]/g, ''), '', phone);
  assert.equal(left('+374 55 123 456 (12.05.1990)'), '(12.05.1990)');
  assert.equal(left('habr.com/users/demo-alex'), 'habr.com/users/', 'тот же ник на другом сайте');
});

test('NFR-35: чистка длинного текста не зависает', () => {
  const started = performance.now();
  for (const text of ['1' + ' '.repeat(39_998) + '2', 'linkedin' + ' '.repeat(39_990), '5 ' + '2019-01-2020 '.repeat(3000) + '7', '7'.repeat(10_000), '12 34\n'.repeat(6600)]) withoutContacts(text, []);
  assert.ok(performance.now() - started < 2000);
});

test('25 FL-06: контакт вырезается по сути, а не по написанию — ник, цифры телефона, регистр', () => {
  const text = [
    'ALEX DEMIN', 'Mail: Alex.Demo@Example.com', 'Tel: +374 (55) 000-000, моб. 37455000000',
    'https://www.linkedin.com/in/demo-alex/?utm=1 · /in/demo-alex', 'Telegram: https://t.me/Demo_Alex, @demo_alex, demo_alex',
    'Работал в команде demo_alexander, 2019–2023, тел. отдела 010 00 00',
  ].join('\n');
  const out = stripContacts(text, [{ name: 'Alex Demin', email: 'alex.demo@example.com', phone: '+374 55 000 000', linkedin: 'linkedin.com/in/demo-alex', telegram: '@demo_alex' }]);
  for (const gone of [/alex demin/i, /alex\.demo@/i, /374/, /55\) 000/, /demo-alex/, /t\.me/, /@demo_alex/i, /(?<![\w])demo_alex(?![\w])/i]) assert.doesNotMatch(out, gone);
  assert.match(out, /demo_alexander/, 'чужое слово, где ник — только часть, не трогается');
  assert.match(out, /2019–2023/);
  assert.match(out, /010 00 00/, 'другой номер остаётся');
  // Ник вписан без «@» и без адреса — вырезаются все написания.
  assert.doesNotMatch(stripContacts('tg: t.me/demo_alex\nli: linkedin.com/in/demo-alex', [{ telegram: 'demo_alex', linkedin: 'demo-alex' }]), /demo/);
});

test('25 UC-06: замена резюме — вписанное руками остаётся, из текста уходят оба значения; до кнопки действует прежнее', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-replace-'));
  const first = await resumeUpload.receive(dir, new Uint8Array(Buffer.from(RESUME, 'utf8')), 'cv.txt', db);
  resumeUpload.confirm(db, first.id, { ...first.found, telegram: '@my_own_nick' }, 'en');
  let s = repo.getSettings(db);
  assert.deepEqual(s.contactsManual, ['telegram']);
  assert.equal(s.resumeFile!.fileName, 'cv.txt');
  assert.ok(!s.profileText.includes('alex.demo@example.com') && s.profileText.includes('payment reconciliation'), 'текст без контактов — в profileText');

  const NEW = RESUME.replace('@demo_alex', 't.me/alex_second').replace('payments', 'lending') + '\nReach me: @my_own_nick';
  const second = await resumeUpload.receive(dir, new Uint8Array(Buffer.from(NEW, 'utf8')), 'cv-2.txt', db);
  assert.deepEqual(second.kept.en, { telegram: '@my_own_nick' }, 'вписанное руками возвращается вместе с найденным в новом файле');
  assert.equal(second.found.telegram, 't.me/alex_second');
  assert.equal(repo.getSettings(db).resumeFile!.fileName, 'cv.txt', 'до кнопки шага действует прежнее резюме');
  assert.ok(repo.getSettings(db).profileText.includes('payments'));

  resumeUpload.confirm(db, second.id, { ...second.found, ...second.kept.en }, 'en');
  s = repo.getSettings(db);
  assert.equal(s.resumeHeaders.en!.telegram, '@my_own_nick');
  assert.equal(s.resumeFile!.fileName, 'cv-2.txt');
  assert.match(s.profileText, /lending/);
  assert.doesNotMatch(s.profileText, /alex_second|my_own_nick/, 'из текста вырезаны и выбранный контакт, и найденный в файле');
});

test('25 UC-05, UC-06: стёртое в форме стирается в шапке; чего нет в новом файле — форма показывает прежнее', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), 'jf-erase-'));
  const load = (text: string) => resumeUpload.receive(dir, new Uint8Array(Buffer.from(text, 'utf8')), 'cv.txt', db);
  const first = await load(RESUME);
  resumeUpload.confirm(db, first.id, first.found, 'en');

  const second = await load(RESUME.replace(' · +374 55 000 000', ''));
  assert.equal(second.found.phone, '');
  assert.deepEqual(second.kept.en, { phone: '+374 55 000 000' }, 'телефона в новом файле нет — в форме прежний');
  resumeUpload.confirm(db, second.id, { ...second.found, ...second.kept.en }, 'en');
  assert.equal(repo.getSettings(db).resumeHeaders.en!.phone, '+374 55 000 000');
  assert.deepEqual(repo.getSettings(db).contactsManual, [], 'прежний телефон человек не вписывал');

  const third = await load(RESUME);
  resumeUpload.confirm(db, third.id, { ...third.found, phone: ' ', telegram: '' }, 'en');
  const { phone, telegram, email } = repo.getSettings(db).resumeHeaders.en!;
  assert.deepEqual([phone, telegram, email], ['', '', 'alex.demo@example.com'], 'стёртое стёрто, остальное на месте');
  assert.doesNotMatch(repo.getSettings(db).profileText, /374|demo_alex/, 'стёртый контакт в текст не вернулся');
});

test('25 ER-RES-01, ER-RES-06: файл не принят — причина одна из трёх; мало текста на страницу — предупреждение', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-refuse-'));
  await assert.rejects(resumeUpload.receive(dir, new Uint8Array(Buffer.from('%PDF-1.4 мусор', 'latin1')), 'cv.pdf'), /повреждён или защищён паролем/);
  await assert.rejects(resumeUpload.receive(dir, new Uint8Array(Array.from({ length: 400 }, (_, i) => (i * 7) % 9)), 'cv.bin'), /не PDF, не DOCX и не текстовый/);
  const thin = await resumeUpload.receive(dir, pdfOf(['Alex Demin — Business Analyst', 'Lumen Pay, payments, reconciliation']), 'cv.pdf');
  assert.equal(thin.pages, 1);
  assert.match(thin.warning!, /часть резюме могла оказаться картинкой/);
});
