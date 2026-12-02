import path from 'node:path';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

const root = path.join(import.meta.dirname, 'frontend');
const fromFrontend = createRequire(path.join(root, 'package.json'));

// The upstream theme uses Tailwind 3 plugins and a dynamic color safelist.
// Compile that entry with its own configuration. Kit styles use Tailwind 4.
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

export function rendererConfig(carrier: 'desktop' | 'web') {
  return defineConfig({
    root,
    define: { 'import.meta.env.VITE_NIMI_PERSONAL_APP': 'true', 'import.meta.env.VITE_NIMI_CARRIER': JSON.stringify(carrier) },
    base: './',
    plugins: [
      workspaceTheme(), react(), tailwind(),
      { name: 'anythingllm-nimi-entry', transformIndexHtml: { order: 'pre', handler: (html: string) =>
        html.replace('/src/main.jsx', '/src/nimi/main.' + carrier + '.jsx') } },
    ],
    css: { postcss: { plugins: [] } },
    resolve: { alias: { '@': path.join(root, 'src'), 'react-toastify/dist/ReactToastify.css': path.join(import.meta.dirname, 'node_modules/react-toastify/dist/ReactToastify.css'), 'react-toastify': path.join(import.meta.dirname, 'node_modules/react-toastify/dist/index.mjs'), ...Object.fromEntries(['react', 'react-dom', 'i18next', 'react-i18next'].map(name => [name, path.join(import.meta.dirname, 'node_modules', name)])) }, dedupe: ['react', 'react-dom', 'react-i18next', 'i18next'] },
    optimizeDeps: { include: ['@phosphor-icons/react', 'regenerator-runtime/runtime.js'] },
    worker: { format: 'es' },
    build: { outDir: path.resolve(root, carrier === 'desktop' ? '../dist' : '../dist-web'), emptyOutDir: true },
    server: { watch: { ignored: ['**/.nimi/local/**'] } },
  });
}
export default rendererConfig('desktop');
