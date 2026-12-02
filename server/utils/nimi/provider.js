const { execute } = require("./model");
const { messageForRuntime } = require("./messages");
const { formatChatHistory } = require("../helpers/chat/responses");
const { messageArrayCompressor } = require("../helpers/chat");

class NimiEmbedder {
  async embed(inputs, purpose) {
    let spaceId;
    const vectors = [];
    for (let at = 0; at < inputs.length; at += 16) {
      const output = await execute({ type: "text-embed", inputs: inputs.slice(at, at + 16), purpose });
      if (spaceId && spaceId !== output.spaceId) throw new Error("The embedding space changed during indexing.");
      spaceId = output.spaceId;
      vectors.push(...output.vectors);
    }
    this.spaceId = spaceId;
    return vectors;
  }
  embedChunks(texts) { return this.embed(texts, "retrieval-document"); }
  async embedTextInput(text) { return (await this.embed([text], "retrieval-query"))[0]; }
}

class NimiLLM {
  className = "Nimi";
  model = "Nimi";
  embedder = new NimiEmbedder();
  limits = { system: 600, history: 600, user: 2800 };
  // Upstream uses 4096 as its default budgeting window when no size is declared.
  static promptWindowLimit() { return 4096; }
  promptWindowLimit() { return NimiLLM.promptWindowLimit(); }
  streamingEnabled() { return true; }
  getModelCapabilities() { return { reasoning: "unknown", reasoningOptions: [] }; }
  constructPrompt({ systemPrompt = "", contextTexts = [], chatHistory = [], userPrompt = "", attachments = [] }) {
    const content = ({ userPrompt, attachments = [] }) => attachments.length
      ? [{ type: "text", text: userPrompt }, ...attachments.map(file => ({ type: "image-url", url: file.contentString }))]
      : userPrompt;
    return [
      { role: "system", content: systemPrompt + (contextTexts.length ? "\nContext:\n" + contextTexts.map((text, i) => `[CONTEXT ${i}]:\n${text}\n[END CONTEXT ${i}]\n\n`).join("") : "") },
      ...formatChatHistory(chatHistory, content),
      { role: "user", content: content({ userPrompt, attachments }) },
    ];
  }
  async compressMessages(args = {}, history = []) {
    return messageArrayCompressor(this, this.constructPrompt(args), history);
  }
  chatSpec(messages, options) {
    const spec = { type: "text-generate", messages: messages.map(messageForRuntime).filter(m => m.text || m.parts?.length) };
    if (Number.isFinite(options.temperature)) spec.temperature = options.temperature;
    return spec;
  }
  async getChatCompletion(messages, options = {}) {
    const output = await execute(this.chatSpec(messages, options), options.signal ?? this.abortSignal);
    if (!["stop","length"].includes(output.finishReason)) throw new Error("The model did not complete the answer");
    return { textResponse: output.items.filter(item => item.type === "text").map(item => item.text).join(""), metrics: output.usage };
  }
  async streamGetChatCompletion(messages, options = {}) {
    return { spec: this.chatSpec(messages, options), signal: options.signal ?? this.abortSignal, metrics: {} };
  }
  async handleStream(response, stream, { uuid, sources = [] }) {
    const { writeResponseChunk } = require("../helpers/chat/responses");
    let fullText = "";
    const terminal = await execute(stream.spec, stream.signal, text => {
      fullText += text;
      writeResponseChunk(response, { uuid, sources: [], type: "textResponseChunk", textResponse: text, close: false, error: false });
    });
    stream.metrics = terminal.usage ?? {};
    writeResponseChunk(response, { uuid, sources, type: "textResponseChunk", textResponse: "", close: true, error: false, metrics: stream.metrics });
    return fullText;
  }
  embedTextInput(text) { return this.embedder.embedTextInput(text); }
  embedChunks(texts) { return this.embedder.embedChunks(texts); }
}

module.exports = { NimiLLM, NimiEmbedder };
