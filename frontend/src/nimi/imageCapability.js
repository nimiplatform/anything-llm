import { getNimiShell, isNimiSlotReady } from "@nimiplatform/app-shell";
import { isRevokedSnapshot } from "./sessionLifecycle.js";

const FAIL_CLOSED_IMAGE_CAPABILITY = Object.freeze({
  ready: false,
  canEdit: false,
  supportedSizes: Object.freeze([]),
  supportedBackgrounds: Object.freeze([]),
  supportedOutputFormats: Object.freeze([]),
  supportedAspectRatios: Object.freeze([]),
});

/**
 * Projects the active `image` slot's `image.generate` capability profile in
 * fail-closed mode: when the slot is unconfigured, not ready, or lacks a
 * declared `source` image input role, image generation/editing options stay
 * unavailable.
 */
export function extractNimiImageCapabilityFromConfig(config) {
  const selection = Array.isArray(config?.effectiveSelections)
    ? config.effectiveSelections.find(
        (entry) =>
          entry?.capabilityContract === "image.generate" &&
          entry?.state === "ready"
      )
    : null;

  if (!selection) return FAIL_CLOSED_IMAGE_CAPABILITY;

  const profile = selection.capabilityProfile;
  const inputRoles = Array.isArray(profile?.inputRoles) ? profile.inputRoles : [];
  const canEdit = inputRoles.some(
    (role) =>
      role?.role === "source" &&
      role?.mediaKind === "image" &&
      (role.maxItems === undefined || role.maxItems > 0)
  );
  const imageDetail =
    profile?.detail?.oneofKind === "image" ? profile.detail.image : null;

  return Object.freeze({
    ready: true,
    canEdit,
    supportedSizes: Object.freeze([...(imageDetail?.supportedSizes ?? [])]),
    supportedBackgrounds: Object.freeze([
      ...(imageDetail?.supportedBackgrounds ?? []),
    ]),
    supportedOutputFormats: Object.freeze([
      ...(imageDetail?.supportedOutputFormats ?? []),
    ]),
    supportedAspectRatios: Object.freeze([
      ...(imageDetail?.supportedAspectRatios ?? []),
    ]),
  });
}

/**
 * Silently reads the active Nimi `image` slot readiness and capability profile
 * without ever auto-opening Nimi Center. Fails closed when disconnected,
 * revoked, unconfigured, or blocked.
 */
export async function readNimiImageCapability({ shell = getNimiShell() } = {}) {
  if (
    !shell ||
    !shell.scope ||
    shell.scope.signal?.aborted ||
    isRevokedSnapshot(shell.snapshot) ||
    shell.snapshot?.identity?.status !== "signed-in"
  ) {
    return FAIL_CLOSED_IMAGE_CAPABILITY;
  }

  let slot = shell.getSlotState?.("image") ?? null;
  if (
    !isNimiSlotReady(slot) &&
    shell.scope.features?.modelSettings &&
    typeof shell.refreshSlot === "function"
  ) {
    await shell.refreshSlot("image", shell.scope.signal).catch(() => undefined);
    if (shell.scope?.signal?.aborted || isRevokedSnapshot(shell.snapshot)) {
      return FAIL_CLOSED_IMAGE_CAPABILITY;
    }
    slot = shell.getSlotState?.("image") ?? null;
  }

  if (!isNimiSlotReady(slot)) {
    return FAIL_CLOSED_IMAGE_CAPABILITY;
  }

  if (
    shell.scope.features?.modelSettings &&
    typeof shell.scope.client?.aiConfig?.get === "function"
  ) {
    const config = await shell.scope.client.aiConfig
      .get({ slotId: "image" })
      .catch(() => null);
    if (shell.scope?.signal?.aborted || isRevokedSnapshot(shell.snapshot)) {
      return FAIL_CLOSED_IMAGE_CAPABILITY;
    }
    if (config) {
      return extractNimiImageCapabilityFromConfig(config);
    }
  }

  // Slot is ready per App Shell, but capability profile could not be read:
  // allow generation using active profile defaults while failing closed on edits.
  return Object.freeze({
    ...FAIL_CLOSED_IMAGE_CAPABILITY,
    ready: true,
    canEdit: false,
  });
}
