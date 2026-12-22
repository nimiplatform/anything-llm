import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isNimiStorageNotFoundError } from '@nimiplatform/sdk/app';
import {
  assertPackagedAnythingLlmResources,
  planRuntimeNodeModules,
  stageAnythingLlmResources,
} from '../scripts/package-electron-production.mjs';

const appRoot = path.resolve(import.meta.dirname, '..');

async function assertNoSymlinks(rootDir) {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    const info = await lstat(fullPath);
    assert.equal(info.isSymbolicLink(), false, `Expected no symlinks in staged resources: ${fullPath}`);
    if (info.isDirectory()) {
      await assertNoSymlinks(fullPath);
    }
  }
}

async function linkDir(target, linkPath) {
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

test('planRuntimeNodeModules includes required server & collector runtime deps and excludes devDependencies', async () => {
  const serverPlacements = await planRuntimeNodeModules(path.join(appRoot, 'server'), appRoot);
  const serverTopLevel = new Set(
    serverPlacements.filter((item) => item.depth === 1).map((item) => item.name),
  );
  const serverAllNames = new Set(serverPlacements.map((item) => item.name));

  for (const required of ['prisma', '@prisma/client', 'express', '@lancedb/lancedb', '@mintplex-labs/bree']) {
    assert.equal(serverTopLevel.has(required), true, `Expected server runtime plan to include ${required}`);
  }
  assert.equal(serverAllNames.has('@prisma/engines'), true, 'Expected server runtime plan to include @prisma/engines');

  for (const forbiddenDev of ['eslint', 'nodemon', 'prettier', 'flow-bin']) {
    assert.equal(serverTopLevel.has(forbiddenDev), false, `Server runtime plan must exclude devDependency ${forbiddenDev}`);
  }

  const prismaClient = serverPlacements.find((item) => item.name === '@prisma/client' && item.depth === 1);
  assert.ok(prismaClient, 'Expected @prisma/client at server top level');
  const generatedClientEntry = path.resolve(prismaClient.realPath, '..', '..', '.prisma', 'client', 'index.js');
  const generatedInfo = await lstat(generatedClientEntry);
  assert.equal(generatedInfo.isFile(), true, `Expected generated Prisma client at ${generatedClientEntry}`);

  const collectorPlacements = await planRuntimeNodeModules(path.join(appRoot, 'collector'), appRoot);
  const collectorTopLevel = new Set(
    collectorPlacements.filter((item) => item.depth === 1).map((item) => item.name),
  );
  for (const required of ['express', 'body-parser', 'pdf-parse']) {
    assert.equal(collectorTopLevel.has(required), true, `Expected collector runtime plan to include ${required}`);
  }
  for (const forbiddenDev of ['eslint', 'nodemon', 'prettier']) {
    assert.equal(collectorTopLevel.has(forbiddenDev), false, `Collector runtime plan must exclude devDependency ${forbiddenDev}`);
  }
});

test('stageAnythingLlmResources stages self-contained resources/anythingllm/{server,collector} with Prisma & conflict isolation', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'anythingllm-packager-test-'));
  try {
    const fixtureRoot = path.join(tempRoot, 'repo');
    const pnpmStore = path.join(fixtureRoot, 'node_modules', '.pnpm');

    // Create synthetic pnpm-style store packages
    const prismaStoreDir = path.join(pnpmStore, 'prisma@5.3.1', 'node_modules', 'prisma');
    await mkdir(path.join(prismaStoreDir, 'build'), { recursive: true });
    await mkdir(path.join(prismaStoreDir, 'node_modules', '.bin'), { recursive: true });
    await writeFile(path.join(prismaStoreDir, 'package.json'), JSON.stringify({ name: 'prisma', version: '5.3.1' }));
    await writeFile(path.join(prismaStoreDir, 'build', 'index.js'), 'module.exports = { cli: true };\n');
    await writeFile(path.join(prismaStoreDir, 'node_modules', '.bin', 'prisma'), '#!/bin/sh\n');

    const prismaClientStoreRoot = path.join(pnpmStore, '@prisma+client@5.3.1', 'node_modules');
    const prismaClientPkgDir = path.join(prismaClientStoreRoot, '@prisma', 'client');
    await mkdir(prismaClientPkgDir, { recursive: true });
    await writeFile(
      path.join(prismaClientPkgDir, 'package.json'),
      JSON.stringify({ name: '@prisma/client', version: '5.3.1', main: 'index.js' }),
    );
    await writeFile(
      path.join(prismaClientPkgDir, 'index.js'),
      'module.exports = require(".prisma/client");\n',
    );
    const dotPrismaClientDir = path.join(prismaClientStoreRoot, '.prisma', 'client');
    await mkdir(dotPrismaClientDir, { recursive: true });
    await writeFile(
      path.join(dotPrismaClientDir, 'index.js'),
      'module.exports = { PrismaClient: class MockPrismaClient {} };\n',
    );

    const expressStoreDir = path.join(pnpmStore, 'express@4.21.2', 'node_modules', 'express');
    await mkdir(expressStoreDir, { recursive: true });
    await writeFile(
      path.join(expressStoreDir, 'package.json'),
      JSON.stringify({ name: 'express', version: '4.21.2', main: 'index.js' }),
    );
    await writeFile(path.join(expressStoreDir, 'index.js'), 'module.exports = { express: true };\n');
    await mkdir(path.join(expressStoreDir, 'test'));
    await mkdir(path.join(expressStoreDir, 'lib', 'test'), { recursive: true });
    for (const file of ['.env', '.env.msu-silo', 'test/fixture.js', 'index.d.cts', 'index.ts', 'index.js.map', 'binding.gyp', 'native.h', 'native.cc']) {
      await writeFile(path.join(expressStoreDir, file), 'build input');
    }
    for (const file of ['LICENSE', 'lib/test/index.js', 'native.node', 'native.dll', 'native.dylib', 'data.json']) {
      await writeFile(path.join(expressStoreDir, file), 'runtime');
    }

    // Multi-version conflict: server uses shared-lib@1, consumer uses shared-lib@2
    const sharedV1Dir = path.join(pnpmStore, 'shared-lib@1.0.0', 'node_modules', 'shared-lib');
    await mkdir(sharedV1Dir, { recursive: true });
    await writeFile(path.join(sharedV1Dir, 'package.json'), JSON.stringify({ name: 'shared-lib', version: '1.0.0', main: 'index.js' }));
    await writeFile(path.join(sharedV1Dir, 'index.js'), 'module.exports = "v1";\n');

    const sharedV2Dir = path.join(pnpmStore, 'shared-lib@2.0.0', 'node_modules', 'shared-lib');
    await mkdir(sharedV2Dir, { recursive: true });
    await writeFile(path.join(sharedV2Dir, 'package.json'), JSON.stringify({ name: 'shared-lib', version: '2.0.0', main: 'index.js' }));
    await writeFile(path.join(sharedV2Dir, 'index.js'), 'module.exports = "v2";\n');

    const consumerStoreRoot = path.join(pnpmStore, 'consumer@1.0.0', 'node_modules');
    const consumerDir = path.join(consumerStoreRoot, 'consumer');
    await mkdir(consumerDir, { recursive: true });
    await writeFile(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'consumer', version: '1.0.0', main: 'index.js', dependencies: { 'shared-lib': '2.0.0' } }),
    );
    await writeFile(path.join(consumerDir, 'index.js'), 'module.exports = () => require("shared-lib");\n');
    await linkDir(sharedV2Dir, path.join(consumerStoreRoot, 'shared-lib'));

    const eslintStoreDir = path.join(pnpmStore, 'eslint@9.0.0', 'node_modules', 'eslint');
    await mkdir(eslintStoreDir, { recursive: true });
    await writeFile(path.join(eslintStoreDir, 'package.json'), JSON.stringify({ name: 'eslint', version: '9.0.0' }));

    // Build synthetic server/ and collector/ workspaces
    const serverSrc = path.join(fixtureRoot, 'server');
    await mkdir(path.join(serverSrc, 'prisma', 'migrations', '20260101_init'), { recursive: true });
    await mkdir(path.join(serverSrc, '__tests__'), { recursive: true });
    await mkdir(path.join(serverSrc, 'storage'), { recursive: true });
    await writeFile(
      path.join(serverSrc, 'package.json'),
      JSON.stringify({
        name: 'anything-llm-server',
        version: '1.20.0',
        dependencies: {
          prisma: '5.3.1',
          '@prisma/client': '5.3.1',
          express: '4.21.2',
          'shared-lib': '1.0.0',
          consumer: '1.0.0',
        },
        devDependencies: { eslint: '9.0.0' },
      }),
    );
    await writeFile(path.join(serverSrc, 'index.js'), 'console.log("server");\n');
    await writeFile(path.join(serverSrc, 'prisma', 'schema.prisma'), 'datasource db { provider = "sqlite" url = "file:../storage/anythingllm.db" }\n');
    await writeFile(path.join(serverSrc, 'prisma', 'migrations', '20260101_init', 'migration.sql'), 'CREATE TABLE t(id INT);\n');
    await writeFile(path.join(serverSrc, '__tests__', 'should-not-ship.test.js'), '// excluded\n');
    await writeFile(path.join(serverSrc, 'storage', 'anythingllm.db'), 'dev-db-must-not-ship');
    await writeFile(path.join(serverSrc, '.env'), 'SECRET=dev-only\n');
    await linkDir(prismaStoreDir, path.join(serverSrc, 'node_modules', 'prisma'));
    await linkDir(prismaClientPkgDir, path.join(serverSrc, 'node_modules', '@prisma', 'client'));
    await linkDir(expressStoreDir, path.join(serverSrc, 'node_modules', 'express'));
    await linkDir(sharedV1Dir, path.join(serverSrc, 'node_modules', 'shared-lib'));
    await linkDir(consumerDir, path.join(serverSrc, 'node_modules', 'consumer'));
    await linkDir(eslintStoreDir, path.join(serverSrc, 'node_modules', 'eslint'));

    const collectorSrc = path.join(fixtureRoot, 'collector');
    await mkdir(path.join(collectorSrc, '__tests__'), { recursive: true });
    await mkdir(path.join(collectorSrc, 'storage'), { recursive: true });
    await mkdir(path.join(collectorSrc, 'hotdir'), { recursive: true });
    await writeFile(
      path.join(collectorSrc, 'package.json'),
      JSON.stringify({
        name: 'anything-llm-document-collector',
        version: '1.20.0',
        dependencies: { express: '4.21.2' },
        devDependencies: { eslint: '9.0.0' },
      }),
    );
    await writeFile(path.join(collectorSrc, 'index.js'), 'console.log("collector");\n');
    await writeFile(path.join(collectorSrc, '__tests__', 'x.test.js'), '// excluded\n');
    await writeFile(path.join(collectorSrc, 'storage', 'local.tmp'), 'excluded');
    await writeFile(path.join(collectorSrc, 'hotdir', 'upload.pdf'), 'excluded');
    await writeFile(path.join(collectorSrc, '.env.test'), 'excluded');
    await linkDir(expressStoreDir, path.join(collectorSrc, 'node_modules', 'express'));
    await linkDir(eslintStoreDir, path.join(collectorSrc, 'node_modules', 'eslint'));

    // Stage into packaged resources/anythingllm/
    const resourcesRoot = path.join(tempRoot, 'resources');
    const anythingLlmTarget = path.join(resourcesRoot, 'anythingllm');
    await stageAnythingLlmResources(fixtureRoot, anythingLlmTarget);

    // Delete source repo before verifying runtime resolution so any leaked symlink fails immediately
    await rm(fixtureRoot, { recursive: true, force: true });

    await assertNoSymlinks(anythingLlmTarget);
    await assertPackagedAnythingLlmResources(resourcesRoot);
    assert.ok(!(await readdir(path.join(anythingLlmTarget, 'collector'))).includes('.env.test'));

    // Verify conflict-isolated runtime resolution inside staged resources/anythingllm/server
    const stagedRequireServer = createRequire(path.join(anythingLlmTarget, 'server', 'package.json'));
    assert.equal(stagedRequireServer('shared-lib'), 'v1');
    assert.equal(stagedRequireServer('consumer')(), 'v2');
    assert.equal(typeof stagedRequireServer('@prisma/client').PrismaClient, 'function');
    assert.equal(stagedRequireServer('prisma/build/index.js').cli, true);

    const stagedRequireCollector = createRequire(path.join(anythingLlmTarget, 'collector', 'package.json'));
    assert.equal(stagedRequireCollector('express').express, true);
    for (const stagedRequire of [stagedRequireServer, stagedRequireCollector]) {
      const dir = path.dirname(stagedRequire.resolve('express'));
      assert.deepEqual((await readdir(dir)).sort(), [
        'LICENSE', 'data.json', 'index.js', 'lib', 'native.dll', 'native.dylib', 'native.node', 'package.json',
      ]);
      assert.equal(await readFile(path.join(dir, 'lib/test/index.js'), 'utf8'), 'runtime');
    }

    // Verify assertPackagedAnythingLlmResources fails closed when required resource is missing
    await rm(path.join(anythingLlmTarget, 'server', 'prisma', 'schema.prisma'));
    await assert.rejects(
      () => assertPackagedAnythingLlmResources(resourcesRoot),
      /ENOENT/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Electron packager script and main host agree on resources/anythingllm layout and clean before-quit', async () => {
  const packagerSource = await readFile(path.join(appRoot, 'scripts', 'package-electron-production.mjs'), 'utf8');
  assert.match(packagerSource, /path\.join\(stagingRoot,\s*['"]anythingllm['"]\)/);
  assert.match(packagerSource, /await\s+stageAnythingLlmResources\(appRoot,\s*anythingLlmResourcesRoot\)/);
  assert.match(packagerSource, /extraResource:\s*extraResources/);
  assert.match(packagerSource, /await\s+assertPackagedAnythingLlmResources\(resourcesRoot\)/);

  assert.match(packagerSource, /asar:\s*\{\s*unpack:\s*'\*\.\{node,dylib,dll\}'\s*\}/);

  const mainSource = await readFile(path.join(appRoot, 'src-electron', 'main.ts'), 'utf8');
  assert.match(mainSource, /app\.isPackaged\s*\?\s*path\.join\(process\.resourcesPath,\s*['"]anythingllm['"]\)\s*:\s*appRoot/);
  assert.match(mainSource, /app\.on\(['"]before-quit['"],\s*\(event\)\s*=>/);
  assert.match(mainSource, /event\.preventDefault\(\)/);
  assert.match(mainSource, /bridge\.unregister\(\)/);
  assert.match(mainSource, /await\s+stopTunnelAndWorkspace\(\)/);
  assert.match(mainSource, /\.finally\(\(\)\s*=>\s*\{\s*quitting\s*=\s*true;\s*app\.quit\(\);\s*\}\)/);
  // Session invalidation must retire unconditionally without branching on cause.retryable.
  assert.match(mainSource, /onSessionInvalidated:\s*\(\)\s*=>\s*\{\s*sessionGeneration\s*\+=\s*1;\s*void\s+stopTunnelAndWorkspace\(\);\s*resetAccountScopedRenderer\(\);\s*\}/);
  assert.doesNotMatch(mainSource, /retryable/);

  // Workspace worker must use SDK's carrier-neutral storage predicate rather than raw reasonCode lists.
  const workerSource = await readFile(path.join(appRoot, 'src-electron', 'workspace-worker.ts'), 'utf8');
  assert.match(workerSource, /import\s*\{\s*isNimiStorageNotFoundError\s*\}\s*from\s*['"]@nimiplatform\/sdk\/app['"]/);
  assert.match(workerSource, /isNimiStorageNotFoundError\(error\)/);
  assert.equal(isNimiStorageNotFoundError({ reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' }), true);
  assert.equal(isNimiStorageNotFoundError({ reasonCode: 'not-found' }), true);
  assert.equal(isNimiStorageNotFoundError({ reasonCode: 'NOT_FOUND' }), true);
  assert.equal(isNimiStorageNotFoundError({ reasonCode: 'INTERNAL' }), false);
});
