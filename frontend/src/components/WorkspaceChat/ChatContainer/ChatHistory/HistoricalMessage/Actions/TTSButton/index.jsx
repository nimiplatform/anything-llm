import { useTTSProvider } from "@/components/contexts/TTSProvider";
import NativeTTSMessage from "./native";
import AsyncTTSMessage from "./asyncTts";
import { lazy, Suspense } from "react";
const PiperTTSMessage = lazy(() => import("./piperTTS"));

function WrapTTS({ children }) {
  return <div className="mx-2">{children}</div>;
}

export default function TTSMessage({ slug, chatId, message }) {
  const { settings, provider, loading } = useTTSProvider();
  if (!chatId || loading) return null;

  switch (import.meta.env.VITE_NIMI_PERSONAL_APP ? "nimi" : provider) {
    case "nimi":
    case "openai":
    case "generic-openai":
    case "elevenlabs":
    case "kokoro":
      return (
        <WrapTTS>
          <AsyncTTSMessage key={message} chatId={chatId} slug={slug} />
        </WrapTTS>
      );
    case "piper_local":
      return (
        <WrapTTS>
          <Suspense><PiperTTSMessage
            chatId={chatId}
            voiceId={settings?.TTSPiperTTSVoiceModel}
            message={message}
          /></Suspense>
        </WrapTTS>
      );
    default:
      return (
        <WrapTTS>
          <NativeTTSMessage chatId={chatId} message={message} />
        </WrapTTS>
      );
  }
}
