const { randomUUID } = require("node:crypto");

const pending = new Map();
if (process.env.ANYTHINGLLM_NIMI_WORKER === "1") {
  process.once("disconnect", () => {
    for (const request of pending.values()) request.finish(new Error("The Nimi workspace session has closed"));
  });
  process.on("message", (message) => {
    if (message.type === "model-delta") { pending.get(message.id)?.onDelta?.(message.text); return; }
    if (message.type !== "model-result") return;
    const request = pending.get(message.id);
    if (!request) return;
    request.finish(message.error ? Object.assign(new Error(message.error), { reasonCode: message.reasonCode }) : null, message.output);
  });
}

function execute(spec, signal, onDelta) {
  signal?.throwIfAborted();
  if (!process.connected) throw new Error("The Nimi workspace session has closed");
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error, output) => {
      pending.delete(id);
      signal?.removeEventListener("abort", cancel);
      if (error) reject(error);
      else resolve(output);
    };
    const cancel = () => {
      if (process.connected) process.send({ type: "cancel", id });
      finish(signal.reason || new Error("Canceled"));
    };
    pending.set(id, { finish, onDelta });
    signal?.addEventListener("abort", cancel, { once: true });
    process.send({ type: "model", id, spec, stream: Boolean(onDelta) }, error => { if (error) finish(error); });
  });
}

// Only the server installs this handler on its own built-in document, memory and
// scheduled-job processes. Workers receive business results, never a Nimi client.
function bindModelWorker(worker) {
  const calls = new Map();
  worker.once("exit", () => { for (const control of calls.values()) control.abort(); });
  worker.on("message", async message => {
    if (message?.type === "cancel") { calls.get(message.id)?.abort(); return; }
    if (message?.type !== "model" || calls.has(message.id)) return;
    const control = new AbortController();
    calls.set(message.id, control);
    const send = value => { if (worker.connected) worker.send(value, () => {}); };
    try {
      const output = await execute(message.spec, control.signal, message.stream
        ? text => send({type:"model-delta", id:message.id, text}) : undefined);
      if (!control.signal.aborted) send({type:"model-result", id:message.id, output});
    } catch (error) {
      send({type:"model-result", id:message.id, error:error.message, reasonCode:error.reasonCode});
    } finally { calls.delete(message.id); }
  });
}

module.exports = { execute, bindModelWorker };
