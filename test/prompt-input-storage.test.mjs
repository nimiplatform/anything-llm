import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {
  PROMPT_DRAFT_CLEARED_EVENT,
  USER_PROMPT_INPUT_MAP,
  clearPromptInputDraft,
  clearPromptInputStorage,
  getPromptInputScope,
  getPromptInputStorageKey,
  movePromptInputDraft,
  readPromptInputDraft,
  resolvePromptInputScope,
  setPromptInputScope,
  writePromptInputDraft,
} from '../frontend/src/utils/promptInputStorage.js';

const appRoot = path.resolve(import.meta.dirname, '..');
const requireFrontend = createRequire(path.join(appRoot, 'frontend', 'package.json'));
const debounce = requireFrontend('lodash.debounce');

function createMemoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key(index) {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
    removeItem(key) {
      store.delete(String(key));
    },
    clear() {
      store.clear();
    },
    keys() {
      return Array.from(store.keys());
    },
  };
}

function installBrowserGlobals() {
  const previousLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const storage = createMemoryStorage();
  const win = new EventTarget();
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: win,
    configurable: true,
    writable: true,
  });
  clearPromptInputStorage();

  return {
    storage,
    win,
    restore() {
      clearPromptInputStorage();
      if (previousLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', previousLocalStorage);
      } else {
        delete globalThis.localStorage;
      }
      if (previousWindow) {
        Object.defineProperty(globalThis, 'window', previousWindow);
      } else {
        delete globalThis.window;
      }
    },
  };
}

test('two distinct web identities (viewKey A vs viewKey B) with the same workspace slug never see each other drafts', () => {
  const env = installBrowserGlobals();
  try {
    env.storage.setItem('theme', 'dark');

    // Distinct viewKeys without accountId
    const scopeA = resolvePromptInputScope({
      carrier: 'web',
      snapshot: { pendingRevocation: false, identity: { status: 'signed-in', user: null } },
      viewKey: 'web-1-1',
    });
    const scopeB = resolvePromptInputScope({
      carrier: 'web',
      snapshot: { pendingRevocation: false, identity: { status: 'signed-in', user: null } },
      viewKey: 'web-2-2',
    });
    assert.notEqual(scopeA, scopeB);

    setPromptInputScope(scopeA);
    writePromptInputDraft('general', 'Account A secret draft', scopeA);
    assert.equal(readPromptInputDraft('general', scopeA), 'Account A secret draft');
    assert.equal(env.storage.getItem(USER_PROMPT_INPUT_MAP), null);
    assert.ok(env.storage.getItem(getPromptInputStorageKey(scopeA)));

    // Switch to Identity B (same workspace slug "general")
    setPromptInputScope(scopeB);
    assert.equal(readPromptInputDraft('general', scopeB), '');
    assert.equal(env.storage.getItem(getPromptInputStorageKey(scopeA)), null);
    assert.equal(env.storage.getItem('theme'), 'dark');

    writePromptInputDraft('general', 'Account B own draft', scopeB);
    assert.equal(readPromptInputDraft('general', scopeB), 'Account B own draft');
    assert.equal(env.storage.getItem(USER_PROMPT_INPUT_MAP), null);
  } finally {
    env.restore();
  }
});

test('web carrier isolates accounts across mid-session tab close even when viewKey resets to web-1-1', () => {
  const env = installBrowserGlobals();
  try {
    const scopeA = resolvePromptInputScope({
      carrier: 'web',
      snapshot: {
        pendingRevocation: false,
        identity: { status: 'signed-in', user: { accountId: 'acct-a', displayName: 'Alice' } },
      },
      viewKey: 'web-1-1',
    });
    setPromptInputScope(scopeA);
    writePromptInputDraft('general', 'Alice unsent draft before tab close', scopeA);

    // Simulate tab close without sign-out: in-memory scope resets, localStorage persists
    setPromptInputScope(null);
    assert.ok(env.storage.getItem(getPromptInputStorageKey(scopeA)));

    // Account B opens a new tab where app-shell's in-memory viewKey counter starts at web-1-1 again
    const scopeB = resolvePromptInputScope({
      carrier: 'web',
      snapshot: {
        pendingRevocation: false,
        identity: { status: 'signed-in', user: { accountId: 'acct-b', displayName: 'Bob' } },
      },
      viewKey: 'web-1-1',
    });
    assert.notEqual(scopeA, scopeB);

    setPromptInputScope(scopeB);
    assert.equal(readPromptInputDraft('general', scopeB), '');
    assert.equal(env.storage.getItem(getPromptInputStorageKey(scopeA)), null);

    // Same-account page refresh preserves Bob's draft
    writePromptInputDraft('general', 'Bob refreshed draft', scopeB);
    setPromptInputScope(null);
    setPromptInputScope(scopeB);
    assert.equal(readPromptInputDraft('general', scopeB), 'Bob refreshed draft');
  } finally {
    env.restore();
  }
});

test('desktop carrier isolates accounts by per-account workspaceId even when Electron recreates the window with connection-1', () => {
  const env = installBrowserGlobals();
  try {
    const scopeA = resolvePromptInputScope({
      carrier: 'desktop',
      viewKey: 'connection-1',
      workspaceId: '11111111-1111-4111-8111-111111111111',
    });
    const scopeB = resolvePromptInputScope({
      carrier: 'desktop',
      viewKey: 'connection-1',
      workspaceId: '22222222-2222-4222-8222-222222222222',
    });
    assert.notEqual(scopeA, scopeB);
    assert.equal(
      resolvePromptInputScope({ carrier: 'desktop', viewKey: 'connection-1', workspaceId: null }),
      null,
    );

    setPromptInputScope(scopeA);
    writePromptInputDraft('general', 'Desktop Account A draft', scopeA);

    // Simulate Electron window.destroy() -> createMainWindow() without renderer sign-out handler
    setPromptInputScope(null);
    assert.ok(env.storage.getItem(getPromptInputStorageKey(scopeA)));

    // Account B launches and resolves its own workspaceId
    setPromptInputScope(scopeB);
    assert.equal(readPromptInputDraft('general', scopeB), '');
    assert.equal(env.storage.getItem(getPromptInputStorageKey(scopeA)), null);

    // Same-account restart preserves Account B's draft
    writePromptInputDraft('general', 'Desktop Account B draft', scopeB);
    setPromptInputScope(null);
    setPromptInputScope(scopeB);
    assert.equal(readPromptInputDraft('general', scopeB), 'Desktop Account B draft');
  } finally {
    env.restore();
  }
});

test('sign-out / revocation clears drafts, cancels pending debounced writes, blocks unmount flush, and scrubs legacy unscoped keys', () => {
  const env = installBrowserGlobals();
  try {
    env.storage.setItem('theme', 'dark');
    env.storage.setItem(USER_PROMPT_INPUT_MAP, JSON.stringify({ general: 'legacy leaked draft' }));

    const scopeA = resolvePromptInputScope({
      carrier: 'web',
      snapshot: {
        pendingRevocation: false,
        identity: { status: 'signed-in', user: { accountId: 'acct-a' } },
      },
      viewKey: 'web-1-1',
    });
    setPromptInputScope(scopeA);

    // Legacy unscoped draft is never hydrated and is scrubbed on sign-in
    assert.equal(readPromptInputDraft('general', scopeA), '');
    assert.equal(env.storage.getItem(USER_PROMPT_INPUT_MAP), null);

    // Re-seed legacy unscoped key and queue a pending debounced write as if Account A is typing
    env.storage.setItem(USER_PROMPT_INPUT_MAP, JSON.stringify({ general: 'legacy again' }));
    writePromptInputDraft('general', 'persisted before typing', scopeA);

    const debouncedWrite = debounce((value, slug, scope) => {
      writePromptInputDraft(slug, value, scope);
    }, 500);
    let cancelEvents = 0;
    env.win.addEventListener(PROMPT_DRAFT_CLEARED_EVENT, (e) => {
      if (!e?.detail?.storageKey || e.detail.storageKey === 'general') {
        cancelEvents += 1;
        debouncedWrite.cancel();
      }
    });

    debouncedWrite('in-flight secret draft', 'general', scopeA);

    // Sign out / nimi:revoked fires BEFORE React unmounts PromptInput and flushes cleanup
    clearPromptInputStorage();
    debouncedWrite.flush();

    // Even a direct stale write with captured scopeA fails closed
    writePromptInputDraft('general', 'stale flush attempt', scopeA);

    assert.equal(cancelEvents, 1);
    assert.equal(getPromptInputScope(), null);
    assert.equal(readPromptInputDraft('general', scopeA), '');
    assert.equal(readPromptInputDraft('general'), '');
    assert.deepEqual(env.storage.keys(), ['theme']);

    // pendingRevocation and signed-out snapshots always resolve to null scope
    assert.equal(
      resolvePromptInputScope({
        carrier: 'web',
        snapshot: {
          pendingRevocation: true,
          identity: { status: 'signed-in', user: { accountId: 'acct-a' } },
        },
        viewKey: 'web-1-1',
      }),
      null,
    );
    assert.equal(
      resolvePromptInputScope({
        carrier: 'web',
        snapshot: { pendingRevocation: false, identity: { status: 'signed-out' } },
        viewKey: 'web-1-1',
      }),
      null,
    );
  } finally {
    env.restore();
  }
});

test('direct in-tab account switch blocks stale scope flush from writing into the new account bucket', () => {
  const env = installBrowserGlobals();
  try {
    const scopeA = 'web:acct-a';
    const scopeB = 'web:acct-b';
    setPromptInputScope(scopeA);

    const debouncedWrite = debounce((value, slug, scope) => {
      writePromptInputDraft(slug, value, scope);
    }, 500);
    env.win.addEventListener(PROMPT_DRAFT_CLEARED_EVENT, (e) => {
      if (!e?.detail?.storageKey || e.detail.storageKey === 'general') {
        debouncedWrite.cancel();
      }
    });

    debouncedWrite('Account A in-flight draft', 'general', scopeA);

    // Direct switch A -> B without an intervening clear()
    setPromptInputScope(scopeB);
    debouncedWrite.flush();
    // Even if a stale unmount effect tried to write with captured scopeA directly, it must be dropped
    writePromptInputDraft('general', 'Account A stale flush', scopeA);

    assert.equal(readPromptInputDraft('general', scopeB), '');
    assert.equal(env.storage.getItem(getPromptInputStorageKey(scopeA)), null);
    assert.equal(env.storage.getItem(getPromptInputStorageKey(scopeB)), null);

    // Same-account move and clear work cleanly inside Account B's partition
    writePromptInputDraft('general', 'Account B draft', scopeB);
    movePromptInputDraft({ from: 'general', to: 'thread-1', value: 'Account B draft' });
    assert.equal(readPromptInputDraft('general', scopeB), '');
    assert.equal(readPromptInputDraft('thread-1', scopeB), 'Account B draft');
    clearPromptInputDraft('thread-1');
    assert.equal(readPromptInputDraft('thread-1', scopeB), '');
    assert.equal(env.storage.getItem(getPromptInputStorageKey(scopeB)), null);
  } finally {
    env.restore();
  }
});

test('Nimi mount, prompt storage hook, and Electron host wire account-scoped prompt draft isolation', () => {
  const mountSource = readFileSync(path.join(appRoot, 'frontend', 'src', 'nimi', 'mount.jsx'), 'utf8');
  assert.match(mountSource, /clearPromptInputStorage\(\)/);
  assert.match(mountSource, /setPromptInputScope\(/);
  assert.match(mountSource, /resolvePromptInputScope\(/);
  assert.match(mountSource, /carrier:\s*"desktop"[\s\S]*workspaceId/);

  const hookSource = readFileSync(path.join(appRoot, 'frontend', 'src', 'hooks', 'usePromptInputStorage.js'), 'utf8');
  assert.match(hookSource, /getPromptInputScope\(\)/);
  assert.match(hookSource, /readPromptInputDraft\(storageKey,\s*promptScope\)/);
  assert.match(hookSource, /writePromptInputDraft\(slug,\s*value,\s*scope\)/);

  const mainSource = readFileSync(path.join(appRoot, 'src-electron', 'main.ts'), 'utf8');
  assert.match(mainSource, /return\s*\{\s*apiUrl:\s*ready\.apiUrl,\s*workspaceId:\s*ready\.workspaceId\s*\}/);

  const workerSource = readFileSync(path.join(appRoot, 'src-electron', 'workspace-worker.ts'), 'utf8');
  assert.match(workerSource, /workspaceId:\s*id/);
});
