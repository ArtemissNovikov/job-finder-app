// Интерфейс модуля источника (NFR-13, C-08): каждый источник — отдельный модуль,
// новый подключается добавлением в реестр, без правки сборщика.

export interface RawPublication {
  /** ID вакансии в источнике — для D-0. */
  externalId: string;
  url: string;
  title: string;
  company: string | null;
  description: string;
  publishedAt: string | null;
  /** Структурные поля источника — подсказки агенту анализа (ADR 0004). */
  hints?: Record<string, unknown> | null;
  /** Отсеяна по правилу без анализа (06 TR-01, TR-02): сразу в «Отсеянные · по правилу» с причиной. */
  ruleRejection?: { requirement: string; quote: string } | null;
}

export interface FetchContext {
  /** Публикация уже в реестре (D-0) — модуль может не читать её полный текст и не тратить лимит источника. */
  isKnown(externalId: string): boolean;
  /** Источник уже видел этот ID в выдаче (DS-06): в анализ идут только невиденные. */
  isSeen(externalId: string): boolean;
  /** Запомнить ID как виденные — без анализа. */
  markSeen(externalIds: string[]): void;
  /** Первая проверка источника: всё, что уже лежит в выдаче, — базовая линия (DS-06). */
  firstRun: boolean;
}

export interface SourceModule {
  id: string;
  name: string;
  /** Новые публикации по списку целевых названий. Ошибка — исключение: сборщик изолирует её (NFR-08). */
  fetch(context: FetchContext): Promise<RawPublication[]>;
  /** Условия не отобраны фильтрами источника: перед анализом — предварительный отсев (06 раздел 9). */
  prefilter?: boolean;
  /** Грейд не отобран источником: анализ получает пометку и оценивает его (06 GR-01). */
  gradeUnfiltered?: boolean;
  /** Последняя проверка источника остановилась на шаге соискателя (вход в LinkedIn, 08 UX-23). */
  needsLogin?(): boolean;
  /**
   * Проверка доступа без сбора (05 DS-05): при старте приложения и по щелчку на жёлтом источнике — взять хотя бы одну вакансию.
   * Ответ — что нашлось, коротко; нет доступа — исключение.
   */
  probe?(): Promise<string>;
}
