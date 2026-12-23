import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { compileFunction } from 'node:vm';
import { transformSync } from 'esbuild';
import { act, createElement as h } from 'react';
import { castToType } from '../frontend/src/utils/types.js';

const require = createRequire(import.meta.url);
const { JSDOM } = createRequire(new URL('../server/package.json', import.meta.url))('jsdom');

// Load the renderer components with the app's React version and stub unrelated
// controls. Keep the real autosave, input, sidebar, and their events together.
function loadComponent(path, imports) {
  const source = readFileSync(new URL(`../frontend/src/${path}/index.jsx`, import.meta.url), 'utf8');
  const { code } = transformSync(source, { loader: 'jsx', jsx: 'automatic', format: 'cjs', sourcefile: path });
  const mod = {};
  compileFunction(code, ['module', 'require'], { filename: path })(mod, (id) => imports[id] ?? require(id));
  return mod.exports;
}

test('a saved workspace rename refreshes the mounted sidebar, a failed rename leaves it intact', async (t) => {
  const { window } = new JSDOM('<div id="root"></div>');
  const { document, FormData, CustomEvent } = window;
  const globals = { window, document, FormData, CustomEvent, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const root = require('react-dom/client').createRoot(document.getElementById('root'));
  t.after(() => {
    act(() => root.unmount());
    window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  });

  let saved = { id: 1, slug: 'coast', name: 'Old name' };
  const workspace = {
    bySlug: async () => saved,
    all: t.mock.fn(async () => [saved]),
    orderWorkspaces: (list) => list,
    update: async (slug, { name }) => {
      assert.equal(slug, saved.slug);
      if (name === 'Rejected') return { workspace: null, message: 'Rejected' };
      saved = { ...saved, name };
      return { workspace: saved };
    },
  };
  const empty = () => null;
  const toast = t.mock.fn();
  const imports = {
    '@/models/workspace': workspace,
    '@/utils/types': { castToType },
    '@/utils/toast': toast,
    'react-i18next': { useTranslation: () => ({ t: (key) => key }) },
    '@phosphor-icons/react': { Check: empty, DotsSixVertical: empty },
    'react-router-dom': { Link: 'a', useNavigate: empty, useParams: () => saved, useMatch: empty },
    '@/utils/paths': { workspace: { chat: (slug) => slug } },
    '@/utils/permissions': { PERMISSIONS: {}, userCan: () => false },
    '@/utils/constants': {}, '@/utils/request': {}, '@/utils/lastWorkspaceThread': {},
    '@/hooks/useUser': () => ({}),
    '../../Modals/ManageWorkspace': { useManageWorkspaceModal: () => ({}) },
    './ThreadContainer': empty,
    'react-loading-skeleton': empty, 'react-loading-skeleton/dist/skeleton.css': {},
    'react-beautiful-dnd': {
      DragDropContext: ({ children }) => children,
      Droppable: ({ children }) => children({}),
      Draggable: ({ children }) => children({}, {}),
    },
    './SuggestedChatMessages': empty,
  };
  const general = 'pages/WorkspaceSettings/GeneralAppearance';
  const sidebar = loadComponent('components/Sidebar/ActiveWorkspaces', imports);
  imports['@/components/Sidebar/ActiveWorkspaces'] = sidebar;
  imports['@/components/AutosaveForm'] = loadComponent('components/AutosaveForm', imports);
  imports['./WorkspaceName'] = loadComponent(`${general}/WorkspaceName`, imports);
  imports['./DeleteWorkspace'] = loadComponent(`${general}/DeleteWorkspace`, imports);
  const settings = loadComponent(general, imports);
  await act(async () => {
    root.render(h('main', null, h(sidebar.default), h(settings.default, { slug: saved.slug })));
  });

  const row = document.querySelector('[role="listitem"]');
  const input = document.querySelector('input[name="name"]');
  async function rename(value) {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setValue.call(input, value);
    await act(async () => input.dispatchEvent(new window.Event('input', { bubbles: true })));
    await act(async () => input.form.requestSubmit());
  }

  assert.equal(row.textContent, 'Old name');
  await rename('Rejected');
  assert.equal(toast.mock.callCount(), 1);
  assert.equal(row.textContent, 'Old name');
  assert.equal(workspace.all.mock.callCount(), 1);
  await rename('海岸资料库 A');
  assert.equal(row.textContent, '海岸资料库 A');
  assert.equal(workspace.all.mock.callCount(), 2);
  assert.match(document.querySelector('label').textContent, /common.saved/);

  const confirm = t.mock.method(window, 'confirm', () => false);
  document.querySelector('button').click();
  assert.match(confirm.mock.calls[0].arguments[0], /海岸资料库 A/);
});
