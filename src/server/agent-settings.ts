import type { Settings } from '../shared/types.ts';
import { sanitizeSettings } from './settings.ts';
import { resumeForModel } from './resume-file.ts';

/** Меняет только человек в форме (NFR-35). */
type Personal = 'resumeHeaders' | 'resumeFile' | 'contactsManual';

/** Настройки, которые агент видит и меняет. Личная настройка в этом списке не компилируется. */
const HELP = {
  autoContinue: 'продолжать анализ после сброса лимита подписки',
  perWindowCap: 'не больше N вакансий на анализ за 5-часовое окно, повтор после ошибки считается ещё раз; null — без ограничения',
  concurrency: 'сколько вакансий анализировать параллельно, 1–5',
  claudeModel: 'модель анализа: sonnet, opus, haiku',
  claudeEffort: 'effort анализа: low, medium, high, xhigh, max',
  profileText: 'резюме текстом для анализа (необязательно), без контактов',
  enabledSources: 'какие источники опрашивать по «Проверить»: hirify, linkedin',
  hirifyMaxReads: 'не больше полных чтений вакансий hirify за проверку, 1–1000',
  maxAgeDays: 'публикации старше N дней в анализ не идут',
  emailMaxChars: 'длина письма для отклика, символов',
  telegramMaxChars: 'длина сообщения в Telegram',
  linkedinMaxChars: 'длина записки в LinkedIn',
  messageModel: 'модель сообщений для отклика',
  messageEffort: 'effort сообщений',
  contactSearchModel: 'модель поиска контактов',
  contactSearchEffort: 'effort поиска контактов',
  agentModel: 'модель агента (твоя)',
  agentEffort: 'effort агента',
  agentHistoryLimit: 'сколько последних сообщений разговора ты видишь, 6–200; ранние остаются в чате у соискателя, но тебе не уходят',
  resumeModel: 'модель сборщика резюме под вакансию',
  resumeEffort: 'effort сборщика резюме',
  resumeSummaryMaxChars: 'длина сводки резюме для проверки, символов (150–1000)',
  timeZone: 'пояс соискателя, имя IANA (Europe/Berlin)',
  workHours: 'рабочие часы для свободных окон: {"days": [1..7, 1 — пн], "from": час, "to": час}',
  resumeDir: 'папка, куда «Скачать PDF» сохраняет резюме: полный путь — на Windows C:\\Users\\…, на Mac /Users/…; null — «Загрузки»',
} satisfies { [K in Exclude<keyof Settings, Personal>]?: string } & { [K in Personal]?: never };

type AgentSetting = keyof typeof HELP;
const isAgentSetting = (key: string): key is AgentSetting => Object.hasOwn(HELP, key);
const KEYS = Object.keys(HELP).filter(isAgentSetting);

const shown = (settings: Settings, key: AgentSetting) => JSON.stringify(key === 'profileText' ? resumeForModel(settings).text : settings[key]);

export const settingsForAgent = (settings: Settings): string => KEYS.map((key) => `- ${key} = ${shown(settings, key)} — ${HELP[key]}`).join('\n');

export class ForbiddenSetting extends Error {}

export interface SettingsEdit {
  before: Partial<Settings>;
  after: Partial<Settings>;
  text: string;
}

export function agentSettings(current: Settings, patch: Record<string, unknown>): SettingsEdit {
  const personal = { resumeHeaders: true, resumeFile: true, contactsManual: true } satisfies Record<Personal, true>;
  if (Object.keys(patch).some((key) => Object.hasOwn(personal, key))) throw new ForbiddenSetting('имя, контакты и шапку резюме меняет только сам соискатель: «Настройки → Профиль → Шапка резюме»');
  const allowed = sanitizeSettings(Object.fromEntries(Object.entries(patch).filter(([key]) => isAgentSetting(key))));
  const keys = Object.keys(allowed).filter(isAgentSetting);
  if (!keys.length) throw new ForbiddenSetting('нет допустимых настроек в правке');
  const next = { ...current, ...allowed };
  return {
    before: Object.fromEntries(keys.map((key) => [key, current[key]])),
    after: allowed,
    text: keys.map((key) => `${key}: ${shown(current, key)} → ${shown(next, key)}`).join(' · '),
  };
}
