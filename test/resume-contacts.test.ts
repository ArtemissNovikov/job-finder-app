// Что из загруженного резюме доходит до Claude — текстом и картинкой (NFR-35; 08 ON-04; 25 FL-06). Данные вымышленные.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { migrate, openDb } from '../src/server/db.ts';
import * as repo from '../src/server/repo.ts';
import { getDesign } from '../src/server/resume-design.ts';
import { findContacts, resumeForModel, withoutContacts } from '../src/server/resume-file.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';
import { launches } from './fake-claude.ts';
import { pdfOf, readable } from './pdf.ts';
import { serverOf } from './support.ts';

/** Есть в каждом файле и видно Claude целиком: рядом с контактом опыт не пропадает. */
const EXPERIENCE = [
  'Business Analyst, SQL 2019 - 2021',
  'опыт с GitHub Actions, GitHub: self-hosted runners',
  'Skype for Business, MS Teams, Facebook Ads',
  'Lumen Pay, 01.2019 - 03.2021: payment reconciliation',
  'Budget 15 000 users, GOST 34.602 - 2020',
  'Domain model, Alexa Skills, Demo Center',
  'Skill for alexa.amazon.com, Node.js, hh.ru search API',
];

interface Case {
  /** Имя, которое человек подтвердил в форме; по умолчанию — оно же первой строкой файла. */
  name?: string;
  file: string[];
  gone: RegExp;
}
const CASES: Record<string, Case> = {
  'LinkedIn: in/ник': { file: ['LinkedIn: in/demo-alex'], gone: /demo-alex/ },
  'LinkedIn: ник без in/': { file: ['LinkedIn: demo-alex'], gone: /demo-alex/ },
  'LinkedIn: ник из одних букв, рядом почта': { file: ['LinkedIn: demoalex, alex.demo@example.com'], gone: /demoalex|example/ },
  'LinkedIn в две колонки, без двоеточия': { file: ['LinkedIn   demo-alex'], gone: /demo-alex/ },
  'linkedin.com/in/ с кириллицей': { file: ['linkedin.com/in/алекс-пример'], gone: /пример/ },
  'telegram.me': { file: ['https://telegram.me/demo_alex'], gone: /demo_alex/ },
  'Telegram: ник без @': { file: ['Telegram: demo_alex'], gone: /demo_alex/ },
  'LinkedIn: ник строкой ниже': { file: ['LinkedIn:', 'demo-alex'], gone: /demo-alex/ },
  'ссылка на github': { file: ['https://github.com/demo-alex/pets'], gone: /demo-alex/ },
  'GitHub: ник': { file: ['GitHub: demo-alex | Yerevan'], gone: /demo-alex/ },
  'GitHub: @ник с дефисом': { file: ['GitHub: @demo-alex'], gone: /demo|-alex/ },
  'страница на github.io': { file: ['demo-alex.github.io'], gone: /demo-alex/ },
  'ссылка на facebook': { file: ['www.facebook.com/demo.alex'], gone: /demo\.alex/ },
  'Facebook: ник': { file: ['Facebook: demo.alex'], gone: /demo\.alex/ },
  'Skype: ник': { file: ['Skype: demo.alex, Yerevan'], gone: /demo\.alex/ },
  'Skype: live:': { file: ['Skype: live:.cid.1a2b3c4d5e'], gone: /1a2b3c/ },
  'ссылка skype:': { file: ['skype:demo.alex?call'], gone: /demo\.alex/ },
  'почта с (at)': { file: ['Mail: alex.demo(at)example.com'], gone: /alex\.demo|example/ },
  'почта с [at] и [dot]': { file: ['Mail: alex.demo [at] example [dot] com'], gone: /alex\.demo|example/ },
  'в шапке кириллицей, в файле латиницей': { name: 'Алекс Демин', file: ['References: Alex Demin'], gone: /demin/i },
  'в шапке латиницей, в файле кириллицей': { name: 'Alex Demin', file: ['Рекомендации: Алекс Демин'], gone: /демин/i },
  'имя вразрядку латиницей, рядом слово вразрядку': { name: 'Алекс Демин', file: ['C V  D E M I N  A L E X'], gone: /D E M I N/ },
  'полное имя вместо краткого, инициал': { name: 'Дмитрий Щербаков', file: ['Dmitry Shcherbakov', 'D. Scherbakov'], gone: /shcherbakov|scherbakov/i },
  'два местных телефона подряд': { file: ['055 123456 010 654321'], gone: /123456|654321/ },
  'имя в одной строке с должностью': { file: ['Alex Demin — Senior Business Analyst'], gone: /demin/i },
  'сайт с фамилией в адресе': { file: ['alexdemin.dev', 'www.alex-demin.com/cv', 'demin.dev', 'ademin.io', 'sites.example.org/alex.demin'], gone: /demin/i },
  'сайт с короткими именем и фамилией': { name: 'Anna Kim', file: ['annakim.dev', 'anna-kim.com/cv', 'kim.dev'], gone: /kim/i },
  'страницы на behance, kaggle и habr': { file: ['behance.net/demo-pages', 'https://www.kaggle.com/demo-pages', 'habr.com/ru/users/demo-pages'], gone: /demo-pages/ },
  'старый адрес LinkedIn': { file: ['linkedin.com/pub/demo-pages/1a/2b3'], gone: /demo-pages|1a|2b3/ },
  'Discord: ник': { file: ['Discord: demo_pages#1234, Yerevan'], gone: /demo_pages|1234/ },
  'страницы на hh.ru и Хабр Карьере': { file: ['hh.ru/resume/0a1b2c3d', 'https://career.habr.com/demo_pages'], gone: /0a1b2c|demo_pages/ },
  'страницы на x.com, stackoverflow и linktr.ee': { file: ['x.com/demo_pages', 'stackoverflow.com/users/98765/demo', 'linktr.ee/demo_pages'], gone: /demo_pages|98765/ },
  'страницы на leetcode, bitbucket, xing, upwork и notion': { file: ['leetcode.com/u/demo_pages', 'bitbucket.org/demo_pages', 'xing.com/profile/demo_pages', 'upwork.com/freelancers/demo_pages', 'demo-pages.notion.site/CV-1a2b'], gone: /demo.pages|1a2b/ },
  'два телефона с восьмёркой подряд': { file: ['8 900 123-45-67 8 900 765-43-21'], gone: /123-45|765-43/ },
};

test('NFR-35: имя не найдено и не вписано — резюме не принимается: его негде было бы вырезать', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const { calls } = await launches(async (sandboxDir) => {
    const app = serverOf(db, mkdtempSync(join(tmpdir(), 'jf-nameless-')), sandboxDir);
    const headers = { host: '127.0.0.1' };
    const brief = await app.inject({ method: 'POST', url: '/api/resume-upload?name=cv.pdf', headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(pdfOf(['demin alex', ...EXPERIENCE])) });
    const { id, found } = brief.json<{ id: string; found: Record<string, string> }>();
    assert.equal(found.name, '');
    const refused = await app.inject({ method: 'POST', url: `/api/resume-upload/${id}/confirm`, headers, payload: { contacts: { ...found, name: ' ' }, lang: 'en' } });
    assert.equal(refused.statusCode, 400);
    assert.match(refused.json<{ error: string }>().error, /впишите имя/);
    await app.close();
  }, { structured_output: { reply: 'Вижу.', actions: [] } });
  assert.deepEqual([calls.length, repo.getSettings(db).resumeFile], [0, null]);
});

test('NFR-35: имя находится и рядом со словами «CV», «Resume of» и после должности', () => {
  for (const top of ['Alex Demin – CV\nLumen Pay', 'Alex Demin CV\nLumen Pay', "Alex Demin's Resume\nLumen Pay", 'Resume of Alex Demin\nSan Francisco', 'CV Alex Demin\nNew York', 'CV - Alex Demin\nNew York', 'Business Analyst Alex Demin\nNew York', 'Резюме: Alex Demin\nLumen Pay'])
    assert.equal(findContacts(`${top}\n${EXPERIENCE.join('\n')}`).name, 'Alex Demin', top);
});

test('NFR-35: прежняя версия приняла файл без имени — перед вызовом модели имя ищется в тексте снова', () => {
  const profileText = ['Alex Demin — Business Analyst', ...EXPERIENCE].join('\n');
  const resumeFile = { fileName: 'cv.pdf', pages: 1, lang: 'en', uploadedAt: '2026-12-01T10:00:00Z' } as const;
  const { resumeHeaders } = DEFAULT_SETTINGS;
  const { text } = resumeForModel({ profileText, resumeHeaders, resumeFile });
  assert.doesNotMatch(text, /Demin/);
  for (const kept of EXPERIENCE) assert.ok(text.includes(kept), kept);
});

test('NFR-35: сайты компаний и продуктов, в которых имя — лишь часть слова, остаются', () => {
  for (const [name, line] of [
    ['Mark Ivanov', 'Integrated Yandex.Market and benchmark.com, marketplace.visualstudio.com'], ['Мария Петрова', 'Перевела хранилище на mariadb.org'], ['Max Weber', 'Worked with maxmind.com GeoIP'],
    ['Alex Demin', 'A course on academind.com, a skill for alexa.amazon.com'], ['Ivan Stone', 'Keystone.js, cornerstone.com'],
  ]) assert.equal(withoutContacts(line, [{ name }]).text, line);
});

test('NFR-35: имя в форме исправили — прежняя догадка уходит только из шапки, а не из опыта; имя стёрли — резюме не принимается', async () => {
  const lines = ['Lumen Pay', 'Demin Alex — analyst', ...EXPERIENCE];
  const say = async (name: string) => {
    const db = openDb(':memory:');
    migrate(db);
    let statusCode = 0;
    await launches(async (sandboxDir) => {
    const app = serverOf(db, mkdtempSync(join(tmpdir(), 'jf-renamed-')), sandboxDir);
    const headers = { host: '127.0.0.1' };
    const brief = await app.inject({ method: 'POST', url: '/api/resume-upload?name=cv.txt', headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(lines.join('\n')) });
    const { id, found } = brief.json<{ id: string; found: Record<string, string> }>();
    assert.equal(found.name, 'Lumen Pay', 'догадка неверная');
    ({ statusCode } = await app.inject({ method: 'POST', url: `/api/resume-upload/${id}/confirm`, headers, payload: { contacts: { ...found, name }, lang: 'en' } }));
    await app.close();
    }, { structured_output: { reply: 'Вижу.', actions: [] } });
    return { statusCode, text: repo.getSettings(db).profileText };
  };
  const { statusCode, text } = await say('Alex Demin');
  assert.equal(statusCode, 200);
  assert.doesNotMatch(text, /Demin/);
  for (const kept of EXPERIENCE) assert.ok(text.includes(kept), kept);
  assert.equal((await say('')).statusCode, 400);
});

test('NFR-35: ни один вид контакта из файла не доходит до Claude — ни текстом, ни картинкой; опыт рядом доходит целым', async (t) => {
  for (const [what, { name = 'Alex Demin', file, gone }] of Object.entries(CASES)) {
    await t.test(what, async () => {
      const db = openDb(':memory:');
      migrate(db);
      repo.updateSettings(db, { onboarding: { ...repo.getSettings(db).onboarding, done: true } });
      const lines = [name, ...file, ...EXPERIENCE];
      const { calls } = await launches(
        async (sandboxDir) => {
          const app = serverOf(db, mkdtempSync(join(tmpdir(), 'jf-kinds-')), sandboxDir);
          const headers = { host: '127.0.0.1' };
          const brief = await app.inject({ method: 'POST', url: '/api/resume-upload?name=cv.pdf', headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(pdfOf(lines)) });
          const { id, found } = brief.json<{ id: string; found: Record<string, string> }>();
          await app.inject({ method: 'POST', url: `/api/resume-upload/${id}/confirm`, headers, payload: { contacts: { ...found, name }, lang: 'en' } });
          for (let i = 0; i < 200 && !getDesign(db); i++) await setTimeout(10);
          await app.close();
        },
        { structured_output: { reply: 'Вижу.', actions: [], style: {}, notes: 'Одна колонка.' } },
      );
      assert.equal(calls.length, 2, 'реплика агенту и разбор оформления');
      const image = calls.map(({ prompt }) => /"data":"([^"]+)"/.exec(prompt)?.[1]).find((data) => data !== undefined);
      assert.ok(image, 'картинка ушла');
      const said = calls.map(({ system, prompt }) => system + prompt.replace(image, '')).join('\n');
      assert.doesNotMatch(said, gone, 'текстом');
      for (const kept of EXPERIENCE) assert.ok(said.includes(kept), `опыт на месте: ${kept}`);
      assert.deepEqual(await readable(Buffer.from(image, 'base64'), lines), EXPERIENCE, 'на картинке виден только опыт');
    });
  }
});
