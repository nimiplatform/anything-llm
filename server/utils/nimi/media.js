const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createImage, createSpeech, createTranscription, fetchModels } = require("./bridgeClient");

async function transcribeWav(bytes) {
  const result = await createTranscription({
    bytes,
    mimeType: "audio/wav",
    filename: "audio.wav",
    slotId: "transcribe",
  });
  return result.text;
}

async function transcribe(bytes, filename) {
  const { convertAudioBufferToWav } = require("../SpeechToText/helpers");
  const wav = await convertAudioBufferToWav(bytes, path.extname(filename));
  return transcribeWav(wav);
}

class NimiWhisper {
  async processFile(file) {
    const { FFMPEGWrapper } = require("../../../collector/utils/WhisperProviders/ffmpeg");
    const output = path.join(process.env.STORAGE_DIR, "collector-tmp", randomUUID() + ".wav");
    try {
      await new FFMPEGWrapper().convertAudioToWav(file, output);
      return { content: await transcribeWav(await fs.readFile(output)), error: null };
    } finally {
      await fs.rm(output, { force: true });
    }
  }
}

async function generateImage({ prompt, size, signal, images = [] }) {
  const media = await createImage({ prompt, size, images, slotId: "image", signal });
  const buffer = media.mimeType === "image/png"
    ? media.bytes
    : await require("sharp")(media.bytes).png().toBuffer();
  return { buffer };
}

const imageGenerator = { generateImage, editImage: generateImage };

async function isImageReady({ signal } = {}) {
  try {
    const { models } = await fetchModels({ signal });
    const image = models.find((model) => model.nimi.slot_id === "image");
    return image?.nimi?.capability_states?.["image.generate"]?.state === "ready";
  } catch {
    return false;
  }
}

async function getCacheKey() {
  const { models } = await fetchModels();
  // The global revision belongs to main. Voice changes bump speech independently.
  const speech = models.find((model) => model.nimi.slot_id === "speech");
  if (speech?.nimi.capability_states?.["audio.synthesize"]?.state !== "ready") return null;
  const revision = speech.nimi.revision;
  return revision && revision !== "0" ? "nimi:speech:" + revision : null;
}

async function ttsBuffer(text) {
  const { bytes } = await createSpeech({
    input: text,
    voice: "default",
    responseFormat: "mp3",
    slotId: "speech",
  });
  return bytes;
}

module.exports = { transcribe, getCacheKey, ttsBuffer, NimiWhisper, imageGenerator, isImageReady };
