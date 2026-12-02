import React, { useEffect, useState } from "react";
import { asNimiError } from "@nimiplatform/sdk";

const preference = "anythingllm/read-aloud.json";
export function ReadAloudVoice({ scope, language }) {
  const [voices, setVoices] = useState([]);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    Promise.all([
      scope.client.aiConfig.listOptions({kind:"preset-voices"}),
      scope.client.storage.readJson(preference).catch(error => {
        if (["NOT_FOUND", "not-found"].includes(asNimiError(error).reasonCode)) return {value:null};
        throw error;
      }),
    ]).then(([result, saved]) => {
      if (!current || scope.signal.aborted) return;
      setVoices(result.options);
      setSelected(result.options.some(v => v.voiceId === saved.value?.voiceId) ? saved.value.voiceId : "");
    }).catch(error => { if (current && !scope.signal.aborted) setError(error.message); });
    return () => { current = false; };
  }, [scope]);
  async function change(voiceId) {
    setSaving(true);
    try {
      await scope.client.storage.writeJson(preference, {voiceId});
      if (!scope.signal.aborted) { setSelected(voiceId); setError(""); }
    } catch (error) { if (!scope.signal.aborted) setError(error.message); }
    finally { if (!scope.signal.aborted) setSaving(false); }
  }
  if (!voices.length && !error) return null;
  return <div className="mt-2"><label>{language === "zh" ? "朗读声音" : "Read-aloud voice"}{" "}
    <select value={selected} disabled={saving} onChange={e => void change(e.target.value)}>
      <option value="">{language === "zh" ? "默认" : "Default"}{voices[0] ? " · "+voices[0].name : ""}</option>
      {voices.map(v => <option key={v.voiceId} value={v.voiceId}>{v.name}</option>)}
    </select></label>{error && <p role="alert">{error}</p>}</div>;
}
