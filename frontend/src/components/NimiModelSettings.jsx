import React from "react";

export default function NimiModelSettings() {
  const zh = navigator.language.toLowerCase().startsWith("zh");
  return <button type="button" className="light:text-slate-700 text-white underline"
    onClick={() => window.dispatchEvent(new Event("anythingllm:model-settings"))}>
    {zh ? "打开 Nimi 模型设置" : "Open Nimi model settings"}
  </button>;
}
