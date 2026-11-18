// Сборка интерфейса для сквозных тестов: React для разработки — с предупреждениями (дубль ключей и т. п.),
// в отдельную папку, чтобы не задеть рабочую сборку dist/web (14 «Тестирование»).
process.env.NODE_ENV = 'development';
const { build } = await import('vite');
await build({ mode: 'development', logLevel: 'warn', build: { outDir: '../../dist/web-e2e', emptyOutDir: true } });
