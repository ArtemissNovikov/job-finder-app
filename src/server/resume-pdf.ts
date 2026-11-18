import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from '@playwright/test';
import type { Db } from './db.ts';
import type { ResumeDoc } from '../shared/resume.ts';
import * as repo from './repo.ts';
import * as resume from './resume.ts';
import { getCard } from './applications.ts';
import { log } from './log.ts';

// Вёрстка резюме, подгонка под страницу и PDF (ADR 0015, 08 RV-05, RV-10).
// Chrome без окна открывает печатную страницу самого приложения — тот же React-шаблон, что превью в карточке,
// поэтому превью и PDF совпадают по построению. Браузер — установленный Google Chrome, иначе Chromium Playwright.

let browserPromise: Promise<Browser> | null = null;

async function browser(): Promise<Browser> {
  browserPromise ??= (async () => {
    const { chromium } = await import('@playwright/test');
    try {
      return await chromium.launch({ channel: 'chrome', headless: true });
    } catch (error) {
      log('warn', 'резюме: Google Chrome не запустился, пробую Chromium Playwright', error);
      return chromium.launch({ headless: true });
    }
  })();
  try {
    const b = await browserPromise;
    if (!b.isConnected()) throw new Error('браузер закрылся');
    return b;
  } catch (error) {
    browserPromise = null;
    throw error;
  }
}

export async function closeBrowser(): Promise<void> {
  const b = await browserPromise?.catch(() => null);
  browserPromise = null;
  await b?.close().catch(() => undefined);
}

interface PrintResult {
  overflow: boolean;
  doc: ResumeDoc | null;
}

/** Печатная страница резюме вакансии: fit — убрать наименее релевантные пункты, пока опыт не поместится (RV-05). */
async function withPrintPage<T>(selfUrl: string, vacancyId: number, fit: boolean, use: (page: import('@playwright/test').Page, result: PrintResult) => Promise<T>): Promise<T> {
  const b = await browser();
  const context = await b.newContext({ viewport: { width: 900, height: 1200 }, colorScheme: 'light' });
  try {
    const page = await context.newPage();
    await page.goto(`${selfUrl}/?print=resume&vacancy=${vacancyId}${fit ? '&fit=1' : ''}`, { waitUntil: 'load', timeout: 30_000 });
    await page.waitForSelector('body[data-resume-ready]', { timeout: 30_000 });
    const result = await page.evaluate(() => ({
      overflow: document.body.dataset.resumeOverflow === '1',
      doc: (window as unknown as { __resumeDoc?: unknown }).__resumeDoc ?? null,
    }));
    return await use(page, result as PrintResult);
  } finally {
    await context.close().catch(() => undefined);
  }
}

/** После сборки (RV-05): подогнать текущую версию под первую страницу; ошибка вёрстки сборку не валит. */
export async function fitCurrent(db: Db, selfUrl: string, vacancyId: number): Promise<void> {
  try {
    const result = await withPrintPage(selfUrl, vacancyId, true, async (_page, r) => r);
    if (result.doc) resume.replaceCurrentDoc(db, vacancyId, result.doc);
  } catch (error) {
    log('warn', `резюме: подгонка под страницу не удалась (вакансия ${vacancyId})`, error);
  }
}

/** Имя файла (RV-10): <Имя_Фамилия>_<Компания>_<Название вакансии>.pdf; компании нет — без неё. Только буквы, цифры и подчёркивания. */
export function fileNameFor(name: string, title: string, company: string | null = null): string {
  const part = (text: string) =>
    text
      .replace(/[\\/:*?"<>|()[\]{},.;'«»]+/g, ' ')
      .trim()
      .replace(/\s+/g, '_')
      .slice(0, 80);
  return `${[part(name) || 'Resume', part(company ?? ''), part(title)].filter(Boolean).join('_')}.pdf`;
}

/** Папка для PDF (RV-10): настройка resumeDir, по умолчанию «Загрузки». */
export function resumeDir(db: Db): string {
  return repo.getSettings(db).resumeDir?.trim() || join(homedir(), 'Downloads');
}

/** Положить файл в буфер обмена файлом — Ctrl+V (⌘V) в Telegram, почте, форме (RV-10). Windows — PowerShell, Mac — osascript. */
function copyFileToClipboard(path: string): Promise<boolean> {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    const literal = `'${path.replace(/'/g, "''")}'`;
    const asPath = `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const child =
      process.platform === 'darwin'
        ? spawn('osascript', ['-e', `set the clipboard to (POSIX file ${asPath})`], { stdio: 'ignore' })
        : spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Set-Clipboard -Path ${literal}`], { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

export interface SavedPdf {
  path: string;
  copied: boolean;
  overflow: boolean;
}

/** «Скачать PDF» (RV-10): вёрстка текущей версии → файл в папке → в буфер обмена. */
export async function savePdf(db: Db, selfUrl: string, vacancyId: number): Promise<SavedPdf> {
  const view = resume.getView(db, vacancyId);
  if (!view.draft) throw new Error('резюме ещё нет');
  const pdf = await withPrintPage(selfUrl, vacancyId, false, async (page, r) => ({
    overflow: r.overflow,
    buffer: await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true }),
  }));
  const dir = resumeDir(db);
  mkdirSync(dir, { recursive: true });
  const card = getCard(db, vacancyId);
  // Компания — работодатель: клиент агентства, если вакансию разместило агентство, иначе компания вакансии.
  const company = card.details?.facts?.agencyClient ?? card.row.company;
  const path = join(dir, fileNameFor(view.header?.name ?? '', card.row.title, company));
  writeFileSync(path, pdf.buffer);
  const copied = await copyFileToClipboard(path);
  return { path, copied, overflow: pdf.overflow };
}
