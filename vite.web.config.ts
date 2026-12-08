import { defineConfig, loadEnv } from 'vite';
import { rendererConfig } from './vite.desktop.config.ts';

export default defineConfig(({ mode }) => rendererConfig('web', {
  credentialMode: 'same-origin-cookie',
  env: { ...loadEnv(mode, import.meta.dirname, ''), ...process.env },
  release: mode === 'web-release',
}));
