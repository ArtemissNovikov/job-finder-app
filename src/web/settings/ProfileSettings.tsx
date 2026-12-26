import { useCallback, useEffect, useRef, useState } from 'react';
import { conditionValue } from '../../shared/conditions.ts';
import { styleName } from '../../shared/resume-style.ts';
import { plural } from '../../shared/text.ts';
import type { ProximityEntry, Settings, StoriesView } from '../../shared/types.ts';
import { api } from '../api.ts';
import { AgentChat } from '../Chat.tsx';
import type { ChatPrefill } from '../Chat.tsx';
import { ConditionsView } from './ConditionsView.tsx';
import { MapView } from './MapView.tsx';
import { RoleView } from './RoleView.tsx';
import { MessageRulesView, ResumeRulesView } from './Rules.tsx';
import { StoriesList } from './StoriesList.tsx';
import { StyleView } from './StyleView.tsx';

export function ProfileSettings({ settings, onChanged, ask }: { settings: Settings; onChanged: () => void; ask: ChatPrefill | null }) {
  const [entries, setEntries] = useState<ProximityEntry[] | null>(null);
  const [stories, setStories] = useState<StoriesView | null>(null);
  const [view, setView] = useState<'map' | 'stories' | 'conditions' | 'role' | 'rules' | 'messages' | 'style' | null>(null);
  const [chat, setChat] = useState<ChatPrefill | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const [map, list] = await Promise.all([api.proximityMap(), api.stories()]);
      setEntries(map);
      setStories(list);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ask) return;
    setChat(ask);
    top.current?.scrollIntoView({ block: 'start' });
  }, [ask]);

  // Общий разговор при закрытии не удаляется (ADR 0012, дополнение 2026-11-18).
  const closeChat = () => setChat(null);
  const toggle = (next: 'map' | 'stories' | 'conditions' | 'role' | 'rules' | 'messages' | 'style') => setView(view === next ? null : next);

  const count = (level: string) => entries?.filter((e) => e.level === level).length ?? 0;
  const storyCount = stories?.places.reduce((n, p) => n + p.stories.length, 0) ?? 0;
  return (
    <div className="settings" ref={top}>
      <h2>Профиль</h2>
      <div className="wide profile-tiles">
        <div className="profile-tile">
          <strong>Карта близости</strong>
          {entries && entries.length > 0 ? (
            <span className="muted">
              {entries.length} {plural(entries.length, 'запись', 'записи', 'записей')} · есть {count('have')} · близко {count('near')} · далеко {count('far')}
            </span>
          ) : (
            <span className="warn-text">Карта пуста — анализ через Claude не запустится</span>
          )}
        </div>
        <div className="profile-tile">
          <strong>Список историй</strong>
          {stories && storyCount > 0 ? (
            <span className="muted">
              {storyCount} {plural(storyCount, 'история', 'истории', 'историй')} · {stories.places.length}{' '}
              {plural(stories.places.length, 'место', 'места', 'мест')} работы
            </span>
          ) : (
            <span className="warn-text">Историй нет — сообщениям для отклика не из чего писать</span>
          )}
        </div>
        <div className="profile-tile">
          <strong>Мои условия</strong>
          <span className="muted">
            языки: {conditionValue(settings.conditions, 'languages')} · стран: в любом формате — {settings.conditions.anyFormat.length}, только удалённо — {settings.conditions.remoteOnly.length}
          </span>
        </div>
        <div className="profile-tile">
          <strong>Роль</strong>
          {settings.role.roles.length ? (
            <span className="muted">
              {settings.role.name || 'без названия'} · ролей в таблице: {settings.role.roles.length} · чужих профессий: {settings.role.foreignProfessions.length}
            </span>
          ) : (
            <span className="warn-text">Таблица ролей и грейдов пустая — роль и грейд вакансий не оцениваются</span>
          )}
        </div>
        <div className="profile-tile">
          <strong>Правила резюме</strong>
          <span className="muted">
            {settings.resumeRules.length
              ? `${settings.resumeRules.length} ${plural(settings.resumeRules.length, 'правило', 'правила', 'правил')}`
              : 'нет — по правилам по умолчанию (19)'}{' '}
            · сводка до {settings.resumeSummaryMaxChars} символов
          </span>
        </div>
        <div className="profile-tile">
          <strong>Оформление резюме</strong>
          <span className="muted">
            {styleName(settings.resumeStyle)}
          </span>
        </div>
        <div className="profile-tile">
          <strong>Правила сообщений</strong>
          <span className="muted">
            {settings.messageRules.length
              ? `${settings.messageRules.length} ${plural(settings.messageRules.length, 'правило', 'правила', 'правил')}`
              : 'нет — вступление и подпись без ваших формулировок'}
          </span>
        </div>
      </div>
      {error && <p className="wide warn-text">{error}</p>}
      <div className="actions">
        {!chat && (
          <button className="primary" type="button" onClick={() => setChat({ text: '', nonce: Date.now() })}>
            Поговорить с агентом
          </button>
        )}
        <button type="button" className={view === 'map' ? 'active' : undefined} onClick={() => toggle('map')}>
          {view === 'map' ? 'Скрыть карту' : 'Показать карту'}
        </button>
        <button type="button" className={view === 'stories' ? 'active' : undefined} onClick={() => toggle('stories')}>
          {view === 'stories' ? 'Скрыть истории' : 'Показать истории'}
        </button>
        <button type="button" className={view === 'conditions' ? 'active' : undefined} onClick={() => toggle('conditions')}>
          {view === 'conditions' ? 'Скрыть условия' : 'Показать условия'}
        </button>
        <button type="button" className={view === 'role' ? 'active' : undefined} onClick={() => toggle('role')}>
          {view === 'role' ? 'Скрыть роль' : 'Показать роль'}
        </button>
        <button type="button" className={view === 'rules' ? 'active' : undefined} onClick={() => toggle('rules')}>
          {view === 'rules' ? 'Скрыть правила резюме' : 'Показать правила резюме'}
        </button>
        <button type="button" className={view === 'style' ? 'active' : undefined} onClick={() => toggle('style')}>
          {view === 'style' ? 'Скрыть оформление' : 'Показать оформление'}
        </button>
        <button type="button" className={view === 'messages' ? 'active' : undefined} onClick={() => toggle('messages')}>
          {view === 'messages' ? 'Скрыть правила сообщений' : 'Показать правила сообщений'}
        </button>
      </div>
      <p className="wide muted small">
        Правки — только через агента: карта, истории, мои условия, роль, правила резюме и сообщений, общее. Хранятся в приложении; после каждой правки выгружаются в папку данных приложения (profile).
      </p>
      {chat && (
        <div className="wide settings-chat">
          <AgentChat
            vacancyId={null}
            prefill={chat}
            onClose={closeChat}
            onChanged={() => {
              void load();
              onChanged();
            }}
          />
        </div>
      )}
      {view === 'map' && entries && <MapView entries={entries} />}
      {view === 'stories' && stories && <StoriesList stories={stories} />}
      {view === 'conditions' && (
        <ConditionsView conditions={settings.conditions} onEdit={() => setChat({ text: 'Хочу поправить мои условия: ', nonce: Date.now() })} />
      )}
      {view === 'style' && <StyleView stored={settings.resumeStyle} onEdit={() => setChat({ text: 'Оформление резюме: ', nonce: Date.now() })} />}
      {view === 'messages' && <MessageRulesView rules={settings.messageRules} onEdit={() => setChat({ text: 'Правила сообщений: ', nonce: Date.now() })} />}
      {view === 'role' && <RoleView role={settings.role} onEdit={() => setChat({ text: 'Хочу поправить роль: ', nonce: Date.now() })} />}
      {view === 'rules' && (
        <ResumeRulesView rules={settings.resumeRules} summaryMax={settings.resumeSummaryMaxChars} onEdit={() => setChat({ text: 'Правила резюме: ', nonce: Date.now() })} />
      )}
    </div>
  );
}
