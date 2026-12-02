const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execute } = require("./model");

async function transcribeWav(bytes) {
  const result = await execute({ type: "speech-transcribe", bytes, mimeType: "audio/wav" });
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
    } finally { await fs.rm(output, { force: true }); }
  }
}

async function generateImage({ prompt, size, signal, images = [] }) {
  const media = await execute({ type: "image-generate", prompt, size, images }, signal);
  const buffer = media.mimeType === "image/png" ? media.bytes : await require("sharp")(media.bytes).png().toBuffer();
  return { buffer };
}
const imageGenerator = { generateImage, editImage: generateImage };
async function ttsBuffer(text) {
  return (await execute({ type: "speech-synthesize", text })).bytes;
}
module.exports = { transcribe, ttsBuffer, NimiWhisper, imageGenerator };
