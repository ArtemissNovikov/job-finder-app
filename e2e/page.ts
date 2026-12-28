// Общие действия сквозных тестов карточки, чата и письма.
import { expect } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import type { Conversation, VacancyCard, VacancyRow } from '../src/shared/types.ts';
import { VACANCIES } from './data.ts';

export const [ALPHA, BETA, , , EPSILON] = VACANCIES.map((v) => v.title);
export const MINE = 'Моя правка: добрый день, пишу по вакансии.';

export const card = (page: Page) => page.locator('aside.card');
export const letter = (page: Page) => card(page).locator('.message-draft textarea');
export const chatField = (page: Page) => page.getByPlaceholder('Наговорите или напишите…');
export const toast = (page: Page) => page.locator('.toast');
export const action = (page: Page, name: string) => card(page).locator('.card-actions').getByRole('button', { name, exact: true });

export async function open(page: Page, title: string) {
  await page.locator('tr', { hasText: title }).locator('td').first().click();
  await expect(card(page).locator('h2')).toContainText(title);
}
/** Под чатом список скрыт: к другой вакансии — стрелками карточки. */
export async function goTo(page: Page, title: string) {
  const step = (name: string) => card(page).locator(`.card-nav button[title="${name}"]`);
  for (const name of ['Следующая', 'Предыдущая']) {
    while (!(await card(page).locator('h2').innerText()).includes(title) && (await step(name).isEnabled())) {
      const now = await card(page).locator('h2').innerText();
      await step(name).click();
      await expect(card(page).locator('h2')).not.toHaveText(now);
    }
  }
  await expect(card(page).locator('h2')).toContainText(title);
}
export async function idOf(page: Page, title: string): Promise<number> {
  const rows: VacancyRow[] = await (await page.request.get('/api/vacancies?list=inbox')).json();
  return rows.find((row) => row.title === title)?.id ?? 0;
}
export async function letterIn(page: Page, id: number, format = 'email'): Promise<string | undefined> {
  const { messages }: VacancyCard = await (await page.request.get(`/api/vacancies/${id}`)).json();
  return messages.find((m) => m.format === format)?.text;
}
export async function withLetter(page: Page, title: string): Promise<number> {
  const id = await idOf(page, title);
  await page.request.put(`/api/vacancies/${id}/messages/email`, { data: { text: `Письмо: ${title}`, subject: 'Тема' } });
  await open(page, title);
  await action(page, 'Откликаться').click();
  await expect(letter(page)).toHaveValue(`Письмо: ${title}`);
  return id;
}
interface Answer {
  url(): string;
  ok(): boolean;
  json(): Promise<{ event: number }>;
}
/** Уборка за тестом: что записано в вакансии, отменяется с последнего. Отмена не прошла — тест падает, а не портит следующий. */
export function recorded(page: Page): { note: (answer: Answer) => void; undo: () => Promise<void> } {
  const events: Promise<{ id: string; event: number }>[] = [];
  const note = (answer: Answer) => {
    const id = /\/api\/vacancies\/(\d+)\/(?:skip|apply|contacts)$/.exec(answer.url())?.[1];
    if (id && answer.ok()) events.push(answer.json().then(({ event }) => ({ id, event })));
  };
  page.on('response', note);
  const undo = async () => {
    for (const { id, event } of (await Promise.all(events)).reverse()) expect((await page.request.post(`/api/vacancies/${id}/undo`, { data: { event } })).ok()).toBe(true);
  };
  return { note, undo };
}
/** Держит запрос, пока тест его не отпустит: порядок событий не зависит от скорости компьютера. */
export async function held(page: Page, url: string, method: string, pass: (route: Route) => Promise<void> = (route) => route.fallback()): Promise<() => void> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    await gate;
    await pass(route).catch(() => undefined);
  });
  return release;
}
/** Запрос дошёл и выполнен, а ответ потерялся. */
export const unanswered = (method: string) => async (route: Route) => {
  if (route.request().method() !== method) return route.fallback();
  await route.fetch();
  await route.abort('connectionreset');
};
export const talk = async (page: Page, id: number): Promise<string[]> => {
  const { messages }: Conversation = await (await page.request.get(`/api/agent/${id}`)).json();
  return messages.filter((m) => m.role === 'user').map((m) => m.text);
};
export const failing = (method: string) => (route: Route) => (route.request().method() === method ? route.fulfill({ status: 500, json: { error: 'диск занят' } }) : route.fallback());

export const FAKE_MIC = `
  window.mics = 0;
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => (await new Promise((asked) => setTimeout(asked, 50)), window.mics++, { getTracks: () => [{ stop: () => window.mics-- }] }) } });
  window.AudioContext = class { createAnalyser() { return { getFloatTimeDomainData: (a) => a.fill(0.1) }; } createMediaStreamSource() { return { connect() {} }; } close() { return Promise.resolve(); } decodeAudioData() { return Promise.resolve({ duration: 1 }); } };
  window.OfflineAudioContext = class { createBufferSource() { return { connect() {}, start() {} }; } startRendering() { return Promise.resolve({ getChannelData: () => new Float32Array(1600) }); } };
  window.MediaRecorder = class { state = 'inactive'; start() { this.state = 'recording'; } stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob(['x']) }); this.onstop(); } };
`;
