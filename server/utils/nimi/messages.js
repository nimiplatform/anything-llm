function mediaPart(url) {
  return url.startsWith("data:") ? { type: "inline-media", url } : { type: "image-url", url };
}

function messageForRuntime(message) {
  const content = message.content;
  if (typeof content === "string" && !message.attachments?.length)
    return { role: message.role, text: content };
  const parts = [];
  if (typeof content === "string" && content.length) parts.push({ type: "text", text: content });
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === "text" || part.type === "input_text") {
        if (part.text) parts.push({ type: "text", text: part.text });
      } else if (part.type === "image_url") parts.push(mediaPart(part.image_url.url));
      else if (part.type === "image-url") parts.push(mediaPart(part.url));
      else if (part.type === "input_audio") {
        const { data, format } = part.input_audio;
        if (!["mp3", "wav"].includes(format)) throw new Error("Unsupported audio attachment format");
        parts.push(mediaPart("data:audio/" + (format === "mp3" ? "mpeg" : "wav") + ";base64," + data));
      } else throw new Error("Unsupported workspace chat content: " + part.type);
    }
  }
  for (const attachment of message.attachments || []) parts.push(mediaPart(attachment.contentString));
  return { role: message.role, text: "", parts };
}
module.exports = { messageForRuntime };
