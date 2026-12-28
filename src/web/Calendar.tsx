import { useMemo, useState } from 'react';
import type { Interview, Settings } from '../shared/types.ts';
import { interviewTitle, stageLabel } from '../shared/types.ts';
import { TIME_ZONES, dayMonthRu, dayTimeRu, hhmm, zoneLabel, zonedParts, zonedToUtc } from '../shared/time.ts';
import { oneOf } from '../shared/read.ts';
import { api } from './api.ts';
import { useLoaded, useOnce } from './common.tsx';
import type { ToastData } from './common.tsx';

const DAY_MS = 86_400_000;
const GRID_FROM = 9;
const GRID_TO = 20;
const HOUR_PX = 44;
const SLOT_LANGS = ['en', 'ru'] as const;
const WEEKDAYS = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
const WEEKDAYS_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface Day {
  year: number;
  month: number;
  day: number;
  weekday: number;
  start: Date;
}

function weekOf(at: Date, tz: string, shift: number): Day[] {
  const p = zonedParts(at, tz);
  const iso = p.weekday === 0 ? 7 : p.weekday;
  const monday = new Date(Date.UTC(p.year, p.month - 1, p.day) - (iso - 1) * DAY_MS + shift * 7 * DAY_MS);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday.getTime() + i * DAY_MS);
    const [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
    return { year, month, day, weekday: i + 1, start: zonedToUtc(year, month, day, 0, 0, tz) };
  });
}

function at(day: Day, hour: number, minute: number, tz: string): Date {
  return zonedToUtc(day.year, day.month, day.day, hour, minute, tz);
}

interface Slot {
  key: string;
  start: Date;
  end: Date;
}

function freeSlots(day: Day, list: Interview[], settings: Settings, now: Date): Slot[] {
  const tz = settings.timeZone;
  const { days, from, to } = settings.workHours;
  if (!days.includes(day.weekday)) return [];
  const dayStart = at(day, from, 0, tz).getTime();
  const dayEnd = at(day, to, 0, tz).getTime();
  const busy = list
    .filter((i) => i.outcome !== 'declined')
    .map((i) => [Date.parse(i.startsAt), Date.parse(i.startsAt) + i.durationMin * 60_000] as const)
    .filter(([s, e]) => e > dayStart && s < dayEnd)
    .sort((a, b) => a[0] - b[0]);
  const slots: Slot[] = [];
  let cursor = Math.max(dayStart, Math.ceil(now.getTime() / 1_800_000) * 1_800_000);
  for (const [s, e] of [...busy, [dayEnd, dayEnd] as const]) {
    if (s - cursor >= 30 * 60_000) slots.push({ key: `${cursor}`, start: new Date(cursor), end: new Date(Math.min(s, dayEnd)) });
    cursor = Math.max(cursor, e);
  }
  return slots;
}

function slotsText(slots: Slot[], tz: string, lang: 'en' | 'ru'): string {
  if (!slots.length) return '';
  const zone = TIME_ZONES.find((z) => z.id === tz);
  const lines = slots
    .sort((a, b) => a.start.getTime() - b.start.getTime())
    .map((s) => {
      const p = zonedParts(s.start, tz);
      const wd = p.weekday === 0 ? 6 : p.weekday - 1;
      const day = lang === 'en' ? `${WEEKDAYS_EN[wd]}, ${MONTHS_EN[p.month - 1]} ${p.day}` : dayTimeRu(s.start, tz).split(',')[0];
      return `• ${day}, ${hhmm(s.start, tz)}–${hhmm(s.end, tz)}`;
    });
  if (lang === 'en') return `Hi! I'm available at these times (${zone?.short ?? tz}):\n${lines.join('\n')}\nHappy to adjust if none of these work.`;
  return `Здравствуйте! Мне удобно в эти окна (${zone?.label ?? tz}):\n${lines.join('\n')}\nЕсли не подходит — подстроюсь.`;
}

export function googleLink(i: Interview): string {
  const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const start = new Date(i.startsAt);
  const end = new Date(start.getTime() + i.durationMin * 60_000);
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: `${interviewTitle(i)} · ${i.company ?? i.title}`,
    dates: `${fmt(start)}/${fmt(end)}`,
    details: [i.title, i.link].filter(Boolean).join('\n'),
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}

export function when(i: Interview, tz: string): { mine: string; theirs: string | null } {
  const start = new Date(i.startsAt);
  return {
    mine: `${dayTimeRu(start, tz)} · ${i.durationMin} мин`,
    theirs: i.employerTz !== tz ? `${hhmm(start, i.employerTz)} ${zoneLabel(i.employerTz)}` : null,
  };
}

export function CalendarActions({ interview: i, onChanged }: { interview: Interview; onChanged: () => void }) {
  const toggle = async () => {
    await api.interviewCalendar(i.id, !i.inCalendar);
    onChanged();
  };
  return (
    <div className="row-gap small">
      <label className="check">
        <input type="checkbox" checked={i.inCalendar} onChange={toggle} /> в календаре
      </label>
      {!i.inCalendar && (
        <>
          <a className="button" href={googleLink(i)} target="_blank" rel="noreferrer">
            В Google
          </a>
          <a className="button" href={`/api/interviews/${i.id}/ics`}>
            .ics
          </a>
        </>
      )}
    </div>
  );
}

interface CalendarProps {
  settings: Settings;
  version: string;
  onOpen: (vacancyId: number) => void;
  onReschedule: (vacancyId: number) => void;
  onToast: (toast: ToastData) => void;
  onChanged: () => void;
}

export function CalendarView({ settings, version, onOpen, onReschedule, onToast, onChanged }: CalendarProps) {
  const tz = settings.timeZone;
  const [shift, setShift] = useState(0);
  const { data, failed, reload } = useLoaded('Календарь', api.interviews, version);
  const [picked, setPicked] = useState<Slot[]>([]);
  const [targetTz, setTargetTz] = useState('Europe/Belgrade');
  const [lang, setLang] = useState<'en' | 'ru'>('en');
  const [copied, setCopied] = useState('');
  const [error, setError] = useState<string | null>(null);

  const now = new Date();
  const days = useMemo(() => weekOf(now, tz, shift), [tz, shift, now.toDateString()]);

  const all = data?.interviews ?? [];
  const weekStart = days[0].start.getTime();
  const weekEnd = weekStart + 7 * DAY_MS;
  const inWeek = all.filter((i) => Date.parse(i.startsAt) >= weekStart && Date.parse(i.startsAt) < weekEnd && i.outcome !== 'declined');

  const free = (week: Day[]) => (data && !failed ? week.flatMap((day) => freeSlots(day, all, settings, now)) : []);
  const isPicked = (slot: Slot) => picked.some((p) => p.start < slot.end && slot.start < p.end);
  const weeks = new Map(picked.map((p) => weekOf(p.start, tz, 0)).map((week) => [week[0].start.getTime(), week]));
  const marked = [...weeks.values()].flatMap(free).filter(isPicked);
  const toggleSlot = (slot: Slot) => setPicked(isPicked(slot) ? marked.filter((m) => m.key !== slot.key) : [...marked, slot]);
  const text = slotsText(marked, targetTz, lang);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(text);
  };

  const [, once] = useOnce();
  const outcome = async (i: Interview, value: 'next' | 'declined') => {
    setError(null);
    try {
      await api.interviewOutcome(i.id, value);
      onChanged();
      reload();
      onToast({
        text: value === 'declined' ? `${i.company ?? i.title}: отказ` : `${i.company ?? i.title}: интервью прошло`,
        undo: async () => {
          await api.undoInterviewOutcome(i.id);
          onChanged();
          reload();
        },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const top = (d: Date) => {
    const p = zonedParts(d, tz);
    return (p.hour - GRID_FROM + p.minute / 60) * HOUR_PX;
  };
  const height = (minutes: number) => Math.max(18, (minutes / 60) * HOUR_PX - 2);
  const label = `${dayMonthRu(days[0].start, tz)} — ${dayMonthRu(days[6].start, tz)}`;

  return (
    <div className="calendar">
      <div className="calendar-main">
        <div className="calendar-bar">
          <button onClick={() => setShift((s) => s - 1)} aria-label="Прошлая неделя">
            ←
          </button>
          <b>{label}</b>
          <button onClick={() => setShift((s) => s + 1)} aria-label="Следующая неделя">
            →
          </button>
          {shift !== 0 && (
            <button className="quiet" onClick={() => setShift(0)}>
              Эта неделя
            </button>
          )}
          <span className="spacer" />
          <span className="muted small">время — {zoneLabel(tz)}</span>
        </div>
        {failed}
        {error && <p className="warn-text small">{error}</p>}
        <div className="week">
          <div className="week-hours">
            <div className="week-day-head" />
            <div className="week-col" style={{ height: (GRID_TO - GRID_FROM) * HOUR_PX }}>
              {Array.from({ length: GRID_TO - GRID_FROM }, (_, h) => (
                <span key={h} className="hour-label" style={{ top: h * HOUR_PX }}>
                  {GRID_FROM + h}
                </span>
              ))}
            </div>
          </div>
          {days.map((day) => {
            const today = day.year === zonedParts(now, tz).year && day.month === zonedParts(now, tz).month && day.day === zonedParts(now, tz).day;
            const events = inWeek.filter((i) => {
              const p = zonedParts(new Date(i.startsAt), tz);
              return p.year === day.year && p.month === day.month && p.day === day.day;
            });
            return (
              <div key={day.weekday} className={settings.workHours.days.includes(day.weekday) ? 'week-day' : 'week-day off'}>
                <div className={today ? 'week-day-head today' : 'week-day-head'}>
                  {WEEKDAYS[day.weekday - 1]} {day.day}
                </div>
                <div className="week-col" style={{ height: (GRID_TO - GRID_FROM) * HOUR_PX }}>
                  {free([day]).map((slot) => (
                    <button
                      key={slot.key}
                      className={isPicked(slot) ? 'free picked' : 'free'}
                      style={{ top: top(slot.start), height: height((slot.end.getTime() - slot.start.getTime()) / 60_000) }}
                      title="Свободно — отметить для слотов HR"
                      onClick={() => toggleSlot(slot)}
                    >
                      {hhmm(slot.start, tz)}–{hhmm(slot.end, tz)}
                    </button>
                  ))}
                  {events.map((i) => (
                    <button
                      key={i.id}
                      className={`event ${i.stage}${i.outcome ? ' done' : ''}`}
                      style={{ top: top(new Date(i.startsAt)), height: height(i.durationMin) }}
                      onClick={() => onOpen(i.vacancyId)}
                      title={`${i.title} — открыть отклик`}
                    >
                      <b>{hhmm(new Date(i.startsAt), tz)}</b> {stageLabel(i)} · {i.company ?? i.title}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        <div className="muted small calendar-legend">
          <span className="event-dot screen" /> первичное <span className="event-dot tech" /> техническое <span className="event-dot fit" /> фит <span className="event-dot manager" /> с менеджером <span className="event-dot other" /> другое · пунктир — свободное окно
          (рабочие часы {settings.workHours.from}:00–{settings.workHours.to}:00 минус интервью), щелчок — в слоты для HR
        </div>

        <section className="slots">
          <div className="row-gap">
            <b>Слоты для HR</b>
            <span className="muted small">пояс получателя</span>
            <select value={targetTz} onChange={(e) => setTargetTz(e.target.value)}>
              {TIME_ZONES.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.label}
                </option>
              ))}
            </select>
            <select value={lang} onChange={(e) => setLang(oneOf(SLOT_LANGS, e.target.value) ?? lang)}>
              <option value="en">English</option>
              <option value="ru">Русский</option>
            </select>
          </div>
          {text ? (
            <>
              <pre className="slots-text">{text}</pre>
              <div className="row-gap">
                <button className="primary" onClick={copy}>
                  {copied === text ? 'Скопировано' : 'Скопировать'}
                </button>
                <button className="quiet" onClick={() => setPicked([])}>
                  Сбросить
                </button>
              </div>
            </>
          ) : (
            <p className="muted small">Отметьте свободные окна в неделе — здесь появится текст для HR.</p>
          )}
        </section>
      </div>

      <aside className="calendar-side">
        {data && data.pending.length > 0 && (
          <section className="side-box pending">
            <b>Как прошло?</b>
            {data.pending.map((i) => (
              <div key={i.id} className="side-item">
                <div>
                  {stageLabel(i)} · {i.company ?? i.title}
                </div>
                <div className="muted small">{dayTimeRu(new Date(i.startsAt), tz)}</div>
                <div className="row-gap">
                  <button onClick={() => once(() => outcome(i, 'next'))}>Дальше</button>
                  <button onClick={() => once(() => outcome(i, 'declined'))}>Отказ</button>
                  <button onClick={() => onReschedule(i.vacancyId)}>Перенесли</button>
                </div>
              </div>
            ))}
          </section>
        )}
        <section className="side-box">
          <b>Ближайшие</b>
          {data && data.next.length === 0 && <p className="muted small">Интервью нет. Вставьте сообщение HR агенту — он запишет.</p>}
          {data?.next.map((i) => {
            const w = when(i, tz);
            return (
              <div key={i.id} className={`side-item interview-box ${i.stage}`}>
                <button className="link" onClick={() => onOpen(i.vacancyId)}>
                  {i.company ?? 'Компания неизвестна'} — {i.title}
                </button>
                <div>
                  {stageLabel(i)} · {w.mine}
                </div>
                <div className="muted small">
                  {w.theirs ? `${w.theirs} · ` : ''}
                  {i.link ? (
                    <a href={i.link} target="_blank" rel="noreferrer">
                      ссылка
                    </a>
                  ) : (
                    'ссылки нет'
                  )}
                </div>
                <CalendarActions interview={i} onChanged={() => (reload(), onChanged())} />
              </div>
            );
          })}
        </section>
      </aside>
    </div>
  );
}
