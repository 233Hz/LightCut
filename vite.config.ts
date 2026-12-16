import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig(({ command }) => ({
  // GitHub Pages project site is served from /<repo>/; keep dev at root so
  // local e2e scripts (http://127.0.0.1:5174/) keep working.
  base: command === 'build' ? '/LightCut/' : '/',
  plugins: [react()],
  worker: { format: 'es' },
  server: { port: 5173, host: '127.0.0.1' },
  build: { target: 'es2022', chunkSizeWarningLimit: 1600 },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
}));
