import type { Db } from './db.ts';
import type { ReviewAnalysis, ReviewBrief, ReviewNote, ReviewQuestion, ReviewState, ReviewView, Turn } from '../shared/review.ts';
import { GRADE_LABEL } from '../shared/review.ts';
import * as read from '../shared/read.ts';
import { ASSESSMENT_LABEL, interviewTitle } from '../shared/types.ts';
import { isoDate } from '../shared/time.ts';
import { ActionError, getCard } from './applications.ts';
import { getInterview } from './interviews.ts';
import * as repo from './repo.ts';
import type { StoredReview } from './repo.ts';
import * as resume from './resume.ts';
import { getStoriesDoc, hashText } from './profile.ts';
import { readStructured, runClaude } from './analysis/claude.ts';
import type { AnalysisOutcome } from './analysis/types.ts';
import { guessMe, parseTranscript, TranscriptError } from './transcript.ts';

const running = new Set<number>();

/** Разбор относится к этим репликам и этому «кто вы»: сменилось — он устарел (IR-11). */
function hashOf(row: StoredReview): string {
  return hashText(`${row.turnsText}|${row.me ?? ''}`);
}

function stateOf(row: StoredReview | null): ReviewState {
  if (!row) return 'none';
  if (running.has(row.interviewId)) return 'running';
  if (!row.turns) return 'unparsed';
  if (row.error) return row.errorKind === 'limit' ? 'limit' : 'error';
  if (row.diarized && !row.me) return 'who';
  if (row.analysis) return row.analysisHash === hashOf(row) ? 'ready' : 'stale';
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
function currentAnalysis(row: StoredReview | null): ReviewAnalysis | null {
  return row?.turns && row.analysisHash === hashOf(row) ? row.analysis : null;
}

function toBrief(interviewId: number, row: StoredReview | null): ReviewBrief {
  const state = stateOf(row);
  const analysis = currentAnalysis(row);
  return {
    interviewId,
    state,
    fileName: row?.fileName ?? null,
    message: state === 'unparsed' ? (row?.parseError ?? null) : state === 'limit' || state === 'error' ? (row?.error ?? null) : null,
    diarized: row?.diarized ?? false,
    speakers: speakersOf(row?.turns ?? []),
    me: row?.me ?? null,
    hasAnalysis: !!analysis,
    questions: analysis?.questions.length ?? 0,
    weak: analysis?.questions.filter((q) => q.grade === 'weak').length ?? 0,
  };
}

export function brief(db: Db, interviewId: number): ReviewBrief {
  return toBrief(interviewId, repo.findReview(db, interviewId));
}

export function briefsOf(db: Db, vacancyId: number): ReviewBrief[] {
  return repo.interviewsOf(db, vacancyId).map((i) => brief(db, i.id));
}

export function view(db: Db, interviewId: number): ReviewView {
  getInterview(db, interviewId);
  const row = repo.findReview(db, interviewId);
  const base = toBrief(interviewId, row);
  const turns = row?.turns ?? [];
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
  const name = fileName.trim().slice(0, 200) || 'вставленный текст';
  let parsed;
  try {
    parsed = parseTranscript(text);
  } catch (error) {
    if (!(error instanceof TranscriptError)) throw error;
    if (repo.findReview(db, interviewId)?.turns) throw new ActionError(`${name}: ${error.message}; прежний транскрипт остался`);
    repo.saveTranscriptError(db, interviewId, name, error.message);
    return brief(db, interviewId);
  }
  const settings = repo.getSettings(db);
  const names = [settings.resumeHeaders?.en?.name, settings.resumeHeaders?.ru?.name].filter((n): n is string => !!n);
  const me = parsed.diarized ? guessMe(parsed.speakers.map((s) => s.name), names) : null;
  repo.saveTranscript(db, interviewId, { fileName: name, turns: parsed.turns, diarized: parsed.diarized, me });
  return brief(db, interviewId);
}

export function setMe(db: Db, interviewId: number, speaker: string): ReviewBrief {
  const turns = repo.findReview(db, interviewId)?.turns;
  if (!turns) throw new ActionError('транскрипт не загружен');
  if (running.has(interviewId)) throw new ActionError('разбор идёт — дождитесь его конца');
  if (!turns.some((t) => t.speaker === speaker)) throw new ActionError('такого говорящего в транскрипте нет');
  repo.saveSpeaker(db, interviewId, speaker);
  return brief(db, interviewId);
}

export function canRun(db: Db, interviewId: number): boolean {
  const row = repo.findReview(db, interviewId);
  return !!row?.turns && !running.has(interviewId) && (!row.diarized || !!row.me);
}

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
          grade: { type: 'string', enum: repo.GRADES },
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
  if (!read.isRecord(raw) || typeof raw.summary !== 'string' || !Array.isArray(raw.questions)) return null;
  const text = (v: unknown) => read.text(v).trim();
  const turnOf = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= turns.length ? v : null);
  const questions = read.readable(raw.questions, (item): ReviewQuestion | null => {
    const q = read.record(item);
    const question = text(q.question);
    const aFrom = turnOf(q.a_from);
    if (!question || aFrom === null) return null;
    const aTo = Math.max(aFrom, turnOf(q.a_to) ?? aFrom);
    return { question, qTurn: turnOf(q.q_turn), aFrom, aTo, grade: read.oneOf(repo.GRADES, q.grade) ?? 'ok', good: text(q.good), improve: text(q.improve), story: text(q.story) || null };
  });
  questions.sort((a, b) => a.aFrom - b.aFrom);
  const notes = (list: unknown): ReviewNote[] =>
    read.readable(list, (item) => {
      const n = read.record(item);
      return text(n.text) ? { text: text(n.text), turn: turnOf(n.turn) } : null;
    });
  return { summary: raw.summary.trim(), questions, mismatches: notes(raw.mismatches), learned: notes(raw.learned), nextSteps: notes(raw.next_steps), proposals: notes(raw.proposals) };
}

export type ReviewOutcome = { kind: 'ok' } | Exclude<AnalysisOutcome, { kind: 'ok' }>;

function fail(db: Db, interviewId: number, outcome: Exclude<ReviewOutcome, { kind: 'ok' }>): ReviewOutcome {
  const limit = outcome.kind === 'limit';
  const hhmm = limit && outcome.resetAt ? new Date(outcome.resetAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: repo.getSettings(db).timeZone }) : null;
  const message = limit ? `лимит Claude${hhmm ? `, повторите после ${hhmm}` : ' — повторите позже'}` : outcome.message;
  repo.saveReviewError(db, interviewId, { message, kind: outcome.kind });
  return outcome;
}

export async function analyze(options: { db: Db; sandboxDir: string; command?: string; run?: typeof runClaude }, interviewId: number): Promise<ReviewOutcome> {
  const { db, sandboxDir, command = 'claude', run = runClaude } = options;
  const interview = getInterview(db, interviewId);
  const row = repo.findReview(db, interviewId);
  if (!row?.turns) return { kind: 'error', message: 'транскрипт не загружен' };
  if (running.has(interviewId)) return { kind: 'error', message: 'разбор уже идёт' };
  if (row.diarized && !row.me) return { kind: 'error', message: 'не выбрано, кто из говорящих — вы' };
  running.add(interviewId);
  try {
    repo.saveReviewError(db, interviewId, null);
    const settings = repo.getSettings(db);
    const card = getCard(db, interview.vacancyId);
    const system = [INSTRUCTIONS, `<stories>\n${getStoriesDoc(db)}\n</stories>`].join('\n\n');
    const prompt = [
      `<vacancy>\nНазвание: ${card.row.title}\nКомпания: ${card.row.company ?? 'Неизвестно'}\n\n${card.description}\n</vacancy>`,
      `<requirements>\n${requirementsOf(interview.vacancyId, db) || '(анализ не выделил требований)'}\n</requirements>`,
      `<resume>\n${resume.describeForAgent(db, interview.vacancyId)}\n</resume>`,
      `<interview>\nЭтап: ${interviewTitle(interview)}\n${row.diarized ? 'Говорящие разделены.' : 'Говорящие в файле не разделены — реплики без подписей.'}\n</interview>`,
      `<transcript>\n${renderTurns(row.turns, row.me)}\n</transcript>`,
    ].join('\n\n');
    const result = await run({
      command,
      sandboxDir,
      timeoutMs: 600_000,
      systemPrompt: system,
      schema: SCHEMA,
      settings: { claudeModel: settings.agentModel, claudeEffort: settings.agentEffort },
      prompt,
      label: { kind: 'review', vacancyId: interview.vacancyId },
    });
    if (result.kind !== 'ok') return fail(db, interviewId, result);
    const answer = readStructured(result.stdout);
    if (answer.kind !== 'ok') return fail(db, interviewId, answer);
    const analysis = normalize(answer.output, row.turns);
    if (!analysis || (!analysis.questions.length && !analysis.summary)) return fail(db, interviewId, { kind: 'error', message: 'пустой ответ разбора' });
    repo.saveReviewResult(db, interviewId, analysis, hashOf(row));
    return { kind: 'ok' };
  } finally {
    running.delete(interviewId);
  }
}

export function saveAnalysis(db: Db, interviewId: number, analysis: ReviewAnalysis): void {
  const row = repo.findReview(db, interviewId);
  if (!row?.turns) throw new ActionError('транскрипт не загружен');
  repo.saveReviewResult(db, interviewId, analysis, hashOf(row));
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

export function describeForAgent(db: Db, vacancyId: number): string {
  const parts: string[] = [];
  const tz = repo.getSettings(db).timeZone;
  for (const interview of repo.interviewsOf(db, vacancyId)) {
    const v = view(db, interview.id);
    if (v.state === 'none') continue;
    const head = `${interviewTitle(interview)}, ${isoDate(new Date(interview.startsAt), tz)} (интервью ${interview.id})`;
    if (!v.analysis) {
      parts.push(`${head}: транскрипт загружен, разбора нет (${v.state}).`);
      continue;
    }
    const said = (from: number, to: number, max: number) =>
      clip(v.turns.filter((t) => t.n >= from && t.n <= to).map((t) => t.text).join(' '), max);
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
