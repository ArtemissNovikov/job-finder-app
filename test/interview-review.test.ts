import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';
import * as agent from '../src/server/agent.ts';
import * as app from '../src/server/applications.ts';
import * as interviews from '../src/server/interviews.ts';
import * as review from '../src/server/interview-review.ts';
import { guessMe, parseTranscript, TranscriptError } from '../src/server/transcript.ts';
import { dateFromName, decodeText } from '../src/shared/review.ts';
import { buildApp } from '../src/server/app.ts';
import { track } from '../src/server/tasks.ts';
import { workingCount, workingOn } from '../src/server/working.ts';
import { idleWorker } from './support.ts';

// Разбор интервью по транскрипту: чтение файла, «кто вы», состояния,
// проверка ссылок на реплики, замена транскрипта, интервью «задним числом».

const LONG = 'Я описал процесс с периодом охлаждения, согласовал его с юристами и поддержкой, после запуска обращения снизились на треть.';
const DIALOG = [
  ['Мария Соколова', 'Расскажите о себе и о последнем проекте, пожалуйста?'],
  ['Alex Demin', LONG],
  ['Мария Соколова', 'Был ли у вас опыт с требованиями регулятора?'],
  ['Alex Demin', LONG],
  ['Мария Соколова', 'Какие ожидания по зарплате?'],
  ['Alex Demin', 'От четырёх тысяч, готов обсуждать.'],
] as const;
const text = (names?: [string, string]) =>
  DIALOG.map(([who, said], i) => `[0${i}:10] ${names ? names[who === 'Alex Demin' ? 1 : 0] : who}: ${said}`).join('\n');

function setup() {
  const db = openDb(':memory:');
  migrate(db);
  ingest(db, 'demo', { externalId: '1', url: 'https://example.com/1', title: 'Analyst', company: 'Acme', description: 'REST, SQL, BPMN.', publishedAt: null });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: 'ok', reasons: [], analyzer: 'test', model: null, durationMs: 1 });
  app.apply(db, job.vacancyId, [{ type: 'telegram', value: '@hr' }]);
  repo.updateSettings(db, { resumeHeaders: { en: { name: 'Alex Demin', city: '', email: '', phone: '', linkedin: '', telegram: '', availability: '', languages: '', education: '' }, ru: null } });
  const interviewId = interviews.addPast(db, { vacancyId: job.vacancyId, stage: 'screen', stageName: null, startsAt: new Date(Date.now() - 86_400_000), employerTz: 'UTC' });
  return { db, vacancyId: job.vacancyId, interviewId };
}

const answer = (output: unknown) => async () => ({ kind: 'ok' as const, stdout: JSON.stringify({ is_error: false, result: '', structured_output: output }) });
const RAW = {
  summary: 'Итог.',
  questions: [
    { question: 'О себе', q_turn: 1, a_from: 2, a_to: 2, grade: 'ok', good: 'По делу.', improve: 'Добавить результат.', story: null },
    { question: 'Мимо', q_turn: 1, a_from: 99, a_to: 99, grade: 'weak', good: '', improve: '', story: null },
    { question: 'Зарплата', q_turn: 77, a_from: 6, a_to: 2, grade: 'weak', good: '', improve: 'Назвать цифру.', story: 'PR-01. История' },
  ],
  mismatches: [{ text: 'Срок', turn: 500 }],
  learned: [{ text: 'Вилка', turn: 5 }],
  next_steps: [],
  proposals: [],
};

test('транскрипт: реплики «[время] Имя: текст», .vtt, .json и сплошной текст', () => {
  const lines = parseTranscript(text());
  assert.equal(lines.diarized, true);
  assert.equal(lines.turns.length, 6);
  assert.deepEqual({ ...lines.turns[1] }, { n: 2, speaker: 'Alex Demin', t: 70, text: LONG });

  const vtt = `WEBVTT\n\n${DIALOG.map(([who, said], i) => `00:0${i}:00.000 --> 00:0${i}:30.000\n<v ${who}>${said}</v>`).join('\n\n')}`;
  const cues = parseTranscript(vtt);
  assert.equal(cues.diarized, true);
  assert.equal(cues.turns[2].t, 120);
  assert.equal(cues.turns[2].speaker, 'Мария Соколова');

  const json = JSON.stringify({ sentences: DIALOG.map(([who, said], i) => ({ speaker_name: who, text: said, start_time: i * 30 })) });
  assert.deepEqual(parseTranscript(json).speakers.map((s) => s.turns), [3, 3]);

  const plain = parseTranscript(DIALOG.map(([, said]) => said).join('\n\n'));
  assert.equal(plain.diarized, false);
  assert.equal(plain.turns.length, 6);
  assert.equal(plain.turns[0].speaker, null);

  // Заголовок «Имя - 00:12» без пустой строки перед ним узнаётся, когда говорящий уже встречался (выгрузка без пробелов между блоками).
  const tight = DIALOG.map(([who, said], i) => `${who} - 0${i}:10\n${said}`).join('\n');
  const blocks = parseTranscript(`${DIALOG.slice(0, 2).map(([who, said], i) => `${who} - 0${i}:10\n${said}`).join('\n\n')}\n${tight}`);
  assert.equal(blocks.diarized, true);
  assert.deepEqual(blocks.speakers.map((s) => s.turns), [4, 4]);

  // Предел длины — у разговора, а не у файла: в .json у каждой фразы служебные поля.
  const padded = JSON.stringify({ sentences: DIALOG.map(([who, said], i) => ({ speaker_name: who, text: said, start_time: i * 30, ai_filters: 'x'.repeat(150_000) })) });
  assert.ok(padded.length > 600_000);
  assert.equal(parseTranscript(padded).turns.length, 6);
  assert.throws(() => parseTranscript(`Мария: ${'слово '.repeat(60_000)}\nАртём: ${'слово '.repeat(60_000)}`), /слишком длинный/);

  assert.throws(() => parseTranscript('PK\u0003\u0004 docx'), TranscriptError);
  assert.throws(() => parseTranscript('Коротко.'), TranscriptError);
});

test('имя говорящего с одной репликой в запрос к модели не попадает', () => {
  const me = 'Alex Demin';
  const guest = (line: string, said = 'Добрый день, я подключилась на минуту.') => `${line} ${said}`;
  const plain = DIALOG.map(([who, said]) => `${who}: ${said}`).join('\n');
  const vtt = (extra: string) => `WEBVTT\n\n${[...DIALOG.map(([who, said]) => `<v ${who}>${said}</v>`), extra].map((cue, i) => `00:0${i}:00.000 --> 00:0${i}:30.000\n${cue}`).join('\n\n')}`;
  const json = (timed: boolean) =>
    JSON.stringify({ sentences: [...DIALOG, ['Ольга Седова', 'Добрый день, я подключилась на минуту.']].map(([who, said], i) => ({ speaker_name: who, text: said, ...(timed ? { start_time: i * 30 } : {}) })) });
  for (const [format, file] of [
    ['время в скобках', `${text()}\n${guest('[06:10] Ольга Седова:')}`],
    ['без времени', `${plain}\n${guest('Ольга Седова:')}`],
    ['имя в одно слово', `${plain}\n${guest('Ольга:')}`],
    ['.vtt с меткой', vtt('<v Ольга Седова>Добрый день, я подключилась на минуту.</v>')],
    ['.vtt без метки', vtt('Ольга Седова: Добрый день, я подключилась на минуту.')],
    ['.json', json(true)],
    ['.json без времени', json(false)],
  ]) {
    const { turns } = parseTranscript(file);
    const sent = review.renderTurns(turns, me);
    assert.doesNotMatch(sent, /Ольга|Седова|Мария|Demin/, format);
    assert.match(sent, /Собеседник 2: Добрый день, я подключилась/, `${format}: чужие слова не приписаны соискателю`);
  }
});

test('имя уходит из подписи и в виде «Фамилия, Имя», и с компанией в скобках; список участников не уходит', () => {
  const says = ['Расскажите о себе и о последнем проекте, пожалуйста?', LONG, 'Был ли у вас опыт с требованиями регулятора?', LONG];
  const talk = (sign: (name: string, at: string) => string, guest: string, me: string) => says.map((said, i) => `${sign(i % 2 ? me : guest, `0:0${i}`)}${said}`).join('\n\n');
  for (const [what, file] of [
    ['«Фамилия, Имя» и время строкой выше', talk((name, at) => `${name}   ${at}\n`, 'Соколова, Мария', 'Demin, Alex')],
    ['«Фамилия, Имя: реплика»', talk((name) => `${name}: `, 'Соколова, Мария', 'Demin, Alex')],
    ['компания в скобках', talk((name, at) => `${name}   ${at}\n`, 'Мария Соколова (Acme Business Analysis Group)', 'Alex Demin (Independent Business Consulting)')],
    ['компания через черту', talk((name, at) => `[${at}] ${name}: `, 'Мария Соколова / Acme Business Analysis Group', 'Alex Demin | Independent Consulting Practice')],
    ['компания через черту без пробелов', talk((name) => `${name}: `, 'Мария Соколова/Acme', 'Alex Demin|Self')],
    ['компания через дефис', talk((name, at) => `[${at}] ${name}: `, 'Мария Соколова - Acme Business Analysis Group', 'Alex Demin — Independent Consulting Practice')],
    ['должность через запятую', talk((name) => `${name}: `, 'Мария Соколова, руководитель отдела', 'Alex Demin, бизнес-аналитик')],
    ['частица в фамилии', talk((name) => `${name}: `, 'van der Sokolova, Мария', 'Demin, Alex').replaceAll('Sokolova', 'Соколова')],
    ...['Participants: Alex Demin, Мария Соколова\nУчастники встречи: Соколова, Демин', 'Attendees\nAlex Demin, Мария Соколова', 'Участники:\nАлексей Демин\nМария Соколова (Acme)', 'Attendees (2): Alex Demin, Мария Соколова', 'Приглашённые: Алексей Демин, Мария Соколова', 'Встреча Демина и Соколовой, 12 мая'].map((top) => [`сверху «${top}»`, `${top}\n\n${talk((name) => `${name}: `, 'Мария Соколова', 'Alex Demin')}`]),
  ]) {
    const { turns, diarized } = parseTranscript(file);
    const sent = review.renderTurns(turns, turns[1].speaker);
    assert.ok(diarized, what);
    assert.doesNotMatch(sent, /Demin|Демин|Соколова|Мария|Alex/, `${what}: ${sent.slice(0, 200)}`);
    assert.equal(turns.length, 4, what);
  }
  assert.equal(parseTranscript(`${text()}\nА и/или: оба варианта`).turns.length, 6, 'слово через черту в речи — не говорящий');
  const inSpeech = [0, 1, 2].map(() => talk((name, at) => `${name}   ${at}\n`, 'Мария Соколова', 'Alex Demin')).join('\n\n').replace(LONG, `Участники процесса: заказчик, два аналитика и поддержка. ${LONG}`);
  assert.match(parseTranscript(inSpeech).turns[1].text, /^Участники процесса: заказчик/, 'ответ, начатый словом «Участники», цел');
  const plain = `Участники:\nАлексей Демин\nМария Соколова, руководитель отдела\n\n${says.join('\n')}`;
  const said = review.renderTurns(parseTranscript(plain).turns, null);
  assert.doesNotMatch(said, /Демин|Соколова/, 'говорящие не подписаны — список всё равно не уходит');
  assert.match(said, /Расскажите о себе/);
});

test('фраза с двоеточием, начатая названием компании, — слова соискателя, а не новый говорящий', () => {
  const vtt = (lines: string[]) => `WEBVTT\n\n${lines.map((line, i) => `00:00:${10 + i}.000 --> 00:00:${11 + i}.000\n${line}`).join('\n\n')}`;
  for (const phrase of ['Google Cloud — это отдельная история: мы его выбрали сами.', 'Lumen Pay, где я работал три года: там я вёл сверку.', 'Lumen Pay, которую купили: я ушёл раньше.']) {
    const lines = [`Анна: Расскажите про опыт. ${LONG}`, `Пётр: Я работал аналитиком. ${LONG}`, phrase, ...[1, 2].flatMap(() => [`Анна: А дальше? ${LONG}`, `Пётр: Другой проект. ${LONG}`])];
    for (const file of [lines.join('\n'), vtt(lines)]) {
      const { turns, speakers } = parseTranscript(file);
      assert.deepEqual(speakers.map((s) => s.name).sort(), ['Анна', 'Пётр'], phrase);
      assert.ok(turns[1].text.endsWith(phrase), turns[1].text.slice(-90));
    }
  }
});

test('говорящие не подписаны — речь после слов «Участники проекта» не пропадает', () => {
  const said = ['Lumen Pay был заказчиком', 'Да, у нас было три команды и один заказчик', 'Потом, когда всё запустили, ошибок стало меньше'];
  for (const file of [`Расскажите о проекте. ${LONG}\nУчастники проекта:\n${said.join('\n')}\n${LONG}`, `Участники проекта:\n${said.slice(1).join('\n')}\n${LONG} ${LONG}`]) {
    const text = parseTranscript(file).turns.map((t) => t.text).join(' ');
    for (const line of said.filter((part) => file.includes(part))) assert.ok(text.includes(line), line);
  }
});

test('«Важно: …» в речи — не говорящий, реплика не рвётся', () => {
  const plain = DIALOG.map(([who, said]) => `${who}: ${said}`).join('\n');
  for (const [what, file] of [
    ['слово из речи', `${plain}\nВажно: оклад до вычета налогов.`],
    ['у настоящих говорящих есть время', `${text()}\nBackend: оклад до вычета налогов.`],
  ]) {
    const { turns, speakers } = parseTranscript(file);
    assert.equal(turns.length, 6, what);
    assert.match(turns.at(-1)?.text ?? '', /готов обсуждать\. (Важно|Backend): оклад/, what);
    assert.equal(speakers.length, 2, what);
  }
});

test('«кто вы» — по имени из шапки резюме; дата — из имени файла', () => {
  assert.equal(guessMe(['Мария Соколова', 'Alex Demin'], ['Alex Demin']), 'Alex Demin');
  assert.equal(guessMe(['Speaker 1', 'Speaker 2'], ['Alex Demin']), null);
  assert.equal(dateFromName('Kappa screen 2026-11-05.txt'), '2026-11-05');
  assert.equal(dateFromName('zoom_05.11.2026.vtt'), '2026-11-05');
  assert.equal(dateFromName('interview.txt'), null);
});

test('файл в UTF-16 и Windows-1251 читается текстом, а не «не текстовым файлом»', () => {
  const sample = text();
  assert.equal(decodeText(new TextEncoder().encode(sample)), sample);
  const utf16 = new Uint8Array(2 + sample.length * 2);
  utf16.set([0xff, 0xfe]);
  for (let i = 0; i < sample.length; i++) utf16.set([sample.charCodeAt(i) & 0xff, sample.charCodeAt(i) >> 8], 2 + i * 2);
  assert.equal(parseTranscript(decodeText(utf16)).turns.length, 6);
  // Windows-1251: кириллица А…я — байты 0xC0…0xFF, ё — 0xB8.
  const cp1251 = Uint8Array.from(Array.from(sample, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x80 ? code : ch === 'ё' ? 0xb8 : ch === '«' ? 0xab : ch === '»' ? 0xbb : code - 0x410 + 0xc0;
  }));
  assert.equal(decodeText(cp1251), sample);
});

test('интервью сегодня без времени — не «в будущем»: до полудня берётся текущая минута', () => {
  const tz = 'UTC';
  const at = (iso: string) => interviews.pastStart('2026-11-05', null, tz, new Date(iso))!.toISOString();
  assert.equal(at('2026-11-05T09:30:40Z'), '2026-11-05T09:30:00.000Z', 'сегодня утром — сейчас');
  assert.equal(at('2026-11-05T15:00:00Z'), '2026-11-05T12:00:00.000Z', 'сегодня после полудня — полдень');
  assert.equal(at('2026-11-08T09:00:00Z'), '2026-11-05T12:00:00.000Z', 'прошлый день — полдень');
  assert.equal(at('2026-11-04T09:00:00Z'), '2026-11-05T12:00:00.000Z', 'завтра — остаётся в будущем, запись откажет');
  assert.equal(interviews.pastStart('2026-11-05', '08:15', tz)!.toISOString(), '2026-11-05T08:15:00.000Z');
  assert.equal(interviews.pastStart('05.11.2026', null, tz), null);
  assert.equal(interviews.pastStart('2026-02-31', null, tz), null, 'такой даты нет');
  assert.equal(interviews.pastStart('2026-03-29', null, 'Asia/Beirut')?.toISOString(), '2026-03-29T09:00:00.000Z', 'в этот день нет полуночи — дата есть');
});

test('два разбора по одному отклику: огонёк и счётчик «идёт» живут до конца обоих', async () => {
  const { db, vacancyId } = setup();
  const finish: (() => void)[] = [];
  const start = () => track(db, vacancyId, 'review', () => new Promise<boolean>((resolve) => finish.push(() => resolve(false))), (ok) => ok);
  const first = start();
  const second = start();
  assert.equal(workingCount(), 2);
  finish[0]();
  await first;
  assert.deepEqual([workingCount(), workingOn(vacancyId)], [1, ['review']], 'второй разбор ещё идёт');
  finish[1]();
  await second;
  assert.deepEqual([workingCount(), workingOn(vacancyId)], [0, []]);
});

test('отказ запроса — 4xx с понятной причиной, а не «сбой 500»: слишком большое тело, не тот тип', async () => {
  const { db, interviewId } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'review-api-'));
  const api = buildApp({
    db,
    worker: idleWorker(db),
    sources: [],
    webDir: dir,
    proximityMapPath: join(dir, 'map.md'),
    stylePath: join(dir, 'style.md'),
    resumePath: join(dir, 'resume.md'),
    storiesPath: join(dir, 'stories.md'),
    profileDir: dir,
    sandboxDir: dir,
    dataDir: dir,
    whisper: { exe: '', model: '', dir },
    selfUrl: 'http://127.0.0.1:0',
    onShutdown: () => undefined,
  });
  const big = await api.inject({ method: 'POST', url: `/api/interviews/${interviewId}/transcript`, payload: { fileName: 'big.txt', text: 'я'.repeat(5_000_000) } });
  assert.equal(big.statusCode, 413);
  assert.equal(big.json().error, 'файл или текст слишком большой');
  const typed = await api.inject({ method: 'POST', url: `/api/interviews/${interviewId}/review/me`, headers: { 'content-type': 'text/csv' }, payload: 'a,b' });
  assert.equal(typed.statusCode, 415);
  // Тот же транскрипт ещё раз и возврат прежнего «кто вы» — разбор не запускается заново.
  review.upload(db, interviewId, 'talk.txt', text());
  review.saveAnalysis(db, interviewId, review.normalize(RAW, parseTranscript(text()).turns)!);
  const again = await api.inject({ method: 'POST', url: `/api/interviews/${interviewId}/transcript`, payload: { fileName: 'talk.txt', text: text() } });
  assert.deepEqual([again.statusCode, again.json().state], [200, 'ready']);
  await api.close();
});

test('интервью «задним числом» статус отклика не меняет; будущая дата — отказ', () => {
  const { db, vacancyId } = setup();
  const status = () => db.prepare('SELECT status FROM vacancies WHERE id = ?').get(vacancyId)?.status;
  assert.equal(status(), 'applied');
  interviews.addPast(db, { vacancyId, stage: 'other', stageName: 'С CEO', startsAt: new Date(Date.now() - 3_600_000), employerTz: 'UTC' });
  assert.equal(status(), 'applied');
  assert.equal(interviews.interviewsOf(db, vacancyId).at(-1)!.stageName, 'С CEO');
  assert.throws(() => interviews.addPast(db, { vacancyId, stage: 'tech', stageName: null, startsAt: new Date(Date.now() + 86_400_000), employerTz: 'UTC' }), app.ActionError);
  assert.throws(() => interviews.addPast(db, { vacancyId, stage: 'other', stageName: ' ', startsAt: new Date(Date.now() - 1000), employerTz: 'UTC' }), app.ActionError);
});

test('состояния: нет → не разобран → кто вы → загружен → готов → устарел', async () => {
  const { db, interviewId } = setup();
  const sandboxDir = join(mkdtempSync(join(tmpdir(), 'review-test-')), 'sandbox');
  mkdirSync(sandboxDir);
  assert.equal(review.brief(db, interviewId).state, 'none');

  const bad = review.upload(db, interviewId, 'talk.docx', 'PK\u0003\u0004');
  assert.equal(bad.state, 'unparsed');
  assert.match(bad.message!, /не текстовый/);

  assert.equal(review.upload(db, interviewId, 'talk.txt', text(['Speaker 1', 'Speaker 2'])).state, 'who');
  assert.equal(review.canRun(db, interviewId), false);
  assert.throws(() => review.setMe(db, interviewId, 'Никто'), app.ActionError);
  assert.equal(review.setMe(db, interviewId, 'Speaker 2').state, 'loaded');
  assert.equal(review.canRun(db, interviewId), true);

  // В модель уходят подписи, а не имена; ссылки мимо реплик отбрасываются.
  let prompt = '';
  const outcome = await review.analyze({ db, sandboxDir, run: async (o) => ((prompt = o.prompt), answer(RAW)()) }, interviewId);
  assert.equal(outcome.kind, 'ok');
  assert.match(prompt, /\[2\] Соискатель: /);
  assert.match(prompt, /\[1\] Собеседник 1: /);
  assert.doesNotMatch(prompt, /Speaker/);
  const view = review.view(db, interviewId);
  assert.equal(view.state, 'ready');
  assert.deepEqual(view.analysis.questions.map((q) => [q.question, q.qTurn, q.aFrom, q.aTo]), [['О себе', 1, 2, 2], ['Зарплата', null, 6, 6]]);
  assert.deepEqual(view.analysis.mismatches, [{ text: 'Срок', turn: null }]);
  assert.deepEqual([view.questions, view.weak], [2, 1]);
  assert.match(review.describeForAgent(db, view.interviewId === interviewId ? interviews.getInterview(db, interviewId).vacancyId : 0), /Вопрос 1 \[нормально\]: О себе/);

  // Нечитаемый файл прежний транскрипт не трогает.
  assert.throws(() => review.upload(db, interviewId, 'bad.pdf', '%PDF-1.7'), /прежний транскрипт остался/);
  assert.equal(review.brief(db, interviewId).state, 'ready');

  // Смена «кто вы» и новый файл — разбор устарел; имя из шапки резюме узнаётся само.
  assert.equal(review.setMe(db, interviewId, 'Speaker 1').state, 'stale');
  const replaced = review.upload(db, interviewId, 'talk-2.txt', `${text()}\n[09:00] Мария Соколова: Спасибо, до связи.`);
  assert.deepEqual([replaced.state, replaced.me, replaced.fileName], ['stale', 'Alex Demin', 'talk-2.txt']);
});

test('агенту в чат уходят разобранные места разговора, а не весь транскрипт; имён нет', async () => {
  const { db, vacancyId, interviewId } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'review-talk-'));
  let sent = '';
  const ask = async () => {
    await agent.sendMessage({
      db, sandboxDir: dir, dataDir: dir, proximityMapPath: join(dir, 'map.md'), storiesPath: join(dir, 'stories.md'), hirifyKey: async () => null, wake: () => undefined,
      run: async ({ systemPrompt, prompt }) => ((sent = `${systemPrompt}\n${prompt}`), answer({ reply: 'Хорошо.', actions: [] })()),
    }, vacancyId, 'как прошло?');
    return sent;
  };
  review.upload(db, interviewId, 'talk.txt', text());
  const loaded = await ask();
  assert.match(loaded, /транскрипт загружен, разбора нет/);
  for (const [who, said] of DIALOG) for (const part of [who, said]) assert.ok(!loaded.includes(part), `до разбора: ${part}`);

  const { turns } = parseTranscript(text());
  review.saveAnalysis(db, interviewId, review.normalize(RAW, turns)!);
  const reviewed = await ask();
  assert.match(reviewed, /Как спросили \[реплика 1\]: Расскажите о себе/);
  assert.match(reviewed, /Ответ соискателя \[реплики 6–6\]: От четырёх тысяч/);
  for (const n of [3, 5]) assert.ok(!reviewed.includes(turns[n - 1].text), `реплика ${n} в разбор не вошла — агент её не видит`);
  assert.equal(reviewed.split(LONG).length, 2, 'повтор того же ответа в реплике 4 не отправлен');
  assert.doesNotMatch(reviewed, /Мария|Соколова|Demin/);
});

test('говорящие не разделены — об этом сказано и модели, которая разбирает, и агенту в чате', async () => {
  const plain = DIALOG.map(([, said]) => said).join('\n\n');
  for (const [file, diarized] of [[plain, false], [text(), true]] as const) {
    const { db, vacancyId, interviewId } = setup();
    assert.equal(review.upload(db, interviewId, 'talk.txt', file).diarized, diarized);
    let prompt = '';
    await review.analyze({ db, sandboxDir: tmpdir(), run: async (o) => ((prompt = o.prompt), answer(RAW)()) }, interviewId);
    assert.equal(/Говорящие в файле не разделены/.test(prompt), !diarized);
    assert.equal(/Говорящие разделены/.test(prompt), diarized);
    assert.equal(/говорящие в транскрипте не разделены, точность ниже/.test(review.describeForAgent(db, vacancyId)), !diarized);
  }
});

test('длительность и доля речи соискателя посчитаны по транскрипту; кто из говорящих вы, не выбрано — доли нет', () => {
  const { db, interviewId } = setup();
  const said = (size: number) => 'слово '.repeat(size).trim().padEnd(size * 6, '.');
  const file = [['00:10', 'Speaker 1', 10], ['01:00', 'Speaker 2', 30], ['12:00', 'Speaker 1', 10], ['25:10', 'Speaker 2', 30]].map(([at, who, size]) => `[${at}] ${who}: ${said(Number(size))}`).join('\n');
  assert.equal(review.upload(db, interviewId, 'talk.txt', file).state, 'who');
  const shown = () => {
    const { durationSec, myShare } = review.view(db, interviewId);
    return [durationSec, myShare];
  };
  assert.deepEqual(shown(), [1500, null]);
  review.setMe(db, interviewId, 'Speaker 2');
  assert.deepEqual(shown(), [1500, 75]);
  review.setMe(db, interviewId, 'Speaker 1');
  assert.deepEqual(shown(), [1500, 25]);
});

test('лимит и ошибка разбора — в состоянии, с причиной; повтор снимает', async () => {
  const { db, interviewId } = setup();
  const sandboxDir = join(mkdtempSync(join(tmpdir(), 'review-test-')), 'sandbox');
  mkdirSync(sandboxDir);
  review.upload(db, interviewId, 'talk.txt', text());
  assert.equal(review.brief(db, interviewId).state, 'loaded');

  await review.analyze({ db, sandboxDir, run: async () => ({ kind: 'limit', resetAt: null, message: '' }) }, interviewId);
  assert.deepEqual([review.brief(db, interviewId).state, review.brief(db, interviewId).message], ['limit', 'лимит Claude — повторите позже']);

  await review.analyze({ db, sandboxDir, run: async () => ({ kind: 'error', message: 'сбой' }) }, interviewId);
  assert.deepEqual([review.brief(db, interviewId).state, review.brief(db, interviewId).message], ['error', 'сбой']);

  await review.analyze({ db, sandboxDir, run: answer({ ...RAW, questions: [], summary: '' }) }, interviewId);
  assert.equal(review.brief(db, interviewId).message, 'пустой ответ разбора');

  await review.analyze({ db, sandboxDir, run: answer(RAW) }, interviewId);
  assert.equal(review.brief(db, interviewId).state, 'ready');

  // «Разобрать заново» упёрлось в лимит — готовый разбор не прячется.
  await review.analyze({ db, sandboxDir, run: async () => ({ kind: 'limit', resetAt: null, message: '' }) }, interviewId);
  const kept = review.view(db, interviewId);
  assert.deepEqual([kept.state, kept.hasAnalysis, kept.analysis?.questions.length, kept.questions], ['limit', true, 2, 2]);
  assert.match(review.describeForAgent(db, interviews.getInterview(db, interviewId).vacancyId), /Вопрос 1/);
});

test('транскрипт — только у прошедшего интервью', () => {
  const { db, vacancyId } = setup();
  const { id } = interviews.saveInterview(db, { interviewId: null, vacancyId, stage: 'tech', startsAt: new Date(Date.now() + 86_400_000), durationMin: 60, employerTz: 'UTC', link: null, inCalendar: true });
  assert.throws(() => review.upload(db, id, 'talk.txt', text()), /ещё не прошло/);
});
