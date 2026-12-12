import { lazy, Suspense, useEffect, useState } from "react";
import System from "@/models/system";
const BrowserNativeSTT = lazy(() => import("./BrowserNative"));
import ServerSTT from "./ServerSTT";

/**
 * Speech-to-text input dispatcher for the chat window. Loads the configured
 * provider once and renders either the browser-native implementation or the
 * server-side implementation that uploads audio to a remote STT service.
 * @param {Object} props - The component props
 * @param {(textToAppend: string, autoSubmit: boolean) => void} props.sendCommand - The function to send the command
 * @returns {React.ReactElement|null} The SpeechToText component
 */
export default function SpeechToText({ workspaceSlug, sendCommand }) {
  const [provider, setProvider] = useState(null);

  useEffect(() => {
    if (import.meta.env.VITE_NIMI_PERSONAL_APP) { setProvider("nimi"); return; }
    let cancelled = false;
    System.keys()
      .then((settings) => {
        if (cancelled) return;
        setProvider(settings?.SpeechToTextProvider || "native");
      })
      .catch(() => {
        if (!cancelled) setProvider("native");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (provider === null) return null;
  if (provider === "native")
    return <Suspense><BrowserNativeSTT sendCommand={sendCommand} /></Suspense>;
  if (import.meta.env.VITE_NIMI_PERSONAL_APP && !workspaceSlug) return null;
  return <ServerSTT workspaceSlug={workspaceSlug} sendCommand={sendCommand} />;
}
