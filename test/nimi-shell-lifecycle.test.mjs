import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REVOCATION_REASON_CODES,
  createNimiShellLifecycleController,
  resolveStableViewKey,
} from '../frontend/src/nimi/sessionLifecycle.js';
import {
  extractNimiImageCapabilityFromConfig,
  readNimiImageCapability,
} from '../frontend/src/nimi/imageCapability.js';
import { resolvePromptInputScope } from '../frontend/src/utils/promptInputStorage.js';

function createFakeShell(initialSnapshot) {
  const target = new EventTarget();
  let snapshot = initialSnapshot;
  let slotStates = new Map();
  let refreshCount = 0;

  return {
    get snapshot() {
      return snapshot;
    },
    set snapshot(next) {
      snapshot = next;
    },
    get scope() {
      return snapshot?.runtime?.status === 'connected'
        ? snapshot.runtime.scope
        : (snapshot?.webView?.scope ?? null);
    },
    getSlotState(slotId) {
      return slotStates.get(slotId) ?? null;
    },
    setSlotState(slotId, value) {
      slotStates.set(slotId, value);
    },
    async refreshSlot() {
      refreshCount += 1;
    },
    get refreshCount() {
      return refreshCount;
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    emit(type, detail) {
      const event = new CustomEvent(type, { detail });
      target.dispatchEvent(event);
      return event;
    },
  };
}

function makeScope(viewKey, extras = {}) {
  const controller = new AbortController();
  return {
    controller,
    scope: {
      viewKey,
      signal: controller.signal,
      features: { modelSettings: true, ...(extras.features ?? {}) },
      client: extras.client ?? {},
    },
  };
}

test('resolveStableViewKey uses unified priority without mixing scope.viewKey, webView.viewKey, and identity.viewKey', () => {
  const scope = { viewKey: 'connection-1' };
  const webSnapshot = {
    identity: { status: 'signed-in', viewKey: 'identity-1' },
    runtime: { status: 'connected', scope },
    webView: { viewKey: 'web-1-1', scope },
  };
  assert.equal(
    resolveStableViewKey({ detail: { viewKey: 'web-1-1' }, snapshot: webSnapshot, scope }),
    'web-1-1',
  );
  assert.equal(
    resolveStableViewKey({ detail: null, snapshot: webSnapshot, scope }),
    'web-1-1',
  );

  // Desktop (webView === null) stays consistent across nimi:scope-change and same-tick nimi:state-change
  const desktopSnapshot = {
    identity: { status: 'signed-in', viewKey: 'identity-1' },
    runtime: { status: 'connected', scope },
    webView: null,
  };
  assert.equal(
    resolveStableViewKey({ detail: { viewKey: 'connection-1' }, snapshot: desktopSnapshot, scope }),
    'connection-1',
  );
  assert.equal(
    resolveStableViewKey({ detail: null, snapshot: desktopSnapshot, scope }),
    'connection-1',
  );

  // Never falls back to identity.viewKey when disconnected
  const signedInDisconnected = {
    identity: { status: 'signed-in', viewKey: 'identity-1' },
    runtime: { status: 'disconnected' },
    webView: null,
  };
  assert.equal(
    resolveStableViewKey({ detail: null, snapshot: signedInDisconnected, scope: null }),
    null,
  );
});

test('Desktop carrier keeps viewKey identical across nimi:scope-change and same-tick nimi:state-change without spurious view change', () => {
  const { scope } = makeScope('connection-1');
  const shell = createFakeShell({
    identity: { status: 'checking' },
    runtime: { status: 'disconnected' },
    pendingRevocation: false,
    issue: null,
    webView: null,
  });

  const events = [];
  const lifecycle = createNimiShellLifecycleController({
    shell,
    onState: (state) => events.push({ kind: 'state', viewKey: state.viewKey, viewChanged: state.viewChanged, scope: state.scope }),
    onDetach: () => events.push({ kind: 'detach' }),
    onClearPrivate: () => events.push({ kind: 'clear-private' }),
  });

  // Initial checking state detaches WITHOUT clearing persisted same-account drafts
  lifecycle.sync();
  assert.deepEqual(events, [{ kind: 'detach' }]);

  const connectedSnapshot = {
    identity: { status: 'signed-in', viewKey: 'identity-1', user: { displayName: 'Alice' } },
    runtime: { status: 'connected', scope },
    pendingRevocation: false,
    issue: null,
    webView: null,
  };
  shell.snapshot = connectedSnapshot;
  lifecycle.sync(new CustomEvent('nimi:scope-change', {
    detail: { scope, viewKey: 'connection-1', retained: false, reason: 'connected' },
  }));
  lifecycle.sync(new CustomEvent('nimi:state-change', {
    detail: { snapshot: connectedSnapshot },
  }));

  assert.equal(events.length, 3);
  assert.deepEqual(events[1], { kind: 'state', viewKey: 'connection-1', viewChanged: false, scope });
  assert.deepEqual(events[2], { kind: 'state', viewKey: 'connection-1', viewChanged: false, scope });
});

test('Web carrier preserves mounted viewKey across transient-disconnect and reconnect without comparing connection-* against web-*-*', () => {
  const conn1 = makeScope('connection-1');
  const conn2 = makeScope('connection-2');
  const shell = createFakeShell({
    identity: { status: 'signed-in', viewKey: 'identity-1', user: { accountId: 'acct-a' } },
    runtime: { status: 'connected', scope: conn1.scope },
    pendingRevocation: false,
    issue: null,
    webView: { viewKey: 'web-1-1', scope: conn1.scope },
  });

  const events = [];
  const lifecycle = createNimiShellLifecycleController({
    shell,
    onState: (state) => events.push({ kind: 'state', viewKey: state.viewKey, viewChanged: state.viewChanged, hasScope: Boolean(state.scope) }),
    onDetach: () => events.push({ kind: 'detach' }),
    onClearPrivate: () => events.push({ kind: 'clear-private' }),
  });

  lifecycle.sync();
  assert.deepEqual(events.at(-1), { kind: 'state', viewKey: 'web-1-1', viewChanged: false, hasScope: true });

  // Transient disconnect: retained=true, scope=null, webView.viewKey stays web-1-1
  conn1.controller.abort();
  const recoveringSnap = {
    identity: { status: 'signed-in', viewKey: 'identity-1', user: { accountId: 'acct-a' } },
    runtime: { status: 'recovering' },
    pendingRevocation: false,
    issue: null,
    webView: { viewKey: 'web-1-1', scope: null },
  };
  shell.snapshot = recoveringSnap;
  lifecycle.sync(new CustomEvent('nimi:scope-change', {
    detail: { scope: null, viewKey: 'web-1-1', retained: true, reason: 'transient-disconnect' },
  }));
  lifecycle.sync(new CustomEvent('nimi:state-change', {
    detail: { snapshot: recoveringSnap },
  }));
  assert.deepEqual(events.slice(-2), [
    { kind: 'state', viewKey: 'web-1-1', viewChanged: false, hasScope: false },
    { kind: 'state', viewKey: 'web-1-1', viewChanged: false, hasScope: false },
  ]);

  // Reconnect with new connection-2 scope under the same web-1-1 viewKey
  const reconnectedSnap = {
    identity: { status: 'signed-in', viewKey: 'identity-1', user: { accountId: 'acct-a' } },
    runtime: { status: 'connected', scope: conn2.scope },
    pendingRevocation: false,
    issue: null,
    webView: { viewKey: 'web-1-1', scope: conn2.scope },
  };
  shell.snapshot = reconnectedSnap;
  lifecycle.sync(new CustomEvent('nimi:scope-change', {
    detail: { scope: conn2.scope, viewKey: 'web-1-1', retained: true, reason: 'connected' },
  }));
  lifecycle.sync(new CustomEvent('nimi:state-change', {
    detail: { snapshot: reconnectedSnap },
  }));
  assert.deepEqual(events.slice(-2), [
    { kind: 'state', viewKey: 'web-1-1', viewChanged: false, hasScope: true },
    { kind: 'state', viewKey: 'web-1-1', viewChanged: false, hasScope: true },
  ]);
  assert.equal(events.some((e) => e.kind === 'clear-private'), false);
});

test('manual-disconnect followed by nimi:state-change-only explicit signed-out clears private state', () => {
  const conn1 = makeScope('connection-1');
  const shell = createFakeShell({
    identity: { status: 'signed-in', viewKey: 'identity-1', user: { accountId: 'acct-a' } },
    runtime: { status: 'connected', scope: conn1.scope },
    pendingRevocation: false,
    issue: null,
    webView: { viewKey: 'web-1-1', scope: conn1.scope },
  });

  const events = [];
  const lifecycle = createNimiShellLifecycleController({
    shell,
    onState: (state) => events.push({ kind: 'state', viewKey: state.viewKey }),
    onDetach: () => events.push({ kind: 'detach' }),
    onClearPrivate: () => events.push({ kind: 'clear-private' }),
  });
  lifecycle.sync();

  // Manual disconnect -> detaches live view without erasing drafts yet
  const manualDisconnectSnap = {
    identity: { status: 'signed-in', viewKey: 'identity-1', user: { accountId: 'acct-a' } },
    runtime: { status: 'disconnected', reason: 'manual-disconnect' },
    pendingRevocation: false,
    issue: null,
    webView: null,
  };
  shell.snapshot = manualDisconnectSnap;
  lifecycle.sync(new CustomEvent('nimi:scope-change', {
    detail: { scope: null, viewKey: null, retained: false, reason: 'manual-disconnect' },
  }));
  lifecycle.sync(new CustomEvent('nimi:state-change', {
    detail: { snapshot: manualDisconnectSnap },
  }));
  assert.deepEqual(events.slice(-2), [{ kind: 'detach' }, { kind: 'detach' }]);

  // Explicit signed-out fires ONLY nimi:state-change (scope & viewKey were already null)
  const signedOutSnap = {
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected', reason: 'signed-out' },
    pendingRevocation: false,
    issue: null,
    webView: null,
  };
  shell.snapshot = signedOutSnap;
  lifecycle.sync(new CustomEvent('nimi:state-change', {
    detail: { snapshot: signedOutSnap },
  }));
  assert.deepEqual(events.at(-1), { kind: 'clear-private' });
  assert.equal(lifecycle.isRevocationLatched(), false);
});

test('revoked checks pendingRevocation & revocation reason codes FIRST, latches against stale state-change, and clears latch on state-change-only explicit signed-out', () => {
  const conn1 = makeScope('connection-1');
  const conn2 = makeScope('connection-2');
  const shell = createFakeShell({
    identity: { status: 'signed-in', viewKey: 'identity-1', user: { accountId: 'acct-a' } },
    runtime: { status: 'connected', scope: conn1.scope },
    pendingRevocation: false,
    issue: null,
    webView: { viewKey: 'web-1-1', scope: conn1.scope },
  });

  const events = [];
  const lifecycle = createNimiShellLifecycleController({
    shell,
    onState: (state) => events.push({ kind: 'state', viewKey: state.viewKey }),
    onDetach: () => events.push({ kind: 'detach' }),
    onClearPrivate: () => events.push({ kind: 'clear-private' }),
  });
  lifecycle.sync();

  // Revocation reason code even when identity.status === "signed-out" MUST keep latch engaged
  for (const reasonCode of REVOCATION_REASON_CODES) {
    assert.equal(
      resolvePromptInputScope({
        carrier: 'web',
        snapshot: {
          pendingRevocation: false,
          issue: { reasonCode },
          identity: { status: 'signed-in', user: { accountId: 'acct-a' } },
        },
        viewKey: 'web-1-1',
      }),
      null,
    );
  }

  const revokedWithSignedOutSnap = {
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected' },
    pendingRevocation: false,
    issue: { area: 'runtime', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED', message: 'Paused' },
    webView: null,
  };
  shell.snapshot = revokedWithSignedOutSnap;
  lifecycle.sync(new CustomEvent('nimi:state-change', {
    detail: { snapshot: revokedWithSignedOutSnap },
  }));
  assert.equal(lifecycle.isRevocationLatched(), true);
  assert.deepEqual(events.at(-1), { kind: 'clear-private' });

  // Same-tick stale state-change with old scope MUST NOT unlock revocation latch
  const staleSnap = {
    identity: { status: 'signed-in', viewKey: 'identity-1', user: { accountId: 'acct-a' } },
    runtime: { status: 'disconnected' },
    pendingRevocation: false,
    issue: null,
    webView: { viewKey: 'web-1-1', scope: null },
  };
  shell.snapshot = staleSnap;
  lifecycle.sync(new CustomEvent('nimi:state-change', {
    detail: { snapshot: staleSnap },
  }));
  assert.equal(lifecycle.isRevocationLatched(), true);
  assert.deepEqual(events.at(-1), { kind: 'detach' });

  // Explicit signed-out via nimi:state-change ONLY clears revocation latch and private state
  const explicitSignedOutSnap = {
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected', reason: 'signed-out' },
    pendingRevocation: false,
    issue: null,
    webView: null,
  };
  shell.snapshot = explicitSignedOutSnap;
  lifecycle.sync(new CustomEvent('nimi:state-change', {
    detail: { snapshot: explicitSignedOutSnap },
  }));
  assert.equal(lifecycle.isRevocationLatched(), false);
  assert.deepEqual(events.at(-1), { kind: 'clear-private' });

  // Subsequent fresh sign-in + connect succeeds cleanly
  const freshSnap = {
    identity: { status: 'signed-in', viewKey: 'identity-2', user: { accountId: 'acct-b' } },
    runtime: { status: 'connected', scope: conn2.scope },
    pendingRevocation: false,
    issue: null,
    webView: { viewKey: 'web-2-1', scope: conn2.scope },
  };
  shell.snapshot = freshSnap;
  lifecycle.sync(new CustomEvent('nimi:scope-change', {
    detail: { scope: conn2.scope, viewKey: 'web-2-1', retained: false, reason: 'connected' },
  }));
  assert.deepEqual(events.at(-1), { kind: 'state', viewKey: 'web-2-1' });
});

test('T4 image capability profile fails closed when unconfigured, missing profile, or lacking source image input role', async () => {
  // Missing / unready config -> fail closed
  assert.deepEqual(extractNimiImageCapabilityFromConfig(null), {
    ready: false,
    canEdit: false,
    supportedSizes: [],
    supportedBackgrounds: [],
    supportedOutputFormats: [],
    supportedAspectRatios: [],
  });

  // Ready text-to-image model without `source` input role -> ready=true, canEdit=false
  assert.deepEqual(
    extractNimiImageCapabilityFromConfig({
      effectiveSelections: [
        {
          capabilityContract: 'image.generate',
          state: 'ready',
          capabilityProfile: {
            wireDialect: 'openai-images',
            inputRoles: [],
            silentIgnoreFields: [],
            detail: {
              oneofKind: 'image',
              image: {
                supportedSizes: ['1024x1024'],
                supportedBackgrounds: ['auto', 'opaque'],
                supportedOutputFormats: ['png', 'webp'],
                supportedAspectRatios: ['1:1'],
              },
            },
          },
        },
      ],
    }),
    {
      ready: true,
      canEdit: false,
      supportedSizes: ['1024x1024'],
      supportedBackgrounds: ['auto', 'opaque'],
      supportedOutputFormats: ['png', 'webp'],
      supportedAspectRatios: ['1:1'],
    },
  );

  // Ready image model declaring `source` image input role -> ready=true, canEdit=true
  assert.equal(
    extractNimiImageCapabilityFromConfig({
      effectiveSelections: [
        {
          capabilityContract: 'image.generate',
          state: 'ready',
          capabilityProfile: {
            wireDialect: 'openai-images',
            inputRoles: [{ role: 'source', mediaKind: 'image', minItems: 0, maxItems: 1 }],
            silentIgnoreFields: [],
          },
        },
      ],
    }).canEdit,
    true,
  );

  // Disconnected / revoked shell -> fail closed without throwing or opening Center
  assert.equal((await readNimiImageCapability({ shell: null })).ready, false);

  const { scope } = makeScope('connection-1', {
    client: {
      aiConfig: {
        async get({ slotId }) {
          assert.equal(slotId, 'image');
          return {
            effectiveSelections: [
              {
                capabilityContract: 'image.generate',
                state: 'ready',
                capabilityProfile: {
                  wireDialect: 'openai-images',
                  inputRoles: [{ role: 'source', mediaKind: 'image', minItems: 0, maxItems: 4 }],
                },
              },
            ],
          };
        },
      },
    },
  });
  const shell = createFakeShell({
    identity: { status: 'signed-in', viewKey: 'identity-1' },
    runtime: { status: 'connected', scope },
    pendingRevocation: false,
    issue: null,
    webView: null,
  });
  // Unconfigured slot fails closed
  shell.setSlotState('image', { slotId: 'image', ready: false, posture: 'not-configured' });
  assert.equal((await readNimiImageCapability({ shell })).ready, false);
  assert.equal(shell.refreshCount, 1);

  // Ready slot reads capability profile
  shell.setSlotState('image', { slotId: 'image', ready: true, posture: 'cloud-configured' });
  const capability = await readNimiImageCapability({ shell });
  assert.equal(capability.ready, true);
  assert.equal(capability.canEdit, true);

  // Revoked snapshot fails closed even if slot cache previously marked ready
  shell.snapshot = {
    ...shell.snapshot,
    issue: { area: 'runtime', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED', message: 'Paused' },
  };
  assert.equal((await readNimiImageCapability({ shell })).ready, false);
});
