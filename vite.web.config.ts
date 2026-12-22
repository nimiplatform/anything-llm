import { readdirSync, readFileSync } from 'node:fs';
import { posix, relative, resolve } from 'node:path';
import { defineConfig, mergeConfig, normalizePath, type Plugin } from 'vite';
import { rendererConfig } from './vite.desktop.config.ts';

function hostedPublicAssets(): Plugin {
  let publicDir: string;
  let releasePath: string;
  return {
    name: 'hosted-public-assets',
    config(config) {
      // App Tools sets the versioned assets directory in its pre-config hook.
      releasePath = posix.dirname(config.build!.assetsDir!);
      return {
        build: { copyPublicDir: false },
        define: { 'import.meta.env.NIMI_WEB_RELEASE_PATH': JSON.stringify('/' + releasePath) },
      };
    },
    configResolved(config) {
      publicDir = config.publicDir;
    },
    generateBundle() {
      for (const entry of readdirSync(publicDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = resolve(entry.parentPath, entry.name);
        const name = normalizePath(relative(publicDir, file));
        const fileName = /\.(?:[cm]?js|css|wasm)$/iu.test(name) ? releasePath + '/' + name : name;
        this.emitFile({ type: 'asset', fileName, source: readFileSync(file) });
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const release = mode === 'web-release';
  const web = rendererConfig('web', { credentialMode: 'same-origin-cookie', release });
  return release ? mergeConfig(web, { plugins: [hostedPublicAssets()] }) : web;
});
