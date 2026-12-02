import { defineConfig, loadEnv, mergeConfig } from 'vite';
import { nimiWebViteConfig } from '@nimiplatform/app-tools/web';
import { rendererConfig } from './vite.desktop.config.ts';
export default defineConfig(({ command, mode }) => mergeConfig(rendererConfig('web'), nimiWebViteConfig({
  credentialMode: 'same-origin-cookie',
  root: import.meta.dirname,
  env: { ...loadEnv(mode, import.meta.dirname, ''), ...process.env },
  serve: command === 'serve',
  release: mode === 'web-release',
})));
