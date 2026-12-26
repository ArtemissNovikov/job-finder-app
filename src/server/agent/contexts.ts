import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db.ts';
import * as applications from '../applications.ts';
import { syncHirify } from '../filters.ts';
import * as interviews from '../interviews.ts';
import { storyCodes } from '../profile.ts';
import * as repo from '../repo.ts';
import { HirifyError, filterGuide } from '../sources/hirify.ts';
import type { Conditions } from '../../shared/conditions.ts';
import { COUNTRIES } from '../../shared/countries.ts';
import { regionCountries, regionName } from '../../shared/country-lists.ts';
import { countryMismatch, filterBlocked, filterGrades, filterTitle, levelHint, noRoleNote, placeLabel, rolesOf } from '../../shared/filters.ts';
import { LINKEDIN_REGIONS, linkedinGeoId } from '../../shared/linkedin-places.ts';
import { REGIONS } from '../../shared/regions.ts';
import type { FilterNumbers } from '../../shared/setup.ts';
import { dayTimeRu, zonedParts } from '../../shared/time.ts';
import { ASSESSMENT_LABEL, STATUS_LABEL, VERDICT_LABEL, stageLabel } from '../../shared/types.ts';
import type { Settings } from '../../shared/types.ts';
import type { AgentDeps } from './action.ts';

let guideCache: { text: string; at: number } | null = null;

export async function hirifyContext(deps: AgentDeps, wantGuide: boolean): Promise<{ guide: string | null; error: string | null; hasKey: boolean }> {
  const key = await deps.hirifyKey().catch(() => null);
  if (!key) return { guide: null, error: 'ключ hirify не задан', hasKey: false };
  try {
    await syncHirify(deps.db, key);
    let guide: string | null = null;
    if (wantGuide) {
      // Справочник фильтров большой (~60 тыс. символов) — только когда разговор про поиски; кеш на сутки.
      const file = join(deps.dataDir, 'hirify-filter-guide.txt');
      if (guideCache && Date.now() - guideCache.at < 86_400_000) guide = guideCache.text;
      else if (existsSync(file) && Date.now() - statSync(file).mtimeMs < 86_400_000) guide = readFileSync(file, 'utf8');
      else {
        guide = await filterGuide(key);
        writeFileSync(file, guide, 'utf8');
      }
      guideCache = { text: guide, at: Date.now() };
    }
    return { guide, error: null, hasKey: true };
  } catch (error) {
    return { guide: null, error: error instanceof HirifyError ? `${error.message} (${error.code})` : String(error), hasKey: true };
  }
}

export function filtersContext(settings: Settings, connected: Record<'linkedin' | 'hirify', boolean>, numbers?: (id: string) => FilterNumbers | null): string {
  if (!settings.filters.length) return 'фильтров нет';
  return JSON.stringify(
    settings.filters.map((f) => {
      const n = numbers?.(f.id) ?? null;
      const notes = [f.reset ? `! ${f.reset.note}` : null, countryMismatch(f, settings.conditions) ? `! ${countryMismatch(f, settings.conditions)}` : null, noRoleNote(f), filterBlocked(f, connected), levelHint(settings.role, f, settings.filters)].filter(Boolean);
      return {
        id: f.id,
        source: f.source,
        title: filterTitle(settings.role, f),
        roles: rolesOf(settings.role, f).map((r) => r.name),
        keywords: f.keywords,
        place: f.place.kind === 'anywhere' ? '' : placeLabel(f.place),
        remote: f.remote,
        ...(f.level ? { level: f.level } : {}),
        grades: filterGrades(settings.role, f),
        state: f.approved ? 'подходит' : n && !f.reset ? 'проверен, ждёт решения' : 'не проверен',
        enabled: f.enabled,
        ...(n ? { numbers: n } : {}),
        ...(f.feed ? { criteria: f.feed.criteria } : {}),
        ...(notes.length ? { notes } : {}),
      };
    }),
  );
}

export function filterPlacesContext(): string {
  const countries = COUNTRIES.filter((c) => linkedinGeoId({ kind: 'country', code: c.code })).map((c) => c.ru);
  return [
    `LinkedIn — регионы одним фильтром: ${LINKEDIN_REGIONS.map((key) => regionName(key)).join(', ')}; без привязки к стране (Worldwide).`,
    `LinkedIn — страны, для которых номер места уже собран: ${countries.join(', ')}. Для остальных фильтр создастся, но проверить и собирать по нему пока нельзя.`,
    'hirify — страны и регионы: по справочнику <hirify_filter_guide>.',
  ].join('\n');
}

/** Регионы и сколько стран в каждом — с правками состава у этого соискателя. */
export const regionsContext = ({ regionEdits }: Conditions): string =>
  REGIONS.map((r) => `${r.name} (${r.names.join(', ')}) — стран: ${regionCountries(r.key, regionEdits).length}`).join('\n');

export function nextStoryCode(doc: string): string {
  const max = Math.max(0, ...storyCodes(doc).map((c) => Number(c.slice(3))));
  return `PR-${String(max + 1).padStart(2, '0')}`;
}

export function vacancyContext(db: Db, vacancyId: number): string {
  const card = applications.getCard(db, vacancyId);
  const { row, details } = card;
  const reasons = row.reasons
    .map((r) => {
      const a = r.assessment ? ASSESSMENT_LABEL[r.assessment] : r.level;
      const map = r.mapEntry ? `карта: ${r.mapEntry}` : 'оценено агентом';
      // 06 MR-14: отказ по условию без цитаты из текста на вердикт не повлиял — агент должен это знать.
      const uncounted = r.uncounted ? ', без цитаты в тексте — не засчитано' : '';
      return `- [${a}, ${r.mandatory === false ? 'желательно' : 'обязательно'}${uncounted}] «${r.quote}» — ${r.rationale ?? r.requirement} (${map})`;
    })
    .join('\n');
  const proposals = (details?.mapProposals ?? []).map((p) => `- ${p.subject} [${p.kind}] — ${p.level}: ${p.evidence}`).join('\n');
  const gaps = card.messages.flatMap((m) => m.gaps);
  return [
    `<vacancy id="${row.id}">`,
    `Название: ${row.title}`,
    `Компания: ${row.company ?? 'неизвестна'}`,
    `Статус: ${STATUS_LABEL[row.status]}${row.statusOwner === 'user' ? ' (поставил соискатель)' : ''}`,
    `Вердикт анализа: ${row.verdict ? VERDICT_LABEL[row.verdict] : row.analysisError ? `ошибка анализа: ${row.analysisError}` : 'нет'}`,
    details?.summary ? `Главная причина: ${details.summary}` : '',
    card.mapChanged ? 'Карта изменилась после разбора — вердикт мог устареть.' : '',
    card.rechecking ? 'Вакансия сейчас в очереди на перепроверку.' : '',
    reasons ? `Требования и оценка:\n${reasons}` : '',
    proposals ? `Предложения анализа в карту:\n${proposals}` : '',
    gaps.length ? `В сообщении для отклика нет истории под: ${[...new Set(gaps)].join('; ')}` : '',
    `Текст вакансии:\n${card.description}`,
    '</vacancy>',
  ]
    .filter(Boolean)
    .join('\n');
}

export function applicationsContext(db: Db, tz: string): string {
  return repo
    .activeVacancies(db)
    .map((r) => {
      const list = interviews
        .interviewsOf(db, r.id)
        .filter((i) => i.outcome === null)
        .map((i) => `интервью ${i.id}: ${stageLabel(i)}, ${dayTimeRu(new Date(i.startsAt), tz)}, ${i.durationMin} мин`)
        .join('; ');
      return `- vacancy_id ${r.id}: ${r.company ?? 'компания неизвестна'} — ${r.title} · ${STATUS_LABEL[r.status]}${list ? ` · ${list}` : ''}`;
    })
    .join('\n');
}

export function nowContext(tz: string): string {
  const d = new Date();
  const p = zonedParts(d, tz);
  const iso = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  return `Сейчас у соискателя: ${dayTimeRu(d, tz)} (${iso}), пояс ${tz}.`;
}
