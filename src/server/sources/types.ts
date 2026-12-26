import type { Filter } from '../../shared/filters.ts';
import type { LinkedinState } from '../../shared/types.ts';

// Интерфейс модуля источника (NFR-13, C-08): каждый источник — отдельный модуль,
// новый подключается добавлением в реестр, без правки сборщика.

export interface RawPublication {
  externalId: string;
  url: string;
  title: string;
  company: string | null;
  description: string;
  publishedAt: string | null;
  hints?: Record<string, unknown> | null;
}

export interface TitleCard {
  externalId: string;
  title: string;
  company: string | null;
  url: string | null;
}

export interface FetchContext {
  isKnown(externalId: string): boolean;
  isSeen(externalId: string): boolean;
  markSeen(externalIds: string[]): void;
  firstRun: boolean;
  /**
   * Отбор по названию (06 раздел 1): какие из новых карточек читать. `limit` — сколько текстов источник прочитает за
   * проверку: отбор идёт от начала списка, пока взятых не наберётся на лимит (TR-04). Возвращает взятые в том же порядке;
   * отсеянные сборщик сам помечает виденными и кладёт в список «по названию». Отбор не прошёл — исключение:
   * источник в эту проверку ничего не читает (TR-07).
   */
  screenTitles(cards: TitleCard[], limit: number): Promise<TitleCard[]>;
  restoredCards(): TitleCard[];
}

/** Выдача одного фильтра карточками — для проверки фильтров (25 UC-16): без чтения страниц вакансий и без записи в базу. */
export type FilterPreview =
  | { cards: TitleCard[]; truncated: boolean }
  | { error: string };

export interface SourceModule {
  id: string;
  name: string;
  /** Новые публикации источника. Ошибка — исключение: сборщик изолирует её (NFR-08). */
  fetch(context: FetchContext): Promise<RawPublication[]>;
  prefilter?: boolean;
  needsLogin?(): boolean;
  /** Вход в окне приложения — у LinkedIn. */
  state?(): LinkedinState;
  openLoginWindow?(onLoggedIn: () => void): Promise<void>;
  probe?(): Promise<string>;
  /**
   * Проверка фильтров (25 UC-16): выдача каждого фильтра карточками — без страниц вакансий, без «виденных». По каждому
   * фильтру зовётся `emit` — с карточками или с причиной сбоя этого фильтра. Источник остановился целиком (нет входа,
   * отклонён ключ) — исключение: по остальным фильтрам выдачи нет.
   */
  preview?(filters: Filter[], emit: (filterId: string, preview: FilterPreview) => void): Promise<void>;
}
