import path from 'node:path';
import type { WorkspaceWorker as WorkspaceWorkerType } from './workspace-worker.js';
import type { TunnelAuthForwarder } from './tunnel-bridge.js';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, Menu, protocol, session, webContents } from 'electron';
import { configureNimiElectronAppHostProfile } from '@nimiplatform/kit/shell/electron/host-profile';
import type { NimiElectronLocalAppTunnelProxy } from '@nimiplatform/kit/shell/electron/main';

declare const __NIMI_ELECTRON_PRODUCTION__: boolean;

// Bind user data, session data and temp to the Host profile Nimi Desktop
// prepared under the selected data root, before any session or window and
// before the rest of Kit loads: a module that failed to load first would
// leave Electron on its default paths in the OS user's profile.
try {
  configureNimiElectronAppHostProfile(app);
} catch (error) {
  process.stderr.write(`[nimi-app-host-profile] ${error instanceof Error ? error.message : String(error)}\n`);
  app.exit(78);
  throw error;
}

const {
  createNimiElectronAppChromeHost,
  isAllowedElectronRendererUrl,
  registerNimiElectronAppAssetProtocolScheme,
  registerNimiElectronAppBridge,
} = await import('@nimiplatform/kit/shell/electron/main');

const { WorkspaceWorker } = await import('./workspace-worker.js');
const { ANYTHINGLLM_TUNNEL_ROUTES, createTunnelAuthForwarder } = await import('./tunnel-bridge.js');

const APP_ID = 'io.github.nimiplatform.anything-llm';
const NATIVE_BUNDLE_IDENTIFIER = 'ai.nimi.apps.io.github.nimiplatform.anything-llm';
const DECLARED_AI_SLOTS = ['main', 'embed', 'rerank', 'image', 'transcribe', 'speech'] as const;
const IS_PRODUCTION_BUNDLE = typeof __NIMI_ELECTRON_PRODUCTION__ !== 'undefined'
  && __NIMI_ELECTRON_PRODUCTION__;
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const appIconPath = path.join(
  currentDir,
  process.platform === 'win32' ? 'app-icon.ico' : process.platform === 'darwin' ? 'app-icon-macos.png' : 'app-icon.png',
);
if (IS_PRODUCTION_BUNDLE && !existsSync(appIconPath)) throw new Error('Packaged App icon is missing.');
const windowIcon = existsSync(appIconPath) ? appIconPath : undefined;
const preloadPath = path.join(currentDir, 'preload.cjs');
const productionRendererUrl = pathToFileURL(path.join(appRoot, 'dist', 'index.html')).toString();
const developmentRendererUrl = readDevelopmentRendererUrl();
const rendererUrl = developmentRendererUrl || productionRendererUrl;
const allowedRendererUrls = [rendererUrl];

let worker: WorkspaceWorkerType | undefined;
let workspace: Promise<{ apiUrl: string; origin: string }> | undefined;
let tunnelForwarder: TunnelAuthForwarder | undefined;
let tunnelProxy: NimiElectronLocalAppTunnelProxy | undefined;
let sessionGeneration = 0;
let resettingRenderer = false;
let quitting = false;
let quitCleanupInFlight = false;
let stopInFlight: Promise<void> | undefined;

app.setName('AnythingLLM');
if (process.platform === 'win32') {
  app.setAppUserModelId(IS_PRODUCTION_BUNDLE ? NATIVE_BUNDLE_IDENTIFIER : `ai.nimi.dev.apps.${APP_ID}`);
}
const chromeHost = createNimiElectronAppChromeHost({
  metadata: { name: 'AnythingLLM', version: '1.20.0' },
  titleBarStyle: 'native',
  allowedRendererUrls,
  app,
  appCommands: [{ id: 'app.nimi-account', menu: 'file', labels: { en: 'Nimi account', zh: 'Nimi 账号' } }],
  menu: {
    buildFromTemplate: (template) => Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]),
    setApplicationMenu: (menu) => Menu.setApplicationMenu(menu as Electron.Menu | null),
  },
});
registerNimiElectronAppAssetProtocolScheme(protocol);

void app.whenReady().then(async () => {
  if (process.platform === 'darwin' && !IS_PRODUCTION_BUNDLE && windowIcon) app.dock?.setIcon(windowIcon);
  const bridge = registerNimiElectronAppBridge({
    chromeHost,
    appId: APP_ID,
    allowedRendererUrls,
    assetMediaPlatform: { protocol, webRequest: session.defaultSession.webRequest, webContents },
    ipcMain,
    localAiBridge: {
      enabled: true,
      slotIds: DECLARED_AI_SLOTS,
    },
    appCommandHandlers: {
      'anythingllm.workspace': async () => {
        const ready = await ensureWorkspace();
        return { apiUrl: ready.apiUrl };
      },
    },
    onSessionReady: () => {
      const generation = sessionGeneration;
      void startTunnelForActiveSession(generation).catch((error: unknown) => {
        if (quitting || quitCleanupInFlight || generation !== sessionGeneration) return;
        process.stderr.write(`[anythingllm-tunnel] ${error instanceof Error ? error.message : String(error)}\n`);
      });
    },
    onSessionInvalidated: () => {
      sessionGeneration += 1;
      void stopTunnelAndWorkspace();
      resetAccountScopedRenderer();
    },
  });

  async function ensureWorkspace(): Promise<{ apiUrl: string; origin: string }> {
    if (worker?.controller.signal.aborted) {
      worker = undefined;
      workspace = undefined;
    }
    if (!workspace) {
      const generation = sessionGeneration;
      workspace = (async () => {
        const localAiBridge = bridge.localAiBridge;
        if (!localAiBridge) throw new Error('Nimi local AI bridge is not enabled');
        const aiBridgeEnv = await localAiBridge.waitForLocalAiBridgeEnv();
        if (quitting || quitCleanupInFlight || generation !== sessionGeneration) {
          throw new Error('Workspace session invalidated before worker startup');
        }
        const current = new WorkspaceWorker(
          bridge.services,
          aiBridgeEnv,
          app.isPackaged ? path.join(process.resourcesPath, 'anythingllm') : appRoot,
          app.getPath('userData'),
          new URL(rendererUrl).origin,
        );
        worker = current;
        try {
          return await current.start();
        } catch (error) {
          current.stop();
          if (current === worker) {
            worker = undefined;
            workspace = undefined;
          }
          throw error;
        }
      })();
    }
    return workspace;
  }

  async function startTunnelForActiveSession(generation: number): Promise<void> {
    const ready = await ensureWorkspace();
    if (quitting || quitCleanupInFlight || generation !== sessionGeneration || !worker || worker.controller.signal.aborted) {
      return;
    }
    const previousProxy = tunnelProxy;
    tunnelProxy = undefined;
    await previousProxy?.close().catch(() => undefined);

    const previousForwarder = tunnelForwarder;
    tunnelForwarder = undefined;
    await previousForwarder?.close().catch(() => undefined);

    if (quitting || quitCleanupInFlight || generation !== sessionGeneration || !worker || worker.controller.signal.aborted) {
      return;
    }
    const forwarder = await createTunnelAuthForwarder({
      targetOrigin: ready.origin,
      token: worker.token,
      routes: ANYTHINGLLM_TUNNEL_ROUTES,
    });
    if (quitting || quitCleanupInFlight || generation !== sessionGeneration || !worker || worker.controller.signal.aborted) {
      await forwarder.close().catch(() => undefined);
      return;
    }
    tunnelForwarder = forwarder;
    try {
      const proxy = await bridge.startLocalAppTunnel({
        baseUrl: forwarder.baseUrl,
        routes: ANYTHINGLLM_TUNNEL_ROUTES,
        locationPolicy: 'strip',
        onClosed: () => {
          if (tunnelProxy === proxy) tunnelProxy = undefined;
          if (tunnelForwarder === forwarder) {
            tunnelForwarder = undefined;
            void forwarder.close().catch(() => undefined);
          }
        },
      });
      if (quitting || quitCleanupInFlight || generation !== sessionGeneration) {
        await proxy.close().catch(() => undefined);
        await forwarder.close().catch(() => undefined);
        return;
      }
      tunnelProxy = proxy;
    } catch (error) {
      if (tunnelForwarder === forwarder) tunnelForwarder = undefined;
      await forwarder.close().catch(() => undefined);
      throw error;
    }
  }

  function stopTunnelAndWorkspace(): Promise<void> {
    const closingProxy = tunnelProxy;
    tunnelProxy = undefined;

    const closingForwarder = tunnelForwarder;
    tunnelForwarder = undefined;

    worker?.stop();
    worker = undefined;
    workspace = undefined;

    const previousStop = stopInFlight;
    const nextStop = Promise.allSettled([
      previousStop,
      closingProxy?.close().catch(() => undefined),
      closingForwarder?.close().catch(() => undefined),
    ]).then(() => undefined);
    stopInFlight = nextStop;
    void nextStop.finally(() => {
      if (stopInFlight === nextStop) stopInFlight = undefined;
    });
    return nextStop;
  }

  session.defaultSession.webRequest.onBeforeSendHeaders((details, done) => {
    const url = new URL(details.url);
    if (
      worker?.origin
      && !worker.controller.signal.aborted
      && url.origin.replace(/^ws:/, 'http:') === worker.origin
      && details.frame
      && details.frame.parent === null
      && isAllowedElectronRendererUrl(details.frame.url, allowedRendererUrls)
      && BrowserWindow.getAllWindows().some((window) => window.webContents.id === details.webContentsId)
    ) {
      details.requestHeaders['X-AnythingLLM-Workspace'] = worker.token;
    }
    done({ requestHeaders: details.requestHeaders });
  });

  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (quitCleanupInFlight) return;
    quitCleanupInFlight = true;
    sessionGeneration += 1;
    void Promise.resolve()
      .then(async () => {
        bridge.unregister();
        await stopTunnelAndWorkspace();
      })
      .catch(() => undefined)
      .finally(() => {
        quitting = true;
        app.quit();
      });
  });

  await createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !resettingRenderer && BrowserWindow.getAllWindows().length === 0) app.quit();
});

// A revoked/account-changed scope must not leave renderer timers or queued
// promises alive to use the rebound Host. This does not run on normal renewal.
function resetAccountScopedRenderer(): void {
  const windows = BrowserWindow.getAllWindows();
  if (quitting || quitCleanupInFlight || windows.length === 0) return;
  resettingRenderer = true;
  try {
    for (const window of windows) window.destroy();
    void createMainWindow().catch((error: unknown) => {
      process.stderr.write(`[nimi-app-session-reset] ${error instanceof Error ? error.message : String(error)}\n`);
    });
  } finally {
    resettingRenderer = false;
  }
}

async function createMainWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 360,
    minHeight: 560,
    title: 'AnythingLLM',
    icon: windowIcon,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  chromeHost.bindWindow(window);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedElectronRendererUrl(url, allowedRendererUrls)) event.preventDefault();
  });
  try {
    await window.loadURL(rendererUrl);
  } catch (error) {
    if (!window.isDestroyed()) throw error;
  }
}

function readDevelopmentRendererUrl(): string {
  const flag = '--nimi-dev-renderer-url';
  const prefix = '--nimi-dev-renderer-url=';
  const hasDevelopmentRendererArgument = process.argv.some((value) => value === flag || value.startsWith(prefix));
  if (IS_PRODUCTION_BUNDLE && hasDevelopmentRendererArgument) {
    throw new Error('The production Electron bundle rejects --nimi-dev-renderer-url.');
  }
  if (process.argv.includes(flag)) throw new Error('Nimi development renderer URL is missing.');
  const values = process.argv.filter((value) => value.startsWith(prefix));
  if (values.length === 0) return '';
  if (values.length !== 1) throw new Error('Nimi development renderer URL must be singular.');
  const selected = values[0];
  if (!selected) throw new Error('Nimi development renderer URL is missing.');
  const raw = selected.slice(prefix.length);
  const parsed = new URL(raw);
  if (
    parsed.protocol !== 'http:'
    || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase())
    || !parsed.port
    || parsed.username
    || parsed.password
    || (parsed.pathname !== '/' && parsed.pathname !== '')
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Nimi development renderer URL must be exact loopback.');
  }
  return parsed.origin;
}
