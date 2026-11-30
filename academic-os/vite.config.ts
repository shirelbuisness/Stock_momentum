import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  plugins: [preact()],
  build: { outDir: '../dist', emptyOutDir: true },
  // `npm run worker:dev` serves the API on :8787; `npm run dev` proxies to it.
  server: { proxy: { '/api': 'http://localhost:8787' } },
});
