export function isExplicitSignedOut(snapshot) {
  if (!snapshot) return false;
  return (
    snapshot.identity?.status === "signed-out" ||
    snapshot.runtime?.reason === "signed-out"
  );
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

    if (scopeDetail?.reason === "revoked" || snap?.revoked) {
      latchRevoked();
      return;
    }

    // Explicit signed-out (including state-change-only sign-out after
    // manual-disconnect or revoked) clears the revocation latch and purges
    // all private account state.
    if (scopeDetail?.reason === "signed-out" || isExplicitSignedOut(snap)) {
      clearForSignedOut();
      return;
    }

    // Startup checking / unavailable identity detaches without purging
    // persisted same-account drafts across page refreshes.
    if (!snap || snap.identity?.status !== "signed-in") {
      detach();
      return;
    }

    const nextScope = snap.view?.scope ?? null;

    // While revocation-latched, stay locked until explicit signed-out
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

    const nextViewKey = snap.view?.viewKey;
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
