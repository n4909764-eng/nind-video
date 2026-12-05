import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src'),
      },
    },
    define: {
      'process.env.REACT_APP_BACKEND_URL': '""',
      'process.env': {},
    },
    build: {
      sourcemap: false, // never ship source maps to production
    },
    server: {
      fs: {
        strict: true,
        deny: ['.env', '.env.*', '*.{crt,pem,key}', '**/data/**', '**/uploads/**', '**/models/**', '**/pyenv/**', '**/.git/**'],
      },
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {
        ignored: [
          '**/uploads/**',
          '**/data/**',
          '**/*.json',
          '**/dist/**',
          '**/.git/**',
          '**/public/assets/**',
        ],
      },
    },
  };
});
