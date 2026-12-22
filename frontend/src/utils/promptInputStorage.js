import { isRevokedSnapshot } from "../nimi/sessionLifecycle.js";

export const USER_PROMPT_INPUT_MAP = "anythingllm_user_prompt_input_map";
const USER_PROMPT_INPUT_MAP_PREFIX = `${USER_PROMPT_INPUT_MAP}:`;

/**
 * Fired when a draft (or the entire active account draft scope) is cleared so
 * mounted prompt hooks cancel pending debounced writes before they can flush.
 */
export const PROMPT_DRAFT_CLEARED_EVENT = "prompt_draft_cleared";

let activePromptInputScope = null;

function normalizeScope(scope) {
  if (typeof scope !== "string") return null;
  const trimmed = scope.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getStorage() {
  if (typeof localStorage === "undefined") return null;
  return localStorage;
}

function safeParseMap(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function dispatchDraftCleared(storageKey = null) {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function" ||
    typeof CustomEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(
    new CustomEvent(PROMPT_DRAFT_CLEARED_EVENT, { detail: { storageKey } })
  );
}

function removePromptInputStorageKeys(keepStorageKey = null) {
  const storage = getStorage();
  if (!storage) return;
  try {
    const keysToRemove = [];
    if (
      typeof storage.length === "number" &&
      typeof storage.key === "function"
    ) {
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (!key) continue;
        const isPromptDraftKey =
          key === USER_PROMPT_INPUT_MAP ||
          key.startsWith(USER_PROMPT_INPUT_MAP_PREFIX);
        if (isPromptDraftKey && key !== keepStorageKey) {
          keysToRemove.push(key);
        }
      }
    }
    if (
      keepStorageKey !== USER_PROMPT_INPUT_MAP &&
      !keysToRemove.includes(USER_PROMPT_INPUT_MAP)
    ) {
      keysToRemove.push(USER_PROMPT_INPUT_MAP);
    }
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
  } catch {}
}

export function getPromptInputScope() {
  return activePromptInputScope;
}

export function getPromptInputStorageKey(scope = activePromptInputScope) {
  const normalized = normalizeScope(scope);
  return normalized ? `${USER_PROMPT_INPUT_MAP_PREFIX}${normalized}` : null;
}

/**
 * Resolves a stable account-scoped partition key for unsent prompt drafts.
 * Fails closed (returns null) when signed out, pending revocation, or missing
 * an active view/workspace identity.
 */
export function resolvePromptInputScope({
  carrier,
  snapshot = null,
  viewKey = null,
  workspaceId = null,
} = {}) {
  if (
    snapshot &&
    (isRevokedSnapshot(snapshot) || snapshot.identity?.status !== "signed-in")
  ) {
    return null;
  }
  const normalizedViewKey = normalizeScope(viewKey);
  if (!normalizedViewKey) return null;

  if (carrier === "desktop") {
    const normalizedWorkspaceId = normalizeScope(workspaceId);
    return normalizedWorkspaceId ? `desktop:${normalizedWorkspaceId}` : null;
  }

  const accountId = normalizeScope(snapshot?.identity?.user?.accountId);
  if (accountId) return `web:${accountId}`;
  const handle = normalizeScope(snapshot?.identity?.user?.handle);
  if (handle) return `web-handle:${handle}`;
  return `view:${normalizedViewKey}`;
}

/**
 * Binds the active prompt draft partition. When switching to a new non-null
 * scope, cancels any pending debounced writes from the previous scope and
 * purges legacy unscoped or other-account draft partitions.
 */
export function setPromptInputScope(nextScope) {
  const normalized = normalizeScope(nextScope);
  if (normalized === activePromptInputScope) return activePromptInputScope;

  dispatchDraftCleared(null);
  activePromptInputScope = normalized;
  if (normalized) {
    removePromptInputStorageKeys(getPromptInputStorageKey(normalized));
  }
  return activePromptInputScope;
}

/**
 * Clears the active scope, cancels any pending debounced writes, and removes
 * all prompt draft entries (scoped and legacy unscoped) from localStorage.
 */
export function clearPromptInputStorage() {
  dispatchDraftCleared(null);
  activePromptInputScope = null;
  removePromptInputStorageKeys(null);
}

function readPromptInputMap(expectedScope = activePromptInputScope) {
  const scope = normalizeScope(expectedScope);
  if (!scope || scope !== activePromptInputScope) return {};
  const storage = getStorage();
  const key = getPromptInputStorageKey(scope);
  if (!storage || !key) return {};
  try {
    return safeParseMap(storage.getItem(key));
  } catch {
    return {};
  }
}

function writePromptInputMap(map, expectedScope = activePromptInputScope) {
  const scope = normalizeScope(expectedScope);
  if (!scope || scope !== activePromptInputScope) return;
  const storage = getStorage();
  const key = getPromptInputStorageKey(scope);
  if (!storage || !key) return;
  const next = {};
  for (const entryKey of Object.keys(map || {})) {
    if (map[entryKey]) next[entryKey] = map[entryKey];
  }
  try {
    if (Object.keys(next).length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(next));
    }
  } catch {}
}

export function readPromptInputDraft(
  storageKey,
  expectedScope = activePromptInputScope
) {
  if (!storageKey) return "";
  return readPromptInputMap(expectedScope)[storageKey] || "";
}

export function writePromptInputDraft(
  storageKey,
  value,
  expectedScope = activePromptInputScope
) {
  if (!storageKey) return;
  const scope = normalizeScope(expectedScope);
  if (!scope || scope !== activePromptInputScope) return;
  const map = readPromptInputMap(scope);
  map[storageKey] = value;
  writePromptInputMap(map, scope);
}

/**
 * Immediately clears the stored draft for a given thread/workspace key in the
 * active account scope.
 * @param {string} storageKey - thread slug or workspace slug
 */
export function clearPromptInputDraft(storageKey) {
  try {
    if (activePromptInputScope) {
      const map = readPromptInputMap(activePromptInputScope);
      delete map[storageKey];
      writePromptInputMap(map, activePromptInputScope);
    }
    dispatchDraftCleared(storageKey);
  } catch {}
}

/**
 * Moves an unsent draft to another thread/workspace key within the active
 * account scope.
 * @param {Object} params
 * @param {string|null} params.from - storage key the draft currently lives under, if any
 * @param {string} params.to - storage key to move the draft to
 * @param {string} params.value - current prompt input text
 */
export function movePromptInputDraft({ from = null, to, value = "" }) {
  try {
    if (from) clearPromptInputDraft(from);
    if (!to || !value || !activePromptInputScope) return;
    writePromptInputDraft(to, value, activePromptInputScope);
  } catch {}
}
