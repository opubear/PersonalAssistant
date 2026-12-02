import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinuxPlatform, type ScreenshotReceipt } from '../apps/capture/src/platform.js';
import { JsonlProcess } from '../apps/shared/src/jsonl-process.js';
import { AgentSession } from '../apps/ai/src/agent-session.js';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCfcAAAAASUVORK5CYII=';
function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function program(root: string, name: string, source: string) {
  const path = join(root, name + '.mjs');
  writeFileSync(path, `#!${process.execPath}\n${source}`);
  chmodSync(path, 0o700);
  return path;
}
async function until(check: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < end, 'Timed out waiting for isolated fixture');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('X11 hotkey uses the target supplied before the Node round trip', async (t) => {
  const root = fixture(t);
  const helper = program(
    root,
    'desktop',
    `
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url)), args = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify(args) + '\\n');
if (args[0] === 'status') console.log(JSON.stringify({captureSupported: true, captureMode: 'focusedWindow', captureBackend: 'x11'}));
else if (args[0] === 'focus') console.log(JSON.stringify({window: '22', appName: 'Later window'}));
else if (args[0] === 'capture') console.log(JSON.stringify({png: '${png}'}));
else if (args[0] === 'watch-shortcut') {
 console.log(JSON.stringify({event: 'ready'}));
 console.log(JSON.stringify({event: 'shortcut', window: '11', appName: 'Original window'}));
 setInterval(() => {}, 1000);
}`,
  );
  const platform = new LinuxPlatform(root, helper);
  t.after(() => platform.close());
  let receipt: ScreenshotReceipt | undefined;
  platform.onShortcut = (result) => {
    receipt = result;
  };
  await platform.initialize(true);
  await until(() => !!receipt);
  assert.equal(receipt!.appName, 'Original window');
  assert.deepEqual(readFileSync(fileURLToPath(receipt!.fileURL)), Buffer.from(png, 'base64'));
  const calls = readFileSync(join(root, 'calls'), 'utf8');
  assert.ok(calls.includes('["capture","--window","11"]'));
  assert.ok(!calls.includes('"focus"'));
});

function running(pid: number) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return !/^\s*Z\b/.test(stat.slice(stat.lastIndexOf(')') + 1));
    }
    return true;
  } catch {
    return false;
  }
}

for (const exitsEarly of [false, true]) {
  test(
    `managed process cleanup kills descendants when the wrapper ${exitsEarly ? 'exits early' : 'stays running'}`,
    { skip: process.platform === 'win32' },
    async (t) => {
      const root = fixture(t);
      const descendant = program(
        root,
        'descendant',
        `
import fs from 'node:fs';
process.on('SIGTERM', () => {});
fs.writeFileSync(${JSON.stringify(join(root, 'ready'))}, String(process.pid));
setTimeout(() => process.exit(0), 15000);
`,
      );
      const wrapper = program(
        root,
        'wrapper',
        `
import {spawn} from 'node:child_process'; import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(join(root, 'wrapper-pid'))}, String(process.pid));
spawn(process.execPath, [${JSON.stringify(descendant)}], {stdio: ['ignore', 'inherit', 'inherit']});
const timer = setInterval(() => {
 if (${exitsEarly} && fs.existsSync(${JSON.stringify(join(root, 'ready'))})) process.exit(0);
}, 10);
setTimeout(() => process.exit(0), 15000);
`,
      );
      const child = new JsonlProcess(wrapper, [], root);
      t.after(async () => {
        if (existsSync(join(root, 'wrapper-pid'))) {
          try {
            process.kill(-Number(readFileSync(join(root, 'wrapper-pid'), 'utf8')), 'SIGKILL');
          } catch {}
        }
        await child.close();
      });
      await until(() => existsSync(join(root, 'ready')));
      const pid = Number(readFileSync(join(root, 'ready'), 'utf8'));
      const start = Date.now();
      if (exitsEarly) await child.ended;
      else await child.close();
      await until(() => !running(pid));
      assert.ok(
        Date.now() - start < 4500,
        'Closing must not wait for the descendant to exit on its own',
      );
    },
  );
}

for (const capability of ['image', 'text', 'missing']) {
  test(`Pi ${capability} capability is enforced before sending image prompts`, async (t) => {
    const root = fixture(t);
    const helper = program(
      root,
      'pi',
      `
import fs from 'node:fs'; import readline from 'node:readline';
const model = ${capability === 'missing' ? 'undefined' : JSON.stringify({ input: capability === 'image' ? ['text', 'image'] : ['text'] })};
for await (const line of readline.createInterface({input: process.stdin})) {
 const r = JSON.parse(line);
 if (r.type === 'get_state') console.log(JSON.stringify({type: 'response', id: r.id, success: true, data: {model}}));
 if (r.type === 'prompt') {
  fs.appendFileSync(${JSON.stringify(join(root, 'prompts'))}, JSON.stringify(r) + '\\n');
  console.log(JSON.stringify({type: 'response', id: r.id, success: true, data: {disposition: 'started'}}));
  console.log(JSON.stringify({type: 'message_end', message: {role: 'assistant', content: [{type: 'text', text: 'ANSWER'}]}}));
  console.log(JSON.stringify({type: 'agent_settled'}));
 }
}`,
    );
    const session = new AgentSession(
      { provider: 'pi', executable: helper, arguments: [], basePrompt: '' },
      root,
    );
    t.after(() => session.close());
    await session.start();
    const image = join(root, 'image.png');
    writeFileSync(image, Buffer.from(png, 'base64'));
    const prompt = { text: 'read this image', images: [{ path: image, mimeType: 'image/png' }] };
    if (capability === 'image') assert.equal(await session.respond(prompt), 'ANSWER');
    else {
      await assert.rejects(session.respond(prompt), /不支持图片/);
      assert.equal(existsSync(join(root, 'prompts')), false);
    }
    assert.equal(await session.respond({ text: 'text-only question' }), 'ANSWER');
  });
}

test('desktop overload returns an error carrying the rejected request ID', async (t) => {
  const root = fixture(t);
  const backend = program(
    root,
    'capture',
    `process.stdin.resume(); setTimeout(() => process.exit(0), 15000);`,
  );
  const child = spawn(
    process.execPath,
    [
      '--conditions=qiyi-source',
      '--import',
      import.meta.resolve('tsx'),
      resolve('apps/desktop/src/main.ts'),
      '--directory',
      root,
      '--capture-backend',
      backend,
    ],
    { stdio: 'pipe' },
  );
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  t.after(async () => {
    child.stdin.end();
    await closed;
  });
  let output = '',
    diagnostics = '';
  child.stdout.on('data', (data) => {
    output += data.toString();
  });
  child.stderr.on('data', (data) => {
    diagnostics += data.toString();
  });
  for (let id = 1; id <= 65; ++id)
    child.stdin.write(
      JSON.stringify({ id: String(id), method: 'permissions/status', params: {} }) + '\n',
    );
  await until(() => output.includes('"id":"65"') || child.exitCode !== null);
  assert.equal(child.exitCode, null, diagnostics);
  const rejected = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((record) => record.id === '65');
  assert.match(rejected.error.message, /等待请求过多/);
});
