import { asNimiError } from '@nimiplatform/sdk';
import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';
import { createNimiLocalAppRuntimeScenarioJobClient, type NimiLocalAppScenarioJobSpec, type NimiLocalAppArtifactUploadMime } from '@nimiplatform/sdk/app';
import { observeRuntimeImageGenerate, observeRuntimeSpeechSynthesize, observeRuntimeSpeechTranscribe } from '@nimiplatform/kit/features/generation/runtime';

function imageType(bytes: Uint8Array): NimiLocalAppArtifactUploadMime {
  const header = Buffer.from(bytes.subarray(0, 12));
  if (header.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return 'image/png';
  if (header[0] === 0xff && header[1] === 0xd8) return 'image/jpeg';
  if (header.toString('ascii',0,4) === 'RIFF' && header.toString('ascii',8,12) === 'WEBP') return 'image/webp';
  if (/^GIF8[79]a/.test(header.toString('ascii',0,6))) return 'image/gif';
  throw new Error('Unsupported image attachment');
}

export async function uploadWorkspaceImage(services: NimiElectronAppBusinessServices, bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  const mimeType = imageType(bytes);
  const artifact = await services.ai.artifacts.upload({ mimeType, bytes });
  signal.throwIfAborted();
  return { type: 'artifact-ref' as const, mediaType: mimeType, artifactId: artifact.artifactId };
}

export async function uploadWorkspaceAttachment(services: NimiElectronAppBusinessServices, dataUrl: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const match = /^data:(image\/(?:png|jpeg|gif|webp)|audio\/(?:wav|mpeg)|video\/mp4);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) throw new Error('Unsupported or invalid workspace attachment');
  const bytes = Buffer.from(match[2], 'base64');
  if (match[1].startsWith('image/')) return uploadWorkspaceImage(services, bytes, signal);
  const mimeType = match[1] as 'audio/wav' | 'audio/mpeg' | 'video/mp4';
  const artifact = await services.ai.artifacts.upload({ mimeType, bytes });
  signal.throwIfAborted();
  return { type: 'artifact-ref' as const, mediaType: mimeType, artifactId: artifact.artifactId };
}

export async function runWorkspaceMedia(services: NimiElectronAppBusinessServices, input: any, signal: AbortSignal) {
  signal.throwIfAborted();
  let spec: NimiLocalAppScenarioJobSpec;
  if (input.type === 'speech-transcribe') {
    spec = { type: 'speech-transcribe', mimeType: input.mimeType, language: '', prompt: '', responseFormat: '', audioSource: { type: 'bytes', bytes: input.bytes } };
  } else if (input.type === 'speech-synthesize') {
    const voices = await services.aiConfig.listOptions({ kind: 'preset-voices' });
    if (voices.kind !== 'preset-voices') throw new Error('Read-aloud voices unavailable');
    const saved = await services.storage.readJson('anythingllm/read-aloud.json').catch(error => {
      if (['NOT_FOUND','not-found'].includes(asNimiError(error).reasonCode)) return { value: null };
      throw error;
    });
    const voiceId = (saved.value as {voiceId?:string} | null)?.voiceId;
    const voice = voices.options.find(option => option.voiceId === voiceId) ?? voices.options[0];
    signal.throwIfAborted();
    spec = { type: 'speech-synthesize', text: input.text, language: '', audioFormat: '', emotion: '', voiceRef: voice ? { type: 'preset', id: voice.voiceId } : null, timingMode: 'none', voiceRenderHints: null };
  } else if (input.type === 'image-generate') {
    const refs = [];
    for (const image of input.images || []) refs.push((await uploadWorkspaceImage(services,image,signal)).artifactId);
    spec = { type: 'image-generate', prompt: input.prompt, size: input.size || '', negativePrompt: '', aspectRatio: '', quality: '', style: '', referenceImages: [], referenceImageArtifactId: refs.length === 1 ? refs[0] : '', ...(refs.length > 1 ? { referenceImageArtifactIds: refs } : {}), mask: '', responseFormat: '' };
  } else throw new Error('Unknown workspace media operation');
  const { job } = await services.ai.scenarioJobs.submit(spec);
  const observation = { runtime: { ai: createNimiLocalAppRuntimeScenarioJobClient(services.ai) }, jobId: job.jobId, signal, cancelSignal: signal, abortReason: 'Workspace request canceled' };
  if (spec.type === 'speech-transcribe') {
    const result = await observeRuntimeSpeechTranscribe(observation);
    if (!result.ok) throw result.error;
    signal.throwIfAborted();
    return { text: result.output.text };
  }
  const result = spec.type === 'image-generate' ? await observeRuntimeImageGenerate(observation) : await observeRuntimeSpeechSynthesize(observation);
  if (!result.ok) throw result.error;
  const artifact = result.output.artifacts.find(x => x.mimeType.startsWith(spec.type === 'image-generate' ? 'image/' : 'audio/'));
  if (!artifact?.artifactId) throw new Error('The model returned no media artifact');
  const media = await services.ai.artifacts.read(artifact.artifactId);
  signal.throwIfAborted();
  return { bytes: Buffer.from(media.bytes), mimeType: media.mimeType };
}
