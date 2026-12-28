import { Component, useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Reason, TaskKind, VacancyRow, VacancyStatus, Verdict, WorkKind } from '../shared/types.ts';
import { STATUS_LABEL, VERDICT_LABEL } from '../shared/types.ts';
import { daysSince, shortTime } from '../shared/time.ts';
import { oneOf, record } from '../shared/read.ts';
import { api } from './api.ts';

export const MOD = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

export function keysOf<K extends string>(table: Record<K, unknown>): K[] {
  const keys: K[] = [];
  for (const key in table) keys.push(key);
  return keys;
}

export function VerdictBadge({ verdict, error }: { verdict: Verdict | null; error: string | null }) {
  if (!verdict) {
    return (
      <span className="badge error" title={error ?? undefined}>
        ошибка анализа
      </span>
    );
  }
  return <span className={`badge ${verdict}`}>{VERDICT_LABEL[verdict]}</span>;
}

export function StatusBadge({ status }: { status: VacancyStatus }) {
  return <span className={`status-badge status-${status}`}>{STATUS_LABEL[status]}</span>;
}

const WORKING_LABEL: Record<TaskKind, string> = { message: 'пишется письмо…', contacts: 'ищу контакты…', resume: 'собирается резюме…', review: 'разбирается интервью…' };
const READY_LABEL: Record<TaskKind, string> = { message: 'письмо готово', contacts: 'контакты найдены', resume: 'резюме готово', review: 'разбор интервью готов' };

const WORK_NAME: Record<WorkKind, string> = { message: 'письмо', contacts: 'поиск контактов', resume: 'резюме', review: 'разбор интервью', agent: 'ответ агента' };
export const workNames = (kinds: WorkKind[]) => kinds.map((k) => WORK_NAME[k]).join(', ');

export function isUnseen(row: VacancyRow): boolean {
  return !row.seen && (row.status === 'to_decide' || (row.status === 'rejected' && row.statusOwner === 'system'));
}

export function rowStripe(row: VacancyRow): { className: string; title?: string } {
  if (row.working.length) return { className: 'stripe working', title: WORKING_LABEL[row.working[0]] };
  if (row.ready) return { className: 'stripe ready', title: READY_LABEL[row.ready] };
  if (isUnseen(row)) return { className: 'stripe unseen', title: 'Не просмотрено' };
  return { className: 'stripe' };
}

export const statusSet = (row: { title: string }, status: VacancyStatus) => `Статус «${STATUS_LABEL[status]}»: ${row.title}`;

export function disagreeText(verdict: Verdict | null): string {
  return verdict ? `Не согласен с вердиктом «${VERDICT_LABEL[verdict]}». ` : 'Не согласен с разбором. ';
}

const SOURCE_LABEL: Record<string, string> = { hirify: 'hirify', linkedin: 'LinkedIn', 'linkedin-posts': 'LinkedIn · пост', demo: 'демо' };
export function sourceLabel(id: string): string {
  return SOURCE_LABEL[id] ?? id;
}
export function sourceGroup(id: string): string {
  return sourceLabel(id).split(' · ')[0];
}

export function RowTask({ row }: { row: VacancyRow }) {
  if (row.working.length) return <div className="row-task working">{row.working.map((k) => WORKING_LABEL[k]).join(' · ')}</div>;
  if (row.ready) return <div className="row-task ready">{READY_LABEL[row.ready]}</div>;
  if (row.interrupted.length) return <div className="row-task warn-text">прервано: {workNames(row.interrupted)}</div>;
  return null;
}

export function Interrupted({ row, onForget }: { row: VacancyRow; onForget: () => void }) {
  if (!row.interrupted.length) return null;
  return (
    <p className="banner warn">
      Приложение закрыли, и осталось не закончено: {workNames(row.interrupted)}. Само не повторится — запустите снова ·{' '}
      <button className="link" onClick={() => api.forgetInterrupted(row.id).then(onForget)}>
        Понятно
      </button>
    </p>
  );
}

export function FoundInFile({ kept, found, onTake }: { kept: string | undefined; found: string; onTake: () => void }) {
  if (!kept || !found || kept === found) return null;
  return (
    <span className="onb-other small muted">
      Вписано вами. В новом файле найдено другое: <b>{found}</b>
      <button type="button" onClick={onTake}>
        Взять это
      </button>
      <span>из текста резюме уберутся оба</span>
    </span>
  );
}

export type Theme = 'dark' | 'light';

export function savedTheme(): Theme {
  try {
    return localStorage.getItem('jf-theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem('jf-theme', theme);
  } catch {}
}

export function levelToAssessment(r: Reason): NonNullable<Reason['assessment']> {
  return r.level === 'covered' ? 'covered' : r.level === 'refusal' ? 'condition' : 'near';
}

export function mainReason(row: VacancyRow): string {
  const worst = row.verdict === 'no' ? 'refusal' : row.verdict === 'caveats' ? 'caveat' : 'covered';
  const reason = row.reasons.find((r) => r.level === worst) ?? row.reasons[0];
  return reason ? (reason.rationale ?? reason.requirement) : '—';
}

export function notes(row: VacancyRow): string {
  const parts: string[] = [];
  if (row.analysisError) parts.push(row.analysisError);
  if (row.reasons.some((r) => r.needsCaveat)) parts.push('нужна оговорка');
  if (row.copies > 0) parts.push(`копий: ${row.copies}`);
  return parts.join(' · ') || '—';
}

export const formatTime = (iso: string): string => shortTime(new Date(iso));

export function daysAgo(iso: string | null): string {
  if (!iso) return '—';
  const days = daysSince(iso);
  if (days <= 0) return 'сегодня';
  if (days === 1) return 'вчера';
  return `${days} дн. назад`;
}

export function useLoaded<T>(what: string, load: () => Promise<T>, version: string | number) {
  const [data, setData] = useState<T | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let alive = true;
    load().then(
      (next) => alive && (setData(next), setWhy(null)),
      (e: unknown) => alive && setWhy(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      alive = false;
    };
  }, [version, again]);
  const reload = useCallback(() => setAgain((n) => n + 1), []);
  useBack(reload);
  const failed = why !== null && (
    <p className="warn-text load-failed">
      Не загрузилось — «{what}»: {why}.{data !== null && ' Ниже — прежние данные.'}{' '}
      <button className="link" onClick={reload}>
        Повторить
      </button>
    </p>
  );
  return { data, setData, failed, reload };
}

const SECOND_CLICK_MS = 600;
const SAME_SPOT_PX = 10;
const clicked = { x: 0, y: 0, byMouse: false };
const done = { x: 0, y: 0, at: -SECOND_CLICK_MS };
window.addEventListener('click', (e) => Object.assign(clicked, { x: e.clientX, y: e.clientY, byMouse: e.detail > 0 }), true);
const isSecondClick = () => clicked.byMouse && performance.now() - done.at < SECOND_CLICK_MS && Math.hypot(clicked.x - done.x, clicked.y - done.y) < SAME_SPOT_PX;

export function useOnce(): [boolean, (action: () => Promise<unknown>) => Promise<void>] {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const once = async (action: () => Promise<unknown>) => {
    if (running.current || isSecondClick()) return;
    const spot = { ...clicked };
    running.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      Object.assign(done, spot, { at: performance.now() });
      running.current = false;
      setBusy(false);
    }
  };
  return [busy, once];
}

export function useBack(load: () => unknown): void {
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    const onBack = () => void latest.current();
    window.addEventListener('jf-back', onBack);
    return () => window.removeEventListener('jf-back', onBack);
  }, []);
}

export function useFailure(place: string) {
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  const fail = (e: unknown) => {
    const why = e instanceof Error ? e.message : String(e);
    if (!alive.current) throw new Error(`${place} — ${why}`);
    setError(why);
  };
  return { error, setError, fail, alive };
}

export interface ToastData {
  text: string;
  undo?: () => Promise<void>;
}

export function Toast({ toast, onClose }: { toast: ToastData | null; onClose: (toast: ToastData) => void }) {
  const [, once] = useOnce();
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => onClose(toast), 8000);
    return () => clearTimeout(timer);
  }, [toast, onClose]);
  if (!toast) return null;
  const { undo } = toast;
  return (
    <div className="toast">
      <span>{toast.text}</span>
      {undo && (
        <button
          className="quiet"
          onClick={() =>
            once(async () => {
              await undo();
              onClose(toast);
            })
          }
        >
          Отменить
        </button>
      )}
      <button className="quiet" onClick={() => onClose(toast)} aria-label="Закрыть">
        ✕
      </button>
    </div>
  );
}

export type SortDir = 'asc' | 'desc';
export interface SortState<K extends string> {
  key: K;
  dir: SortDir;
}

export interface SortColumn<R> {
  value: (row: R) => number | string | null;
  first: SortDir;
}

export function useSort<K extends string>(storageKey: string, columns: Record<K, unknown>) {
  const [sort, setSort] = useState<SortState<K> | null>(() => {
    try {
      const saved = record(JSON.parse(localStorage.getItem(storageKey) ?? 'null'));
      const key = oneOf(keysOf(columns), saved.key);
      const dir = oneOf<SortDir>(['asc', 'desc'], saved.dir);
      return key && dir ? { key, dir } : null;
    } catch {
      return null;
    }
  });
  const toggle = (key: K, first: SortDir) => {
    const next: SortState<K> | null =
      sort?.key !== key ? { key, dir: first } : sort.dir === first ? { key, dir: first === 'asc' ? 'desc' : 'asc' } : null;
    setSort(next);
    try {
      if (next) localStorage.setItem(storageKey, JSON.stringify(next));
      else localStorage.removeItem(storageKey);
    } catch {}
  };
  return [sort, toggle] as const;
}

export function sortRows<R, K extends string>(rows: R[], sort: SortState<K> | null, columns: Record<K, SortColumn<R>>): R[] {
  if (!sort) return rows;
  const { value } = columns[sort.key];
  const sign = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return x < y ? -sign : x > y ? sign : 0;
  });
}

export function SortHeader<K extends string>(props: {
  id: K;
  first: SortDir;
  sort: SortState<K> | null;
  onSort: (key: K, first: SortDir) => void;
  children: ReactNode;
}) {
  const active = props.sort?.key === props.id ? props.sort.dir : null;
  return (
    <th
      className={active ? 'sortable sorted' : 'sortable'}
      aria-sort={active === 'asc' ? 'ascending' : active === 'desc' ? 'descending' : undefined}
      onClick={() => props.onSort(props.id, props.first)}
    >
      {props.children}
      <span className="sort-arrow">{active === 'asc' ? '▲' : active === 'desc' ? '▼' : ''}</span>
    </th>
  );
}

export class TabGuard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="tab-error">
        <b>Вкладка не открылась.</b> Если приложение недавно обновлялось — перезапустите его: интерфейс мог обновиться раньше сервера.
        <pre>{this.state.error.message}</pre>
        <button onClick={() => this.setState({ error: null })}>Попробовать ещё раз</button>
      </div>
    );
  }
}
