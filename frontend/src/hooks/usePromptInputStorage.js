import {
  PROMPT_DRAFT_CLEARED_EVENT,
  clearPromptInputDraft,
  getPromptInputScope,
  movePromptInputDraft,
  readPromptInputDraft,
  writePromptInputDraft,
} from "@/utils/promptInputStorage";
import { useEffect, useMemo, useRef } from "react";
import { useParams } from "react-router-dom";
import debounce from "lodash.debounce";

export {
  PROMPT_DRAFT_CLEARED_EVENT,
  clearPromptInputDraft,
  movePromptInputDraft,
};

/**
 * Synchronizes prompt input value with localStorage, scoped to the current
 * thread/workspace and the active Nimi account partition.
 *
 * Persists unsent prompt text across page refreshes and navigation within the
 * same account while keeping drafts strictly isolated across account switches
 * and cleared on sign-out / revocation.
 *
 * @param {Object} props
 * @param {string} props.promptInput - Current prompt input value to sync
 * @param {Function} props.setPromptInput - State setter function for prompt input
 * @param {string|null} [props.workspaceSlug] - workspace slug when the route has no params
 * @param {string|null} [props.threadSlug] - thread slug when the route has no params
 * @returns {void}
 */
export default function usePromptInputStorage({
  promptInput,
  setPromptInput,
  workspaceSlug = null,
  threadSlug = null,
}) {
  const params = useParams();
  const storageKey =
    threadSlug ?? params.threadSlug ?? workspaceSlug ?? params.slug ?? null;
  const promptScope = getPromptInputScope();
  const pendingHydration = useRef(true);

  const debouncedWriteToStorage = useMemo(
    () =>
      debounce((value, slug, scope) => {
        writePromptInputDraft(slug, value, scope);
      }, 500),
    []
  );

  // Hydrate the input from the stored draft whenever the thread/workspace or
  // account scope changes. Always sets (falling back to "") so a draft typed
  // in one thread or account never carries over into another.
  useEffect(() => {
    if (!storageKey) return;
    pendingHydration.current = true;
    setPromptInput(readPromptInputDraft(storageKey, promptScope));
  }, [storageKey, promptScope]);

  useEffect(() => {
    if (!storageKey || !promptScope) return;
    // Right after a storageKey change, promptInput still holds the previous
    // thread's text for one render - skip persisting it under the new key
    // and wait for the hydrated value to land.
    if (pendingHydration.current) {
      pendingHydration.current = false;
      return;
    }
    debouncedWriteToStorage(promptInput, storageKey, promptScope);

    return () => {
      // Runs before the next write (persist-as-you-type) and on key change /
      // unmount, so an in-flight draft is committed under its own key.
      debouncedWriteToStorage.flush();
    };
  }, [promptInput, storageKey, promptScope, debouncedWriteToStorage]);

  // A cleared draft (or account scope change/sign-out) must also drop any
  // pending write for that key, otherwise the debounce/flush can write the old
  // text right back.
  useEffect(() => {
    function cancelPendingWrite(e) {
      if (!e?.detail?.storageKey || e.detail.storageKey === storageKey)
        debouncedWriteToStorage.cancel();
    }
    window.addEventListener(PROMPT_DRAFT_CLEARED_EVENT, cancelPendingWrite);
    return () =>
      window.removeEventListener(
        PROMPT_DRAFT_CLEARED_EVENT,
        cancelPendingWrite
      );
  }, [storageKey, debouncedWriteToStorage]);
}
