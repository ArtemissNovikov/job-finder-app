// Оформление резюме (19 RS-19; ADR 0015, дополнение 2026-11-18): вариант и параметры, а не свой шаблон.
// Правит «Агент» (resume_style_set); вёрстка — компонент ResumeDocument с CSS-переменными.

export type StylePreset = 'classic' | 'modern' | 'compact';
export type StyleFont = 'georgia' | 'times' | 'cambria' | 'garamond' | 'calibri' | 'arial' | 'segoe' | 'verdana';

export interface ResumeStyle {
  preset: StylePreset;
  font: StyleFont;
  /** Размер основного текста, px при 96 dpi. */
  fontSize: number;
  lineHeight: number;
  nameSize: number;
  /** Поле страницы слева и справа, px; сверху и снизу — 0,86 от него. */
  margin: number;
  nameColor: string;
  /** Цвет заголовков разделов и линии под ними. */
  accentColor: string;
  textColor: string;
  /** Имя и контакты — по центру или слева. */
  align: 'center' | 'left';
  headingCase: 'upper' | 'normal';
  headingRule: 'line' | 'none';
  /** Даты места работы — справа в строке компании или строкой ниже. */
  datesPosition: 'right' | 'below';
  /** Навыки — группа заголовком и список под ней или «Группа: список» одной строкой. */
  skillsLayout: 'groups' | 'inline';
  /** «Опыт на первой странице» (19 RS-03) или «сплошным потоком» на две страницы. */
  layout: 'experience-first' | 'flow';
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

/** «Классическое» — прежний шаблон, как резюме первого соискателя (ADR 0015). */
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

const CHOICE: Partial<Record<keyof ResumeStyle, Record<string, string>>> = {
  align: { center: 'по центру', left: 'слева' },
  headingCase: { upper: 'прописными', normal: 'обычными буквами' },
  headingRule: { line: 'есть', none: 'нет' },
  datesPosition: { right: 'справа в строке компании', below: 'строкой ниже' },
  skillsLayout: { groups: 'группами', inline: 'группа и список одной строкой' },
  layout: { 'experience-first': 'опыт на первой странице', flow: 'сплошным потоком' },
};

const RANGES: Partial<Record<keyof ResumeStyle, [number, number]>> = {
  fontSize: [10, 14],
  lineHeight: [1.1, 1.7],
  nameSize: [18, 36],
  margin: [28, 80],
};

/** Действующее оформление: не выбрано — «Классическое»; недостающие поля — из варианта. */
export function styleOf(stored: Partial<ResumeStyle> | null | undefined): ResumeStyle {
  const preset = stored?.preset && stored.preset in STYLE_PRESETS ? stored.preset : 'classic';
  return { ...STYLE_PRESETS[preset], ...(stored ?? {}), preset };
}

/** Название оформления для людей: не выбрано — «Классическое» по умолчанию; поправленный вариант — «своё». */
export function styleName(stored: ResumeStyle | null): string {
  if (!stored) return '«Классическое» — по умолчанию';
  const style = styleOf(stored);
  const exact = (Object.keys(STYLE_LABEL) as (keyof ResumeStyle)[]).every((k) => style[k] === STYLE_PRESETS[style.preset][k]);
  return exact ? `«${PRESET_LABEL[style.preset]}»` : `своё — на основе «${PRESET_LABEL[style.preset]}»`;
}

export function styleValue(style: ResumeStyle, key: keyof ResumeStyle): string {
  const v = style[key];
  if (key === 'preset') return styleName(style).replace(' — по умолчанию', '');
  if (key === 'font') return STYLE_FONTS[style.font].label;
  if (CHOICE[key]) return CHOICE[key]![String(v)] ?? String(v);
  if (key === 'fontSize' || key === 'nameSize' || key === 'margin') return `${v} px`;
  return String(v);
}

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * Правка оформления (агент, resume_style_set): `preset` — сначала весь вариант, затем остальные поля поверх.
 * Неверные значения отбрасываются; числа — в допустимых пределах. null — менять нечего.
 */
export function nextStyle(current: ResumeStyle, params: Record<string, unknown>): ResumeStyle | null {
  let next: ResumeStyle = { ...current };
  let changed = false;
  if (typeof params.preset === 'string' && params.preset in STYLE_PRESETS) {
    next = { ...STYLE_PRESETS[params.preset as StylePreset] };
    changed = true;
  }
  for (const key of Object.keys(STYLE_LABEL) as (keyof ResumeStyle)[]) {
    if (key === 'preset' || params[key] === undefined || params[key] === null) continue;
    const v = params[key];
    if (key === 'font' && typeof v === 'string' && v in STYLE_FONTS) next.font = v as StyleFont;
    else if (RANGES[key] && typeof v === 'number' && Number.isFinite(v)) {
      const [lo, hi] = RANGES[key]!;
      (next as unknown as Record<string, number>)[key] = Math.round(Math.min(hi, Math.max(lo, v)) * 100) / 100;
    } else if (key.endsWith('Color') && typeof v === 'string' && HEX.test(v.trim())) (next as unknown as Record<string, string>)[key] = v.trim().toLowerCase();
    else if (CHOICE[key] && typeof v === 'string' && v in CHOICE[key]!) (next as unknown as Record<string, string>)[key] = v;
    else continue;
    changed = true;
  }
  return changed ? next : null;
}

/** CSS-переменные и классы листа резюме. */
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
