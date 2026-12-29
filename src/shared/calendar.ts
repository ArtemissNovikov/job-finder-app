import { interviewTitle } from './types.ts';
import type { Interview } from './types.ts';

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
