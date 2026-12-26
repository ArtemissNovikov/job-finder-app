import { useEffect, useState } from 'react';
import { SAMPLE_DOC, SAMPLE_HEADER } from '../../shared/resume-sample.ts';
import { STYLE_KEYS, STYLE_LABEL, styleOf, styleValue } from '../../shared/resume-style.ts';
import type { ResumeStyle } from '../../shared/resume-style.ts';
import { api } from '../api.ts';
import { ResumeDocument } from '../Resume.tsx';

export function StyleView({ stored, onEdit }: { stored: ResumeStyle | null; onEdit: () => void }) {
  const style = styleOf(stored);
  const [sample, setSample] = useState<'demo' | 'own'>('demo');
  const [own, setOwn] = useState<Awaited<ReturnType<typeof api.resumePreview>> | null>(null);
  useEffect(() => {
    if (sample === 'own') api.resumePreview().then(setOwn, () => setOwn(null));
  }, [sample, stored]);
  const preview = sample === 'demo' ? { doc: SAMPLE_DOC, header: SAMPLE_HEADER, lang: 'en' as const } : own;
  return (
    <div className="wide style-view">
      <table className="requirements">
        <tbody>
          {STYLE_KEYS.map((k) => (
            <tr key={k}>
              <td className="muted">{STYLE_LABEL[k]}</td>
              <td>{styleValue(style, k)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row-gap">
        <div className="segmented">
          <button type="button" className={sample === 'demo' ? 'active' : undefined} onClick={() => setSample('demo')}>
            Образец
          </button>
          <button type="button" className={sample === 'own' ? 'active' : undefined} onClick={() => setSample('own')}>
            Моё резюме
          </button>
        </div>
        <button type="button" onClick={onEdit}>
          Изменить через агента
        </button>
      </div>
      <p className="muted small">
        {sample === 'demo' ? 'Вымышленный соискатель в текущем оформлении.' : 'Ваши места работы и первые пункты из банка; под вакансию резюме собирается из самых подходящих пунктов.'} Меняется разговором с агентом: «шрифт крупнее», «заголовки синим», «как в моём резюме».
      </p>
      {sample === 'own' && own && own.doc.places.length === 0 && <p className="muted">Историй с пунктами резюме пока нет — показывать нечего.</p>}
      {preview && preview.doc.places.length > 0 && (
        <div className="resume-preview">
          <ResumeDocument doc={preview.doc} header={preview.header} lang={preview.lang} style={style} />
        </div>
      )}
    </div>
  );
}
