// Vite + Vitest config; /api/v1 is proxied to the backend in dev, as nginx does in compose.
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, proxy: { '/api/v1': 'http://localhost:3000' } },
  test: { environment: 'jsdom', setupFiles: ['./test/setup.js'], globals: false },
});
