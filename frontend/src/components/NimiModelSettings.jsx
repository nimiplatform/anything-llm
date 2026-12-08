import React from "react";
import { getNimiShell } from "@nimiplatform/app-shell";

export default function NimiModelSettings({ slotId = "main" }) {
  const zh = navigator.language.toLowerCase().startsWith("zh");
  const openDrawer = () => {
    const shell = getNimiShell();
    if (!shell) return;
    if (slotId === "embed") shell.openModelDrawer("embed");
    else if (slotId === "rerank") shell.openModelDrawer("rerank");
    else if (slotId === "image") shell.openModelDrawer("image");
    else if (slotId === "transcribe") shell.openModelDrawer("transcribe");
    else if (slotId === "speech") shell.openModelDrawer("speech");
    else shell.openModelDrawer("main");
  };

  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="light:text-slate-700 text-white underline"
          onClick={openDrawer}
        >
          {zh ? "打开 Nimi 模型设置" : "Open Nimi model settings"}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <nimi-model-pill slot-id="main" />
        <nimi-model-pill slot-id="embed" />
        <nimi-model-pill slot-id="rerank" />
        <nimi-model-pill slot-id="image" />
        <nimi-model-pill slot-id="transcribe" />
        <nimi-model-pill slot-id="speech" />
      </div>
    </div>
  );
}
