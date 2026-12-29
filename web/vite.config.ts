import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The web client talks to the API on the same origin, so a production deployment can serve the
 * built assets from the API host. In development the dev server proxies /v1 to the local API,
 * which keeps cookies and the CSRF-free Bearer flow identical in both modes.
 */
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: false, target: 'es2022' },
  server: {
    port: 5173,
    proxy: { '/v1': { target: process.env.ACME_API_URL ?? 'http://127.0.0.1:8787', changeOrigin: true } },
  },
});
