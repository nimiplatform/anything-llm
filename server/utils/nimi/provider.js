const {
  createChatCompletion,
  createEmbeddings,
  fetchModels,
  getBridgeConnectionKey,
} = require("./bridgeClient");
const { messageForOpenAI } = require("./messages");
const { formatChatHistory } = require("../helpers/chat/responses");
const { messageArrayCompressor } = require("../helpers/chat");
const { ContextWindowCache } = require("../helpers/contextWindowCache");

const DEFAULT_PROMPT_WINDOW_LIMIT = 4096;
const MODEL_REVISION_TTL_MS = 30 * 1000;

class NimiEmbedder {
  async embed(inputs, purpose) {
    if (!Array.isArray(inputs) || inputs.length === 0) return [];
    const { vectors, spaceId } = await createEmbeddings({
      input: inputs,
      purpose,
      slotId: "embed",
    });
    if (this.spaceId && spaceId && this.spaceId !== spaceId) {
      throw new Error("The embedding space changed during indexing.");
    }
    if (spaceId) this.spaceId = spaceId;
    return vectors;
  }

  embedChunks(texts) {
    return this.embed(texts, "document");
  }

  async embedTextInput(text) {
    return (await this.embed([text], "query"))[0];
  }
}

class NimiLLM {
  className = "Nimi";
  model = "main";
  embedder = new NimiEmbedder();
  limits = { system: 600, history: 600, user: 2800 };

  static #configRevision = "0";
  static #lastSyncAt = 0;
  static #mainTextReady = false;
  static #syncInFlight = null;

  /**
   * ContextWindowCache scoped by both bridge baseUrl and `nimi_config_revision`.
   * Whenever `nimi_config_revision` changes, `connection()` changes and all
   * previously cached model context windows are immediately discarded.
   */
  static contextWindows = new ContextWindowCache({
    connection: () => `${getBridgeConnectionKey()}|rev:${NimiLLM.#configRevision}`,
    ttl: MODEL_REVISION_TTL_MS,
    fetchAll: async () => NimiLLM.#fetchModelLimits(),
    log: (text, ...args) => console.log(`\x1b[36m[NimiLLM]\x1b[0m ${text}`, ...args),
  });

  static get configRevision() {
    return NimiLLM.#configRevision;
  }

  static setConfigRevision(revision) {
    const next = typeof revision === "string" && revision.trim() ? revision.trim() : "0";
    if (next !== NimiLLM.#configRevision) {
      NimiLLM.#configRevision = next;
    }
  }

  static resetModelCacheForTest() {
    NimiLLM.#configRevision = "0";
    NimiLLM.#lastSyncAt = 0;
    NimiLLM.#mainTextReady = false;
    NimiLLM.#syncInFlight = null;
    NimiLLM.contextWindows = new ContextWindowCache({
      connection: () => `${getBridgeConnectionKey()}|rev:${NimiLLM.#configRevision}`,
      ttl: MODEL_REVISION_TTL_MS,
      fetchAll: async () => NimiLLM.#fetchModelLimits(),
    });
  }

  static async #fetchModelLimits({ signal } = {}) {
    const { models, configRevision } = await fetchModels({ signal });
    const limits = {};
    let mainReady = false;

    for (const model of models) {
      const slotId = model.nimi.slot_id;
      const limit = model.context_window ?? model.nimi.context_window;
      if (limit > 0) limits[slotId] = limit;
      if (slotId === "main") {
        if (limit > 0) limits.Nimi = limit;
        mainReady = model.nimi.capability_states?.["text.generate"]?.state === "ready";
      }
    }

    NimiLLM.#mainTextReady = mainReady;
    return { limits, configRevision };
  }

  /**
   * Queries GET ${NIMI_AI_BASE_URL}/v1/models, invalidates ContextWindowCache
   * immediately if `nimi_config_revision` changed, and caches fresh limits.
   */
  static async cacheContextWindows(force = false, { signal } = {}) {
    if (!force && Date.now() - NimiLLM.#lastSyncAt < MODEL_REVISION_TTL_MS && NimiLLM.contextWindows.size > 0) {
      return;
    }
    if (!force && NimiLLM.#syncInFlight) {
      await NimiLLM.#syncInFlight;
      return;
    }
    const run = (async () => {
      try {
        const { limits, configRevision } = await NimiLLM.#fetchModelLimits({ signal });
        // Update revision BEFORE writing limits so ContextWindowCache drops any stale revision bucket first.
        NimiLLM.setConfigRevision(configRevision);
        for (const [modelId, limit] of Object.entries(limits)) {
          NimiLLM.contextWindows.set(modelId, limit);
        }
        NimiLLM.#lastSyncAt = Date.now();
      } catch (error) {
        NimiLLM.#mainTextReady = false;
        console.log(`\x1b[36m[NimiLLM]\x1b[0m Failed to refresh model inventory:`, error.message);
      } finally {
        if (NimiLLM.#syncInFlight === run) NimiLLM.#syncInFlight = null;
      }
    })();
    NimiLLM.#syncInFlight = run;
    await run;
  }

  static async isMainTextReady({ signal } = {}) {
    // A Center edit can change the tool decision between consecutive messages.
    await NimiLLM.cacheContextWindows(true, { signal });
    return NimiLLM.#mainTextReady;
  }

  static promptWindowLimit(modelName = "main") {
    return (
      NimiLLM.contextWindows.get(modelName) ??
      NimiLLM.contextWindows.get("main") ??
      DEFAULT_PROMPT_WINDOW_LIMIT
    );
  }

  promptWindowLimit() {
    return NimiLLM.promptWindowLimit(this.model);
  }

  streamingEnabled() {
    return true;
  }

  getModelCapabilities() {
    return { reasoning: "unknown", reasoningOptions: [] };
  }

  constructPrompt({ systemPrompt = "", contextTexts = [], chatHistory = [], userPrompt = "", attachments = [] }) {
    const content = ({ userPrompt: prompt, attachments: files = [] }) =>
      files.length
        ? [{ type: "text", text: prompt }, ...files.map((file) => ({ type: "image_url", image_url: { url: file.contentString } }))]
        : prompt;
    return [
      {
        role: "system",
        content:
          systemPrompt +
          (contextTexts.length
            ? "\nContext:\n" + contextTexts.map((text, i) => `[CONTEXT ${i}]:\n${text}\n[END CONTEXT ${i}]\n\n`).join("")
            : ""),
      },
      ...formatChatHistory(chatHistory, content),
      { role: "user", content: content({ userPrompt, attachments }) },
    ];
  }

  async compressMessages(args = {}, history = []) {
    // Size the new prompt against the selected model, even within the cache TTL.
    await NimiLLM.cacheContextWindows(true, { signal: this.abortSignal });
    return messageArrayCompressor(this, this.constructPrompt(args), history);
  }

  chatPayload(messages, options = {}, stream = false) {
    const formatted = messages.map(messageForOpenAI).filter(Boolean);
    const payload = {
      model: "main",
      messages: formatted,
      stream,
    };
    if (Number.isFinite(options.temperature)) payload.temperature = options.temperature;
    return payload;
  }

  async getChatCompletion(messages, options = {}) {
    await NimiLLM.cacheContextWindows(false, { signal: options.signal ?? this.abortSignal });
    const result = await createChatCompletion(this.chatPayload(messages, options, false), {
      slotId: "main",
      signal: options.signal ?? this.abortSignal,
    });
    const choice = result?.choices?.[0];
    if (!choice || !["stop", "length"].includes(choice.finish_reason)) {
      throw new Error("The model did not complete the answer");
    }
    return {
      textResponse: typeof choice.message?.content === "string" ? choice.message.content : "",
      metrics: result?.usage ?? {},
    };
  }

  async streamGetChatCompletion(messages, options = {}) {
    await NimiLLM.cacheContextWindows(false, { signal: options.signal ?? this.abortSignal });
    return {
      payload: this.chatPayload(messages, options, true),
      signal: options.signal ?? this.abortSignal,
      metrics: {},
    };
  }

  async handleStream(response, stream, { uuid, sources = [] }) {
    const { writeResponseChunk } = require("../helpers/chat/responses");
    let fullText = "";
    let usage = {};
    let finishReason = null;

    const events = await createChatCompletion(stream.payload, {
      slotId: "main",
      signal: stream.signal,
    });

    for await (const chunk of events) {
      if (chunk?.usage) usage = chunk.usage;
      const choice = chunk?.choices?.[0];
      if (!choice) continue;
      const deltaText = choice.delta?.content;
      if (typeof deltaText === "string" && deltaText.length > 0) {
        fullText += deltaText;
        writeResponseChunk(response, {
          uuid,
          sources: [],
          type: "textResponseChunk",
          textResponse: deltaText,
          close: false,
          error: false,
        });
      }
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
        break;
      }
    }

    if (finishReason && !["stop", "length"].includes(finishReason)) {
      throw new Error("Chat did not complete");
    }

    stream.metrics = usage;
    writeResponseChunk(response, {
      uuid,
      sources,
      type: "textResponseChunk",
      textResponse: "",
      close: true,
      error: false,
      metrics: stream.metrics,
    });
    return fullText;
  }

  embedTextInput(text) {
    return this.embedder.embedTextInput(text);
  }

  embedChunks(texts) {
    return this.embedder.embedChunks(texts);
  }
}

module.exports = { NimiLLM, NimiEmbedder };
