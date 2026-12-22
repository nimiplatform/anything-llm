const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
let createdTempStorageDir = null;
if (!process.env.STORAGE_DIR) {
  createdTempStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), "anythingllm-nimi-test-"));
  process.env.STORAGE_DIR = createdTempStorageDir;
}
const http = require("node:http");
const express = require("express");
const {
  captureAndScrubNimiAiEnv,
  scrubNimiAiEnvFromObject,
  withTrustedWorkerNimiEnv,
  createChatCompletion,
  createImage,
  createSpeech,
  createTranscription,
  __setBridgeConfigForTest,
  __resetBridgeConfigForTest,
} = require("../../../utils/nimi/bridgeClient");
const { NimiLLM, NimiEmbedder } = require("../../../utils/nimi/provider");
const { NativeEmbeddingReranker } = require("../../../utils/EmbeddingRerankers/native");
const { LanceDb } = require("../../../utils/vectorDbProviders/lance");
const { SystemSettings } = require("../../../models/systemSettings");
const { systemEndpoints } = require("../../../endpoints/system");
const { updateENV } = require("../../../utils/helpers/updateENV");
const MCPHypervisor = require("../../../utils/MCP/hypervisor");

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        origin: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

describe("Wave D2: Loopback OpenAI bridge, ContextWindowCache, NimiEmbedder & 3A hardening", () => {
  const originalWorkerFlag = process.env.ANYTHINGLLM_NIMI_WORKER;

  afterEach(() => {
    __resetBridgeConfigForTest();
    NimiLLM.resetModelCacheForTest();
    if (originalWorkerFlag === undefined) delete process.env.ANYTHINGLLM_NIMI_WORKER;
    else process.env.ANYTHINGLLM_NIMI_WORKER = originalWorkerFlag;
    scrubNimiAiEnvFromObject(process.env);
  });

  afterAll(() => {
    if (createdTempStorageDir) {
      fs.rmSync(createdTempStorageDir, { recursive: true, force: true });
      createdTempStorageDir = null;
    }
  });

  test("captures NIMI_AI_* into memory, scrubs process.env, and restores only inside withTrustedWorkerNimiEnv", () => {
    process.env.NIMI_AI_BASE_URL = "http://127.0.0.1:41234/v1";
    process.env.NIMI_AI_API_KEY = "deadbeef".repeat(8);
    process.env.NIMI_AI_EXTRA_SECRET = "should-be-scrubbed";

    expect(captureAndScrubNimiAiEnv(process.env)).toBe(true);
    expect(process.env.NIMI_AI_BASE_URL).toBeUndefined();
    expect(process.env.NIMI_AI_API_KEY).toBeUndefined();
    expect(process.env.NIMI_AI_EXTRA_SECRET).toBeUndefined();

    let observedInside = null;
    withTrustedWorkerNimiEnv(() => {
      observedInside = {
        url: process.env.NIMI_AI_BASE_URL,
        key: process.env.NIMI_AI_API_KEY,
      };
    });
    expect(observedInside).toEqual({
      url: "http://127.0.0.1:41234/v1",
      key: "deadbeef".repeat(8),
    });
    expect(process.env.NIMI_AI_BASE_URL).toBeUndefined();
    expect(process.env.NIMI_AI_API_KEY).toBeUndefined();
  });

  test("every Bree job entrypoint under server/jobs/ calls captureAndScrubNimiAiEnv() at line 1 before loading helpers or plugins", () => {
    const jobsDir = path.resolve(__dirname, "../../../jobs");
    const entrypoints = fs
      .readdirSync(jobsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
      .map((entry) => entry.name)
      .sort();

    expect(entrypoints).toEqual(
      expect.arrayContaining([
        "cleanup-generated-files.js",
        "cleanup-generated-images.js",
        "cleanup-orphan-documents.js",
        "cleanup-tts-audio.js",
        "optimize-lancedb.js",
        "embedding-worker.js",
        "extract-memories.js",
        "handle-telegram-chat.js",
        "run-scheduled-job.js",
        "sync-watched-documents.js",
      ])
    );

    const expectedFirstLine =
      'require("../utils/nimi/bridgeClient").captureAndScrubNimiAiEnv();';
    for (const filename of entrypoints) {
      const fullPath = path.join(jobsDir, filename);
      const source = fs.readFileSync(fullPath, "utf8");
      const firstLine = source.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0].trim();
      expect({ filename, firstLine }).toEqual({
        filename,
        firstLine: expectedFirstLine,
      });
    }

    const bridgeClientFromJobs = require(path.resolve(jobsDir, "../utils/nimi/bridgeClient"));
    process.env.NIMI_AI_BASE_URL = "http://127.0.0.1:42345/v1";
    process.env.NIMI_AI_API_KEY = "bree-worker-secret";
    process.env.NIMI_AI_EXTRA = "must-not-survive";

    expect(bridgeClientFromJobs.captureAndScrubNimiAiEnv()).toBe(true);
    expect(process.env.NIMI_AI_BASE_URL).toBeUndefined();
    expect(process.env.NIMI_AI_API_KEY).toBeUndefined();
    expect(process.env.NIMI_AI_EXTRA).toBeUndefined();

    const workersSource = fs.readFileSync(
      path.resolve(__dirname, "../../../utils/BackgroundWorkers/index.js"),
      "utf8"
    );
    expect(workersSource).toContain("/^handle-telegram-chat-\\d+$/.test(jobName)");
  });

  test("MCP hypervisor strips all NIMI_AI_* environment variables before stdio spawn", async () => {
    process.env.NIMI_AI_BASE_URL = "http://127.0.0.1:49999/v1";
    process.env.NIMI_AI_API_KEY = "super-secret-nonce";
    process.env.nimi_ai_lowercase = "must-strip";

    const hypervisor = new MCPHypervisor();
    const { env } = await hypervisor.buildMCPServerENV({
      command: "node",
      env: {
        SAFE_MCP_TOKEN: "ok-123",
        NIMI_AI_API_KEY: "attempted-override",
        NIMI_AI_INJECTED: "nope",
      },
    });

    const leaked = Object.keys(env).filter((key) => /^NIMI_AI_/i.test(key));
    expect(leaked).toEqual([]);
    expect(env.SAFE_MCP_TOKEN).toBe("ok-123");
  });

  test("3A: Multi-User Mode and instance password auth are disabled in Nimi worker mode", async () => {
    process.env.ANYTHINGLLM_NIMI_WORKER = "1";
    process.env.AUTH_TOKEN = "legacy-secret-should-be-ignored";
    process.env.JWT_SECRET = "legacy-jwt-should-be-ignored";

    const getSpy = jest.spyOn(SystemSettings, "get").mockResolvedValue({ value: "true" });
    const hasEmbeddingsSpy = jest.spyOn(SystemSettings, "hasEmbeddings").mockResolvedValue(false);
    const memoriesEnabledSpy = jest.spyOn(SystemSettings, "memoriesEnabled").mockResolvedValue(false);
    const autoMemSpy = jest.spyOn(SystemSettings, "memoryAutoExtractionSetting").mockResolvedValue(false);
    const ssoSpy = jest.spyOn(SystemSettings.simpleSSO, "noLoginRedirect").mockReturnValue(null);

    try {
      expect(await SystemSettings.isMultiUserMode()).toBe(false);
      const settings = await SystemSettings.currentSettings();
      expect(settings.MultiUserMode).toBe(false);
      expect(settings.RequiresAuth).toBe(false);
      expect(settings.AuthToken).toBe(false);
      expect(settings.JWTSecret).toBe(false);

      // Verify endpoints fail closed with 403
      const app = express();
      app.use(express.json());
      const router = express.Router();
      systemEndpoints(router);
      app.use("/api", router);

      const server = await startMockServer(app);
      try {
        const multiRes = await fetch(`${server.origin}/api/system/enable-multi-user`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: "admin", password: "password123" }),
        });
        expect(multiRes.status).toBe(403);
        const multiJson = await multiRes.json();
        expect(multiJson.success).toBe(false);
        expect(multiJson.error).toMatch(/disabled/i);

        const pwdRes = await fetch(`${server.origin}/api/system/update-password`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usePassword: true, newPassword: "password123" }),
        });
        expect(pwdRes.status).toBe(403);
        const pwdJson = await pwdRes.json();
        expect(pwdJson.success).toBe(false);
      } finally {
        await server.close();
      }
    } finally {
      getSpy.mockRestore();
      hasEmbeddingsSpy.mockRestore();
      memoriesEnabledSpy.mockRestore();
      autoMemSpy.mockRestore();
      ssoSpy.mockRestore();
      delete process.env.AUTH_TOKEN;
      delete process.env.JWT_SECRET;
    }
  });

  test("updateENV locks NIMI_AI_* and Nimi provider/auth keys in worker mode", async () => {
    process.env.ANYTHINGLLM_NIMI_WORKER = "1";
    process.env.LLM_PROVIDER = "nimi";
    process.env.EMBEDDING_ENGINE = "nimi";
    const { newValues } = await updateENV({
      LLMProvider: "openai",
      EmbeddingEngine: "native",
      AuthToken: "injected-password",
      NIMI_AI_BASE_URL: "http://evil.example/v1",
      NIMI_AI_API_KEY: "stolen",
    });
    expect(newValues).toEqual({});
    expect(process.env.LLM_PROVIDER).toBe("nimi");
    expect(process.env.EMBEDDING_ENGINE).toBe("nimi");
    expect(process.env.NIMI_AI_BASE_URL).toBeUndefined();
    expect(process.env.NIMI_AI_API_KEY).toBeUndefined();
  });

  test("ContextWindowCache queries GET /v1/models and invalidates on nimi_config_revision change", async () => {
    const apiKey = "nonce-context-window-test";
    let revision = "1";
    let windowSize = 8192;
    let textState = "ready";

    const server = await startMockServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${apiKey}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/v1/models" && req.method === "GET") {
        const entry = {
          id: "slot:main",
          object: "model",
          created: 1700000000,
          owned_by: "nimi-runtime",
          nimi_config_revision: revision,
          ...(windowSize ? { context_window: windowSize } : {}),
          nimi: {
            slot_id: "main",
            revision,
            capabilities: ["text.generate"],
            ...(windowSize ? { context_window: windowSize } : {}),
            capability_states: { "text.generate": { state: textState } },
          },
        };
        res.writeHead(200, {
          "content-type": "application/json",
          ...(revision === "1" ? {} : { "x-nimi-config-revision": revision }),
        });
        res.end(JSON.stringify({ object: "list", data: [
          { id: "slot:embed", nimi: { slot_id: "embed", revision: "9" } },
          entry,
        ] }));
        return;
      }
      res.writeHead(404).end();
    });

    try {
      __setBridgeConfigForTest({ baseUrl: server.baseUrl, apiKey });

      await NimiLLM.cacheContextWindows(true);
      expect(NimiLLM.configRevision).toBe("1");
      expect(NimiLLM.promptWindowLimit()).toBe(8192);
      expect(await NimiLLM.isMainTextReady()).toBe(true);
      expect(new NimiLLM().promptWindowLimit()).toBe(8192);

      // Simulate user switching model in <nimi-shell> -> revision bumps to "2" with 131072 window
      revision = "2";
      windowSize = 131072;
      // No explicit refresh: the next real tool-routing decision must see Center's change.
      textState = "blocked";
      expect(await NimiLLM.isMainTextReady()).toBe(false);
      expect(NimiLLM.configRevision).toBe("2");
      expect(NimiLLM.promptWindowLimit()).toBe(131072);

      // Revision bumps to "3" with unreported context_window -> old 131072 must be evicted!
      revision = "3";
      windowSize = 0;
      textState = "ready";
      expect(await NimiLLM.isMainTextReady()).toBe(true);
      expect(NimiLLM.configRevision).toBe("3");
      expect(NimiLLM.contextWindows.get("main")).toBeNull();
      expect(NimiLLM.promptWindowLimit()).toBe(4096);
    } finally {
      await server.close();
    }
  });

  test("Nimi read-aloud cache follows speech voice changes independently of main", async () => {
    const { TTSAudioCache } = require("../../../utils/TextToSpeech/audioCache");
    const media = require("../../../utils/nimi/media");
    let revision = "8";
    const server = await startMockServer((_req, res) => {
      const speech = {
        id: "slot:speech",
        nimi: {
          slot_id: "speech", revision,
          capability_states: { "audio.synthesize": { state: "ready" } },
        },
      };
      res.writeHead(200, { "content-type": "application/json", "x-nimi-config-revision": "3" });
      res.end(JSON.stringify({ data: revision ? [speech] : [] }));
    });
    try {
      __setBridgeConfigForTest({ baseUrl: server.baseUrl, apiKey: "fixture-speech" });
      const first = await TTSAudioCache.key(media, "Repeat");
      expect(first).toBeTruthy();
      expect(await TTSAudioCache.key(media, "Repeat")).toBe(first);
      revision = "9";
      expect(await TTSAudioCache.key(media, "Repeat")).not.toBe(first);
      revision = "";
      expect(await TTSAudioCache.key(media, "Repeat")).toBeNull();
    } finally {
      await server.close();
    }
  });

  test("Nimi microphone input requires an existing workspace and never accepts the system path", async () => {
    process.env.ANYTHINGLLM_NIMI_WORKER = "1";
    const { Workspace } = require("../../../models/workspace");
    const media = require("../../../utils/nimi/media");
    const workspace = jest.spyOn(Workspace, "get").mockImplementation(async ({ slug }) =>
      slug === "notes" ? { slug } : null
    );
    const transcribe = jest.spyOn(media, "transcribe").mockResolvedValue("my notes");
    const app = express();
    const router = express.Router();
    systemEndpoints(router);
    app.use("/api", router);
    const server = await startMockServer(app);
    try {
      const body = new FormData();
      body.append("audio", new Blob(["voice"], { type: "audio/webm" }), "audio.webm");
      const send = (path) => fetch(`${server.origin}/api/${path}/transcribe-audio`, { method: "POST", body });
      expect((await send("system")).status).toBe(404);
      expect((await send("workspace/missing")).status).toBe(404);
      expect(transcribe).not.toHaveBeenCalled();
      expect(await (await send("workspace/notes")).json()).toEqual({ success: true, text: "my notes" });
      expect(transcribe).toHaveBeenCalledWith(Buffer.from("voice"), "audio.webm");
    } finally {
      await server.close();
      transcribe.mockRestore();
      workspace.mockRestore();
    }
  });

  test("chat uses its selected slot even when the incoming payload names another model", async () => {
    let received;
    const server = await startMockServer(async (req, res) => {
      received = { slot: req.headers["x-nimi-slot-id"], model: (await readJsonBody(req)).model };
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    try {
      __setBridgeConfigForTest({ baseUrl: server.baseUrl, apiKey: "fixture-chat-slot" });
      await createChatCompletion({ model: "other-model", messages: [] }, { slotId: "main" });
      expect(received).toEqual({ slot: "main", model: "main" });
    } finally {
      await server.close();
    }
  });

  test("NimiEmbedder sends X-Nimi-Embedding-Purpose, reads X-Nimi-Embedding-Space-Id & body fallback, and rejects space drift", async () => {
    const apiKey = "nonce-embed-test";
    const observedHeaders = [];
    let callCount = 0;

    const server = await startMockServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${apiKey}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/v1/embeddings" && req.method === "POST") {
        callCount += 1;
        const body = await readJsonBody(req);
        observedHeaders.push({
          slot: req.headers["x-nimi-slot-id"],
          purpose: req.headers["x-nimi-embedding-purpose"],
          count: body.input.length,
        });

        const vectors = body.input.map((_, idx) => ({
          object: "embedding",
          index: idx,
          embedding: [0.1 * (idx + 1), 0.2, 0.3],
        }));

        if (callCount === 1) {
          // Header space ID
          res.writeHead(200, {
            "content-type": "application/json",
            "x-nimi-embedding-space-id": "space-alpha",
          });
          res.end(JSON.stringify({ object: "list", model: "embed", data: vectors }));
          return;
        }
        if (callCount === 2) {
          // Body fallback space ID
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            object: "list",
            model: "embed",
            data: vectors,
            nimi_embedding_space_id: "space-alpha",
          }));
          return;
        }
        // Space drift on call 3
        res.writeHead(200, {
          "content-type": "application/json",
          "x-nimi-embedding-space-id": "space-beta",
        });
        res.end(JSON.stringify({ object: "list", model: "embed", data: vectors }));
        return;
      }
      res.writeHead(404).end();
    });

    try {
      __setBridgeConfigForTest({ baseUrl: server.baseUrl, apiKey });
      const embedder = new NimiEmbedder();

      const docVectors = await embedder.embedChunks(["hello", "world"]);
      expect(docVectors).toHaveLength(2);
      expect(embedder.spaceId).toBe("space-alpha");
      expect(observedHeaders[0]).toEqual({ slot: "embed", purpose: "document", count: 2 });

      const queryVector = await embedder.embedTextInput("find hello");
      expect(queryVector).toEqual([0.1, 0.2, 0.3]);
      expect(embedder.spaceId).toBe("space-alpha");
      expect(observedHeaders[1]).toEqual({ slot: "embed", purpose: "query", count: 1 });

      await expect(embedder.embedChunks(["drift"])).rejects.toThrow(/embedding space changed/i);
    } finally {
      await server.close();
    }
  });

  test("LanceDB enforces nimiSpaceId consistency and blocks searches/adds on mismatched embedding spaces", async () => {
    process.env.ANYTHINGLLM_NIMI_WORKER = "1";

    const mismatchedTable = {
      schema: async () => ({ fields: [{ name: "id" }, { name: "vector" }, { name: "nimiSpaceId" }] }),
      countRows: jest.fn(async (filter) => {
        if (!filter) return 3;
        return 1; // 1 row with NULL or different nimiSpaceId
      }),
      add: jest.fn(),
    };
    const fakeClient = {
      tableNames: async () => ["ws-demo"],
      openTable: async () => mismatchedTable,
    };

    const lance = new LanceDb();
    jest.spyOn(lance, "hasNamespace").mockResolvedValue(true);
    await expect(
      lance.updateOrCreateCollection(
        fakeClient,
        [{ id: "1", vector: [0.1], nimiSpaceId: "space-alpha" }],
        "ws-demo"
      )
    ).rejects.toThrow(/another embedding space/i);
    expect(mismatchedTable.add).not.toHaveBeenCalled();

    // Matching table succeeds and filters by nimiSpaceId = 'space-alpha'
    const matchingSearch = {
      whereClause: null,
      where(expr) {
        this.whereClause = expr;
        return this;
      },
      distanceType() {
        return this;
      },
      limit() {
        return this;
      },
      toArray: async () => [
        { id: "1", text: "matched passage", _distance: 0.1, nimiSpaceId: "space-alpha", vector: [0.1] },
      ],
    };
    const matchingTable = {
      schema: async () => ({ fields: [{ name: "id" }, { name: "vector" }, { name: "nimiSpaceId" }] }),
      countRows: jest.fn(async (filter) => (filter ? 0 : 1)),
      vectorSearch: jest.fn(() => matchingSearch),
    };
    const matchingClient = {
      tableNames: async () => ["ws-demo"],
      openTable: async () => matchingTable,
    };

    const result = await lance.similarityResponse({
      client: matchingClient,
      namespace: "ws-demo",
      queryVector: [0.1],
      spaceId: "space-alpha",
      similarityThreshold: 0.2,
      topN: 4,
    });
    expect(matchingSearch.whereClause).toBe("nimiSpaceId = 'space-alpha'");
    expect(result.contextTexts).toEqual(["matched passage"]);
  });

  test("OpenAI loopback streaming chat, rerank, speech, transcription, and b64_json image endpoints work end-to-end", async () => {
    process.env.ANYTHINGLLM_NIMI_WORKER = "1";
    const apiKey = "nonce-media-test";
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );

    const server = await startMockServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${apiKey}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json", "x-nimi-config-revision": "7" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "slot:main", context_window: 16384, nimi_config_revision: "7", nimi: { slot_id: "main", revision: "7", capability_states: { "text.generate": { state: "ready" } } } }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const body = await readJsonBody(req);
        expect(req.headers["x-nimi-slot-id"]).toBe("main");
        expect(body.model).toBe(req.headers["x-nimi-slot-id"]);
        expect(body.stream).toBe(true);
        expect(body.stream_options?.include_usage).toBe(true);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Nimi" }, finish_reason: null }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (req.url === "/v1/rerank") {
        const body = await readJsonBody(req);
        expect(req.headers["x-nimi-slot-id"]).toBe("rerank");
        expect(body.model).toBe(req.headers["x-nimi-slot-id"]);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "rerank-1",
          model: "rerank",
          results: [
            { index: 1, relevance_score: 0.95 },
            { index: 0, relevance_score: 0.2 },
          ],
        }));
        return;
      }
      if (req.url === "/v1/audio/speech") {
        const body = await readJsonBody(req);
        expect(req.headers["x-nimi-slot-id"]).toBe("speech");
        expect(body.model).toBe("speech");
        expect(body.voice).toBe("default");
        res.writeHead(200, { "content-type": "audio/mpeg" });
        res.end(Buffer.from("FAKE_MP3_BYTES"));
        return;
      }
      if (req.url === "/v1/audio/transcriptions") {
        expect(req.headers["x-nimi-slot-id"]).toBe("transcribe");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "transcribed hello" }));
        return;
      }
      if (req.url === "/v1/images/generations") {
        const body = await readJsonBody(req);
        expect(body.response_format).toBe("b64_json");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ created: 1700000000, data: [{ b64_json: png1x1.toString("base64") }] }));
        return;
      }
      res.writeHead(404).end();
    });

    try {
      __setBridgeConfigForTest({ baseUrl: server.baseUrl, apiKey });

      // Streaming chat with usage attached on finish_reason chunk
      const llm = new NimiLLM();
      const stream = await llm.streamGetChatCompletion([{ role: "user", content: "hi" }]);
      const written = [];
      const mockResponse = { write: (chunk) => written.push(chunk) };
      const fullText = await llm.handleStream(mockResponse, stream, { uuid: "u1", sources: [] });
      expect(fullText).toBe("Hello Nimi");
      expect(stream.metrics).toEqual({ prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 });
      expect(written.length).toBeGreaterThanOrEqual(3);

      // Rerank
      const reranker = new NativeEmbeddingReranker();
      const reranked = await reranker.rerank("query", [{ text: "low" }, { text: "high" }], { topK: 1 });
      expect(reranked).toEqual([{ text: "high", rerank_corpus_id: 1, rerank_score: 0.95 }]);

      // Speech / Transcription / Image
      const speech = await createSpeech({ input: "Read this aloud" });
      expect(speech.bytes.toString()).toBe("FAKE_MP3_BYTES");

      const transcript = await createTranscription({ bytes: Buffer.from("RIFF"), mimeType: "audio/wav" });
      expect(transcript.text).toBe("transcribed hello");

      const img = await createImage({ prompt: "draw a cat" });
      expect(img.mimeType).toBe("image/png");
      expect(img.bytes.equals(png1x1)).toBe(true);
    } finally {
      await server.close();
    }
  });

  test("T4 image options omit unspecified fields for active capability profile defaults, transcode non-PNG outputs, and fail honestly when unavailable", async () => {
    const media = require("../../../utils/nimi/media");
    const sharp = require("sharp");
    const webp1x1 = await sharp({
      create: { width: 1, height: 1, channels: 4, background: { r: 20, g: 103, b: 92, alpha: 1 } },
    })
      .webp()
      .toBuffer();

    const receivedBodies = [];
    let nextMode = "ok";
    let imageSlotState = "ready";
    const server = await startMockServer(async (req, res) => {
      if (req.url === "/v1/models" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json", "x-nimi-config-revision": "1" });
        res.end(JSON.stringify({
          object: "list",
          data: imageSlotState === "missing" ? [] : [
            {
              id: "slot:image",
              object: "model",
              nimi: {
                slot_id: "image",
                revision: "1",
                capabilities: ["image.generate"],
                capability_states: { "image.generate": { state: imageSlotState } },
              },
            },
          ],
        }));
        return;
      }
      if (req.url === "/v1/images/generations" && req.method === "POST") {
        const body = await readJsonBody(req);
        receivedBodies.push(body);
        if (nextMode === "unconfigured") {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({
            error: { code: "NIMI_AI_SLOT_NOT_CONFIGURED", message: "The requested Nimi AI slot is not configured." },
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ created: 1700000000, data: [{ b64_json: webp1x1.toString("base64") }] }));
        return;
      }
      res.writeHead(404).end();
    });

    try {
      // Service-not-started / unconfigured bridge fails honestly without fabricating answers or images
      __resetBridgeConfigForTest();
      await expect(media.isImageReady()).resolves.toBe(false);
      await expect(new NimiLLM().getChatCompletion([{ role: "user", content: "hello" }])).rejects.toThrow(/unavailable/i);
      await expect(media.imageGenerator.generateImage({ prompt: "offline test" })).rejects.toThrow(/unavailable/i);

      __setBridgeConfigForTest({ baseUrl: server.baseUrl, apiKey: "fixture-image-t4" });
      await expect(media.isImageReady()).resolves.toBe(true);
      imageSlotState = "missing";
      await expect(media.isImageReady()).resolves.toBe(false);
      imageSlotState = "unconfigured";
      await expect(media.isImageReady()).resolves.toBe(false);
      imageSlotState = "ready";

      // Default call omits size/quality/style/background/output_format so active capability profile defaults apply
      const generated = await media.imageGenerator.generateImage({ prompt: "a reading lamp" });
      expect(receivedBodies[0]).toEqual({
        model: "image",
        prompt: "a reading lamp",
        n: 1,
        response_format: "b64_json",
      });
      // Non-PNG output (e.g. WebP selected via capability profile output_format) is cleanly converted to PNG
      expect(generated.buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))).toBe(true);

      // Explicit size is forwarded when requested
      await media.imageGenerator.generateImage({ prompt: "a square badge", size: "1024x1024" });
      expect(receivedBodies[1]).toEqual({
        model: "image",
        prompt: "a square badge",
        n: 1,
        response_format: "b64_json",
        size: "1024x1024",
      });

      // Unconfigured image slot fails honestly with reasonCode preserved
      nextMode = "unconfigured";
      await expect(media.imageGenerator.generateImage({ prompt: "needs slot" })).rejects.toMatchObject({
        status: 409,
        reasonCode: "NIMI_AI_SLOT_NOT_CONFIGURED",
      });
    } finally {
      await server.close();
    }
  });
});
