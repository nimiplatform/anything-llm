import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

const appRoot = import.meta.dirname;
const root = path.join(appRoot, 'frontend');
const fromFrontend = createRequire(path.join(root, 'package.json'));
const manifest = parse(readFileSync(new URL('./nimi.app.yaml', import.meta.url), 'utf8'));

const desktopBootstrap = {
  appId: manifest.app_id,
  slug: manifest.public_slug,
  displayName: manifest.locales?.en?.display_name ?? 'AnythingLLM',
  description: manifest.locales?.en?.summary ?? '',
  surfaceTone: manifest.surface_tone ?? 'dark',
  accessMode: manifest.access_mode === 'guest-preview' ? 'guest-preview' : 'auth-required',
  carrier: 'native',
  aiSlots: (manifest.ai_slots ?? []).map((slot: Record<string, unknown>) => ({
    slotId: slot.slot_id,
    capabilityContract: slot.capability_contract,
    ...(slot.label !== undefined ? { label: slot.label } : {}),
    ...(slot.description !== undefined ? { description: slot.description } : {}),
    ...(slot.required !== undefined ? { required: slot.required } : {}),
    ...(slot.local_only !== undefined ? { localOnly: slot.local_only } : {}),
  })),
};

// The upstream theme uses Tailwind 3 plugins and a dynamic color safelist.
// Compile that entry with its own configuration.
function workspaceTheme(): Plugin {
  return {
    name: 'anythingllm-workspace-theme',
    enforce: 'pre',
    async transform(source, id) {
      if (path.normalize(id.split('?')[0]) !== path.join(root, 'src', 'index.css')) return;
      const config = (await import('./frontend/tailwind.config.js')).default;
      const result = await fromFrontend('postcss')([fromFrontend('tailwindcss')({
        ...config,
        content: config.content.files.map((pattern: string) => path.resolve(root, pattern)),
      }), fromFrontend('autoprefixer')]).process(source, { from: id });
      return result.css;
    },
  };
}

export function rendererConfig(
  carrier: 'desktop' | 'web',
  nimiPluginOptions?: Parameters<typeof nimiAppVitePlugin>[0],
) {
  const outDir = path.resolve(appRoot, carrier === 'desktop' ? 'dist' : 'dist-web');
  return defineConfig({
    root,
    cacheDir: path.resolve(root, 'node_modules/.vite', carrier),
    define: {
      'import.meta.env.VITE_NIMI_PERSONAL_APP': 'true',
      'import.meta.env.VITE_NIMI_CARRIER': JSON.stringify(carrier),
      __ANYTHINGLLM_DESKTOP_BOOTSTRAP__: JSON.stringify(desktopBootstrap),
    },
    base: './',
    plugins: [
      nimiAppVitePlugin({
        root: appRoot,
        ...nimiPluginOptions,
      }),
      workspaceTheme(),
      react(),
      {
        name: 'anythingllm-nimi-entry',
        transformIndexHtml: {
          order: 'pre',
          handler: (html: string) => html.replace('/src/main.jsx', `/src/nimi/main.${carrier}.jsx`),
        },
      },
    ],
    css: { postcss: { plugins: [] } },
    resolve: {
      alias: {
        '@': path.join(root, 'src'),
        'react-toastify/dist/ReactToastify.css': path.join(appRoot, 'node_modules/react-toastify/dist/ReactToastify.css'),
        'react-toastify': path.join(appRoot, 'node_modules/react-toastify/dist/index.mjs'),
        ...Object.fromEntries(['react', 'react-dom', 'i18next', 'react-i18next'].map((name) => [name, path.join(appRoot, 'node_modules', name)])),
      },
      dedupe: ['react', 'react-dom', 'react-i18next', 'i18next'],
    },
    optimizeDeps: { include: ['@phosphor-icons/react', 'regenerator-runtime/runtime.js'] },
    worker: { format: 'es' },
    build: { outDir, emptyOutDir: true },
    server: { watch: { ignored: ['**/.nimi/local/**'] } },
  });
}

export default rendererConfig('desktop');
