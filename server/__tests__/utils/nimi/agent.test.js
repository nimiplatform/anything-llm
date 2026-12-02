jest.mock("../../../utils/nimi/model", () => ({ execute: jest.fn() }));
const { execute } = require("../../../utils/nimi/model");
const NimiAgent = require("../../../utils/nimi/agent");

test("executes a completed multi-call turn in order and returns both tool results to the model", async () => {
  const agent = new NimiAgent();
  const prompt = [{ role: "user", content: "请查阅借阅笔记" }];
  const tools = ["document-summarizer", "rag-memory"].map(name => ({ name, description: name, parameters: { type: "object" } }));
  const items = tools.map((tool, i) => ({ type: "tool-call", toolCall: { id: "call-" + i, name: tool.name, arguments: {} } }));
  execute.mockResolvedValueOnce({ items, finishReason: "tool-calls" });
  const first = await agent.complete(prompt, tools);
  expect(first.functionCall.id).toBe("call-0");
  const messages = [...prompt, { role: "function", name: tools[0].name, content: "青竹七号", originalFunctionCall: first.functionCall }];
  const second = await agent.complete(messages, tools);
  expect(second.functionCall.id).toBe("call-1");
  expect(execute).toHaveBeenCalledTimes(1);
  messages.push({ role: "function", name: tools[1].name, content: "琥珀色", originalFunctionCall: second.functionCall });
  execute.mockResolvedValueOnce({ items: [{ type: "text", text: "琥珀色" }], finishReason: "stop" });
  expect((await agent.complete(messages, tools)).textResponse).toBe("琥珀色");
  const turn = execute.mock.calls[1][0].messages[1];
  expect(turn.turnItems.map(item => item.type)).toEqual(["output","output","tool-result","tool-result"]);
  expect(turn.turnItems[3].toolResult.result).toBe("琥珀色");
});

test("only executes an external tool after a live decision on its exact arguments", async () => {
  const agent = new NimiAgent();
  const fn = { name: "workspace-lookup", handler: jest.fn(async args => args.label) };
  const args = { label: "梧桐" };
  expect(await agent.invokeWorkspaceTool({}, fn, args)).toMatch(/approval/);
  const host = { confirmWorkspaceTool: jest.fn().mockResolvedValueOnce({ approved: false }).mockResolvedValueOnce({ approved: true }) };
  await agent.invokeWorkspaceTool(host, fn, args);
  expect(fn.handler).not.toHaveBeenCalled();
  expect(await agent.invokeWorkspaceTool(host, fn, args)).toBe("梧桐");
  expect(host.confirmWorkspaceTool).toHaveBeenCalledWith(fn.name, args);
  expect(fn.handler).toHaveBeenCalledTimes(1);
});

test("rejects a 65-tool turn without a model request", async () => {
  execute.mockClear();
  const tools = Array.from({length:65}, (_, i) => ({name: "task_" + i}));
  await expect(new NimiAgent().complete([{role:"user",content:"test"}], tools)).rejects.toThrow(/64 tools/);
  expect(execute).not.toHaveBeenCalled();
});

test("keeps text with an image and passes input audio through the protected attachment boundary", () => {
  const { messageForRuntime } = require("../../../utils/nimi/messages");
  expect(messageForRuntime({role:"user",content:"读图",attachments:[{contentString:"data:image/png;base64,AAAA"}]})).toEqual({
    role:"user",text:"",parts:[{type:"text",text:"读图"},{type:"inline-media",url:"data:image/png;base64,AAAA"}],
  });
  expect(messageForRuntime({role:"user",content:[{type:"text",text:"听录音"},{type:"input_audio",input_audio:{format:"wav",data:"AAAA"}}]}).parts)
    .toEqual([{type:"text",text:"听录音"},{type:"inline-media",url:"data:audio/wav;base64,AAAA"}]);
});

test("requires live approval for an extension with a built-in tool name", async () => {
  const fn = { name:"create-chart", isWorkspaceExtension:true, handler:jest.fn() };
  await new NimiAgent().invokeWorkspaceTool({}, fn, {});
  expect(fn.handler).not.toHaveBeenCalled();
});
