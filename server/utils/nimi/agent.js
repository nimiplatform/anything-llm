const Provider = require("../agents/aibitat/providers/ai-provider");
const { createChatCompletion } = require("./bridgeClient");
const { messageForOpenAI } = require("./messages");
const { NimiLLM } = require("./provider");

const workspaceTools = new Set([
  "rag-memory", "document-summarizer", "chat-history", "create-chart", "generate-image", "request-user-input",
  "create-docx-file", "create-pdf-file", "create-text-file", "create-excel-file", "create-pptx-presentation", "add-slides",
]);

// These built-in handlers display their own action-specific approval card.
const interactiveToolsWithApproval = new Set([
  "create-scheduled-job", "filesystem-copy-file", "filesystem-create-directory",
  "filesystem-edit-file", "filesystem-move-file", "filesystem-write-text-file",
]);

function parseToolCallArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === "string" && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // fall through to empty object
    }
  }
  return {};
}

function toolCompletion(call, toolCalls, assistantContent, active) {
  const name = call.function?.name ?? call.name;
  if (!active.some((fn) => fn.name === name)) {
    throw new Error("The model requested an unavailable workspace tool.");
  }
  return {
    functionCall: {
      id: call.id,
      name,
      arguments: parseToolCallArguments(call.function?.arguments ?? call.arguments),
      outputToolCalls: toolCalls,
      assistantContent,
    },
    textResponse: null,
  };
}

class NimiAgent extends Provider {
  providerTag = "nimi";
  model = "main";

  async supportsNativeToolCalling() {
    return NimiLLM.isMainTextReady({ signal: this.abortSignal });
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
    if (active.length > 64) {
      throw new Error("This turn has more than 64 tools. Enable intelligent skill selection or select fewer tools.");
    }

    const transcript = [];
    let turn;
    for (const message of messages) {
      if (message.role === "function") {
        const previous = message.originalFunctionCall;
        const toolCalls = previous?.outputToolCalls;
        if (!previous?.id || !Array.isArray(toolCalls) || toolCalls.length === 0) {
          throw new Error("Missing model turn for the workspace tool result.");
        }
        if (turn?.first !== toolCalls[0]?.id) {
          if (turn?.remaining.length) throw new Error("A workspace tool result is missing.");
          transcript.push({
            role: "assistant",
            content: previous.assistantContent ?? null,
            tool_calls: toolCalls,
          });
          turn = {
            first: toolCalls[0]?.id,
            remaining: [...toolCalls],
            toolCalls,
            assistantContent: previous.assistantContent ?? null,
          };
        }
        if (turn.remaining[0]?.id !== previous.id) {
          throw new Error("Unexpected workspace tool result order.");
        }
        turn.remaining.shift();
        transcript.push({
          role: "tool",
          tool_call_id: previous.id,
          name: message.name,
          content: typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""),
        });
        continue;
      }
      const openAiMessage = messageForOpenAI(message);
      if (openAiMessage) transcript.push(openAiMessage);
    }

    // AnythingLLM executes one handler at a time. Drain the completed model turn
    // through its ordinary abort, permission and tool-count checks before asking again.
    if (turn?.remaining.length) {
      return toolCompletion(turn.remaining[0], turn.toolCalls, turn.assistantContent, active);
    }

    const payload = {
      model: "main",
      messages: transcript,
      stream: false,
    };
    if (active.length > 0) {
      payload.tools = active.map((fn) => ({
        type: "function",
        function: {
          name: fn.name,
          description: fn.description,
          parameters: fn.parameters,
        },
      }));
    }

    const result = await createChatCompletion(payload, {
      slotId: "main",
      signal: this.abortSignal,
    });
    const choice = result?.choices?.[0];
    if (!choice) throw new Error("Workspace response interrupted.");

    const toolCalls = Array.isArray(choice.message?.tool_calls) ? choice.message.tool_calls : [];
    if (toolCalls.length > 0) {
      if (choice.finish_reason !== "tool_calls") {
        throw new Error("Tool requests ended with " + choice.finish_reason + " before execution.");
      }
      return toolCompletion(toolCalls[0], toolCalls, choice.message?.content ?? null, active);
    }
    if (!["stop", "length"].includes(choice.finish_reason)) {
      throw new Error("Workspace response interrupted.");
    }
    return {
      functionCall: null,
      textResponse: typeof choice.message?.content === "string" ? choice.message.content : "",
    };
  }
}

module.exports = NimiAgent;
