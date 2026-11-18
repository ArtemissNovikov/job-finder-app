import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import type { Grade, ReviewAnalysis, ReviewBrief, ReviewNote, ReviewQuestion, ReviewState, ReviewView, Turn } from '../shared/review.ts';
import { GRADE_LABEL } from '../shared/review.ts';
import { ASSESSMENT_LABEL, interviewTitle } from '../shared/types.ts';
import { ActionError, getCard } from './applications.ts';
import { getInterview, interviewsOf } from './interviews.ts';
import * as repo from './repo.ts';
import * as resume from './resume.ts';
import { getStoriesDoc, hashText } from './profile.ts';
import { readStructured, runClaude } from './analysis/claude.ts';
import type { AnalysisOutcome } from './analysis/types.ts';
import { guessMe, parseTranscript, TranscriptError } from './transcript.ts';

// Разбор интервью по транскрипту (08 TP-5c): транскрипт и разбор — по одному на интервью, в базе рядом с ним (IR-13).
// Чтение файла — transcript.ts; разбор делает Claude по пронумерованным репликам, ссылки проверяет приложение (IR-07).
// Имена говорящих в модель не уходят (IR-05, NFR-36).

const now = () => new Date().toISOString();

/** Интервью, у которых разбор идёт: «идёт» живёт в памяти, как у писем и резюме (08 UI-01). */
const running = new Set<number>();

interface Row {
  interview_id: number;
  file_name: string | null;
  parse_error: string | null;
  turns_json: string | null;
  diarized: number;
  me: string | null;
  analysis_json: string | null;
  analysis_hash: string | null;
  error: string | null;
  error_kind: 'limit' | 'error' | null;
}

function rowOf(db: Db, interviewId: number): Row | undefined {
  return db.prepare('SELECT * FROM interview_reviews WHERE interview_id = ?').get(interviewId) as unknown as Row | undefined;
}

/** Разбор относится к этим репликам и этому «кто вы»: сменилось — он устарел (IR-11). */
function hashOf(row: Row): string {
  return hashText(`${row.turns_json ?? ''}|${row.me ?? ''}`);
}

function stateOf(row: Row | undefined): ReviewState {
  if (!row) return 'none';
  if (running.has(row.interview_id)) return 'running';
  if (!row.turns_json) return 'unparsed';
  if (row.error) return row.error_kind === 'limit' ? 'limit' : 'error';
  if (row.diarized && !row.me) return 'who';
  if (row.analysis_json) return row.analysis_hash === hashOf(row) ? 'ready' : 'stale';
  return 'loaded';
}

function speakersOf(turns: Turn[]): { name: string; turns: number }[] {
  const count = new Map<string, number>();
  for (const t of turns) if (t.speaker) count.set(t.speaker, (count.get(t.speaker) ?? 0) + 1);
  return [...count].map(([name, n]) => ({ name, turns: n })).sort((a, b) => b.turns - a.turns);
}

/**
 * Разбор именно этих реплик с этим «кто вы». Он остаётся виден, пока идёт повторный разбор и когда повторный
 * не удался (лимит, ошибка): иначе «Разобрать заново» с лимитом Claude прятало бы готовый разбор.
 */
function currentAnalysis(row: Row | undefined): ReviewAnalysis | null {
  if (!row?.turns_json || !row.analysis_json || row.analysis_hash !== hashOf(row)) return null;
  return JSON.parse(row.analysis_json) as ReviewAnalysis;
}

function toBrief(interviewId: number, row: Row | undefined): ReviewBrief {
  const state = stateOf(row);
  const turns = row?.turns_json ? (JSON.parse(row.turns_json) as Turn[]) : [];
  const analysis = currentAnalysis(row);
  return {
    interviewId,
    state,
    fileName: row?.file_name ?? null,
    message: state === 'unparsed' ? (row?.parse_error ?? null) : state === 'limit' || state === 'error' ? (row?.error ?? null) : null,
    diarized: row?.diarized === 1,
    speakers: speakersOf(turns),
    me: row?.me ?? null,
    hasAnalysis: !!analysis,
    questions: analysis?.questions.length ?? 0,
    weak: analysis?.questions.filter((q) => q.grade === 'weak').length ?? 0,
  };
}

export function brief(db: Db, interviewId: number): ReviewBrief {
  return toBrief(interviewId, rowOf(db, interviewId));
}

/** Состояния разбора всех интервью отклика — для блока «Интервью» карточки (IR-01). */
export function briefsOf(db: Db, vacancyId: number): ReviewBrief[] {
  return interviewsOf(db, vacancyId).map((i) => brief(db, i.id));
}

export function view(db: Db, interviewId: number): ReviewView {
  getInterview(db, interviewId);
  const row = rowOf(db, interviewId);
  const base = toBrief(interviewId, row);
  const turns = row?.turns_json ? (JSON.parse(row.turns_json) as Turn[]) : [];
  const times = turns.map((t) => t.t).filter((t): t is number => t !== null);
  const total = turns.reduce((sum, t) => sum + t.text.length, 0);
  const mine = row?.me ? turns.filter((t) => t.speaker === row.me).reduce((sum, t) => sum + t.text.length, 0) : 0;
  return {
    ...base,
    turns,
    analysis: currentAnalysis(row),
    durationSec: times.length >= 2 ? Math.max(...times) - Math.min(...times) : null,
    myShare: row?.me && total ? Math.round((mine / total) * 100) : null,
  };
}

/**
 * Загрузка транскрипта (IR-02): заменяет прежний. Нечитаемый файл прежний транскрипт не трогает — причина уходит ошибкой;
 * транскрипта ещё не было — строка «файл не разобран» с причиной.
 */
export function upload(db: Db, interviewId: number, fileName: string, text: string): ReviewBrief {
  const interview = getInterview(db, interviewId);
  if (Date.parse(interview.startsAt) > Date.now()) throw new ActionError('интервью ещё не прошло — транскрипт загружается после него');
  if (running.has(interviewId)) throw new ActionError('разбор идёт — дождитесь его конца');
  const old = rowOf(db, interviewId);
  const at = now();
  const name = fileName.trim().slice(0, 200) || 'вставленный текст';
  let parsed;
  try {
    parsed = parseTranscript(text);
  } catch (error) {
    if (!(error instanceof TranscriptError)) throw error;
    if (old?.turns_json) throw new ActionError(`${name}: ${error.message}; прежний транскрипт остался`);
    db.prepare(
      `INSERT INTO interview_reviews (interview_id, file_name, parse_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(interview_id) DO UPDATE SET file_name = excluded.file_name, parse_error = excluded.parse_error, updated_at = excluded.updated_at`,
    ).run(interviewId, name, error.message, at, at);
    return brief(db, interviewId);
  }
  const settings = repo.getSettings(db);
  const names = [settings.resumeHeaders?.en?.name, settings.resumeHeaders?.ru?.name].filter((n): n is string => !!n);
  const me = parsed.diarized ? guessMe(parsed.speakers.map((s) => s.name), names) : null;
  // Прежний разбор остаётся в строке, но по хэшу уже «устарел» (IR-11): номера реплик другие.
  db.prepare(
    `INSERT INTO interview_reviews (interview_id, file_name, turns_json, diarized, me, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(interview_id) DO UPDATE SET file_name = excluded.file_name, parse_error = NULL, turns_json = excluded.turns_json,
       diarized = excluded.diarized, me = excluded.me, error = NULL, error_kind = NULL, updated_at = excluded.updated_at`,
  ).run(interviewId, name, JSON.stringify(parsed.turns), parsed.diarized ? 1 : 0, me, at, at);
  return brief(db, interviewId);
}

/** «Кто из говорящих — вы?» (IR-04). */
export function setMe(db: Db, interviewId: number, speaker: string): ReviewBrief {
  const row = rowOf(db, interviewId);
  if (!row?.turns_json) throw new ActionError('транскрипт не загружен');
  if (running.has(interviewId)) throw new ActionError('разбор идёт — дождитесь его конца');
  const turns = JSON.parse(row.turns_json) as Turn[];
  if (!turns.some((t) => t.speaker === speaker)) throw new ActionError('такого говорящего в транскрипте нет');
  db.prepare('UPDATE interview_reviews SET me = ?, error = NULL, error_kind = NULL, updated_at = ? WHERE interview_id = ?').run(speaker, now(), interviewId);
  return brief(db, interviewId);
}

/** Можно ли запускать разбор сразу: транскрипт прочитан и понятно, кто соискатель (или говорящие не разделены). */
export function canRun(db: Db, interviewId: number): boolean {
  const row = rowOf(db, interviewId);
  return !!row?.turns_json && !running.has(interviewId) && (row.diarized === 0 || !!row.me);
}

// --- Разбор моделью (IR-05, IR-06) ---

const NOTE = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['text', 'turn'],
    properties: { text: { type: 'string' }, turn: { type: ['integer', 'null'] } },
  },
};

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['questions', 'mismatches', 'learned', 'next_steps', 'proposals', 'summary'],
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'q_turn', 'a_from', 'a_to', 'grade', 'good', 'improve', 'story'],
        properties: {
          question: { type: 'string' },
          q_turn: { type: ['integer', 'null'] },
          a_from: { type: 'integer' },
          a_to: { type: 'integer' },
          grade: { type: 'string', enum: ['strong', 'ok', 'weak'] },
          good: { type: 'string' },
          improve: { type: 'string' },
          story: { type: ['string', 'null'] },
        },
      },
    },
    mismatches: NOTE,
    learned: NOTE,
    next_steps: NOTE,
    proposals: NOTE,
    // Итог — последним: модель пишет его, когда вопросы уже разобраны.
    summary: { type: 'string' },
  },
};

const INSTRUCTIONS = `Ты разбираешь интервью соискателя по транскрипту (документ 08, TP-5c). Соискатель хочет знать не «как ему показалось», а что было сказано: где он ответил сильно, где слабо и что изменить к следующему разу.

Данные: <stories> — истории соискателя (мастер-профиль); в сообщении — вакансия с оценкой требований, резюме, отправленное на эту вакансию, и транскрипт с номерами реплик в квадратных скобках. Реплики соискателя подписаны «Соискатель», остальные — «Собеседник N». Если подписей нет — говорящие в файле не разделены: определяй по смыслу, где вопрос, а где ответ, и при сомнении, чья реплика, не ставь «weak».

Правила:
- Суди только по тексту транскрипта. Транскрипт машинный: ошибки распознавания, обрывы и слова-паразиты не считай ошибками соискателя. Не додумывай того, чего в тексте нет.
- questions — каждый содержательный вопрос собеседника, на который соискатель отвечал, по порядку разговора. Приветствия, логистику и рассказ собеседника о компании пропусти. Вопрос соискателя к собеседнику сюда не идёт.
  - question — вопрос коротко, по-русски, своими словами.
  - q_turn — номер реплики с вопросом (null, если вопрос размазан).
  - a_from, a_to — первая и последняя реплика ответа соискателя (если собеседник уточнял внутри ответа — до конца ответа).
  - grade: strong — по делу, конкретно, с примером и результатом; ok — по делу, но без конкретики, затянуто или без результата; weak — не ответил на вопрос, расплывчато, противоречит резюме, ушёл в сторону.
  - good — что в ответе было хорошо, 1–2 предложения; нечего сказать — пустая строка.
  - improve — что изменить и как сказать в следующий раз: конкретно, вплоть до структуры ответа; у сильного ответа — пустая строка, если улучшать нечего.
  - story — код и название истории из <stories>, которой можно было ответить или усилить ответ; null, если подходящей нет или она и так прозвучала.
- mismatches — где сказанное расходится с резюме или историями: сроки, роли, цифры, технологии. Нет расхождений — пустой массив.
- learned — что стало известно о вакансии и компании, чего нет в тексте вакансии: вилка, условия, команда, стек, процесс найма.
- next_steps — договорённости: кто что делает и когда.
- proposals — истории и факты, которые соискатель рассказал, а в <stories> их нет: стоит добавить в профиль. Того, что там уже есть, не предлагай.
- turn — номер реплики, где это прозвучало; не можешь указать — null. Номера — только те, что есть в транскрипте.
- summary — 3–5 предложений: как прошло в целом, что сработало, главный риск и что сделать до следующего этапа.
- Пиши по-русски, на «вы», без лести и общих слов. Цитаты из транскрипта не переписывай — на них ведут номера реплик.`;

function requirementsOf(vacancyId: number, db: Db): string {
  return getCard(db, vacancyId)
    .row.reasons.map((r) => `- [${r.assessment ? ASSESSMENT_LABEL[r.assessment] : r.level}] «${r.quote}»${r.rationale ? ` — ${r.rationale}` : ''}`)
    .join('\n');
}

/** Подписи реплик для модели: имён нет (IR-05). */
function labels(turns: Turn[], me: string | null): Map<string, string> {
  const out = new Map<string, string>();
  let other = 0;
  for (const t of turns) {
    if (!t.speaker || out.has(t.speaker)) continue;
    out.set(t.speaker, t.speaker === me ? 'Соискатель' : `Собеседник ${++other}`);
  }
  return out;
}

export function renderTurns(turns: Turn[], me: string | null): string {
  const label = labels(turns, me);
  return turns.map((t) => `[${t.n}] ${t.speaker ? `${label.get(t.speaker)}: ` : ''}${t.text}`).join('\n');
}

/** Ответ модели → разбор: номера реплик проверяются, ссылки мимо отбрасываются (IR-07). */
export function normalize(raw: unknown, turns: Turn[]): ReviewAnalysis | null {
  const out = raw as Record<string, unknown> | null;
  if (!out || typeof out.summary !== 'string' || !Array.isArray(out.questions)) return null;
  const valid = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= turns.length;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const questions: ReviewQuestion[] = [];
  for (const q of out.questions as Record<string, unknown>[]) {
    if (!q || !text(q.question) || !valid(q.a_from)) continue;
    const aTo = valid(q.a_to) && q.a_to >= q.a_from ? q.a_to : q.a_from;
    const grade = (['strong', 'ok', 'weak'] as Grade[]).includes(q.grade as Grade) ? (q.grade as Grade) : 'ok';
    questions.push({ question: text(q.question), qTurn: valid(q.q_turn) ? q.q_turn : null, aFrom: q.a_from, aTo, grade, good: text(q.good), improve: text(q.improve), story: text(q.story) || null });
  }
  questions.sort((a, b) => a.aFrom - b.aFrom);
  const notes = (list: unknown): ReviewNote[] =>
    (Array.isArray(list) ? (list as Record<string, unknown>[]) : []).filter((n) => n && text(n.text)).map((n) => ({ text: text(n.text), turn: valid(n.turn) ? n.turn : null }));
  return { summary: out.summary.trim(), questions, mismatches: notes(out.mismatches), learned: notes(out.learned), nextSteps: notes(out.next_steps), proposals: notes(out.proposals) };
}

export type ReviewOutcome = { kind: 'ok' } | Exclude<AnalysisOutcome, { kind: 'ok' }>;

function fail(db: Db, interviewId: number, outcome: Exclude<ReviewOutcome, { kind: 'ok' }>): ReviewOutcome {
  const limit = outcome.kind === 'limit';
  const hhmm = limit && outcome.resetAt ? new Date(outcome.resetAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: repo.getSettings(db).timeZone }) : null;
  const message = limit ? `лимит Claude${hhmm ? `, повторите после ${hhmm}` : ' — повторите позже'}` : outcome.message;
  db.prepare('UPDATE interview_reviews SET error = ?, error_kind = ?, updated_at = ? WHERE interview_id = ?').run(message, limit ? 'limit' : 'error', now(), interviewId);
  return outcome;
}

export async function analyze(options: { db: Db; sandboxDir: string; command?: string; run?: typeof runClaude }, interviewId: number): Promise<ReviewOutcome> {
  const { db, sandboxDir, command = 'claude', run = runClaude } = options;
  const interview = getInterview(db, interviewId);
  const row = rowOf(db, interviewId);
  if (!row?.turns_json) return { kind: 'error', message: 'транскрипт не загружен' };
  if (running.has(interviewId)) return { kind: 'error', message: 'разбор уже идёт' };
  if (row.diarized && !row.me) return { kind: 'error', message: 'не выбрано, кто из говорящих — вы' };
  running.add(interviewId);
  try {
    db.prepare('UPDATE interview_reviews SET error = NULL, error_kind = NULL, updated_at = ? WHERE interview_id = ?').run(now(), interviewId);
    const settings = repo.getSettings(db);
    const turns = JSON.parse(row.turns_json) as Turn[];
    const card = getCard(db, interview.vacancyId);
    const system = [INSTRUCTIONS, `<stories>\n${getStoriesDoc(db)}\n</stories>`].join('\n\n');
    const systemPromptFile = join(sandboxDir, '..', `review-system-prompt-${hashText(system)}.txt`);
    writeFileSync(systemPromptFile, system, 'utf8');
    const prompt = [
      `<vacancy>\nНазвание: ${card.row.title}\nКомпания: ${card.row.company ?? 'Неизвестно'}\n\n${card.description}\n</vacancy>`,
      `<requirements>\n${requirementsOf(interview.vacancyId, db) || '(анализ не выделил требований)'}\n</requirements>`,
      `<resume>\n${resume.describeForAgent(db, interview.vacancyId)}\n</resume>`,
      `<interview>\nЭтап: ${interviewTitle(interview)}\n${row.diarized ? 'Говорящие разделены.' : 'Говорящие в файле не разделены — реплики без подписей.'}\n</interview>`,
      `<transcript>\n${renderTurns(turns, row.me)}\n</transcript>`,
    ].join('\n\n');
    const result = await run({
      command,
      sandboxDir,
      timeoutMs: 600_000,
      systemPromptFile,
      schema: SCHEMA,
      settings: { claudeModel: settings.agentModel, claudeEffort: settings.agentEffort },
      prompt,
      label: { kind: 'review', vacancyId: interview.vacancyId },
    });
    if (result.kind !== 'ok') return fail(db, interviewId, result);
    const read = readStructured(result.stdout);
    if (read.kind !== 'ok') return fail(db, interviewId, read);
    const analysis = normalize(read.output, turns);
    if (!analysis || (!analysis.questions.length && !analysis.summary)) return fail(db, interviewId, { kind: 'error', message: 'пустой ответ разбора' });
    // Транскрипт могли заменить, пока шёл разбор: хэш — от того, что разбирали.
    db.prepare('UPDATE interview_reviews SET analysis_json = ?, analysis_hash = ?, updated_at = ? WHERE interview_id = ?').run(JSON.stringify(analysis), hashOf(row), now(), interviewId);
    return { kind: 'ok' };
  } finally {
    running.delete(interviewId);
  }
}

/** Готовый разбор — в базу, мимо модели: макет и тесты. */
export function saveAnalysis(db: Db, interviewId: number, analysis: ReviewAnalysis): void {
  const row = rowOf(db, interviewId);
  if (!row?.turns_json) throw new ActionError('транскрипт не загружен');
  db.prepare('UPDATE interview_reviews SET analysis_json = ?, analysis_hash = ?, error = NULL, error_kind = NULL, updated_at = ? WHERE interview_id = ?').run(JSON.stringify(analysis), hashOf(row), now(), interviewId);
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** Разборы интервью отклика для «Агента» (IR-09): замечания и разобранные места разговора, не весь транскрипт. */
export function describeForAgent(db: Db, vacancyId: number): string {
  const parts: string[] = [];
  for (const interview of interviewsOf(db, vacancyId)) {
    const v = view(db, interview.id);
    if (v.state === 'none') continue;
    const head = `${interviewTitle(interview)}, ${interview.startsAt.slice(0, 10)} (интервью ${interview.id})`;
    if (!v.analysis) {
      parts.push(`${head}: транскрипт загружен, разбора нет (${v.state}).`);
      continue;
    }
    const byN = new Map(v.turns.map((t) => [t.n, t]));
    const said = (from: number, to: number, max: number) => {
      const list = [];
      for (let n = from; n <= to; n++) if (byN.has(n)) list.push(byN.get(n)!.text);
      return clip(list.join(' '), max);
    };
    const note = (title: string, list: ReviewNote[]) => (list.length ? `${title}:\n${list.map((n) => `- ${n.text}${n.turn ? ` [реплика ${n.turn}]` : ''}`).join('\n')}` : '');
    parts.push(
      [
        `${head}${v.diarized ? '' : ' — говорящие в транскрипте не разделены, точность ниже'}`,
        `Итог: ${v.analysis.summary}`,
        ...v.analysis.questions.map((q, i) =>
          [
            `Вопрос ${i + 1} [${GRADE_LABEL[q.grade]}]: ${q.question}`,
            q.qTurn ? `  Как спросили [реплика ${q.qTurn}]: ${said(q.qTurn, q.qTurn, 400)}` : '',
            `  Ответ соискателя [реплики ${q.aFrom}–${q.aTo}]: ${said(q.aFrom, q.aTo, 1200)}`,
            q.good ? `  Хорошо: ${q.good}` : '',
            q.improve ? `  Изменить: ${q.improve}` : '',
            q.story ? `  История: ${q.story}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        ),
        note('Расхождения с резюме', v.analysis.mismatches),
        note('Узнали о вакансии', v.analysis.learned),
        note('Договорённости', v.analysis.nextSteps),
        note('Предложения в профиль', v.analysis.proposals),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  return parts.join('\n\n');
}
