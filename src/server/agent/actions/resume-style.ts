import * as repo from '../../repo.ts';
import { record } from '../../../shared/read.ts';
import { PRESET_LABEL, STYLE_KEYS, STYLE_LABEL, nextStyle, styleOf, styleValue } from '../../../shared/resume-style.ts';
import type { ResumeStyle } from '../../../shared/resume-style.ts';
import { ActionFailure, defineAction } from '../action.ts';
import { requireLeft } from '../undo.ts';

export const resumeStyleSet = defineAction<{ before: ResumeStyle | null; next: ResumeStyle }, { before: ResumeStyle | null; after: unknown }>({
  help: '- resume_style_set {"preset": "classic|modern|compact" или null, и только меняемые поля из <resume_style>: "font": "georgia|times|cambria|garamond|calibri|arial|segoe|verdana", "fontSize" 10–14, "lineHeight" 1.1–1.7, "nameSize" 18–36, "margin" 28–80, "nameColor", "accentColor", "textColor" — цвет #rrggbb, "align": "center|left", "headingCase": "upper|normal", "headingRule": "line|none", "datesPosition": "right|below", "skillsLayout": "groups|inline", "layout": "experience-first|flow"} — оформление резюме (19 RS-19); preset — сначала весь вариант, остальные поля — поверх.',
  mode: 'confirm',
  parse({ db }, params) {
    const before = repo.getSettings(db).resumeStyle;
    const next = nextStyle(styleOf(before), params);
    if (!next) throw new ActionFailure('в правке оформления нет допустимых полей');
    return { before, next };
  },
  describe(_ctx, { before, next }) {
    const current = styleOf(before);
    const parts = STYLE_KEYS.flatMap((key) => {
      const [was, will] = [styleValue(current, key), styleValue(next, key)];
      return was === will ? [] : [`${STYLE_LABEL[key]}: ${was} → ${will}`];
    });
    return `Оформление резюме · ${parts.join(' · ') || `оставить «${PRESET_LABEL[next.preset]}»`}`;
  },
  apply({ db }, { before, next }) {
    repo.updateSettings(db, { resumeStyle: next });
    return { change: { before, after: next } };
  },
  undo: {
    read: (edit) => ({ before: nextStyle(styleOf(null), record(edit.before)), after: edit.after }),
    places: () => ['resumeStyle'],
    revert({ db }, { before, after }) {
      requireLeft('оформление резюме', repo.getSettings(db).resumeStyle, after);
      repo.updateSettings(db, { resumeStyle: before });
      return [];
    },
  },
});
