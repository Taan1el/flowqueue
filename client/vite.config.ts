/// <reference types="vitest" />
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { localFirstBuild } from './localBuild.js';

// `npm run build:pages` builds with --mode pages: assets are served from
// /flowqueue/ on GitHub Pages and the dashboard runs against the in-browser
// demo instead of calling the Express API.
export default defineConfig(({ mode }) => {
  const isPagesBuild = mode === 'pages';
  const env = loadEnv(mode, process.cwd(), '');

  return {
    plugins: [
      react(),
      // The Pages build is a local-first app: a Content-Security-Policy with no
      // external hosts, a web app manifest and an offline service worker.
      ...(isPagesBuild
        ? [
            localFirstBuild({
              base: '/flowqueue/',
              id: 'flowqueue',
              name: 'FlowQueue',
              description: 'Size and tune a job queue from your own job history, in this browser.',
            }),
          ]
        : []),
    ],
    // Fonts stay files, never data: URIs, so the policy of the Pages build and of the
    // server (font-src 'self') can forbid data: fonts.
    build: { assetsInlineLimit: 0 },
    base: isPagesBuild ? '/flowqueue/' : '/',
    define: {
      'import.meta.env.VITE_DEMO_MODE': JSON.stringify(isPagesBuild ? 'true' : 'false'),
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: env.VITE_API_TARGET || 'http://localhost:4000',
          changeOrigin: true,
        },
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      // The workspace and planner suites render the whole app and import files
      // through it. Alone they finish in 2 to 3 seconds, but with every file
      // running in parallel on a busy machine they can pass the 5 second default.
      testTimeout: 15000,
    },
  };
});
