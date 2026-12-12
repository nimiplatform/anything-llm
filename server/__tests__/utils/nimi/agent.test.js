jest.mock("../../../utils/nimi/bridgeClient", () => {
  const actual = jest.requireActual("../../../utils/nimi/bridgeClient");
  return {
    ...actual,
    createChatCompletion: jest.fn(),
    fetchModels: jest.fn(),
  };
});

const { createChatCompletion, fetchModels } = require("../../../utils/nimi/bridgeClient");
const NimiAgent = require("../../../utils/nimi/agent");
const { NimiLLM } = require("../../../utils/nimi/provider");
const { messageForOpenAI } = require("../../../utils/nimi/messages");

beforeEach(() => {
  createChatCompletion.mockReset();
  fetchModels.mockReset();
  NimiLLM.resetModelCacheForTest();
});

test("executes a completed multi-call OpenAI turn in order and returns both tool results", async () => {
  const agent = new NimiAgent();
  const prompt = [{ role: "user", content: "请查阅借阅笔记" }];
  const tools = ["document-summarizer", "rag-memory"].map((name) => ({
    name,
    description: name,
    parameters: { type: "object" },
  }));
  const toolCalls = tools.map((tool, i) => ({
    id: "call-" + i,
    type: "function",
    function: { name: tool.name, arguments: "{}" },
  }));

  createChatCompletion.mockResolvedValueOnce({
    choices: [
      {
        message: { role: "assistant", content: null, tool_calls: toolCalls },
        finish_reason: "tool_calls",
      },
    ],
  });

  const first = await agent.complete(prompt, tools);
  expect(first.functionCall.id).toBe("call-0");

  const messages = [
    ...prompt,
    { role: "function", name: tools[0].name, content: "青竹七号", originalFunctionCall: first.functionCall },
  ];
  const second = await agent.complete(messages, tools);
  expect(second.functionCall.id).toBe("call-1");
  expect(createChatCompletion).toHaveBeenCalledTimes(1);

  messages.push({
    role: "function",
    name: tools[1].name,
    content: "琥珀色",
    originalFunctionCall: second.functionCall,
  });

  createChatCompletion.mockResolvedValueOnce({
    choices: [
      {
        message: { role: "assistant", content: "琥珀色" },
        finish_reason: "stop",
      },
    ],
  });

  expect((await agent.complete(messages, tools)).textResponse).toBe("琥珀色");

  const sentMessages = createChatCompletion.mock.calls[1][0].messages;
  expect(sentMessages[1].role).toBe("assistant");
  expect(sentMessages[1].tool_calls).toHaveLength(2);
  expect(sentMessages[2]).toEqual({
    role: "tool",
    tool_call_id: "call-0",
    name: "document-summarizer",
    content: "青竹七号",
  });
  expect(sentMessages[3]).toEqual({
    role: "tool",
    tool_call_id: "call-1",
    name: "rag-memory",
    content: "琥珀色",
  });
});

test("only executes an external tool after a live decision on its exact arguments", async () => {
  const agent = new NimiAgent();
  const fn = { name: "workspace-lookup", handler: jest.fn(async (args) => args.label) };
  const args = { label: "梧桐" };
  expect(await agent.invokeWorkspaceTool({}, fn, args)).toMatch(/approval/);

  const host = {
    confirmWorkspaceTool: jest
      .fn()
      .mockResolvedValueOnce({ approved: false })
      .mockResolvedValueOnce({ approved: true }),
  };
  await agent.invokeWorkspaceTool(host, fn, args);
  expect(fn.handler).not.toHaveBeenCalled();
  expect(await agent.invokeWorkspaceTool(host, fn, args)).toBe("梧桐");
  expect(host.confirmWorkspaceTool).toHaveBeenCalledWith(fn.name, args);
  expect(fn.handler).toHaveBeenCalledTimes(1);
});

test("rejects a 65-tool turn without a model request", async () => {
  const tools = Array.from({ length: 65 }, (_, i) => ({ name: "task_" + i }));
  await expect(new NimiAgent().complete([{ role: "user", content: "test" }], tools)).rejects.toThrow(/64 tools/);
  expect(createChatCompletion).not.toHaveBeenCalled();
});

test("formats text with image and input_audio attachments for OpenAI loopback bridge", () => {
  expect(
    messageForOpenAI({
      role: "user",
      content: "读图",
      attachments: [{ contentString: "data:image/png;base64,AAAA" }],
    })
  ).toEqual({
    role: "user",
    content: [
      { type: "text", text: "读图" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ],
  });

  expect(
    messageForOpenAI({
      role: "user",
      content: [
        { type: "text", text: "听录音" },
        { type: "input_audio", input_audio: { format: "wav", data: "AAAA" } },
      ],
    })
  ).toEqual({
    role: "user",
    content: [
      { type: "text", text: "听录音" },
      { type: "input_audio", input_audio: { format: "wav", data: "AAAA" } },
    ],
  });
});

test("requires live approval for an extension with a built-in tool name", async () => {
  const fn = { name: "create-chart", isWorkspaceExtension: true, handler: jest.fn() };
  await new NimiAgent().invokeWorkspaceTool({}, fn, {});
  expect(fn.handler).not.toHaveBeenCalled();
});

test("supportsNativeToolCalling reflects GET /v1/models main text.generate ready state", async () => {
  fetchModels.mockResolvedValueOnce({
    configRevision: "1",
    models: [
      {
        id: "slot:main",
        context_window: 32768,
        nimi_config_revision: "1",
        nimi: { slot_id: "main", revision: "1", capability_states: { "text.generate": { state: "ready" } } },
      },
    ],
  });
  expect(await new NimiAgent().supportsNativeToolCalling()).toBe(true);
});
