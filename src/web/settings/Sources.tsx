import { useCallback, useEffect, useState } from 'react';
import { countryMismatch, filterBlocked, filterTitle, noRoleNote } from '../../shared/filters.ts';
import type { Filter, FilterSource } from '../../shared/filters.ts';
import type { HirifyStatus, LinkedinState, Settings, SourceInfo } from '../../shared/types.ts';
import { BLOCK_TEXT, LINKEDIN_LOGIN_HINT } from '../../shared/types.ts';
import { api } from '../api.ts';
import { useBack } from '../common.tsx';

function FilterList({ settings, source, connected, busy, act, onAgent }: { settings: Settings; source: FilterSource; connected: boolean; busy: boolean; act: (action: () => Promise<unknown>, done?: string) => void; onAgent: () => void }) {
  const list = settings.filters.filter((f) => f.source === source);
  const sources = { linkedin: source === 'linkedin' ? connected : true, hirify: source === 'hirify' ? connected : true };
  const folded = (f: Filter) => noRoleNote(f) !== null && !f.enabled;
  const line = (f: Filter) => {
        const title = filterTitle(settings.role, f);
        const notes = [f.reset?.note, countryMismatch(f, settings.conditions), noRoleNote(f), filterBlocked(f, sources)].filter(Boolean);
        return (
          <div key={f.id} className="row-gap">
            <label className="check">
              <input type="checkbox" checked={f.enabled} disabled={busy} onChange={(e) => act(() => api.toggleFilter(f.id, e.target.checked))} />
              {title}
              {notes.length > 0 && <span className="warn-text small"> · {notes.join(' · ')}</span>}
            </label>
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => window.confirm(`Убрать фильтр «${title}»?${source === 'hirify' ? ' Сохранённый поиск в hirify тоже удалится.' : ''}`) && act(() => api.deleteFilter(f.id))}
            >
              убрать
            </button>
          </div>
        );
  };
  const old = list.filter(folded);
  return (
    <>
      {list.length === 0 && <p className="muted">Фильтров нет — попросите агента: он предложит их по вашим ролям, грейдам и странам.</p>}
      {list.filter((f) => !folded(f)).map(line)}
      {old.length > 0 && (
        <details className="filters-old">
          <summary className="muted">
            {source === 'hirify' ? 'Уже были в вашем hirify' : 'Из прежних настроек'} · не по вашим ролям ({old.length})
          </summary>
          {old.map(line)}
          <p className="muted small">Чтобы поиск заработал, скажите агенту, к какой роли он относится. Ненужный — уберите.</p>
        </details>
      )}
      <button type="button" className="quiet" disabled={busy} onClick={onAgent}>
        Добавить или изменить фильтр — через агента
      </button>
    </>
  );
}

const LINKEDIN_NOTE: Record<LinkedinState, string> = {
  idle: '',
  collecting: 'Идёт сбор.',
  login_window: 'Окно входа открыто — войдите, оно закроется само.',
  needs_login: BLOCK_TEXT.needs_login.advice,
  challenge: BLOCK_TEXT.challenge.advice,
};

function LinkedinSettings({ settings, linkedin, busy, act, onAgent }: { settings: Settings; linkedin: LinkedinState; busy: boolean; act: (action: () => Promise<unknown>, done?: string) => void; onAgent: () => void }) {
  return (
    <>
      <h2>LinkedIn</h2>
      <div className="wide">
        <p className="muted">
          Правила LinkedIn запрещают автоматический сбор: аккаунт могут ограничить — надёжнее отдельный, не основной. Сбор — без окна, в профиле браузера приложения; вход и проверки LinkedIn — только вами, в окне.{' '}
          <strong>{LINKEDIN_NOTE[linkedin]}</strong>
        </p>
        <button type="button" disabled={busy || linkedin === 'collecting' || linkedin === 'login_window'} onClick={() => act(api.linkedinLogin)}>
          Открыть окно LinkedIn
        </button>
        <p className="muted small">Для входа {LINKEDIN_LOGIN_HINT}.</p>
        <p className="muted">Фильтры — за сутки (за неделю, если прошлый сбор был давно):</p>
        <FilterList settings={settings} source="linkedin" connected={settings.linkedinLoggedIn} busy={busy} act={act} onAgent={onAgent} />
        <label className="inline-number">
          Не больше новых вакансий за проверку
          <input
            type="number"
            min={1}
            max={200}
            defaultValue={settings.linkedinMaxReads}
            onBlur={(e) => act(() => api.settings({ linkedinMaxReads: Number(e.target.value) || 50 }))}
          />
        </label>
      </div>
    </>
  );
}

export function SourcesSettings({ settings, linkedinState, onSaved, onAgent }: { settings: Settings; linkedinState: LinkedinState; onSaved: () => void; onAgent: () => void }) {
  const [sources, setSources] = useState<SourceInfo[] | null>(null);
  const [hirify, setHirify] = useState<HirifyStatus | null>(null);
  const [key, setKey] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setSources(await api.sources());
    setHirify(await api.hirify());
  }, []);
  useEffect(() => {
    load().catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)));
  }, [load]);
  useBack(() => load().then(() => setMessage(null)));

  const act = async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      if (done) setMessage(done);
      await load();
      onSaved();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const toggleSource = (id: string, on: boolean) => {
    void act(async () => {
      const now = await api.sources();
      return api.settings({ enabledSources: now.filter((s) => (s.id === id ? on : s.enabled)).map((s) => s.id) });
    });
  };

  return (
    <div className="settings">
      <h2>Источники</h2>
      <div className="wide sources-list">
        {sources?.map((s) => (
          <label key={s.id} className="check">
            <input type="checkbox" checked={s.enabled} disabled={busy} onChange={(e) => toggleSource(s.id, e.target.checked)} />
            {s.name}
          </label>
        ))}
      </div>

      <label className="wide inline-number">
        Не старше, дней — более старые публикации в анализ не идут
        <input
          type="number"
          min={1}
          max={365}
          defaultValue={settings.maxAgeDays}
          onBlur={(e) => act(() => api.settings({ maxAgeDays: Number(e.target.value) || 14 }))}
        />
      </label>

      <LinkedinSettings settings={settings} linkedin={linkedinState} busy={busy} act={act} onAgent={onAgent} />

      <h2>hirify</h2>
      <p className="wide muted">Необязательно: платный сервис вакансий hirify.me, нужен план с доступом к API. Без ключа приложение собирает только LinkedIn.</p>
      {hirify?.error && <p className="wide warn-text">{hirify.error}</p>}
      {hirify && (!hirify.hasKey || hirify.rejected) && (
        <form
          className="wide inline"
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              await api.saveHirifyKey(key);
              setKey('');
            }, 'Ключ проверен и сохранён зашифрованным.');
          }}
        >
          <label>
            Личный ключ API — hirify.me → MCP/API → API
            <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
          </label>
          <button className="primary" type="submit" disabled={busy || !key.trim()}>
            Проверить и сохранить
          </button>
        </form>
      )}
      {hirify?.hasKey && (
        <div className="wide">
          {hirify.account && (
            <p className="muted">
              Ключ сохранён · план {hirify.account.plan}
              {hirify.account.planExpiresAt && ` до ${new Date(hirify.account.planExpiresAt).toLocaleDateString('ru-RU')}`} ·
              осталось на сегодня: открытий {hirify.account.readsRemaining ?? '—'}, запросов {hirify.account.requestsRemaining ?? '—'}
            </p>
          )}
          <p className="muted">Фильтры — сохранённые поиски вашего аккаунта hirify:</p>
          <FilterList settings={settings} source="hirify" connected={!hirify.rejected} busy={busy} act={act} onAgent={onAgent} />
          <label className="inline-number">
            Не больше новых вакансий за проверку
            <input
              type="number"
              min={1}
              max={1000}
              defaultValue={settings.hirifyMaxReads}
              onBlur={(e) => act(() => api.settings({ hirifyMaxReads: Number(e.target.value) || 50 }))}
            />
          </label>
          <button type="button" className="quiet" disabled={busy} onClick={() => act(api.deleteHirifyKey, 'Ключ удалён.')}>
            Удалить ключ
          </button>
        </div>
      )}
      {message && <p className="wide muted">{message}</p>}
    </div>
  );
}
