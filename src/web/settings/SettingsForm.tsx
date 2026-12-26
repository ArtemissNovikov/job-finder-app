import { useState } from 'react';
import type { Settings } from '../../shared/types.ts';
import { api } from '../api.ts';

type FormSettings = Pick<
  Settings,
  | 'claudeModel' | 'claudeEffort' | 'concurrency' | 'profileText'
  | 'contactSearchModel' | 'contactSearchEffort'
  | 'messageModel' | 'messageEffort' | 'emailMaxChars' | 'telegramMaxChars' | 'linkedinMaxChars'
  | 'resumeModel' | 'resumeEffort'
  | 'agentModel' | 'agentEffort'
>;

export function SettingsForm({ settings, onSaved }: { settings: Settings; onSaved: () => Promise<void> }) {
  const [edits, setEdits] = useState<Partial<FormSettings>>({});
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft: FormSettings = { ...settings, ...edits };
  const set = <K extends keyof FormSettings>(key: K, value: FormSettings[K]) => {
    setEdits({ ...edits, [key]: value });
    setSaved(false);
  };
  const save = async () => {
    setError(null);
    try {
      await api.settings(edits);
      await onSaved();
      setEdits((now) => (now === edits ? {} : now));
      setSaved(true);
    } catch (err) {
      setSaved(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <form
      className="settings"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2>Анализ</h2>
      <label>
        Модель Claude
        <input value={draft.claudeModel} onChange={(e) => set('claudeModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.claudeEffort} onChange={(e) => set('claudeEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
      <label>
        Одновременно вакансий
        <input
          type="number"
          min={1}
          max={5}
          value={draft.concurrency}
          onChange={(e) => set('concurrency', Number(e.target.value) || 1)}
        />
      </label>
      <label className="wide">
        Резюме — необязательно: опыт целиком в карте близости; если вставить, уйдёт агенту дополнением, контакты приложение уберёт само
        <textarea rows={6} value={draft.profileText} onChange={(e) => set('profileText', e.target.value)} />
      </label>

      <h2>Поиск контактов</h2>
      <label>
        Модель
        <input value={draft.contactSearchModel} onChange={(e) => set('contactSearchModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.contactSearchEffort} onChange={(e) => set('contactSearchEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>

      <h2>Сообщения для отклика</h2>
      <label>
        Модель
        <input value={draft.messageModel} onChange={(e) => set('messageModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.messageEffort} onChange={(e) => set('messageEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
      <label>
        Письмо — не больше символов
        <input
          type="number"
          min={300}
          value={draft.emailMaxChars}
          onChange={(e) => set('emailMaxChars', Number(e.target.value) || 1500)}
        />
      </label>
      <label>
        Telegram — не больше символов
        <input
          type="number"
          min={100}
          value={draft.telegramMaxChars}
          onChange={(e) => set('telegramMaxChars', Number(e.target.value) || 1000)}
        />
      </label>
      <label>
        LinkedIn — не больше символов
        <input
          type="number"
          min={50}
          value={draft.linkedinMaxChars}
          onChange={(e) => set('linkedinMaxChars', Number(e.target.value) || 300)}
        />
      </label>

      <h2>Резюме под вакансию</h2>
      <label>
        Модель
        <input value={draft.resumeModel} onChange={(e) => set('resumeModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.resumeEffort} onChange={(e) => set('resumeEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>

      <h2>Агент</h2>
      <label>
        Модель
        <input value={draft.agentModel} onChange={(e) => set('agentModel', e.target.value)} />
      </label>
      <label>
        Effort
        <select value={draft.agentEffort} onChange={(e) => set('agentEffort', e.target.value)}>
          {['low', 'medium', 'high'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>

      <div className="actions">
        <button className="primary" type="submit">
          Сохранить
        </button>
        {saved && <span className="muted">Сохранено. Изменения действуют для новых вакансий.</span>}
        {error && <span className="warn-text">{error}</span>}
      </div>
    </form>
  );
}
