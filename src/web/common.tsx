import { Component, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { Reason, TaskKind, VacancyRow, VacancyStatus, Verdict } from '../shared/types.ts';
import { STATUS_LABEL, VERDICT_LABEL } from '../shared/types.ts';
import { daysSince } from '../shared/time.ts';

// Общие мелочи интерфейса: бейджи, даты, загрузка списков.

/** Клавиша-модификатор в подсказках: на Mac — ⌘, иначе Ctrl+ (20, срез 8). */
export const MOD = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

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

/**
 * Огонёк строки списка (08 UI-01): идёт задача — жёлтое кольцо, готово — зелёная точка до открытия вакансии,
 * иначе синяя точка непросмотренной «К решению».
 */
/** Не просмотрено и ждёт соискателя: «Входящие» и отсеянные системой (08 BR-06); «Отсеяно вами» — нет. */
export function isUnseen(row: VacancyRow): boolean {
  return !row.seen && (row.status === 'to_decide' || (row.status === 'rejected' && row.statusOwner === 'system'));
}

/** Полоса слева у строки — огонёк (08 UI-01, UX-21): задача идёт, готово до открытия, не просмотрено. Вердикт — бейдж. */
export function rowStripe(row: VacancyRow): { className: string; title?: string } {
  if (row.working.length) return { className: 'stripe working', title: WORKING_LABEL[row.working[0]] };
  if (row.ready) return { className: 'stripe ready', title: READY_LABEL[row.ready] };
  if (isUnseen(row)) return { className: 'stripe unseen', title: 'Не просмотрено' };
  return { className: 'stripe' };
}

/** Первая строка чата при «Не согласен» — в карточке и в строке «Отсеянных» (08 BR-06, BR-09). */
export function disagreeText(verdict: Verdict | null): string {
  return verdict ? `Не согласен с вердиктом «${VERDICT_LABEL[verdict]}». ` : 'Не согласен с разбором. ';
}

/** Человеческое имя источника в строке (08 UX-21). */
const SOURCE_LABEL: Record<string, string> = { hirify: 'hirify', linkedin: 'LinkedIn', 'linkedin-posts': 'LinkedIn · пост', demo: 'демо' };
export function sourceLabel(id: string): string {
  return SOURCE_LABEL[id] ?? id;
}
/** Группа источника для фильтра (08 UX-22): посты LinkedIn — в группе LinkedIn. */
export function sourceGroup(id: string): string {
  return sourceLabel(id).split(' · ')[0];
}

/** Подпись под строкой: что идёт или что готово. */
export function RowTask({ row }: { row: VacancyRow }) {
  if (row.working.length) return <div className="row-task working">{row.working.map((k) => WORKING_LABEL[k]).join(' · ')}</div>;
  if (row.ready) return <div className="row-task ready">{READY_LABEL[row.ready]}</div>;
  return null;
}

/** Тема оформления (08 UI-03): тёмная по умолчанию; выбор хранится в браузере — это удобство, а не данные. */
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
  } catch {
    // хранилище недоступно — тема действует до перезагрузки
  }
}

/** Ответ заглушки — без оценки близости: выводим её из уровня. */
export function levelToAssessment(r: Reason): NonNullable<Reason['assessment']> {
  return r.level === 'covered' ? 'covered' : r.level === 'refusal' ? 'condition' : 'near';
}

export function mainReason(row: VacancyRow): string {
  // Причина строки — та, что определила вердикт: отказ у «Не подходит», оговорка у «Подходит с оговорками».
  const worst = row.verdict === 'no' ? 'refusal' : row.verdict === 'caveats' ? 'caveat' : 'covered';
  const reason = row.reasons.find((r) => r.level === worst) ?? row.reasons[0];
  return reason ? (reason.rationale ?? reason.requirement) : '—';
}

/** «Внимание» во «Входящих»: только то, что требует действия (08, раздел 3). */
export function notes(row: VacancyRow): string {
  const parts: string[] = [];
  if (row.analysisError) parts.push(row.analysisError);
  if (row.reasons.some((r) => r.needsCaveat)) parts.push('нужна оговорка');
  if (row.copies > 0) parts.push(`копий: ${row.copies}`);
  return parts.join(' · ') || '—';
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  const sameDay = date.toDateString() === new Date().toDateString();
  return date.toLocaleString('ru-RU', sameDay ? { hour: '2-digit', minute: '2-digit' } : { dateStyle: 'short', timeStyle: 'short' });
}

export function daysAgo(iso: string | null): string {
  if (!iso) return '—';
  const days = daysSince(iso);
  if (days <= 0) return 'сегодня';
  if (days === 1) return 'вчера';
  return `${days} дн. назад`;
}

/** Список, который перезагружается при смене `version`. */
export function useList<T>(load: () => Promise<T[]>, version: string): T[] | null {
  const [rows, setRows] = useState<T[] | null>(null);
  useEffect(() => {
    let alive = true;
    load().then((data) => alive && setRows(data));
    return () => {
      alive = false;
    };
  }, [version]);
  return rows;
}

/** Всплывающее сообщение после действия; «Отменить» — если действие можно откатить (08, раздел 3). */
export interface ToastData {
  text: string;
  undo?: () => Promise<void>;
}

export function Toast({ toast, onClose }: { toast: ToastData | null; onClose: () => void }) {
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(onClose, 8000);
    return () => clearTimeout(timer);
  }, [toast, onClose]);
  if (!toast) return null;
  return (
    <div className="toast">
      <span>{toast.text}</span>
      {toast.undo && (
        <button
          className="quiet"
          onClick={async () => {
            await toast.undo!();
            onClose();
          }}
        >
          Отменить
        </button>
      )}
      <button className="quiet" onClick={onClose} aria-label="Закрыть">
        ✕
      </button>
    </div>
  );
}

// ---------- Сортировка по колонкам (08 UX-20) ----------

export type SortDir = 'asc' | 'desc';
export interface SortState<K extends string> {
  key: K;
  dir: SortDir;
}

/** Колонка: значение для сравнения (null — всегда внизу) и направление первого щелчка. */
export interface SortColumn<R> {
  value: (row: R) => number | string | null;
  first: SortDir;
}

/** Выбранная сортировка вкладки; запоминается в браузере (как тема). */
export function useSort<K extends string>(storageKey: string, columns: Record<K, unknown>) {
  const [sort, setSort] = useState<SortState<K> | null>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as SortState<K> | null;
      return saved && saved.key in columns && (saved.dir === 'asc' || saved.dir === 'desc') ? saved : null;
    } catch {
      return null;
    }
  });
  /** Щелчок по заголовку: сортировка → обратный порядок → порядок по умолчанию. */
  const toggle = (key: K, first: SortDir) => {
    const next: SortState<K> | null =
      sort?.key !== key ? { key, dir: first } : sort.dir === first ? { key, dir: first === 'asc' ? 'desc' : 'asc' } : null;
    setSort(next);
    try {
      if (next) localStorage.setItem(storageKey, JSON.stringify(next));
      else localStorage.removeItem(storageKey);
    } catch {
      // браузер без хранилища — сортировка просто не запомнится
    }
  };
  return [sort, toggle] as const;
}

/** Сортировка устойчивая: при равенстве остаётся порядок по умолчанию, пустые значения — внизу. */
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

// Ошибка отрисовки вкладки не гасит всё приложение: вкладка показывает ошибку, остальное работает.
// Частая причина — интерфейс новее сервера (сборка общая с макетом): сервер надо перезапустить.
export class TabGuard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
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
