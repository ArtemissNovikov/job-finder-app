// Сервер для сквозных тестов (14 «Тестирование»): временная папка данных, несколько разобранных вакансий,
// подставной Claude. Рабочая база соискателя не трогается.
import { cpSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate, openDb } from '../src/server/db.ts';
import { ingest } from '../src/server/collector.ts';
import * as repo from '../src/server/repo.ts';
import { E2E_PORT, VACANCIES } from './data.ts';


const dataDir = mkdtempSync(join(tmpdir(), 'jobfinder-e2e-'));
// Карта и истории — демо-профиль макета (вымышленный); условия, роль, шапка и источники не заданы — профиль настроен не полностью (08 TP-0).
mkdirSync(join(dataDir, 'profile'));
for (const name of ['proximity-map.md', 'stories.md']) cpSync(join(import.meta.dirname, '..', 'prototype', 'profile', name), join(dataDir, 'profile', name));
const db = openDb(join(dataDir, 'jobfinder.db'));
migrate(db);
VACANCIES.forEach((v, i) => {
  ingest(db, 'demo', {
    externalId: String(i + 1),
    url: `https://example.com/${i + 1}`,
    title: v.title,
    company: v.company,
    description: `${v.title} в компании ${v.company}. Требования: SQL, BPMN, интеграции через REST. `.repeat(40),
    publishedAt: new Date(Date.now() - v.daysAgo * 86_400_000).toISOString(),
  });
  const [job] = repo.claimJobs(db, 1);
  repo.saveAnalysis(db, job, { verdict: v.verdict, reasons: [], analyzer: 'test', model: null, durationMs: 1 });
});
// Приложение закрыли, пока агент отвечал: реплика в разговоре о Зете осталась без ответа.
const [zeta] = repo.listVacancies(db, ['to_decide', 'rejected']).filter((v) => v.company === 'Зета');
repo.addMessage(db, repo.openConversation(db, zeta.id), 'user', 'Что в этой вакансии главное?');
db.close();

process.env.JOBFINDER_DATA_DIR = dataDir;
process.env.JOBFINDER_PORT = String(E2E_PORT);
process.env.JOBFINDER_CLAUDE = join(import.meta.dirname, 'fake-claude.ts');
process.env.JOBFINDER_WEB_DIR = join(import.meta.dirname, '..', 'dist', 'web-e2e');
await import('../src/server/main.ts');
