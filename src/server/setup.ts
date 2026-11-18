import type { Db } from './db.ts';
import type { Settings } from '../shared/types.ts';
import type { SetupState, SetupStep } from '../shared/setup.ts';
import { roleIsEmpty } from '../shared/role.ts';
import { styleName } from '../shared/resume-style.ts';
import { getStoriesDoc, listProximityMap, storyCodes } from './profile.ts';

// Первичная настройка профиля (08 TP-0; 20 — срез 5): состояние шагов считается по данным профиля,
// отдельного флага «настройка пройдена» нет — пустой профиль и недозаполненный видны одинаково.

const HEADER_REQUIRED = ['name', 'city', 'email', 'languages'] as const;

const plural = (n: number, one: string, few: string, many: string) => {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
};

export function setupState(db: Db, settings: Settings, hasHirifyKey: boolean): SetupState {
  const map = listProximityMap(db).length;
  const stories = storyCodes(getStoriesDoc(db)).length;
  const headerLang = (['en', 'ru'] as const).filter((lang) => {
    const h = settings.resumeHeaders?.[lang];
    return !!h && HEADER_REQUIRED.every((k) => h[k]?.trim());
  });
  const hirify = settings.enabledSources.includes('hirify') && hasHirifyKey;
  const searches = settings.linkedinSearches.filter((s) => s.enabled).length;
  const linkedin = settings.enabledSources.includes('linkedin') && searches > 0;
  const c = settings.conditions;

  const steps: SetupStep[] = [
    {
      id: 'profile',
      title: 'Резюме и опыт',
      done: map > 0 && stories > 0,
      required: true,
      detail:
        map || stories
          ? `карта — ${map} ${plural(map, 'запись', 'записи', 'записей')}, историй — ${stories}`
          : 'загрузите резюме агенту — он предложит роль, истории и карту близости',
      how: 'agent',
    },
    {
      id: 'role',
      title: 'Роль',
      done: !roleIsEmpty(settings.role),
      required: true,
      detail: roleIsEmpty(settings.role) ? 'не задана: кого ищете, какие названия вакансий подходят' : `${settings.role.name || 'без названия'}; целевых названий — ${settings.role.targetTitles.length}`,
      how: 'agent',
    },
    {
      id: 'design',
      title: 'Резюме: пункты и оформление',
      done: settings.resumeStyle !== null,
      required: false,
      detail: settings.resumeStyle ? `оформление — ${styleName(settings.resumeStyle)}` : 'агент проверит пункты резюме и предложит оформление; без этого — «Классическое»',
      how: 'agent',
    },
    {
      id: 'conditions',
      title: 'Мои условия',
      done: !!c.residence.trim(),
      required: true,
      detail: c.residence.trim() ? `живу: ${c.residence}; языки: ${c.languages.join(', ') || 'не заданы'}` : 'не заданы: где живёте, куда готовы переехать, языки',
      how: 'agent',
    },
    {
      id: 'header',
      title: 'Шапка резюме',
      done: headerLang.length > 0,
      required: true,
      detail: headerLang.length
        ? `заполнена: ${headerLang.map((l) => (l === 'en' ? 'английская' : 'русская')).join(' и ')}`
        : 'имя, город, почта и языки — формой в «Настройках»: агенту они не передаются',
      how: 'settings',
    },
    {
      id: 'messages',
      title: 'Правила сообщений',
      done: settings.messageRules.length > 0,
      required: false,
      detail: settings.messageRules.length ? `правил — ${settings.messageRules.length}` : 'нет: вступление и подпись писем — без ваших формулировок',
      how: 'agent',
    },
    {
      id: 'sources',
      title: 'Источники вакансий',
      done: hirify || linkedin,
      required: true,
      detail:
        hirify || linkedin
          ? [linkedin ? `LinkedIn — поисков: ${searches}` : null, hirify ? 'hirify — ключ задан' : null].filter(Boolean).join('; ')
          : 'не настроены: поиски LinkedIn или ключ hirify (необязательно, платный) — в «Настройки → Источники»',
      how: 'settings',
    },
  ];
  return { complete: steps.every((s) => s.done || !s.required), steps };
}

/** Состояние настройки для «Агента»: по нему он ведёт разговор и знает, что уже сделано (ON-05). */
export function describeSetup(state: SetupState): string {
  return state.steps
    .map((s, i) => `${i + 1}. [${s.done ? 'сделано' : s.required ? 'не сделано' : 'не сделано, необязательно'}] ${s.title} — ${s.detail}${s.how === 'settings' ? ' (делает соискатель формой в «Настройках», не ты)' : ''}`)
    .join('\n');
}
