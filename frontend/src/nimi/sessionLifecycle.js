export const REVOCATION_REASON_CODES = new Set([
  "RUNTIME_CLIENT_SOURCE_PAUSED",
  "RUNTIME_CLIENT_NOT_ADMITTED",
  "SOURCE_NOT_ALLOWED",
  "RUNTIME_CLIENT_CONTEXT_INVALID",
  "PRIMARY_RUNTIME_BINDING_CHANGED",
  "RUNTIME_CLIENT_SOURCE_CHANGED",
]);

export function isRevocationReasonCode(reasonCode) {
  return typeof reasonCode === "string" && REVOCATION_REASON_CODES.has(reasonCode);
}

export function isRevokedSnapshot(snapshot) {
  if (!snapshot) return false;
  return Boolean(
    snapshot.pendingRevocation || isRevocationReasonCode(snapshot.issue?.reasonCode)
  );
}

export function isExplicitSignedOut(snapshot) {
  if (!snapshot) return false;
  return (
    snapshot.identity?.status === "signed-out" ||
    snapshot.runtime?.reason === "signed-out"
  );
}

/**
 * Resolves a carrier-consistent stable viewKey without ever comparing
 * `scope.viewKey` (`connection-*`) against `webView.viewKey` (`web-*-*`)
 * or `identity.viewKey` (`identity-*`).
 */
export function resolveStableViewKey({
  detail = null,
  snapshot = null,
  scope = null,
} = {}) {
  return detail?.viewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null;
}

/**
 * Coordinates `@nimiplatform/app-shell` lifecycle events (`nimi:scope-change`,
 * `nimi:state-change`, `nimi:revoked`) with consistent viewKey tracking,
 * revocation latching, explicit `signed-out` cleanup (including state-change-only
 * sign-out after `manual-disconnect` or `revoked`), and non-destructive startup /
 * transient-disconnect handling.
 */
export function createNimiShellLifecycleController({
  shell,
  onState,
  onDetach,
  onClearPrivate,
}) {
  let revokedLatch = false;
  let revokedScope = null;
  let lastViewKey = null;

  const latchRevoked = (scopeRef = null) => {
    revokedLatch = true;
    revokedScope = scopeRef ?? shell.scope ?? null;
    lastViewKey = null;
    onClearPrivate();
  };

  const clearForSignedOut = () => {
    revokedLatch = false;
    revokedScope = null;
    lastViewKey = null;
    onClearPrivate();
  };

  const detach = () => {
    lastViewKey = null;
    onDetach();
  };

  const handleRevoked = () => {
    latchRevoked(shell.scope ?? null);
  };

  const handleSync = (ev = null) => {
    const scopeDetail = ev?.type === "nimi:scope-change" ? (ev.detail ?? null) : null;
    const snap =
      ev?.type === "nimi:state-change"
        ? (ev.detail?.snapshot ?? shell.snapshot)
        : shell.snapshot;

    // 1. Check pendingRevocation and revocation reason codes FIRST so an
    // active revocation with `identity.status === "signed-out"` never clears
    // the revocation latch prematurely.
    if (scopeDetail?.reason === "revoked" || isRevokedSnapshot(snap)) {
      latchRevoked(snap?.runtime?.scope ?? shell.scope ?? null);
      return;
    }

    // 2. Explicit signed-out (including state-change-only sign-out after
    // manual-disconnect or revoked) clears the revocation latch and purges
    // all private account state.
    if (scopeDetail?.reason === "signed-out" || isExplicitSignedOut(snap)) {
      clearForSignedOut();
      return;
    }

    // 3. Startup checking / unavailable identity detaches without purging
    // persisted same-account drafts across page refreshes.
    if (!snap || snap.identity?.status !== "signed-in") {
      detach();
      return;
    }

    const nextScope = scopeDetail
      ? (scopeDetail.scope ?? null)
      : snap.runtime?.status === "connected"
        ? (snap.runtime.scope ?? null)
        : (snap.webView?.scope ?? null);

    // 4. While revocation-latched, stay locked until explicit signed-out
    // (handled above) or a brand-new live connected scope.
    if (revokedLatch) {
      const canUnlock =
        snap.runtime?.status === "connected" &&
        Boolean(nextScope) &&
        !nextScope.signal?.aborted &&
        nextScope !== revokedScope;
      if (!canUnlock) {
        detach();
        return;
      }
      revokedLatch = false;
      revokedScope = null;
    }

    if (
      scopeDetail?.reason === "manual-disconnect" ||
      snap.runtime?.reason === "manual-disconnect" ||
      nextScope?.signal?.aborted
    ) {
      detach();
      return;
    }

    const nextViewKey = resolveStableViewKey({
      detail: scopeDetail,
      snapshot: snap,
      scope: nextScope,
    });
    if (!nextViewKey) {
      detach();
      return;
    }

    const viewChanged = lastViewKey !== null && lastViewKey !== nextViewKey;
    lastViewKey = nextViewKey;
    onState({
      snapshot: snap,
      scope: nextScope,
      viewKey: nextViewKey,
      viewChanged,
    });
  };

  return {
    sync: handleSync,
    revoked: handleRevoked,
    isRevocationLatched: () => revokedLatch,
    getLastViewKey: () => lastViewKey,
  };
}
