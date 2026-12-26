import { oneOf, orNull, numberOrNull, record } from './read.ts';

export const STYLE_CHOICES = {
  preset: ['classic', 'modern', 'compact'],
  font: ['georgia', 'times', 'cambria', 'garamond', 'calibri', 'arial', 'segoe', 'verdana'],
  align: ['center', 'left'],
  headingCase: ['upper', 'normal'],
  headingRule: ['line', 'none'],
  datesPosition: ['right', 'below'],
  skillsLayout: ['groups', 'inline'],
  layout: ['experience-first', 'flow'],
} as const;

type Choice<K extends keyof typeof STYLE_CHOICES> = (typeof STYLE_CHOICES)[K][number];
export type StylePreset = Choice<'preset'>;
export type StyleFont = Choice<'font'>;

export interface ResumeStyle {
  preset: StylePreset;
  font: StyleFont;
  fontSize: number;
  lineHeight: number;
  nameSize: number;
  margin: number;
  nameColor: string;
  accentColor: string;
  textColor: string;
  align: Choice<'align'>;
  headingCase: Choice<'headingCase'>;
  headingRule: Choice<'headingRule'>;
  datesPosition: Choice<'datesPosition'>;
  skillsLayout: Choice<'skillsLayout'>;
  layout: Choice<'layout'>;
}

export const STYLE_FONTS: Record<StyleFont, { label: string; css: string }> = {
  georgia: { label: 'Georgia — с засечками', css: "Merriweather, Georgia, 'Times New Roman', serif" },
  times: { label: 'Times New Roman — с засечками', css: "'Times New Roman', Times, serif" },
  cambria: { label: 'Cambria — с засечками', css: 'Cambria, Georgia, serif' },
  garamond: { label: 'Garamond — с засечками', css: "Garamond, 'EB Garamond', Georgia, serif" },
  calibri: { label: 'Calibri — без засечек', css: "Calibri, Carlito, 'Segoe UI', Arial, sans-serif" },
  arial: { label: 'Arial — без засечек', css: 'Arial, Helvetica, sans-serif' },
  segoe: { label: 'Segoe UI — без засечек', css: "'Segoe UI', Arial, sans-serif" },
  verdana: { label: 'Verdana — без засечек', css: 'Verdana, Arial, sans-serif' },
};

export const STYLE_PRESETS: Record<StylePreset, ResumeStyle> = {
  classic: {
    preset: 'classic',
    font: 'georgia',
    fontSize: 12.5,
    lineHeight: 1.4,
    nameSize: 26,
    margin: 56,
    nameColor: '#2c3e50',
    accentColor: '#222222',
    textColor: '#222222',
    align: 'center',
    headingCase: 'upper',
    headingRule: 'line',
    datesPosition: 'right',
    skillsLayout: 'groups',
    layout: 'experience-first',
  },
  modern: {
    preset: 'modern',
    font: 'calibri',
    fontSize: 12.5,
    lineHeight: 1.35,
    nameSize: 28,
    margin: 52,
    nameColor: '#1f4e79',
    accentColor: '#1f4e79',
    textColor: '#222222',
    align: 'left',
    headingCase: 'normal',
    headingRule: 'line',
    datesPosition: 'right',
    skillsLayout: 'inline',
    layout: 'experience-first',
  },
  compact: {
    preset: 'compact',
    font: 'arial',
    fontSize: 11.5,
    lineHeight: 1.3,
    nameSize: 22,
    margin: 40,
    nameColor: '#222222',
    accentColor: '#222222',
    textColor: '#222222',
    align: 'left',
    headingCase: 'upper',
    headingRule: 'line',
    datesPosition: 'right',
    skillsLayout: 'inline',
    layout: 'flow',
  },
};

export const PRESET_LABEL: Record<StylePreset, string> = { classic: 'Классическое', modern: 'Современное', compact: 'Компактное' };

export const STYLE_LABEL: Record<keyof ResumeStyle, string> = {
  preset: 'Вариант',
  font: 'Шрифт',
  fontSize: 'Размер текста',
  lineHeight: 'Межстрочный интервал',
  nameSize: 'Размер имени',
  margin: 'Поля',
  nameColor: 'Цвет имени',
  accentColor: 'Цвет заголовков',
  textColor: 'Цвет текста',
  align: 'Имя и контакты',
  headingCase: 'Заголовки разделов',
  headingRule: 'Линия под заголовком',
  datesPosition: 'Даты места работы',
  skillsLayout: 'Навыки',
  layout: 'Раскладка',
};

const isStyleKey = (key: string): key is keyof ResumeStyle => Object.hasOwn(STYLE_LABEL, key);
export const STYLE_KEYS = Object.keys(STYLE_LABEL).filter(isStyleKey);

const VALUE_LABEL: Partial<Record<keyof ResumeStyle, Record<string, string>>> = {
  align: { center: 'по центру', left: 'слева' },
  headingCase: { upper: 'прописными', normal: 'обычными буквами' },
  headingRule: { line: 'есть', none: 'нет' },
  datesPosition: { right: 'справа в строке компании', below: 'строкой ниже' },
  skillsLayout: { groups: 'группами', inline: 'группа и список одной строкой' },
  layout: { 'experience-first': 'опыт на первой странице', flow: 'сплошным потоком' },
};

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

const choice = <K extends keyof typeof STYLE_CHOICES>(key: K) => (value: unknown): Choice<K> | null => oneOf<Choice<K>>(STYLE_CHOICES[key], value);

const within = (lo: number, hi: number) => (value: unknown): number | null => {
  const n = numberOrNull(value);
  return n === null ? null : Math.round(Math.min(hi, Math.max(lo, n)) * 100) / 100;
};

function color(value: unknown): string | null {
  const hex = orNull(value)?.trim().toLowerCase();
  return hex && HEX.test(hex) ? hex : null;
}

const READ: { [K in keyof ResumeStyle]: (value: unknown) => ResumeStyle[K] | null } = {
  preset: choice('preset'),
  font: choice('font'),
  fontSize: within(10, 14),
  lineHeight: within(1.1, 1.7),
  nameSize: within(18, 36),
  margin: within(28, 80),
  nameColor: color,
  accentColor: color,
  textColor: color,
  align: choice('align'),
  headingCase: choice('headingCase'),
  headingRule: choice('headingRule'),
  datesPosition: choice('datesPosition'),
  skillsLayout: choice('skillsLayout'),
  layout: choice('layout'),
};

function readField<K extends keyof ResumeStyle>(style: Partial<Pick<ResumeStyle, K>>, key: K, value: unknown): void {
  const read = READ[key](value);
  if (read !== null) style[key] = read;
}

/** Только годные поля оформления: неверные значения отбрасываются, числа — в допустимых пределах. */
export function readStyle(value: unknown): Partial<ResumeStyle> {
  const fields = record(value);
  const style: Partial<ResumeStyle> = {};
  for (const key of STYLE_KEYS) readField(style, key, fields[key]);
  return style;
}

export function styleOf(stored: Partial<ResumeStyle> | null | undefined): ResumeStyle {
  const preset = READ.preset(stored?.preset) ?? 'classic';
  return { ...STYLE_PRESETS[preset], ...stored, preset };
}

export function styleName(stored: ResumeStyle | null): string {
  if (!stored) return '«Классическое» — по умолчанию';
  const style = styleOf(stored);
  const exact = STYLE_KEYS.every((k) => style[k] === STYLE_PRESETS[style.preset][k]);
  return exact ? `«${PRESET_LABEL[style.preset]}»` : `своё — на основе «${PRESET_LABEL[style.preset]}»`;
}

export function styleValue(style: ResumeStyle, key: keyof ResumeStyle): string {
  const v = style[key];
  if (key === 'preset') return styleName(style).replace(' — по умолчанию', '');
  if (key === 'font') return STYLE_FONTS[style.font].label;
  if (key === 'fontSize' || key === 'nameSize' || key === 'margin') return `${v} px`;
  return VALUE_LABEL[key]?.[v] ?? String(v);
}

/**
 * Правка оформления (агент, resume_style_set): `preset` — сначала весь вариант, затем остальные поля поверх.
 * null — менять нечего.
 */
export function nextStyle(current: ResumeStyle, params: Record<string, unknown>): ResumeStyle | null {
  const fields = readStyle(params);
  if (!Object.keys(fields).length) return null;
  return { ...(fields.preset ? STYLE_PRESETS[fields.preset] : current), ...fields };
}

export function styleCss(style: ResumeStyle): { vars: Record<string, string>; classes: string[] } {
  return {
    vars: {
      '--r-font': STYLE_FONTS[style.font].css,
      '--r-size': `${style.fontSize}px`,
      '--r-lh': String(style.lineHeight),
      '--r-name-size': `${style.nameSize}px`,
      '--r-pad-x': `${style.margin}px`,
      '--r-pad-y': `${Math.round(style.margin * 0.86)}px`,
      '--r-name-color': style.nameColor,
      '--r-accent': style.accentColor,
      '--r-text': style.textColor,
      '--r-align': style.align,
      '--r-case': style.headingCase === 'upper' ? 'uppercase' : 'none',
      '--r-rule': style.headingRule === 'line' ? '1.5px' : '0px',
    },
    classes: [style.datesPosition === 'below' ? 'dates-below' : '', style.skillsLayout === 'inline' ? 'skills-inline' : '', style.layout === 'flow' ? 'layout-flow' : ''].filter(Boolean),
  };
}
