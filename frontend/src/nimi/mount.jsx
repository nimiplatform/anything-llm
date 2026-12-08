import React, { Suspense, lazy, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { waitForNimiShell } from "@nimiplatform/app-shell";
import iconUrl from "../../../assets/app-icon.png";
import { bindWorkspaceApi } from "../utils/constants";
import "./shell.css";

const Workspace = lazy(() => import("../workspace-router"));
const zh = navigator.language.toLowerCase().startsWith("zh");

function DesktopWorkspace({ scope, requestWorkspace }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!scope || scope.signal.aborted) {
      setReady(false);
      return;
    }
    let active = true;
    setError("");
    requestWorkspace()
      .then(({ apiUrl }) => {
        if (active && !scope.signal.aborted) {
          bindWorkspaceApi(apiUrl);
          setReady(true);
        }
      })
      .catch((failure) => {
        if (active) setError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => {
      active = false;
    };
  }, [scope, requestWorkspace, attempt]);

  if (!scope) {
    return (
      <p role="status" className="anythingllm-status">
        {zh ? "正在等待 Nimi 本地运行时连接…" : "Waiting for Nimi local runtime…"}
      </p>
    );
  }
  if (error) {
    return (
      <div role="alert" className="anythingllm-status">
        <p>{error}</p>
        <button type="button" onClick={() => setAttempt((n) => n + 1)}>
          {zh ? "重试打开工作区" : "Retry opening workspace"}
        </button>
      </div>
    );
  }
  if (!ready) {
    return (
      <p role="status" className="anythingllm-status">
        {zh ? "正在打开工作区…" : "Opening workspace…"}
      </p>
    );
  }
  return (
    <Suspense fallback={<p role="status" className="anythingllm-status">{zh ? "正在加载工作区…" : "Loading workspace…"}</p>}>
      <Workspace />
    </Suspense>
  );
}

function WebWorkspace({ viewKey }) {
  if (!viewKey) {
    return (
      <p role="status" className="anythingllm-status">
        {zh ? "请先通过 Nimi 账号连接你的主电脑工作区…" : "Sign in and connect to your primary PC workspace…"}
      </p>
    );
  }

  return (
    <Suspense fallback={<p role="status" className="anythingllm-status">{zh ? "正在加载工作区…" : "Loading workspace…"}</p>}>
      <Workspace />
    </Suspense>
  );
}

function AppShellFrame({ carrier, requestWorkspace }) {
  const [scope, setScope] = useState(null);
  const [viewKey, setViewKey] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    let cleanup = null;

    void waitForNimiShell({ signal: controller.signal })
      .then((shell) => {
        if (controller.signal.aborted) return;
        const clear = () => {
          setScope(null);
          setViewKey(null);
        };
        const sync = () => {
          const snap = shell.snapshot;
          if (!snap || snap.pendingRevocation || snap.identity.status !== "signed-in") {
            clear();
            return;
          }
          const nextScope =
            snap.runtime.status === "connected"
              ? snap.runtime.scope
              : carrier === "web"
                ? snap.webView?.scope ?? null
                : null;
          const nextViewKey =
            carrier === "web"
              ? snap.webView?.viewKey ?? null
              : nextScope?.viewKey ?? null;
          if (!nextViewKey) {
            clear();
            return;
          }
          setScope(nextScope);
          setViewKey(nextViewKey);
        };
        sync();
        shell.addEventListener("nimi:scope-change", sync);
        shell.addEventListener("nimi:state-change", sync);
        shell.addEventListener("nimi:revoked", clear);
        cleanup = () => {
          shell.removeEventListener("nimi:scope-change", sync);
          shell.removeEventListener("nimi:state-change", sync);
          shell.removeEventListener("nimi:revoked", clear);
        };
      })
      .catch(() => undefined);

    return () => {
      controller.abort();
      cleanup?.();
    };
  }, [carrier]);

  return (
    <div className="anythingllm-shell">
      <header className="anythingllm-bar">
        <div className="anythingllm-brand">
          <img src={iconUrl} alt="" />
          <span>AnythingLLM</span>
        </div>
        <div className="anythingllm-controls">
          <nimi-model-pill slot-id="main" />
          <nimi-status-pill variant="pill" align="end" />
        </div>
      </header>
      <div className="anythingllm-workspace">
        {carrier === "web" ? (
          <WebWorkspace key={viewKey ?? "signed-out"} viewKey={viewKey} />
        ) : (
          <DesktopWorkspace key={viewKey ?? "signed-out"} scope={scope} requestWorkspace={requestWorkspace} />
        )}
      </div>
    </div>
  );
}

export function mountAnythingLlm({ carrier, requestWorkspace }) {
  const container = document.getElementById("root");
  const root = createRoot(container);
  root.render(<AppShellFrame carrier={carrier} requestWorkspace={requestWorkspace} />);
  return () => root.unmount();
}
