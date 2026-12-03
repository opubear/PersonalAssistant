import { build } from 'esbuild';
import { build as buildWeb } from 'vite';
import { buildPackages } from './build-packages.mjs';
import { copyFile, rm } from 'node:fs/promises';

await buildPackages();
// Remove retired entry points as well as rebuilding current ones.
await rm(new URL('../dist/', import.meta.url), { recursive: true, force: true });

await build({
  entryPoints: {
    'server/main': 'apps/server/src/main.ts',
    'server/gateway': 'apps/server/src/gateway.ts',
    'bridge/main': 'apps/bridge/src/main.ts',
    'daemon/main': 'apps/daemon/src/main.ts',
    'desktop/main': 'apps/desktop/src/main.ts',
    'server/configure-codex': 'apps/server/src/mcp/configure-codex.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  conditions: ['qiyi-source'],
  external: [
    'fastify',
    '@fastify/static',
    'dotenv',
    'zod',
    'pngjs',
    '@modelcontextprotocol/server',
    '@echogarden/fvad-wasm',
  ],
  sourcemap: true,
});
// The desktop app ships its MCP runtime alongside the capture service, including
// the stdio client's CommonJS process launcher. No global MCP installation is needed.
const desktopRuntime = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['zod', 'pngjs', '@echogarden/fvad-wasm'],
  banner: {
    js: "import { createRequire as qiyiCreateRequire } from 'node:module'; const require = qiyiCreateRequire(import.meta.url);",
  },
  sourcemap: true,
};
await Promise.all([
  build({
    ...desktopRuntime,
    entryPoints: ['apps/capture/src/main.ts'],
    outfile: 'dist/desktop/capture-service.js',
  }),
  build({
    ...desktopRuntime,
    entryPoints: ['apps/capture/src/screen-frame-mcp.mjs'],
    outfile: 'dist/desktop/screen-frame-mcp.mjs',
  }),
]);
await copyFile('apps/ai/src/pi-screen-mcp.mjs', 'dist/desktop/pi-screen-mcp.mjs');
await buildWeb({ configFile: 'apps/web/vite.config.ts' });
