import { spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { prepareElectronIcons } from './app-icons.mjs';
import { build } from 'esbuild';

const APP_EXECUTABLE_NAME = "anything-llm-shell";
const APP_PRODUCT_NAME = "AnythingLLM";
function resolveWindowsResourceVersion(appVersion) {
  const semverPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u;
  if (typeof appVersion !== 'string' || !semverPattern.test(appVersion)) {
    throw new Error(`Windows production packaging requires an exact semantic App version: ${String(appVersion)}`);
  }
  const coreComponents = appVersion.split(/[+-]/u, 1)[0].split('.');
  if (coreComponents.some((component) => BigInt(component) > 65535n)) {
    throw new Error(`Windows production packaging requires App version core components in the 0..65535 range: ${appVersion}`);
  }
  return `${coreComponents.join('.')}.0`;
}
const MACOS_BUILD = process.platform === 'darwin' && process.arch === 'arm64';
const NATIVE_PLATFORM = MACOS_BUILD ? 'darwin' : 'win32';
const NATIVE_ARCH = MACOS_BUILD ? 'arm64' : 'x64';
const NATIVE_BINDING_PACKAGE = MACOS_BUILD ? '@nimiplatform/kit-protected-local-darwin-arm64' : '@nimiplatform/kit-protected-local-win32-x64';
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputRoot = path.join(appRoot, 'dist-electron-package');

const ANYTHINGLLM_SERVER_EXCLUDES = new Set([
  'node_modules',
  '__tests__',
  'storage',
  '.env',
  '.env.development',
  '.env.local',
  '.env.example',
  '.flowconfig',
  '.gitignore',
  '.nvmrc',
  'eslint.config.mjs',
  'jsconfig.json',
  'nodemon.json',
  'yarn.lock',
]);

const ANYTHINGLLM_COLLECTOR_EXCLUDES = new Set([
  'node_modules',
  '__tests__',
  'storage',
  'hotdir',
  '.env',
  '.env.development',
  '.env.local',
  '.env.example',
  '.gitignore',
  '.nvmrc',
  'eslint.config.mjs',
  'nodemon.json',
  'yarn.lock',
]);

let APP_DECLARES_SHARP = false;

export async function runElectronProductionPackaging() {
  const requireFromApp = createRequire(path.join(appRoot, 'package.json'));

  if (!MACOS_BUILD && (process.platform !== 'win32' || process.arch !== 'x64')) {
    throw new Error('Electron production packaging requires a windows-x86_64 or macos-aarch64 build host.');
  }

  const appPackage = JSON.parse(await readFile(path.join(appRoot, 'package.json'), 'utf8'));
  const APP_VERSION = appPackage.version;
  const RESOURCE_VERSION = MACOS_BUILD ? APP_VERSION : resolveWindowsResourceVersion(APP_VERSION);
  APP_DECLARES_SHARP = Object.hasOwn(appPackage.dependencies || {}, 'sharp');
  for (const sectionName of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    if (Object.hasOwn(appPackage[sectionName] || {}, NATIVE_BINDING_PACKAGE)) {
      throw new Error('The protected native binding must arrive through the Kit optional dependency.');
    }
  }
  const electronPackage = JSON.parse(await readFile(requireFromApp.resolve('electron/package.json'), 'utf8'));
  const kitEntry = requireFromApp.resolve('@nimiplatform/kit/shell/electron/main');
  const kitRoot = await findPackageRoot(kitEntry, '@nimiplatform/kit');
  const kitPackage = JSON.parse(await readFile(path.join(kitRoot, 'package.json'), 'utf8'));
  if (!Object.hasOwn(kitPackage.optionalDependencies || {}, NATIVE_BINDING_PACKAGE)) {
    throw new Error('Kit does not declare the current-platform protected native binding as optional.');
  }
  const requireFromKit = createRequire(path.join(kitRoot, 'package.json'));
  const nativeEntry = requireFromKit.resolve(NATIVE_BINDING_PACKAGE);
  const nativePackageRoot = await findPackageRoot(nativeEntry, NATIVE_BINDING_PACKAGE);

  await rm(outputRoot, { recursive: true, force: true });
  // Use the physical staging root: pnpm canonicalizes cwd before resolving relative tarballs.
  // Staging is this project's ignored work area, not OS temp; finally removes it.
  const stagingParent = path.join(appRoot, '.nimi', 'local', 'build');
  await mkdir(stagingParent, { recursive: true });
  const stagingRoot = await realpath(await mkdtemp(path.join(stagingParent, 'electron-')));
  const productionSourceRoot = path.join(stagingRoot, 'app');
  const anythingLlmResourcesRoot = path.join(stagingRoot, 'anythingllm');
  const packagerTempRoot = path.join(stagingRoot, 'packager');
  let packageCompleted = false;

  try {
    const icons = prepareElectronIcons(appRoot, { required: true });
    const mainBundlePath = path.join(stagingRoot, 'production-main.mjs');
    await build({
      entryPoints: [path.join(appRoot, 'src-electron/main.ts')],
      outfile: mainBundlePath,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      external: ['electron', 'original-fs', 'sharp', '@nimiplatform/kit-protected-local-win32-x64', '@nimiplatform/kit-protected-local-darwin-arm64'],
      banner: {
        js: "import { createRequire as __nimiCreateRequire } from 'node:module'; const require = __nimiCreateRequire(import.meta.url);",
      },
      define: { __NIMI_ELECTRON_PRODUCTION__: 'true' },
      logLevel: 'silent',
    });
    await verifyNodeSyntax(mainBundlePath);

    await realpath(path.join(appRoot, 'dist', 'index.html'));
    await realpath(path.join(appRoot, 'dist-electron', 'preload.cjs'));
    const preloadCheck = await build({
      entryPoints: [path.join(appRoot, 'src-electron/preload.cts')],
      outfile: path.join(stagingRoot, 'preload-check.cjs'),
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      external: ['electron'],
      metafile: true,
      write: false,
      logLevel: 'silent',
    });
    for (const output of Object.values(preloadCheck.metafile?.outputs || {})) {
      for (const imp of output.imports || []) {
        if (imp.external && imp.path.startsWith('@nimiplatform/')) {
          throw new Error(`Electron preload bundle must not retain external Nimi import: ${imp.path}`);
        }
      }
    }

    await mkdir(path.join(productionSourceRoot, 'dist-electron'), { recursive: true });
    const productionManifest = {
      name: appPackage.name,
      version: APP_VERSION,
      type: 'module',
      main: 'dist-electron/main.js',
      ...(appPackage.license ? { license: appPackage.license } : {}),
      ...(appPackage.author ? { author: appPackage.author } : {}),
    };
    await writeFile(path.join(productionSourceRoot, 'package.json'), `${JSON.stringify(productionManifest, null, 2)}\n`);
    await cp(path.join(appRoot, 'dist'), path.join(productionSourceRoot, 'dist'), { recursive: true, force: false });
    await copyFile(mainBundlePath, path.join(productionSourceRoot, 'dist-electron', 'main.js'));
    await copyFile(path.join(appRoot, 'dist-electron', 'preload.cjs'), path.join(productionSourceRoot, 'dist-electron', 'preload.cjs'));
    await copyFile(icons.png, path.join(productionSourceRoot, 'dist-electron', 'app-icon.png'));
    await copyFile(icons.macPng, path.join(productionSourceRoot, 'dist-electron', 'app-icon-macos.png'));
    await copyFile(icons.ico, path.join(productionSourceRoot, 'dist-electron', 'app-icon.ico'));

    // Stage AnythingLLM server/ (including Prisma schema, migrations, generated client, and runtime node_modules)
    // and collector/ (with runtime deps) into resources/anythingllm/ to match src-electron/main.ts.
    await stageAnythingLlmResources(appRoot, anythingLlmResourcesRoot);

    const installedNativePackage = path.join(productionSourceRoot, 'node_modules', ...NATIVE_BINDING_PACKAGE.split('/'));
    const nativeDestination = MACOS_BUILD
      ? path.join(stagingRoot, 'nimi-native', 'protected-local')
      : installedNativePackage;
    await mkdir(path.dirname(nativeDestination), { recursive: true });
    await cp(nativePackageRoot, nativeDestination, { recursive: true, dereference: true, force: false });
    if (APP_DECLARES_SHARP) {
      await stageDeclaredSharpRuntime(productionSourceRoot);
    }
    await mkdir(packagerTempRoot, { recursive: true });

    const extraResources = [
      ...(MACOS_BUILD ? [path.join(stagingRoot, 'nimi-native')] : []),
      anythingLlmResourcesRoot,
    ];

    const packagePaths = await packager({
      dir: productionSourceRoot,
      icon: MACOS_BUILD ? icons.icns : icons.ico,
      platform: NATIVE_PLATFORM,
      arch: NATIVE_ARCH,
      appBundleId: "ai.nimi.apps.io.github.nimiplatform.anything-llm",
      name: APP_EXECUTABLE_NAME,
      executableName: APP_EXECUTABLE_NAME,
      appVersion: RESOURCE_VERSION,
      buildVersion: RESOURCE_VERSION,
      electronVersion: electronPackage.version,
      out: outputRoot,
      tmpdir: packagerTempRoot,
      overwrite: false,
      // Native add-ons and their shared libraries must remain accessible to the OS loader.
      // asar matches absolute paths with matchBase; a slash-free pattern matches file names,
      // because '**' does not cross the dot directories of this staging or the App's path.
      asar: { unpack: '*.{node,dylib,dll}' },
      extraResource: extraResources,
      prune: false,
      quiet: true,
      derefSymlinks: true,
      // Publisher-side ad-hoc sealing supplies no Developer ID or notarization.
      // Runtime preserves these bytes; Nimi never signs installed third-party code.
      ...(MACOS_BUILD ? { osxSign: {
        identity: '-', identityValidation: false, preAutoEntitlements: false,
        preEmbedProvisioningProfile: false, strictVerify: true, continueOnError: false,
        optionsForFile: () => ({ entitlements: [], hardenedRuntime: false, timestamp: 'none' }),
      } } : {}),
      beforeAsar: [async ({ buildPath }) => {
        const packagedManifestPath = path.join(buildPath, 'package.json');
        const packagedManifest = JSON.parse(await readFile(packagedManifestPath, 'utf8'));
        packagedManifest.version = APP_VERSION;
        await writeFile(packagedManifestPath, `${JSON.stringify(packagedManifest, null, 2)}\n`);
      }],
      win32metadata: {
        // Match the starter license holder when the App omits its optional author.
        ...(appPackage.author ? {} : { CompanyName: APP_PRODUCT_NAME }),
        ProductName: APP_PRODUCT_NAME,
        FileDescription: APP_PRODUCT_NAME,
        InternalName: APP_EXECUTABLE_NAME,
        OriginalFilename: `${APP_EXECUTABLE_NAME}.exe`,
        'requested-execution-level': 'asInvoker',
      },
    });
    if (!Array.isArray(packagePaths) || packagePaths.length !== 1) throw new Error('Electron packager returned an ambiguous production package.');
    const expectedPackageRoot = path.join(outputRoot, `${APP_EXECUTABLE_NAME}-${NATIVE_PLATFORM}-${NATIVE_ARCH}`);
    if (path.resolve(packagePaths[0]).toLowerCase() !== path.resolve(expectedPackageRoot).toLowerCase()) {
      throw new Error('Electron packager returned an unexpected production package path.');
    }
    await realpath(MACOS_BUILD
      ? path.join(expectedPackageRoot, `${APP_EXECUTABLE_NAME}.app`, 'Contents', 'MacOS', APP_EXECUTABLE_NAME)
      : path.join(expectedPackageRoot, `${APP_EXECUTABLE_NAME}.exe`));
    const resourcesRoot = MACOS_BUILD
      ? path.join(expectedPackageRoot, `${APP_EXECUTABLE_NAME}.app`, 'Contents', 'Resources')
      : path.join(expectedPackageRoot, 'resources');
    await assertCleanAppBundle(resourcesRoot);
    await assertPackagedAnythingLlmResources(resourcesRoot);
    packageCompleted = true;
    process.stdout.write(`[nimi-app] Electron production package: ${expectedPackageRoot}\n`);
  } finally {
    const cleanupTasks = [rm(stagingRoot, { recursive: true, force: true })];
    if (!packageCompleted) cleanupTasks.push(rm(outputRoot, { recursive: true, force: true }));
    await Promise.all(cleanupTasks);
  }
}

async function verifyNodeSyntax(scriptPath) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--check', scriptPath], { stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) { resolve(); return; }
      reject(new Error(`Node syntax check failed for ${scriptPath} (${signal || `exit ${String(code)}`}).`));
    });
  });
}

async function listAsarPaths(asarPath) {
  const handle = await open(asarPath, 'r');
  try {
    const headerPrefix = Buffer.alloc(16);
    const prefixRead = await handle.read(headerPrefix, 0, 16, 0);
    if (prefixRead.bytesRead !== 16) throw new Error('Invalid app.asar header.');
    const jsonLength = headerPrefix.readUInt32LE(12);
    if (jsonLength === 0 || jsonLength > 64 * 1024 * 1024) throw new Error('Invalid app.asar header length.');
    const jsonBuffer = Buffer.alloc(jsonLength);
    const jsonRead = await handle.read(jsonBuffer, 0, jsonLength, 16);
    if (jsonRead.bytesRead !== jsonLength) throw new Error('Truncated app.asar header.');
    const root = JSON.parse(jsonBuffer.toString('utf8'));
    const entries = [];
    const walk = (node, prefix) => {
      for (const [name, child] of Object.entries(node?.files || {})) {
        const next = prefix ? `${prefix}/${name}` : name;
        if (child && typeof child === 'object' && child.files) walk(child, next);
        else entries.push(next);
      }
    };
    walk(root, '');
    return entries;
  } finally {
    await handle.close();
  }
}

async function listTreePaths(rootDir, prefix = '') {
  let items;
  try {
    items = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const paths = [];
  for (const item of items) {
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) paths.push(...(await listTreePaths(path.join(rootDir, item.name), rel)));
    else paths.push(rel);
  }
  return paths;
}

async function assertCleanAppBundle(resourcesRoot) {
  const asarPaths = await listAsarPaths(path.join(resourcesRoot, 'app.asar'));
  const unpackedPaths = await listTreePaths(path.join(resourcesRoot, 'app.asar.unpacked'));
  const allPaths = [...asarPaths, ...unpackedPaths];
  const forbiddenPatterns = [
    /(?:^|\/)@electron-internal(?:\/|$)/,
    /(?:^|\/)node_modules\/typescript(?:\/|$)/,
    ...(APP_DECLARES_SHARP
      ? [MACOS_BUILD
        ? /(?:^|\/)@img\/sharp-(?:libvips-)?(?!darwin-arm64(?:\/|$))/
        : /(?:^|\/)@img\/sharp-(?:libvips-)?(?!win32-x64(?:\/|$))/]
      : [/(?:^|\/)@img\/sharp-/]),
    ...(MACOS_BUILD
      ? [/\.dll$/i, /(?:^|\/)kit-protected-local-win32-x64(?:\/|$)/, /win32-x64.*\.node$/i, /linux-.*\.node$/i]
      : [/\.dylib$/i, /(?:^|\/)kit-protected-local-darwin-arm64(?:\/|$)/, /darwin-arm64.*\.node$/i, /linux-.*\.node$/i]),
  ];
  for (const entryPath of allPaths) {
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(entryPath)) {
        throw new Error(`Unexpected contaminated payload entry in Electron bundle: ${entryPath}`);
      }
    }
  }
}

async function resolveInstalledPackageDir(packageName, fromRoot, boundaryRoot = appRoot) {
  const parts = packageName.split('/');
  const resolvedBoundary = path.resolve(boundaryRoot);
  let current = path.resolve(fromRoot);
  for (;;) {
    const candidates = [path.join(current, 'node_modules', ...parts)];
    if (path.basename(current) === 'node_modules') {
      candidates.unshift(path.join(current, ...parts));
    }
    for (const candidate of candidates) {
      try {
        return await realpath(candidate);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    if (current.toLowerCase() === resolvedBoundary.toLowerCase()) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  try {
    return await realpath(path.join(resolvedBoundary, 'node_modules', ...parts));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function isPathInside(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

/**
 * Computes a conflict-aware hoisted layout of production runtime `node_modules`
 * for a workspace package (`server` or `collector`) without pnpm symlinks.
 */
export async function planRuntimeNodeModules(packageRoot, boundaryRoot = appRoot) {
  const resolvedPkgRoot = await realpath(packageRoot);
  const resolvedBoundary = await realpath(boundaryRoot);
  const rootManifest = JSON.parse(await readFile(path.join(resolvedPkgRoot, 'package.json'), 'utf8'));
  const makeScope = (relDir) => ({ relDir, installed: new Map(), locked: new Map() });
  const rootScope = makeScope('');
  const queue = [];
  const placements = [];

  const place = (chain, pkgName, realPath) => {
    let visible;
    let visibleIdx = -1;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      if (chain[i].installed.has(pkgName)) {
        visible = chain[i].installed.get(pkgName);
        visibleIdx = i;
        break;
      }
    }
    if (visible === realPath) {
      for (let m = visibleIdx; m < chain.length; m += 1) {
        chain[m].locked.set(pkgName, realPath);
      }
      return;
    }

    let targetIdx = chain.length - 1;
    for (let i = 0; i < chain.length; i += 1) {
      const scope = chain[i];
      if (scope.installed.has(pkgName)) continue;
      if (scope.locked.has(pkgName) && scope.locked.get(pkgName) !== realPath) continue;
      let shadowed = false;
      for (let j = i + 1; j < chain.length; j += 1) {
        if (
          chain[j].installed.has(pkgName)
          || (chain[j].locked.has(pkgName) && chain[j].locked.get(pkgName) !== realPath)
        ) {
          shadowed = true;
          break;
        }
      }
      if (!shadowed) {
        targetIdx = i;
        break;
      }
    }

    const targetScope = chain[targetIdx];
    targetScope.installed.set(pkgName, realPath);
    for (let m = targetIdx; m < chain.length; m += 1) {
      chain[m].locked.set(pkgName, realPath);
    }
    const relDest = targetScope.relDir
      ? path.join(targetScope.relDir, 'node_modules', ...pkgName.split('/'))
      : path.join('node_modules', ...pkgName.split('/'));
    const depth = relDest.split('node_modules').length - 1;
    const childChain = [...chain.slice(0, targetIdx + 1), makeScope(relDest)];
    placements.push({ name: pkgName, relDest, realPath, depth });
    queue.push({ name: pkgName, realPath, chain: childChain });
  };

  for (const depName of Object.keys(rootManifest.dependencies || {})) {
    const depReal = await resolveInstalledPackageDir(depName, resolvedPkgRoot, resolvedBoundary);
    if (!depReal) {
      throw new Error(`Unable to resolve runtime dependency ${depName} from ${resolvedPkgRoot}.`);
    }
    place([rootScope], depName, depReal);
  }
  for (const optName of Object.keys(rootManifest.optionalDependencies || {})) {
    const optReal = await resolveInstalledPackageDir(optName, resolvedPkgRoot, resolvedBoundary);
    if (optReal) place([rootScope], optName, optReal);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    let manifest;
    try {
      manifest = JSON.parse(await readFile(path.join(current.realPath, 'package.json'), 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    for (const depName of Object.keys(manifest.dependencies || {})) {
      const depReal = await resolveInstalledPackageDir(depName, current.realPath, resolvedBoundary);
      if (!depReal) {
        throw new Error(`Unable to resolve transitive runtime dependency ${depName} from ${current.name}.`);
      }
      place(current.chain, depName, depReal);
    }
    for (const optName of Object.keys(manifest.optionalDependencies || {})) {
      const optReal = await resolveInstalledPackageDir(optName, current.realPath, resolvedBoundary);
      if (optReal) place(current.chain, optName, optReal);
    }
    for (const peerName of Object.keys(manifest.peerDependencies || {})) {
      const peerReal = await resolveInstalledPackageDir(peerName, current.realPath, resolvedBoundary);
      if (peerReal) place(current.chain, peerName, peerReal);
    }
  }

  return placements;
}

async function copyWorkspaceSubtree(sourceDir, destinationDir, excludedRootEntries) {
  await mkdir(destinationDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (excludedRootEntries.has(entry.name)) continue;
    await cp(path.join(sourceDir, entry.name), path.join(destinationDir, entry.name), {
      recursive: true,
      dereference: true,
      force: false,
    });
  }
}

async function stagePlannedNodeModules(placements, destinationPackageRoot, { includePrismaGeneratedClient = false, concurrency = 16 } = {}) {
  const byDepth = new Map();
  for (const item of placements) {
    if (!byDepth.has(item.depth)) byDepth.set(item.depth, []);
    byDepth.get(item.depth).push(item);
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  for (const depth of depths) {
    const batch = byDepth.get(depth);
    let cursor = 0;
    const workerCount = Math.min(concurrency, batch.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < batch.length) {
        const item = batch[cursor];
        cursor += 1;
        const destination = path.join(destinationPackageRoot, item.relDest);
        await mkdir(path.dirname(destination), { recursive: true });
        await cp(item.realPath, destination, {
          recursive: true,
          dereference: true,
          force: true,
          filter: (src) => path.basename(src) !== '.bin',
        });
      }
    }));
  }

  if (includePrismaGeneratedClient) {
    const prismaClientEntry = placements.find(
      (item) => item.name === '@prisma/client' && item.depth === 1,
    );
    if (!prismaClientEntry) {
      throw new Error('Server runtime dependencies must include @prisma/client.');
    }
    const generatedPrismaDir = path.resolve(prismaClientEntry.realPath, '..', '..', '.prisma');
    try {
      await stat(path.join(generatedPrismaDir, 'client', 'index.js'));
    } catch {
      throw new Error(
        `Generated Prisma client (.prisma/client/index.js) is missing at ${generatedPrismaDir}; run prisma generate before packaging.`,
      );
    }
    const targetDotPrisma = path.join(destinationPackageRoot, 'node_modules', '.prisma');
    await mkdir(path.dirname(targetDotPrisma), { recursive: true });
    await cp(generatedPrismaDir, targetDotPrisma, { recursive: true, dereference: true, force: true });
  }
}

/**
 * Stages `server/` (Prisma schema, migrations, generated client, and runtime
 * `node_modules`) and `collector/` (with its runtime `node_modules`) into
 * `<targetRoot>/{server,collector}` for Electron `resources/anythingllm/`.
 */
export async function stageAnythingLlmResources(sourceAppRoot, targetRoot) {
  const serverSource = path.join(sourceAppRoot, 'server');
  const collectorSource = path.join(sourceAppRoot, 'collector');
  const serverTarget = path.join(targetRoot, 'server');
  const collectorTarget = path.join(targetRoot, 'collector');

  await stat(path.join(serverSource, 'prisma', 'schema.prisma'));
  const migrationEntries = await readdir(path.join(serverSource, 'prisma', 'migrations'));
  if (migrationEntries.length === 0) {
    throw new Error('Server Prisma migrations directory is empty.');
  }

  await mkdir(targetRoot, { recursive: true });
  await copyWorkspaceSubtree(serverSource, serverTarget, ANYTHINGLLM_SERVER_EXCLUDES);
  await copyWorkspaceSubtree(collectorSource, collectorTarget, ANYTHINGLLM_COLLECTOR_EXCLUDES);

  const serverPlacements = await planRuntimeNodeModules(serverSource, sourceAppRoot);
  await stagePlannedNodeModules(serverPlacements, serverTarget, { includePrismaGeneratedClient: true });

  const collectorPlacements = await planRuntimeNodeModules(collectorSource, sourceAppRoot);
  await stagePlannedNodeModules(collectorPlacements, collectorTarget, { includePrismaGeneratedClient: false });
}

/**
 * Verifies the packaged `resources/anythingllm/` directory contains self-contained
 * `server/` (with Prisma schema, migrations, CLI, generated client) and `collector/`
 * payloads with zero dev/local workspace leaks.
 */
export async function assertPackagedAnythingLlmResources(resourcesRoot) {
  const anythingLlmRoot = path.join(resourcesRoot, 'anythingllm');
  const serverRoot = await realpath(path.join(anythingLlmRoot, 'server'));
  const collectorRoot = await realpath(path.join(anythingLlmRoot, 'collector'));

  const requiredFiles = [
    path.join(serverRoot, 'package.json'),
    path.join(serverRoot, 'index.js'),
    path.join(serverRoot, 'prisma', 'schema.prisma'),
    path.join(serverRoot, 'node_modules', 'prisma', 'build', 'index.js'),
    path.join(serverRoot, 'node_modules', '@prisma', 'client', 'package.json'),
    path.join(serverRoot, 'node_modules', '.prisma', 'client', 'index.js'),
    path.join(collectorRoot, 'package.json'),
    path.join(collectorRoot, 'index.js'),
    path.join(collectorRoot, 'node_modules', 'express', 'package.json'),
  ];
  for (const requiredFile of requiredFiles) {
    await realpath(requiredFile);
  }

  const migrations = await readdir(path.join(serverRoot, 'prisma', 'migrations'));
  if (migrations.length === 0) {
    throw new Error('Packaged resources/anythingllm/server/prisma/migrations is empty.');
  }

  const requireServer = createRequire(path.join(serverRoot, 'package.json'));
  for (const specifier of ['prisma/build/index.js', '@prisma/client', '.prisma/client']) {
    const resolved = await realpath(requireServer.resolve(specifier));
    if (!isPathInside(serverRoot, resolved)) {
      throw new Error(`Packaged server dependency ${specifier} resolved outside resources/anythingllm/server: ${resolved}`);
    }
  }

  const requireCollector = createRequire(path.join(collectorRoot, 'package.json'));
  const resolvedCollectorExpress = await realpath(requireCollector.resolve('express'));
  if (!isPathInside(collectorRoot, resolvedCollectorExpress)) {
    throw new Error(`Packaged collector dependency express resolved outside resources/anythingllm/collector: ${resolvedCollectorExpress}`);
  }

  const forbiddenPaths = [
    path.join(serverRoot, '__tests__'),
    path.join(serverRoot, 'storage'),
    path.join(serverRoot, '.env'),
    path.join(collectorRoot, '__tests__'),
    path.join(collectorRoot, 'storage'),
    path.join(collectorRoot, 'hotdir'),
    path.join(collectorRoot, '.env'),
  ];
  for (const forbidden of forbiddenPaths) {
    try {
      await stat(forbidden);
      throw new Error(`Unexpected dev/local artifact in packaged resources: ${forbidden}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

async function stageDeclaredSharpRuntime(sourceRoot) {
  const sharpRoot = await resolveInstalledPackageDir('sharp', appRoot);
  if (!sharpRoot) {
    throw new Error('App declares sharp in dependencies, but node_modules/sharp could not be resolved.');
  }
  const platformSuffix = `-${NATIVE_PLATFORM}-${NATIVE_ARCH}`;
  const staged = new Set();
  const queue = [['sharp', sharpRoot]];
  while (queue.length > 0) {
    const [pkgName, pkgRoot] = queue.shift();
    if (staged.has(pkgName)) continue;
    staged.add(pkgName);
    const destination = path.join(sourceRoot, 'node_modules', ...pkgName.split('/'));
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(pkgRoot, destination, { recursive: true, dereference: true, force: false });
    const manifest = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
    for (const depName of Object.keys(manifest.dependencies || {})) {
      if (staged.has(depName)) continue;
      const depRoot = await resolveInstalledPackageDir(depName, pkgRoot);
      if (!depRoot) {
        throw new Error(`Unable to resolve declared sharp dependency ${depName} from ${pkgName}.`);
      }
      queue.push([depName, depRoot]);
    }
    for (const optName of Object.keys(manifest.optionalDependencies || {})) {
      if (!optName.endsWith(platformSuffix) || staged.has(optName)) continue;
      const optRoot = await resolveInstalledPackageDir(optName, pkgRoot);
      if (!optRoot) {
        throw new Error(`Unable to resolve declared sharp platform package ${optName} from ${pkgName}.`);
      }
      queue.push([optName, optRoot]);
    }
  }
}

async function findPackageRoot(entry, expectedName) {
  let current = path.dirname(await realpath(entry));
  for (;;) {
    const manifestPath = path.join(current, 'package.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (manifest.name === expectedName) return current;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`Unable to locate installed package ${expectedName}.`);
    current = parent;
  }
}

const isDirectRun = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  await runElectronProductionPackaging();
}
