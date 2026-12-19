import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { asNimiError } from '@nimiplatform/sdk';
import type {
  NimiElectronAppBusinessServices,
  NimiElectronLocalAiBridgeEnv,
} from '@nimiplatform/kit/shell/electron/main';

export class WorkspaceWorker {
  readonly token = randomBytes(32).toString('hex');
  readonly controller = new AbortController();
  private children = new Set<ChildProcess>();
  private apiOrigin = '';

  constructor(
    private services: NimiElectronAppBusinessServices,
    private aiBridgeEnv: NimiElectronLocalAiBridgeEnv,
    private source: string,
    private profile: string,
    private rendererOrigin: string,
  ) {}

  get origin(): string {
    return this.apiOrigin;
  }

  async start(): Promise<{ apiUrl: string; origin: string; workspaceId: string }> {
    const signal = this.controller.signal;
    const reference = 'anythingllm/workspace.json';
    const record = await this.services.storage.readJson(reference).catch((error) => {
      if (['NOT_FOUND', 'not-found'].includes(asNimiError(error).reasonCode)) return { value: null };
      throw error;
    });
    signal.throwIfAborted();
    let id = (record.value as { id?: string } | null)?.id;
    if (record.value == null) {
      id = randomUUID();
      await this.services.storage.writeJson(reference, { id });
    }
    if (!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
      throw new Error('Invalid workspace storage reference');
    }
    const data = path.join(this.profile, 'workspaces', id);
    // Keep Windows LanceDB filenames below the embedded native writer's limit.
    // The Account's managed workspace UUID and the host profile still own the index.
    const indexKey = Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url');
    const indexDirectory = path.join(this.profile, 'v', indexKey);
    const server = path.join(this.source, 'server');
    const collector = path.join(this.source, 'collector');
    const migrations = path.join(data, 'prisma');
    await mkdir(migrations, { recursive: true });
    for (const directory of ['collector-hotdir', 'collector-tmp', 'documents', 'direct-uploads']) {
      await mkdir(path.join(data, directory), { recursive: true });
    }
    const schema = await readFile(path.join(server, 'prisma/schema.prisma'), 'utf8');
    await writeFile(
      path.join(migrations, 'schema.prisma'),
      schema.replace('"file:../storage/anythingllm.db"', 'env("DATABASE_URL")'),
    );
    await cp(path.join(server, 'prisma/migrations'), path.join(migrations, 'migrations'), { recursive: true });

    // Base process environment: strictly excludes NIMI_AI_* so prisma migrate never sees bridge credentials.
    const baseEnv: NodeJS.ProcessEnv = {
      SYSTEMROOT: process.env.SYSTEMROOT,
      PATH: process.env.PATH,
      TEMP: process.env.TEMP,
      TMPDIR: process.env.TMPDIR,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      LANG: 'C.UTF-8',
      STORAGE_DIR: data,
      ANYTHINGLLM_NIMI_WORKER: '1',
      ANYTHINGLLM_VECTOR_DIRECTORY: indexDirectory,
      DATABASE_URL: 'file:' + path.join(data, 'anythingllm.db').replaceAll('\\', '/'),
      DISABLE_TELEMETRY: 'true',
      LLM_PROVIDER: 'nimi',
      EMBEDDING_ENGINE: 'nimi',
      STT_PROVIDER: 'nimi',
      TTS_PROVIDER: 'nimi',
      IMAGE_GEN_PROVIDER: 'nimi',
      WHISPER_PROVIDER: 'nimi',
    };

    signal.throwIfAborted();
    const requireServer = createRequire(path.join(server, 'package.json'));
    const migration = this.spawn(
      requireServer.resolve('prisma/build/index.js'),
      ['migrate', 'deploy', '--schema', path.join(migrations, 'schema.prisma')],
      data,
      baseEnv,
    );
    await new Promise<void>((resolve, reject) => {
      migration.once('error', reject);
      migration.once('exit', (code) => (
        code === 0 ? resolve() : reject(new Error(`Workspace database migration failed (${code})`))
      ));
    });

    // Inject loopback OpenAI bridge env ONLY into collector and server children (never prisma migrate, never renderer).
    const aiChildEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      NIMI_AI_BASE_URL: this.aiBridgeEnv.NIMI_AI_BASE_URL,
      NIMI_AI_API_KEY: this.aiBridgeEnv.NIMI_AI_API_KEY,
    };

    const collectorPort = await this.launch(collector, data, aiChildEnv);
    const serverPort = await this.launch(server, data, {
      ...aiChildEnv,
      COLLECTOR_PORT: String(collectorPort),
    });
    this.apiOrigin = `http://127.0.0.1:${serverPort}`;
    return { apiUrl: `${this.apiOrigin}/api`, origin: this.apiOrigin, workspaceId: id };
  }

  private spawn(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
    this.controller.signal.throwIfAborted();
    const child = fork(file, args, { cwd, env, execArgv: [], silent: true, serialization: 'advanced' });
    this.children.add(child);
    child.stdout?.setEncoding('utf8').on('data', (text: string) => process.stdout.write(text));
    child.stderr?.setEncoding('utf8').on('data', (text: string) => process.stderr.write(text));
    child.once('exit', () => this.children.delete(child));
    return child;
  }

  private launch(directory: string, data: string, env: NodeJS.ProcessEnv): Promise<number> {
    const child = this.spawn(path.join(directory, 'index.js'), [], data, env);
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
      child.once('exit', (code) => {
        if (!settled) {
          settled = true;
          reject(new Error(`Workspace service exited (${code})`));
        }
        this.stop();
      });
      child.on('message', (message: unknown) => {
        if (settled) return;
        const msg = message as { type?: string; port?: number } | null;
        if (msg?.type === 'ready' && typeof msg.port === 'number' && msg.port > 0) {
          settled = true;
          resolve(msg.port);
        }
      });
      child.send({ type: 'configure', token: this.token, origin: this.rendererOrigin });
    });
  }

  stop(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    for (const child of this.children) {
      child.kill();
    }
    this.children.clear();
    this.apiOrigin = '';
  }
}
