// Separate build for the hidden admin panel: nothing of it ends up in the public app bundle.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  root: path.resolve(import.meta.dirname, 'admin'),
  base: './',
  plugins: [react()],
  build: {
    outDir: path.resolve(import.meta.dirname, 'admin-dist'),
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 0,
  },
});
