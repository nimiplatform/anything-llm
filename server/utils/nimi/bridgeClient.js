const NIMI_AI_ENV_PATTERN = /^NIMI_AI_/i;
const DEFAULT_EMBEDDING_MAX_ITEMS = 16;
const DEFAULT_EMBEDDING_MAX_ITEM_BYTES = 32 * 1024;
const DEFAULT_EMBEDDING_MAX_BATCH_BYTES = 64 * 1024;

let bridgeConfig = null;

function isLoopbackHost(hostname) {
  const clean = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  return clean === "127.0.0.1" || clean === "::1";
}

function validateBridgeConfig(baseUrl, apiKey) {
  const trimmedUrl = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/, "") : "";
  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!trimmedUrl || !trimmedKey) {
    throw new Error("Nimi local AI bridge is not configured (missing NIMI_AI_BASE_URL or NIMI_AI_API_KEY).");
  }
  let parsed;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    throw new Error("Invalid NIMI_AI_BASE_URL.");
  }
  if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname) || !parsed.port) {
    throw new Error("NIMI_AI_BASE_URL must target numeric loopback http://127.0.0.1:<port>/v1.");
  }
  return Object.freeze({ baseUrl: trimmedUrl, apiKey: trimmedKey });
}

function scrubNimiAiEnvFromObject(target) {
  if (!target || typeof target !== "object") return target;
  for (const key of Object.keys(target)) {
    if (NIMI_AI_ENV_PATTERN.test(key)) {
      delete target[key];
    }
  }
  return target;
}

/**
 * Captures NIMI_AI_BASE_URL and NIMI_AI_API_KEY into module-private memory and
 * immediately deletes all NIMI_AI_* variables from process.env so untrusted child
 * processes (such as third-party stdio MCP servers) can never inherit them.
 */
function captureAndScrubNimiAiEnv(env = process.env) {
  const baseUrl = env?.NIMI_AI_BASE_URL;
  const apiKey = env?.NIMI_AI_API_KEY;
  if (baseUrl && apiKey) {
    bridgeConfig = validateBridgeConfig(baseUrl, apiKey);
  }
  scrubNimiAiEnvFromObject(env);
  return bridgeConfig !== null;
}

function getBridgeConfig() {
  if (!bridgeConfig && process.env.NIMI_AI_BASE_URL && process.env.NIMI_AI_API_KEY) {
    captureAndScrubNimiAiEnv(process.env);
  }
  if (!bridgeConfig) {
    throw new Error("The Nimi local AI bridge session is unavailable.");
  }
  return bridgeConfig;
}

function getBridgeConnectionKey() {
  return bridgeConfig?.baseUrl || process.env.NIMI_AI_BASE_URL || "";
}

/**
 * Temporarily restores bridge credentials into process.env around a synchronous
 * trusted internal worker fork (e.g., Bree built-in jobs), scrubbing immediately
 * in finally before control returns to the event loop.
 */
function withTrustedWorkerNimiEnv(fn) {
  if (!bridgeConfig) {
    captureAndScrubNimiAiEnv(process.env);
  }
  if (!bridgeConfig) return fn();
  process.env.NIMI_AI_BASE_URL = bridgeConfig.baseUrl;
  process.env.NIMI_AI_API_KEY = bridgeConfig.apiKey;
  try {
    return fn();
  } finally {
    scrubNimiAiEnvFromObject(process.env);
  }
}

function __setBridgeConfigForTest(config) {
  bridgeConfig = config ? validateBridgeConfig(config.baseUrl, config.apiKey) : null;
}

function __resetBridgeConfigForTest() {
  bridgeConfig = null;
}

function buildBridgeError(status, bodyText) {
  let message = `Nimi AI bridge request failed (${status})`;
  let reasonCode;
  try {
    const parsed = JSON.parse(bodyText);
    const err = parsed?.error ?? parsed;
    if (typeof err?.message === "string" && err.message.trim()) {
      message = err.message.trim();
    }
    if (typeof err?.code === "string" && err.code.trim()) {
      reasonCode = err.code.trim();
    }
  } catch {
    if (bodyText && bodyText.trim()) message = bodyText.trim();
  }
  const error = new Error(message);
  error.status = status;
  if (reasonCode) error.reasonCode = reasonCode;
  return error;
}

async function bridgeFetch(endpointPath, { method = "GET", headers = {}, body, signal } = {}) {
  const { baseUrl, apiKey } = getBridgeConfig();
  const url = `${baseUrl}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`;
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...headers,
    },
    body,
    signal,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw buildBridgeError(response.status, text);
  }
  return response;
}

async function fetchModels({ signal } = {}) {
  const response = await bridgeFetch("/models", { method: "GET", signal });
  const headerRevision = response.headers.get("x-nimi-config-revision")?.trim() || "";
  const payload = await response.json();
  const models = payload.data.filter((model) =>
    model?.nimi?.slot_id && model.id === `slot:${model.nimi.slot_id}`
  );
  const mainModel = models.find((model) => model.nimi.slot_id === "main");
  const configRevision =
    headerRevision ||
    (typeof mainModel?.nimi_config_revision === "string" && mainModel.nimi_config_revision.trim()) ||
    (typeof mainModel?.nimi?.revision === "string" && mainModel.nimi.revision.trim()) ||
    "0";
  return { models, configRevision };
}

async function* parseOpenAISseStream(response, signal) {
  const reader = response.body?.getReader?.();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: !done });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() ?? "";
        for (const block of events) {
          for (const rawLine of block.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data) continue;
            if (data === "[DONE]") return;
            const parsed = JSON.parse(data);
            if (parsed?.error) {
              throw buildBridgeError(502, JSON.stringify(parsed));
            }
            yield parsed;
          }
        }
      }
      if (done) {
        const trailing = buffer.trim();
        if (trailing) {
          for (const rawLine of trailing.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") continue;
            const parsed = JSON.parse(data);
            if (parsed?.error) {
              throw buildBridgeError(502, JSON.stringify(parsed));
            }
            yield parsed;
          }
        }
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function createChatCompletion(payload, { slotId = "main", signal } = {}) {
  const body = {
    ...payload,
    model: slotId,
    ...(payload.stream ? { stream_options: { include_usage: true, ...(payload.stream_options || {}) } } : {}),
  };
  const response = await bridgeFetch("/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Nimi-Slot-Id": slotId,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (body.stream) {
    return parseOpenAISseStream(response, signal);
  }
  return response.json();
}

function partitionEmbeddingInputs(inputs) {
  const batches = [];
  let current = [];
  let currentBytes = 0;
  for (let i = 0; i < inputs.length; i += 1) {
    const text = inputs[i];
    const bytes = Buffer.byteLength(String(text), "utf8");
    if (bytes > DEFAULT_EMBEDDING_MAX_ITEM_BYTES) {
      throw new Error(`Embedding input at index ${i} exceeds the 32 KiB UTF-8 limit.`);
    }
    if (
      current.length >= DEFAULT_EMBEDDING_MAX_ITEMS ||
      (current.length > 0 && currentBytes + bytes > DEFAULT_EMBEDDING_MAX_BATCH_BYTES)
    ) {
      batches.push(current);
      current = [text];
      currentBytes = bytes;
    } else {
      current.push(text);
      currentBytes += bytes;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function createEmbeddings({ input, purpose = "document", slotId = "embed", signal } = {}) {
  const normalizedInputs = Array.isArray(input) ? input : [input];
  const batches = partitionEmbeddingInputs(normalizedInputs);
  const purposeHeader = purpose === "query" || purpose === "retrieval-query" ? "query" : "document";
  const vectors = [];
  let observedSpaceId;
  let totalPromptTokens = 0;
  let totalTokens = 0;

  for (const batch of batches) {
    const response = await bridgeFetch("/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Nimi-Slot-Id": slotId,
        "X-Nimi-Embedding-Purpose": purposeHeader,
      },
      body: JSON.stringify({
        model: slotId,
        input: batch,
        encoding_format: "float",
      }),
      signal,
    });
    const headerSpaceId = response.headers.get("x-nimi-embedding-space-id")?.trim() || "";
    const payload = await response.json();
    const bodySpaceId =
      typeof payload?.nimi_embedding_space_id === "string"
        ? payload.nimi_embedding_space_id.trim()
        : "";
    const batchSpaceId = headerSpaceId || bodySpaceId;
    if (observedSpaceId && batchSpaceId && observedSpaceId !== batchSpaceId) {
      throw new Error("The embedding space changed during indexing.");
    }
    if (batchSpaceId) observedSpaceId = batchSpaceId;

    const rows = Array.isArray(payload?.data)
      ? [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      : [];
    for (const row of rows) {
      vectors.push(row.embedding);
    }
    if (payload?.usage) {
      totalPromptTokens += Number(payload.usage.prompt_tokens ?? 0);
      totalTokens += Number(payload.usage.total_tokens ?? payload.usage.prompt_tokens ?? 0);
    }
  }

  return {
    vectors,
    spaceId: observedSpaceId,
    usage: { prompt_tokens: totalPromptTokens, total_tokens: totalTokens },
  };
}

async function createRerank({ query, documents, topN, slotId = "rerank", signal } = {}) {
  const response = await bridgeFetch("/rerank", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Nimi-Slot-Id": slotId,
    },
    body: JSON.stringify({
      model: slotId,
      query,
      documents,
      ...(Number.isSafeInteger(topN) && topN > 0 ? { top_n: topN } : {}),
    }),
    signal,
  });
  const payload = await response.json();
  return Array.isArray(payload?.results) ? payload.results : [];
}

async function createSpeech({ input, voice = "default", responseFormat = "mp3", slotId = "speech", signal } = {}) {
  const response = await bridgeFetch("/audio/speech", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Nimi-Slot-Id": slotId,
    },
    body: JSON.stringify({
      model: slotId,
      input,
      voice: voice || "default",
      response_format: responseFormat,
    }),
    signal,
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const mimeType = response.headers.get("content-type") || "audio/mpeg";
  return { bytes, mimeType };
}

async function createTranscription({ bytes, mimeType = "audio/wav", filename = "audio.wav", language, prompt, slotId = "transcribe", signal } = {}) {
  const form = new FormData();
  const payloadBytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  form.append("file", new Blob([payloadBytes], { type: mimeType }), filename);
  form.append("model", slotId);
  form.append("response_format", "json");
  if (language) form.append("language", language);
  if (prompt) form.append("prompt", prompt);

  const response = await bridgeFetch("/audio/transcriptions", {
    method: "POST",
    headers: {
      "X-Nimi-Slot-Id": slotId,
    },
    body: form,
    signal,
  });
  const payload = await response.json();
  return { text: typeof payload?.text === "string" ? payload.text : "" };
}

function detectImageMimeType(bytes) {
  const header = Buffer.from(bytes.subarray(0, 12));
  if (header.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return { mimeType: "image/png", ext: "png" };
  if (header[0] === 0xff && header[1] === 0xd8) return { mimeType: "image/jpeg", ext: "jpg" };
  if (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP") return { mimeType: "image/webp", ext: "webp" };
  if (/^GIF8[79]a/.test(header.toString("ascii", 0, 6))) return { mimeType: "image/gif", ext: "gif" };
  return { mimeType: "image/png", ext: "png" };
}

async function createImage({ prompt, size, images = [], slotId = "image", signal } = {}) {
  let response;
  if (Array.isArray(images) && images.length > 0) {
    const form = new FormData();
    form.append("model", slotId);
    form.append("prompt", prompt);
    form.append("n", "1");
    form.append("response_format", "b64_json");
    if (size) form.append("size", size);
    images.forEach((imgBytes, idx) => {
      const buf = Buffer.isBuffer(imgBytes) ? imgBytes : Buffer.from(imgBytes);
      const { mimeType, ext } = detectImageMimeType(buf);
      form.append("image", new Blob([buf], { type: mimeType }), `image-${idx}.${ext}`);
    });
    response = await bridgeFetch("/images/edits", {
      method: "POST",
      headers: {
        "X-Nimi-Slot-Id": slotId,
      },
      body: form,
      signal,
    });
  } else {
    response = await bridgeFetch("/images/generations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Nimi-Slot-Id": slotId,
      },
      body: JSON.stringify({
        model: slotId,
        prompt,
        n: 1,
        response_format: "b64_json",
        ...(size ? { size } : {}),
      }),
      signal,
    });
  }
  const payload = await response.json();
  const b64 = payload?.data?.[0]?.b64_json;
  if (typeof b64 !== "string" || !b64) {
    throw new Error("The model returned no image data.");
  }
  const bytes = Buffer.from(b64, "base64");
  const { mimeType } = detectImageMimeType(bytes);
  return { bytes, mimeType };
}

module.exports = {
  NIMI_AI_ENV_PATTERN,
  captureAndScrubNimiAiEnv,
  scrubNimiAiEnvFromObject,
  withTrustedWorkerNimiEnv,
  getBridgeConnectionKey,
  fetchModels,
  createChatCompletion,
  createEmbeddings,
  createRerank,
  createSpeech,
  createTranscription,
  createImage,
  __setBridgeConfigForTest,
  __resetBridgeConfigForTest,
};
