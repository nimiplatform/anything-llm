function imageUrlPart(url) {
  return { type: "image_url", image_url: { url } };
}

function attachmentToPart(contentString) {
  if (typeof contentString !== "string" || !contentString) {
    throw new Error("Unsupported or empty workspace chat attachment.");
  }
  const audioMatch = /^data:audio\/(wav|mpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(contentString);
  if (audioMatch) {
    return {
      type: "input_audio",
      input_audio: {
        format: audioMatch[1] === "mpeg" ? "mp3" : "wav",
        data: audioMatch[2],
      },
    };
  }
  return imageUrlPart(contentString);
}

/**
 * Normalizes an AnythingLLM chat/agent message into a standard OpenAI
 * Chat Completions message suitable for the Nimi loopback OpenAI bridge.
 */
function messageForOpenAI(message) {
  const role = message.role;
  const content = message.content;
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];

  if (typeof content === "string" && attachments.length === 0) {
    if (!content.trim()) return null;
    return { role, content };
  }

  const parts = [];
  if (typeof content === "string" && content.length > 0) {
    parts.push({ type: "text", text: content });
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === "text" || part.type === "input_text") {
        if (part.text) parts.push({ type: "text", text: part.text });
      } else if (part.type === "image_url" && part.image_url?.url) {
        parts.push(imageUrlPart(part.image_url.url));
      } else if (part.type === "image-url" && part.url) {
        parts.push(imageUrlPart(part.url));
      } else if (part.type === "input_audio" && part.input_audio) {
        const { data, format } = part.input_audio;
        if (!["mp3", "wav"].includes(format)) {
          throw new Error("Unsupported audio attachment format");
        }
        parts.push({ type: "input_audio", input_audio: { data, format } });
      } else {
        throw new Error("Unsupported workspace chat content: " + part.type);
      }
    }
  }

  for (const attachment of attachments) {
    parts.push(attachmentToPart(attachment.contentString));
  }

  if (parts.length === 0) return null;
  if (role === "system" || role === "assistant") {
    const joined = parts
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    return joined.trim() ? { role, content: joined } : null;
  }
  return { role, content: parts };
}

module.exports = { messageForOpenAI };
