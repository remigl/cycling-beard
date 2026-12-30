import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {existsSync} from 'node:fs';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  for (const name of ['sync-cache.json', 'api-cache.json', '.sync-cache.json']) {
    if (existsSync(path.resolve(__dirname, 'public', 'data', name))) {
      throw new Error(`Déplacer ${name} vers .sync-cache/ avant de lancer Vite.`);
    }
  }
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
        'three/webgpu': path.resolve(__dirname, 'node_modules/three/build/three.webgpu.js'),
             },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
