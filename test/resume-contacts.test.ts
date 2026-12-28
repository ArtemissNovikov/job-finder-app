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
  'два телефона с восьмёркой подряд': { file: ['8 900 123-45-67 8 900 765-43-21'], gone: /123-45|765-43/ },
};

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
