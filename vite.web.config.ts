import { defineConfig } from 'vite';
import { rendererConfig } from './vite.desktop.config.ts';

export default defineConfig(({ mode }) => rendererConfig('web', {
  credentialMode: 'same-origin-cookie',
  release: mode === 'web-release',
}));
