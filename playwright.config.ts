import { defineConfig, devices } from '@playwright/test';
import { E2E_EMPTY_PORT, E2E_PORT } from './e2e/data.ts';

// Сквозные тесты интерфейса (14 «Тестирование»): Firefox — браузер соискателя; сервер — e2e/server.ts.
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  timeout: 30_000,
  use: { baseURL: `http://127.0.0.1:${E2E_PORT}`, viewport: { width: 1300, height: 850 } },
  projects: [{ name: 'firefox', use: { ...devices['Desktop Firefox'], viewport: { width: 1300, height: 850 } } }],
  webServer: [
    {
      command: 'node --disable-warning=ExperimentalWarning e2e/server.ts',
      url: `http://127.0.0.1:${E2E_PORT}/api/state`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    // Пустой профиль — первичная настройка по шагам (e2e/onboarding.spec.ts).
    {
      command: 'node --disable-warning=ExperimentalWarning e2e/server-empty.ts',
      url: `http://127.0.0.1:${E2E_EMPTY_PORT}/api/state`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
