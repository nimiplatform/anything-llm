import React, { Suspense, lazy, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { NimiAppAccessGate, NimiAppSessionProvider, useNimiAppSession } from "@nimiplatform/kit/auth/app";
import { NimiThemeProvider, TooltipProvider } from "@nimiplatform/kit/ui";
import { NimiAppChrome } from "@nimiplatform/kit/ui/app-chrome";
import { ModelConfigAIConfigSurface } from "@nimiplatform/kit/features/model-config";
import manifest from "../../../nimi.app.yaml?raw";
import { parse } from "yaml";
import { invokeShell } from "@nimiplatform/kit/shell/renderer/bridge";
import { bindWorkspaceApi } from "../utils/constants";
import { bindWorkspaceWebScope, connectPcWorkspace, workspaceFetch } from './web-transport';
import { setWebTransport } from '../utils/workspace-fetch';
import { ReadAloudVoice } from "./read-aloud-voice";
import "./kit.css";

const app = parse(manifest);
const Workspace = lazy(() => import("../workspace-router"));
const language = navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";

function ModelSettings({ scope, close }) {
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState("");
  async function refresh() {
    try {
      const result = await scope.client.aiConfig.get();
      if (!scope.signal.aborted) { setSnapshot(result); setError(""); }
    } catch (failure) { if (!scope.signal.aborted) setError(failure.message); }
  }
  useEffect(() => { void refresh(); }, [scope]);
  return <section role="dialog" aria-modal="true" aria-label={language === "zh" ? "模型设置" : "Model settings"} className="anythingllm-models">
    <button onClick={close}>{language === "zh" ? "关闭设置" : "Close settings"}</button>
    <ReadAloudVoice key={snapshot?.revision} scope={scope} language={language} />
    <ModelConfigAIConfigSurface context={{ owner: "app-ai-config", appId: app.app_id }}
      capabilityContracts={app.capability_contract_refs}
      capabilities={snapshot?.config?.capabilities ?? (snapshot ? null : undefined)}
      revision={snapshot?.revision} effectiveSelections={snapshot?.effectiveSelections}
      loading={!snapshot && !error} loadError={error || null} onRetry={refresh}
      listOptions={query => scope.client.aiConfig.listOptions(query)}
      onOverwrite={async input => { const result = await scope.client.aiConfig.overwrite(input); await refresh(); return result; }} />
  </section>;
}

function DesktopWorkspace({ scope }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    invokeShell("anythingllm.workspace", {}).then(({ apiUrl }) => {
      if (active && !scope.signal.aborted) { bindWorkspaceApi(apiUrl); setReady(true); }
    }).catch(failure => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [scope]);
  if (error) return <p role="alert">{error}</p>;
  if (!ready) return <p role="status">{language === "zh" ? "正在打开工作区…" : "Opening workspace…"}</p>;
  return <Suspense><Workspace /></Suspense>;
}

function WebWorkspace({ scope }) {
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    bindWorkspaceWebScope(scope);
    setWebTransport(workspaceFetch);
    let active = true;
    if (scope) void connectPcWorkspace().then(() => { if (active) { setLoaded(true); setError(""); } })
      .catch(failure => { if (active) setError(failure.message); });
    return () => { active = false; bindWorkspaceWebScope(null); };
  }, [scope]);
  return <div className="anythingllm-workspace">{error && <p role="alert">{error}</p>}{loaded ? <Suspense><Workspace /></Suspense>
    : !error && <p role="status">{language === "zh" ? "正在连接主电脑的工作区…" : "Connecting to your PC workspace…"}</p>}</div>;
}

function Frame({ carrier }) {
  const { snapshot, session } = useNimiAppSession();
  const scope = snapshot.runtime.status === "connected" ? snapshot.runtime.scope : null;
  const [settings, setSettings] = useState(false);
  const openSettings = () => setSettings(true);
  useEffect(() => {
    window.addEventListener('anythingllm:model-settings', openSettings);
    return () => window.removeEventListener('anythingllm:model-settings', openSettings);
  }, []);
  const view = <WebWorkspace scope={scope} />;
  const account = session.account;
  const modelsLabel = language === "zh" ? "模型设置" : "Model settings";
  return <div className="anythingllm-shell">
    {carrier === "desktop" && <NimiAppChrome metadata={{ name: app.display_name, version: app.version, license: "MIT" }} locale={language}
      commands={[{ id: "app.nimi-account", menu: "file", label: language === "zh" ? "Nimi 账号" : "Nimi account", state: () => ({ visible: true, enabled: true }), execute: () => account.openAccountOwner() }]} />}
    {scope && <button className="self-end px-3 py-1" onClick={openSettings}>{modelsLabel}</button>}
    {settings && scope && <ModelSettings key={scope.viewKey} scope={scope} close={() => setSettings(false)} />}
    {carrier === "web"
      ? <NimiAppAccessGate title={app.display_name} language={language} retainWebView webApp={{}}>{() => view}</NimiAppAccessGate>
      : <NimiAppAccessGate title={app.display_name} language={language}>{current => <div className="anythingllm-workspace"><DesktopWorkspace scope={current} /></div>}</NimiAppAccessGate>}
  </div>;
}

export function mountWorkspace(session, carrier) {
  const root = createRoot(document.getElementById("root"));
  root.render(<NimiThemeProvider><TooltipProvider><NimiAppSessionProvider session={session}><Frame carrier={carrier} /></NimiAppSessionProvider></TooltipProvider></NimiThemeProvider>);
  void session.start();
  return () => { root.unmount(); session.dispose(); };
}
