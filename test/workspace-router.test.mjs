import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { compileFunction } from 'node:vm';
import { buildSync, transformSync } from 'esbuild';
import { act, createElement as h } from 'react';

const require = createRequire(import.meta.url);
const fromFrontend = createRequire(new URL('../frontend/package.json', import.meta.url));
const { JSDOM } = createRequire(new URL('../server/package.json', import.meta.url))('jsdom');

function load(code, resolve) {
  const mod = { exports: {} };
  compileFunction(code, ['module', 'exports', 'require'])(mod, mod.exports, resolve);
  return mod.exports;
}

test('the first route renders even when it finishes between render and subscription', async (t) => {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'file:///dist/index.html' });
  const { document } = window;
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = require('react-dom/client').createRoot(document.getElementById('root'));
  t.after(() => {
    act(() => root.unmount());
    window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });

  // As in vite.desktop.config.ts, use the App's React with the frontend's RouterProvider.
  const bundle = buildSync({
    entryPoints: [fromFrontend.resolve('react-router-dom')], platform: 'node',
    bundle: true, write: false, external: ['react', 'react-dom'],
  });
  const rr = load(bundle.outputFiles[0].text, require);
  const router = rr.createHashRouter([{ path: '/', element: h('main', null, 'Workspace') }]);
  t.after(() => router.dispose());
  // The route became ready before the first subscriber was attached. There
  // will be no subsequent navigation to deliver another notification.
  let pending = true;
  const firstRoute = {
    ...router,
    get state() { return pending ? { ...router.state, initialized: false } : router.state; },
    subscribe(listener) {
      pending = false;
      return router.subscribe(listener);
    },
  };

  const source = readFileSync(new URL('../frontend/src/workspace-router.jsx', import.meta.url), 'utf8');
  const { code } = transformSync(source, {
    loader: 'jsx', jsx: 'automatic', format: 'cjs',
    define: { 'import.meta.env': JSON.stringify({ VITE_NIMI_CARRIER: 'desktop', VITE_NIMI_PERSONAL_APP: true }) },
  });
  const { default: WorkspaceRouter } = load(code, (id) => {
    if (id === 'react-router-dom') return { ...rr, createHashRouter: () => firstRoute };
    if (id === '@/components/Preloader') return { FullScreenLoader: () => 'loading' };
    if (id.startsWith('@/') || id === 'regenerator-runtime/runtime.js') return () => null;
    return require(id);
  });
  await act(async () => root.render(h(WorkspaceRouter)));
  assert.equal(document.querySelector('main')?.textContent, 'Workspace');
});
