import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const destination = process.argv[2];
if (!destination) throw new Error('需要桌面运行时目标目录。');
const runtime = resolve(destination);
await mkdir(runtime, { recursive: true });
await Promise.all(
  [
    'main.js',
    'capture-service.js',
    'screen-worker.js',
    'api-conversation-worker.js',
    'screen-frame-mcp.mjs',
    'pi-screen-mcp.mjs',
    'inline-agent-images.mjs',
  ].map((file) => copyFile(join(root, 'dist/desktop', file), join(runtime, file))),
);

const packages = new Set();
async function copyPackage(name, sourceModules, destinationModules) {
  const destinationPackage = join(destinationModules, name);
  if (packages.has(destinationPackage)) return;
  packages.add(destinationPackage);
  const sourcePackage = join(sourceModules, name);
  const manifest = JSON.parse(await readFile(join(sourcePackage, 'package.json'), 'utf8'));
  await cp(sourcePackage, destinationPackage, { recursive: true, dereference: true });
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    const nestedModules = join(sourcePackage, 'node_modules');
    try {
      await readFile(join(nestedModules, dependency, 'package.json'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await copyPackage(dependency, join(root, 'node_modules'), join(runtime, 'node_modules'));
      continue;
    }
    await copyPackage(dependency, nestedModules, join(destinationPackage, 'node_modules'));
  }
}
for (const name of ['zod', 'pngjs', '@echogarden/fvad-wasm'])
  await copyPackage(name, join(root, 'node_modules'), join(runtime, 'node_modules'));
await writeFile(join(runtime, 'package.json'), '{"type":"module"}\n');
