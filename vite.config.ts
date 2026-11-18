import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const port = Number(process.env.JOBFINDER_PORT ?? 47821);

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: { proxy: { '/api': `http://127.0.0.1:${port}` } },
});
