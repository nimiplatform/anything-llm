import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runWorkspaceMedia, uploadWorkspaceAttachment } from './workspace-media.js';
import { asNimiError } from '@nimiplatform/sdk';
import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';

export class WorkspaceWorker {
  readonly token = randomBytes(32).toString('hex');
  readonly controller = new AbortController();
  private children = new Set<ChildProcess>();
  private apiOrigin = '';
  constructor(private services: NimiElectronAppBusinessServices, private source: string, private profile: string, private rendererOrigin: string) {}

  get origin() { return this.apiOrigin; }

  async start() {
    const signal = this.controller.signal;
    const reference = 'anythingllm/workspace.json';
    const record = await this.services.storage.readJson(reference).catch(error => {
      if (['NOT_FOUND', 'not-found'].includes(asNimiError(error).reasonCode)) return { value: null };
      throw error;
    });
    signal.throwIfAborted();
    let id = (record.value as { id?: string } | null)?.id;
    if (record.value == null) {
      id = randomUUID();
      await this.services.storage.writeJson(reference, { id });
    }
    if (!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw new Error('Invalid workspace storage reference');
    const data = path.join(this.profile, 'workspaces', id);
    // Keep Windows LanceDB filenames below the embedded native writer's limit.
    // The Account's managed workspace UUID and the host profile still own the index.
    const indexKey = Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url');
    const indexDirectory = path.join(this.profile, 'v', indexKey);
    const server = path.join(this.source, 'server');
    const collector = path.join(this.source, 'collector');
    const migrations = path.join(data, 'prisma');
    await mkdir(migrations, { recursive: true });
    for (const directory of ['collector-hotdir','collector-tmp','documents','direct-uploads']) await mkdir(path.join(data,directory), { recursive: true });
    const schema = await readFile(path.join(server, 'prisma/schema.prisma'), 'utf8');
    await writeFile(path.join(migrations, 'schema.prisma'), schema.replace('"file:../storage/anythingllm.db"', 'env("DATABASE_URL")'));
    await cp(path.join(server, 'prisma/migrations'), path.join(migrations, 'migrations'), { recursive: true });
    const env: NodeJS.ProcessEnv = {
      SYSTEMROOT: process.env.SYSTEMROOT, PATH: process.env.PATH, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR,
      HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production', LANG: 'C.UTF-8', STORAGE_DIR: data, ANYTHINGLLM_NIMI_WORKER: '1', ANYTHINGLLM_VECTOR_DIRECTORY: indexDirectory,
      DATABASE_URL: 'file:' + path.join(data, 'anythingllm.db').replaceAll('\\','/'),
      DISABLE_TELEMETRY: 'true', LLM_PROVIDER: 'nimi', EMBEDDING_ENGINE: 'nimi', STT_PROVIDER: 'nimi', TTS_PROVIDER: 'nimi', IMAGE_GEN_PROVIDER: 'nimi', WHISPER_PROVIDER: 'nimi',
    };
    signal.throwIfAborted();
    const requireServer = createRequire(path.join(server, 'package.json'));
    const migration = this.spawn(requireServer.resolve('prisma/build/index.js'), ['migrate','deploy','--schema',path.join(migrations,'schema.prisma')], data, env);
    await new Promise<void>((resolve, reject) => {
      migration.once('error', reject);
      migration.once('exit', code => code === 0 ? resolve() : reject(new Error('Workspace database migration failed (' + code + ')')));
    });
    const collectorPort = await this.launch(collector, data, env);
    this.apiOrigin = 'http://127.0.0.1:' + await this.launch(server, data, { ...env, COLLECTOR_PORT: String(collectorPort) });
    return { apiUrl: this.apiOrigin + '/api' };
  }

  private spawn(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.controller.signal.throwIfAborted();
    const child = fork(file, args, { cwd, env, execArgv: [], silent: true, serialization: 'advanced' });
    this.children.add(child);
    child.stdout?.setEncoding('utf8').on('data', text => process.stdout.write(text));
    child.stderr?.setEncoding('utf8').on('data', text => process.stderr.write(text));
    child.once('exit', () => this.children.delete(child));
    return child;
  }

  private launch(directory: string, data: string, env: NodeJS.ProcessEnv) {
    const child = this.spawn(path.join(directory,'index.js'), [], data, env);
    const calls = new Map<string, AbortController>();
    child.once('exit', () => { for (const call of calls.values()) call.abort(); });
    return new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => { reject(new Error('Workspace service exited (' + code + ')')); this.stop(); });
      child.on('message', async (message: any) => {
        if (message.type === 'ready') { resolve(message.port); return; }
        if (message.type === 'cancel') { calls.get(message.id)?.abort(); return; }
        if (message.type !== 'model' || calls.has(message.id)) return;
        const control = new AbortController();
        calls.set(message.id, control);
        const signal = AbortSignal.any([this.controller.signal, control.signal]);
        try {
          const spec = message.spec;
          let output;
          if (spec?.type === 'workspace-text-options') {
            const config = await this.services.aiConfig.get();
            const selected = config.effectiveSelections.find(row => row.capabilityContract === 'text.generate');
            const resource = selected?.resource;
            const target = resource?.oneofKind === 'local' ? resource.local : resource?.oneofKind === 'external' ? resource.external : resource?.oneofKind === 'cloud' ? resource.cloud : null;
            const behaviors = target && 'textBehaviors' in target ? target.textBehaviors : [];
            output = { tools: Boolean(behaviors?.some(behavior => behavior.configurationState === 'configured' && behavior.configuredToolUse?.supportsSync && behavior.configuredToolUse.supportedToolSpecKinds.includes('function'))) };
          } else if (['text-generate','text-embed','text-rerank'].includes(spec?.type)) {
            if (spec.type === 'text-generate') {
              for (const message of spec.messages) {
                if (!message.parts) continue;
                for (const [i, part] of message.parts.entries()) {
                  if (part.type !== 'inline-media') continue;
                  message.parts[i] = await uploadWorkspaceAttachment(this.services, part.url, signal);
                }
              }
            }
            if (message.stream && spec.type === 'text-generate') {
              const { type, ...input } = spec;
              const subscription = await this.services.ai.text.streamTurn(input);
              const cancel = () => { void subscription.cancel().catch(() => undefined); };
              signal.addEventListener('abort', cancel, { once: true });
              let terminal = false;
              try {
                if (signal.aborted) { cancel(); signal.throwIfAborted(); }
                for await (const event of subscription) {
                  signal.throwIfAborted();
                  if (event.type === 'failed') throw new Error(event.reasonCode);
                  if (event.type === 'delta' && child.connected) child.send({ type: 'model-delta', id: message.id, text: event.text });
                  if (event.type === 'completed') {
                    if (event.finishReason !== 'stop' && event.finishReason !== 'length') throw new Error('Chat did not complete');
                    terminal = true; output = { usage: event.usage }; break;
                  }
                }
                if (!terminal) throw new Error('Chat stream ended before completion');
              } finally {
                signal.removeEventListener('abort', cancel);
                if (!terminal && !signal.aborted) cancel();
              }
            } else output = (await this.services.ai.scenario.execute(spec, { signal })).output;
          } else {
            output = await runWorkspaceMedia(this.services, spec, signal);
          }
          signal.throwIfAborted();
          if (child.connected) child.send({ type: 'model-result', id: message.id, output });
        } catch (error) {
          if (child.connected) child.send({ type: 'model-result', id: message.id, error: error instanceof Error ? error.message : 'Model operation failed', reasonCode: asNimiError(error).reasonCode });
        } finally { calls.delete(message.id); }
      });
      child.send({ type: 'configure', token: this.token, origin: this.rendererOrigin });
    });
  }

  stop() {
    this.controller.abort();
    for (const child of this.children) child.kill();
    this.apiOrigin = '';
  }
}
