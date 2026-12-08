// Время интервью (08 IV-03): хранится как момент времени (UTC), показывается в поясе соискателя и в поясе HR.
// Пояса — имена IANA (Europe/Belgrade): летнее время считает Intl, а не агент.

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 — воскресенье, 1 — понедельник … 6 — суббота. */
  weekday: number;
}

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
    formatters.set(tz, f);
  }
  return f;
}

export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Стенные часы момента `date` в поясе `tz`. */
export function zonedParts(date: Date, tz: string): ZonedParts {
  const parts = Object.fromEntries(formatter(tz).formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAY[parts.weekday],
  };
}

/** Момент, когда в поясе `tz` на часах `y-m-d h:min`. */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall;
  // Две итерации хватает и для перехода на летнее время.
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(guess), tz);
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const diff = wall - seen;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

/** «2026-11-12T10:00» в поясе `tz` → момент; null — не дата. */
export function parseLocal(local: string, tz: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/.exec(local.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  return zonedToUtc(y, mo, d, h, mi, tz);
}

/** «13:00» */
export function hhmm(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

const WEEKDAY_RU = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const MONTH_RU = ['янв', 'февр', 'марта', 'апр', 'мая', 'июня', 'июля', 'авг', 'сент', 'окт', 'нояб', 'дек'];

/** «ср 12 нояб, 13:00» */
export function dayTimeRu(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${WEEKDAY_RU[p.weekday]} ${p.day} ${MONTH_RU[p.month - 1]}, ${hhmm(date, tz)}`;
}

/** «12 нояб» */
export function dayMonthRu(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${p.day} ${MONTH_RU[p.month - 1]}`;
}

/** «2026-11-12» — дата момента в поясе `tz`, а не в UTC: около полуночи они расходятся на день. */
export function isoDate(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** «12.11» */
export function ddmm(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${String(p.day).padStart(2, '0')}.${String(p.month).padStart(2, '0')}`;
}

/** Сколько полных суток прошло с момента `iso` — «без ответа N дн.» (CR-07). */
export function daysSince(iso: string, now = Date.now()): number {
  return Math.floor((now - Date.parse(iso)) / 86_400_000);
}

/** Пояса для «Слотов для HR» и подписи времени HR: имя IANA → как показывать. */
export const TIME_ZONES: { id: string; label: string; short: string }[] = [
  { id: 'Asia/Tbilisi', label: 'Тбилиси', short: 'Tbilisi time' },
  { id: 'Europe/Belgrade', label: 'Белград, CET', short: 'CET' },
  { id: 'Europe/Warsaw', label: 'Варшава, CET', short: 'CET' },
  { id: 'Europe/Nicosia', label: 'Никосия, EET', short: 'EET' },
  { id: 'Europe/Vilnius', label: 'Вильнюс, EET', short: 'EET' },
  { id: 'Asia/Dubai', label: 'Дубай', short: 'Dubai time' },
  { id: 'Europe/Istanbul', label: 'Стамбул', short: 'Istanbul time' },
  { id: 'Europe/Moscow', label: 'Москва', short: 'Moscow time' },
  { id: 'Asia/Yerevan', label: 'Ереван', short: 'Yerevan time' },
  { id: 'Asia/Almaty', label: 'Алматы', short: 'Almaty time' },
  { id: 'Europe/London', label: 'Лондон', short: 'UK time' },
  { id: 'UTC', label: 'UTC', short: 'UTC' },
];

export function zoneLabel(tz: string): string {
  return TIME_ZONES.find((z) => z.id === tz)?.label ?? tz;
}
