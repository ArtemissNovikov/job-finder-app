import type { LinkedinSearch, Settings } from '../shared/types.ts';
import { isTimeZone } from '../shared/time.ts';
import { HEADER_FIELDS } from '../shared/resume.ts';
import type { ResumeHeader } from '../shared/resume.ts';

function isSearch(s: unknown): s is LinkedinSearch {
  const v = s as LinkedinSearch;
  return !!v && typeof v.id === 'string' && typeof v.label === 'string' && typeof v.keywords === 'string' && v.keywords.trim() !== ''
    && /^\d+$/.test(v.geoId) && typeof v.enabled === 'boolean';
}

// Проверка правки настроек — общая для формы настроек и агента настройки (ADR 0012): неверные значения отбрасываются.

export function sanitizeSettings(body: Partial<Settings>): Partial<Settings> {
  const patch: Partial<Settings> = {};
  if (typeof body.autoContinue === 'boolean') patch.autoContinue = body.autoContinue;
  if (body.perWindowCap === null || (Number.isInteger(body.perWindowCap) && Number(body.perWindowCap) > 0)) {
    patch.perWindowCap = body.perWindowCap ?? null;
  }
  if (Number.isInteger(body.concurrency) && Number(body.concurrency) >= 1 && Number(body.concurrency) <= 5) {
    patch.concurrency = body.concurrency;
  }
  if (typeof body.claudeModel === 'string' && /^[\w.-]+$/.test(body.claudeModel)) patch.claudeModel = body.claudeModel;
  if (typeof body.claudeEffort === 'string' && /^(low|medium|high|xhigh|max)$/.test(body.claudeEffort)) {
    patch.claudeEffort = body.claudeEffort;
  }
  if (typeof body.profileText === 'string') patch.profileText = body.profileText;
  if (Number.isInteger(body.agentHistoryLimit) && Number(body.agentHistoryLimit) >= 6 && Number(body.agentHistoryLimit) <= 200) {
    patch.agentHistoryLimit = body.agentHistoryLimit;
  }
  if (Array.isArray(body.enabledSources) && body.enabledSources.every((id) => typeof id === 'string')) {
    patch.enabledSources = body.enabledSources;
  }
  if (body.hirifyFeedIds === null || (Array.isArray(body.hirifyFeedIds) && body.hirifyFeedIds.every(Number.isInteger))) {
    patch.hirifyFeedIds = body.hirifyFeedIds ?? null;
  }
  if (Number.isInteger(body.hirifyMaxReads) && Number(body.hirifyMaxReads) >= 1 && Number(body.hirifyMaxReads) <= 1000) {
    patch.hirifyMaxReads = body.hirifyMaxReads;
  }
  if (Array.isArray(body.linkedinSearches) && body.linkedinSearches.every(isSearch)) {
    patch.linkedinSearches = body.linkedinSearches.map((s) => ({ id: s.id, label: s.label, keywords: s.keywords, geoId: s.geoId, remote: s.remote === true, enabled: s.enabled }));
  }
  if (Number.isInteger(body.linkedinMaxReads) && Number(body.linkedinMaxReads) >= 1 && Number(body.linkedinMaxReads) <= 200) {
    patch.linkedinMaxReads = body.linkedinMaxReads;
  }
  if (typeof body.prefilterModel === 'string' && /^[\w.-]+$/.test(body.prefilterModel)) patch.prefilterModel = body.prefilterModel;
  if (typeof body.prefilterEffort === 'string' && /^(low|medium|high|xhigh|max)$/.test(body.prefilterEffort)) patch.prefilterEffort = body.prefilterEffort;
  if (Number.isInteger(body.maxAgeDays) && Number(body.maxAgeDays) >= 1 && Number(body.maxAgeDays) <= 365) patch.maxAgeDays = body.maxAgeDays;
  if (Number.isInteger(body.emailMaxChars) && Number(body.emailMaxChars) >= 300) patch.emailMaxChars = body.emailMaxChars;
  if (Number.isInteger(body.telegramMaxChars) && Number(body.telegramMaxChars) >= 100) patch.telegramMaxChars = body.telegramMaxChars;
  if (Number.isInteger(body.linkedinMaxChars) && Number(body.linkedinMaxChars) >= 50) patch.linkedinMaxChars = body.linkedinMaxChars;
  if (typeof body.messageModel === 'string' && /^[\w.-]+$/.test(body.messageModel)) patch.messageModel = body.messageModel;
  if (typeof body.messageEffort === 'string' && /^(low|medium|high|xhigh|max)$/.test(body.messageEffort)) patch.messageEffort = body.messageEffort;
  if (typeof body.contactSearchModel === 'string' && /^[\w.-]+$/.test(body.contactSearchModel)) patch.contactSearchModel = body.contactSearchModel;
  if (typeof body.contactSearchEffort === 'string' && /^(low|medium|high|xhigh|max)$/.test(body.contactSearchEffort)) {
    patch.contactSearchEffort = body.contactSearchEffort;
  }
  if (typeof body.agentModel === 'string' && /^[\w.-]+$/.test(body.agentModel)) patch.agentModel = body.agentModel;
  if (typeof body.agentEffort === 'string' && /^(low|medium|high|xhigh|max)$/.test(body.agentEffort)) patch.agentEffort = body.agentEffort;
  if (isTimeZone(body.timeZone)) patch.timeZone = body.timeZone;
  const w = body.workHours;
  if (w && Array.isArray(w.days) && w.days.length && w.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)
    && Number.isInteger(w.from) && Number.isInteger(w.to) && w.from >= 0 && w.to <= 24 && w.from < w.to) {
    patch.workHours = { days: [...new Set(w.days)].sort(), from: w.from, to: w.to };
  }
  if (typeof body.resumeModel === 'string' && /^[\w.-]+$/.test(body.resumeModel)) patch.resumeModel = body.resumeModel;
  if (typeof body.resumeEffort === 'string' && /^(low|medium|high|xhigh|max)$/.test(body.resumeEffort)) patch.resumeEffort = body.resumeEffort;
  // Папка PDF резюме (08 RV-10): полный путь — Windows (C:\…, \\сервер) или Mac (/Users/…) — или null — «Загрузки».
  if (body.resumeDir === null || (typeof body.resumeDir === 'string' && /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(body.resumeDir.trim()))) {
    patch.resumeDir = body.resumeDir === null ? null : body.resumeDir.trim();
  }
  // Шапка резюме (19 RS-05) — форма «Настройки → Профиль»; только строки, по языкам.
  if (body.resumeHeaders && typeof body.resumeHeaders === 'object') {
    const clean = (h: unknown) => (h && typeof h === 'object' ? Object.fromEntries(HEADER_FIELDS.map((k) => [k, String((h as Record<string, unknown>)[k] ?? '').trim()])) : null) as ResumeHeader | null;
    patch.resumeHeaders = { en: clean(body.resumeHeaders.en), ru: clean(body.resumeHeaders.ru) };
  }
  // 19 RS-06: длина сводки для проверки.
  if (Number.isInteger(body.resumeSummaryMaxChars) && body.resumeSummaryMaxChars! >= 150 && body.resumeSummaryMaxChars! <= 1000) {
    patch.resumeSummaryMaxChars = body.resumeSummaryMaxChars;
  }
  // «Мои условия» и правила резюме здесь не меняются: только агент с подтверждением (06 CN-02, 19 RS-18).
  return patch;
}
