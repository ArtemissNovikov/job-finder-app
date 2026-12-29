export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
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

export function readTimeZone(text: string): string | null {
  const [, sign, hours, minutes = '00'] = /^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(text.trim()) ?? [];
  if (!sign) return isTimeZone(text.trim()) ? text.trim() : null;
  const zone = minutes === '00' ? `Etc/GMT${sign === '+' ? '-' : '+'}${Number(hours)}` : `${sign}${hours.padStart(2, '0')}:${minutes}`;
  return isTimeZone(zone) ? zone : null;
}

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

export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall;
  // Двух поправок хватает и на переход на летнее время.
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(guess), tz);
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const diff = wall - seen;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

export function parseLocal(local: string, tz: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/.exec(local.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const date = zonedToUtc(y, mo, d, h, mi, tz);
  const p = zonedParts(date, tz);
  return p.year === y && p.month === mo && p.day === d && p.hour === h && p.minute === mi ? date : null;
}

export function hhmm(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

const WEEKDAY_RU = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const MONTH_RU = ['янв', 'февр', 'марта', 'апр', 'мая', 'июня', 'июля', 'авг', 'сент', 'окт', 'нояб', 'дек'];

export function dayTimeRu(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${WEEKDAY_RU[p.weekday]} ${p.day} ${MONTH_RU[p.month - 1]}, ${hhmm(date, tz)}`;
}

export function dayMonthRu(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${p.day} ${MONTH_RU[p.month - 1]}`;
}

export function isoDate(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function ddmm(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${String(p.day).padStart(2, '0')}.${String(p.month).padStart(2, '0')}`;
}

export function shortTime(at: Date, timeZone?: string): string {
  const day = (date: Date) => date.toLocaleDateString('ru-RU', { timeZone });
  return at.toLocaleString('ru-RU', { timeZone, ...(day(at) === day(new Date()) ? { hour: '2-digit', minute: '2-digit' } : { dateStyle: 'short', timeStyle: 'short' }) });
}

export function daysSince(iso: string, now = Date.now()): number {
  return Math.floor((now - Date.parse(iso)) / 86_400_000);
}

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
  const [, sign, hours] = /^Etc\/GMT([+-])(\d+)$/.exec(tz) ?? [];
  return TIME_ZONES.find((z) => z.id === tz)?.label ?? (sign ? `UTC${sign === '-' ? '+' : '-'}${hours}` : tz);
}
