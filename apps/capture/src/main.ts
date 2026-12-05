import { parseArgs } from 'node:util';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CaptureService } from './service.js';
import { capturePlatform } from './platform.js';
import { messageOf } from './files.js';
import { reclaimScreenTemporaryDirectories } from './screen-temporary.js';

process.umask(0o077);
const { values } = parseArgs({
  options: {
    directory: { type: 'string' },
    'no-hotkey': { type: 'boolean', default: false },
    help: { type: 'boolean' },
    'platform-helper': { type: 'string' },
    'native-backend': { type: 'string' },
  },
});
if (values.help) {
  console.log(
    'qiyi-capture-service --directory <directory> [--no-hotkey]\nJSONL requests on stdin; replies/events on stdout.',
  );
  process.exit(0);
}
if (!values.directory) throw new Error('需要 --directory。');
const directory = resolve(values.directory);
mkdirSync(directory, { recursive: true, mode: 0o700 });
reclaimScreenTemporaryDirectories();
if (process.platform !== 'win32' && Buffer.byteLength(tmpdir()) > 75)
  reclaimScreenTemporaryDirectories('/tmp');
const platform = capturePlatform(process.platform, directory, {
  nativeHelper: resolve(
    values['native-backend'] ?? join(dirname(process.argv[1]!), 'qiyi-native-service'),
  ),
  linuxHelper: resolve(
    values['platform-helper'] ??
      process.env.QIYI_LINUX_PLATFORM_HELPER ??
      join(dirname(fileURLToPath(import.meta.url)), '../../.local/qt/qiyi-linux-platform'),
  ),
});
function emit(record: unknown) {
  process.stdout.write(JSON.stringify(record) + '\n');
}
const service = new CaptureService(
  directory,
  platform,
  (event, data) => emit({ event, data }),
  !values['no-hotkey'],
);
let closing: Promise<void> | undefined;
function shutdown() {
  if (closing) return closing;
  process.stdin.pause();
  closing = service.close().then(() => {
    process.stdout.end(() => process.exit(0));
  });
  return closing;
}
const schema = z.object({
  id: z.string().min(1),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).default({}),
});
const active = new Set<string>();
let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  let index: number;
  while ((index = buffer.indexOf(10)) >= 0) {
    const line = buffer.subarray(0, index);
    buffer = buffer.subarray(index + 1);
    if (closing) return;
    try {
      if (line.length > 2 * 1024 * 1024) throw new Error('请求过大。');
      const request = schema.parse(JSON.parse(line.toString('utf8')));
      if (request.method === 'shutdown') {
        emit({ id: request.id, result: {} });
        void shutdown();
        return;
      }
      if (active.has(request.id) || active.size >= 64) {
        emit({ id: request.id, error: { message: '重复请求或等待请求过多。' } });
        continue;
      }
      active.add(request.id);
      void service
        .dispatch(request.method, request.params)
        .then(
          (result) => emit({ id: request.id, result }),
          (error) => emit({ id: request.id, error: { message: messageOf(error) } }),
        )
        .finally(() => active.delete(request.id));
    } catch (error) {
      emit({ event: 'warning', data: { message: messageOf(error) } });
    }
  }
  if (buffer.length > 2 * 1024 * 1024) void shutdown();
});
process.stdin.on('end', () => {
  void shutdown();
});
process.stdin.on('error', () => {
  void shutdown();
});
process.stdout.on('error', () => {
  void service.close().finally(() => process.exit(0));
});
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void shutdown();
  });
