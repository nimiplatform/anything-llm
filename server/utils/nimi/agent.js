const Provider = require("../agents/aibitat/providers/ai-provider");
const { execute } = require("./model");
const { messageForRuntime } = require("./messages");

const workspaceTools = new Set([
  "rag-memory", "document-summarizer", "chat-history", "create-chart", "generate-image", "request-user-input",
  "create-docx-file", "create-pdf-file", "create-text-file", "create-excel-file", "create-pptx-presentation", "add-slides",
]);

// These built-in handlers display their own action-specific approval card.
const interactiveToolsWithApproval = new Set([
  "create-scheduled-job", "filesystem-copy-file", "filesystem-create-directory",
  "filesystem-edit-file", "filesystem-move-file", "filesystem-write-text-file",
]);

function toolCompletion(call, items, active) {
  if (!active.some(fn => fn.name === call.name)) throw new Error("The model requested an unavailable workspace tool.");
  return { functionCall: { ...call, outputItems: items }, textResponse: null };
}

class NimiAgent extends Provider {
  providerTag = "nimi";
  model = "Nimi";

  async supportsNativeToolCalling() {
    return (await execute({ type: "workspace-text-options" }, this.abortSignal)).tools;
  }

  async invokeWorkspaceTool(host, fn, args) {
    const extension = fn.isMCPTool || fn.isWorkspaceExtension;
    if (extension || !workspaceTools.has(fn.name)) {
      if (!host.confirmWorkspaceTool) return "This tool needs your approval in the open workspace.";
      if (extension || !interactiveToolsWithApproval.has(fn.name)) {
        const decision = await host.confirmWorkspaceTool(fn.name, args);
        if (!decision.approved || host._aborted || this.abortSignal?.aborted) return "Tool execution was canceled.";
      }
    }
    return fn.handler(args);
  }

  async complete(messages, functions = []) {
    const active = functions;
    if (active.length > 64) throw new Error("This turn has more than 64 tools. Enable intelligent skill selection or select fewer tools.");
    const transcript = [];
    let turn;
    for (const message of messages) {
      if (message.role === "function") {
        const previous = message.originalFunctionCall;
        const outputs = previous?.outputItems;
        if (!previous?.id || !outputs) throw new Error("Missing model turn for the workspace tool result.");
        const calls = outputs.filter(item => item.type === "tool-call").map(item => item.toolCall);
        if (turn?.first !== calls[0]?.id) {
          if (turn?.remaining.length) throw new Error("A workspace tool result is missing.");
          const assistant = { role: "assistant", text: "", turnItems: outputs.map(output => ({ type: "output", output })) };
          transcript.push(assistant);
          turn = { first: calls[0]?.id, remaining: [...calls], assistant, outputs };
        }
        if (turn.remaining[0]?.id !== previous.id) throw new Error("Unexpected workspace tool result order.");
        turn.remaining.shift();
        turn.assistant.turnItems.push({ type: "tool-result", toolResult: { toolCallId: previous.id, toolName: message.name, result: message.content } });
        continue;
      }
      const turnMessage = messageForRuntime(message);
      if (turnMessage.text || turnMessage.parts?.length) transcript.push(turnMessage);
    }
    // AnythingLLM executes one handler at a time. Drain the completed model turn
    // through its ordinary abort, permission and tool-count checks before asking again.
    if (turn?.remaining.length) return toolCompletion(turn.remaining[0], turn.outputs, active);
    const spec = { type: "text-generate", messages: transcript };
    if (active.length) spec.tools = active.map(fn => ({ type: "function", name: fn.name, description: fn.description, inputSchema: fn.parameters }));
    const output = await execute(spec, this.abortSignal);
    const calls = output.items.filter(i => i.type === "tool-call");
    if (calls.length) {
      if (output.finishReason !== "tool-calls") throw new Error("Tool requests ended with " + output.finishReason + " before execution.");
      return toolCompletion(calls[0].toolCall, output.items, active);
    }
    if (!["stop", "length"].includes(output.finishReason)) throw new Error("Workspace response interrupted.");
    return { functionCall: null, textResponse: output.items.filter(i => i.type === "text").map(i => i.text).join("") };
  }
}
module.exports = NimiAgent;
