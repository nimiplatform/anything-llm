/* global __NIMI_APP_SHELL_BOOTSTRAP__ */
import { ensureNimiShellMounted, invokeShell, listenShell } from "@nimiplatform/app-shell/runtime";
import { mountAnythingLlm } from "./mount";

// Ensure static Electron builds (file://dist/index.html) have canonical bootstrap metadata
// before <nimi-shell> connects as a sibling element of #root.
if (typeof document !== "undefined" && !document.getElementById("nimi-shell-bootstrap")) {
  const projected =
    typeof __NIMI_APP_SHELL_BOOTSTRAP__ !== "undefined" ? __NIMI_APP_SHELL_BOOTSTRAP__ : undefined;
  if (!projected) {
    throw new Error("Missing build-time __NIMI_APP_SHELL_BOOTSTRAP__ projected from nimi.app.yaml.");
  }
  const script = document.createElement("script");
  script.type = "application/json";
  script.id = "nimi-shell-bootstrap";
  script.textContent = JSON.stringify({ ...projected, carrier: projected.carrier ?? "native" });
  document.head.appendChild(script);
}

const shell = ensureNimiShellMounted(document);
const unlistenMenu = listenShell?.("nimi.chrome.command", (event) => {
  if (event?.payload?.commandId === "app.nimi-account" && shell?.session?.account?.kind === "home-managed") {
    void shell.session.account.openAccountOwner();
  }
});

const unmount = mountAnythingLlm({
  carrier: "desktop",
  requestWorkspace: () => invokeShell("anythingllm.workspace", {}),
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unlistenMenu?.();
    unmount();
  });
}
