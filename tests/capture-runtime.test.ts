import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { KnowledgeStore, type AnalysisStatus } from '../apps/capture/src/knowledge-store.js';
import { decodeSelection, KnowledgeIndexer } from '../apps/capture/src/knowledge.js';
import {
  LinuxPlatform,
  capturePlatform,
  MacOSPlatform,
  type CapturePlatform,
  type ScreenshotReceipt,
} from '../apps/capture/src/platform.js';
import { CaptureService } from '../apps/capture/src/service.js';
import { ScreenCaptureEnded } from '../apps/capture/src/screen-session.js';
import { pathToFileURL } from 'node:url';
import { AgentSession } from '../apps/ai/src/agent-session.js';
import { type Conversation } from '../apps/ai/src/conversation.js';
import {
  defaultConfiguration,
  defaultReaderConfiguration,
} from '../apps/capture/src/configuration.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCfcAAAAASUVORK5CYII=',
  'base64',
);
function fixture(t: test.TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'qiyi-capture-node-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Timed out waiting for child process');
}
function executable(directory: string, name: string, source: string) {
  const path = join(directory, `${name}.mjs`);
  writeFileSync(path, `#!${process.execPath}\n` + source);
  chmodSync(path, 0o700);
  return path;
}

test('Node capture store reads existing Swift libraries without rewriting data and validates summary files', (t) => {
  const directory = fixture(t),
    id = randomUUID();
  mkdirSync(join(directory, 'content'));
  writeFileSync(join(directory, 'content', `${id}.txt`), '原文');
  const index = JSON.stringify({
    version: 1,
    entries: {
      [id]: {
        id,
        kind: 'text',
        source: '用户文本',
        createdAt: '2026-11-21T12:00:00Z',
        contentFile: `${id}.txt`,
        mimeType: 'text/plain',
        state: 'ready',
        summary: '旧版概述',
      },
    },
  });
  writeFileSync(join(directory, 'index.json'), index);
  const store = new KnowledgeStore(directory);
  assert.equal(store.text(id), '原文');
  assert.equal(store.summary(id), '旧版概述');
  assert.equal(readFileSync(join(directory, 'index.json'), 'utf8'), index);
  store.setSummary(id, '新概述', 'pi');
  assert.equal(store.summary(id), '新概述');
  rmSync(store.summaryPath(id)!);
  assert.throws(() => store.summary(id));
  assert.throws(() => store.item('../../outside'));
});

test('capture store rejects corrupt indices, invalid images and symlink escapes without replacing originals', (t) => {
  const directory = fixture(t),
    store = new KnowledgeStore(directory);
  const item = store.addText('保存的文本');
  const outside = join(fixture(t), 'outside.txt');
  writeFileSync(outside, '其他资料');
  rmSync(store.contentPath(item.id));
  symlinkSync(outside, join(directory, 'content', item.contentFile));
  assert.throws(() => store.contentPath(item.id), /路径无效/);
  const image = join(directory, 'invalid.png');
  writeFileSync(image, 'not an image');
  assert.throws(() => store.addImage(image), /PNG/);
  writeFileSync(join(directory, 'index.json'), 'broken');
  assert.throws(() => store.addText('new'), /原文件未被覆盖/);
  assert.equal(readFileSync(join(directory, 'index.json'), 'utf8'), 'broken');
});

test('disposable indexing preserves a usable summary when regeneration fails and continues with another item', async (t) => {
  const store = new KnowledgeStore(fixture(t));
  const first = store.addText('原文一'),
    second = store.addText('原文二');
  store.setSummary(first.id, '旧概述', 'pi');
  let created = 0,
    closed = 0;
  const makeWorker = (): Conversation => {
    const fail = created++ === 0;
    return {
      async start() {},
      async respond(prompt) {
        assert.equal(prompt.includeBasePrompt, false);
        if (fail) throw new Error('模型失败');
        return '新概述';
      },
      stop() {},
      async close() {
        closed++;
      },
    };
  };
  const indexer = new KnowledgeIndexer(
    store,
    { ...defaultConfiguration(), provider: 'pi' },
    makeWorker,
    () => {},
  );
  await assert.rejects(indexer.summarize(first.id, true), /模型失败/);
  assert.equal(store.summary(first.id), '旧概述');
  assert.equal(store.item(first.id).analysis?.stage, 'failed');
  assert.equal(store.item(first.id).analysis?.message, '模型失败');
  await indexer.summarize(second.id);
  assert.equal(store.summary(second.id), '新概述');
  assert.equal(created, 2);
  assert.equal(closed, 2);
  indexer.stop();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('image analysis reports real queue positions and stages, and duplicate requests share one worker', async (t) => {
  const directory = fixture(t),
    store = new KnowledgeStore(join(directory, 'library'));
  const image = join(directory, 'image.png');
  writeFileSync(image, png);
  const first = store.addImage(image),
    second = store.addImage(image),
    third = store.addImage(image);
  const started = deferred<void>(),
    reply = deferred<string>();
  const events: { id: string; analysis: AnalysisStatus }[] = [];
  let workers = 0;
  const indexer = new KnowledgeIndexer(
    store,
    defaultConfiguration(),
    () => {
      const number = ++workers;
      return {
        async start() {
          if (number === 1) await started.promise;
        },
        async respond() {
          return number === 1 ? reply.promise : '后续图片概述';
        },
        stop() {},
        async close() {},
      };
    },
    (event, data) => {
      if (event !== 'analysisChanged') return;
      const status = data as { id: string; analysis: AnalysisStatus };
      events.push(status);
      if (status.analysis.stage === 'completed')
        assert.ok(existsSync(store.summaryPath(status.id)!));
    },
  );
  const firstTask = indexer.summarize(first.id);
  assert.equal(indexer.summarize(first.id), firstTask);
  const secondTask = indexer.summarize(second.id),
    thirdTask = indexer.summarize(third.id);
  assert.equal(indexer.analysis(store.item(third.id))?.queuePosition, 3);
  await until(() => store.item(first.id).analysis?.stage === 'starting');
  assert.equal(indexer.analysis(store.item(second.id))?.queuePosition, 1);
  assert.equal(indexer.analysis(store.item(third.id))?.queuePosition, 2);
  started.resolve();
  await until(() => store.item(first.id).analysis?.stage === 'analyzing');
  reply.resolve('第一张图片的概述');
  await Promise.all([firstTask, secondTask, thirdTask]);
  assert.equal(workers, 3);
  assert.deepEqual(
    events.filter((event) => event.id === first.id).map((event) => event.analysis.stage),
    ['queued', 'starting', 'analyzing', 'saving', 'completed'],
  );
  assert.equal(store.summary(first.id), '第一张图片的概述');
  assert.equal(store.item(third.id).analysis?.stage, 'completed');
});

test('interrupted workers cannot overwrite a successful retry and queued work stays interrupted', async (t) => {
  const store = new KnowledgeStore(fixture(t));
  const first = store.addText('第一份原文'),
    second = store.addText('第二份原文');
  store.setSummary(first.id, '可用的旧概述', 'pi');
  const lateReply = deferred<string>();
  const old = new KnowledgeIndexer(
    store,
    defaultConfiguration(),
    () => ({
      async start() {},
      async respond() {
        return lateReply.promise;
      },
      stop() {},
      async close() {},
    }),
    () => {},
  );
  const results = Promise.allSettled([old.summarize(first.id, true), old.summarize(second.id)]);
  await until(() => store.item(first.id).analysis?.stage === 'analyzing');
  old.stop('读图设置已更改');
  assert.equal(store.item(first.id).analysis?.stage, 'interrupted');
  assert.equal(store.item(second.id).analysis?.stage, 'interrupted');
  assert.equal(store.summary(first.id), '可用的旧概述');
  const replacement = new KnowledgeIndexer(
    store,
    defaultConfiguration(),
    () => ({
      async start() {},
      async respond() {
        return '新设置生成的概述';
      },
      stop() {},
      async close() {},
    }),
    () => {},
  );
  await replacement.summarize(first.id, true);
  lateReply.resolve('旧进程迟到的回复');
  assert.ok((await results).every((result) => result.status === 'rejected'));
  assert.equal(store.summary(first.id), '新设置生成的概述');
  assert.equal(store.item(first.id).analysis?.stage, 'completed');
  assert.equal(new KnowledgeStore(store.directory).item(second.id).analysis?.stage, 'interrupted');
});

test('queue overflow records a retryable failure rather than an analysis that will never start', async (t) => {
  const store = new KnowledgeStore(fixture(t));
  const indexer = new KnowledgeIndexer(
    store,
    defaultConfiguration(),
    () => {
      throw new Error('Stopped jobs must not start a worker');
    },
    () => {},
  );
  const tasks = Array.from({ length: 20 }, () => indexer.summarize(store.addText('排队资料').id));
  const results = Promise.allSettled(tasks);
  const overflow = store.addText('超出队列容量的资料');
  await assert.rejects(indexer.summarize(overflow.id), /队列已满/);
  assert.equal(store.item(overflow.id).analysis?.stage, 'failed');
  indexer.stop();
  await results;
});

test('reading plans cannot reference unselected originals, unknown, duplicate or too many sources', () => {
  assert.deepEqual(
    decodeSelection('```json\n{"ids":["a"],"readOriginalIds":[]}\n```', new Set(['a'])),
    { ids: ['a'], readOriginalIds: [] },
  );
  for (const value of [
    { ids: [], readOriginalIds: ['a'] },
    { ids: ['missing'], readOriginalIds: [] },
    { ids: ['a', 'a'], readOriginalIds: [] },
    { ids: ['a', 'b', 'c', 'd', 'e'], readOriginalIds: [] },
  ]) {
    assert.throws(
      () => decodeSelection(JSON.stringify(value), new Set(['a', 'b', 'c', 'd', 'e'])),
      /资料 ID/,
    );
  }
});

test('shared service archives native hotkey receipts without taking a second screenshot', async (t) => {
  const directory = fixture(t);
  const previousPath = process.env.PATH;
  symlinkSync(agentHelper(directory), join(directory, 'codex'));
  process.env.PATH = directory + ':' + previousPath;
  let captures = 0,
    closed = false;
  const receiptPaths: string[] = [];
  const receipt = (): ScreenshotReceipt => {
    const path = join(directory, `${randomUUID()}.png`);
    writeFileSync(path, png);
    receiptPaths.push(path);
    return {
      fileURL: pathToFileURL(path).href,
      appName: 'Native Window',
      capturedAt: new Date().toISOString(),
      byteCount: png.length,
    };
  };
  const platform: CapturePlatform = {
    onShortcut() {},
    onStatusChanged() {},
    onWarning() {},
    async initialize() {},
    async status() {
      return {
        platform: 'Test',
        captureSupported: true,
        captureMode: 'focusedWindow',
        permissionMode: 'none',
        accessibility: false,
        screenCapture: false,
        shortcutRegistered: true,
        shortcutLabel: 'Test key',
        shortcutError: '',
        message: '',
      };
    },
    async requestPermission() {
      return this.status();
    },
    async capture() {
      captures++;
      return receipt();
    },
    async close() {
      closed = true;
    },
  };
  let failSummary = true;
  let failNotification = true;
  const warnings: unknown[] = [];
  const service = new CaptureService(
    directory,
    platform,
    (event, data) => {
      if (event === 'warning') warnings.push(data.message);
      if (
        event === 'analysisChanged' &&
        (data.analysis as AnalysisStatus).stage === 'completed' &&
        failSummary
      ) {
        failSummary = false;
        rmSync(join(directory, 'library', 'summaries', `${data.id}.md`));
      }
      if (event === 'screenshotResult' && data.status === 'failed' && failNotification) {
        failNotification = false;
        throw new Error('fixture notification failure');
      }
    },
    false,
  );
  t.after(async () => {
    await service.close();
    process.env.PATH = previousPath;
  });
  await service.dispatch('initialize');
  await service.dispatch('capture');
  await until(() =>
    warnings.some((warning) => String(warning).includes('fixture notification failure')),
  );
  assert.match(String(warnings[0]), /ENOENT/);
  const firstResult = receiptPaths[0]!.replace(/\.png$/i, '.agent.json');
  assert.equal(JSON.parse(readFileSync(firstResult, 'utf8')).status, 'failed');
  platform.onShortcut(receipt());
  const items = (await service.dispatch('library/list')) as { source: string }[];
  assert.equal(items.length, 2);
  assert.equal(captures, 1);
  assert.equal(items[0]?.source, 'Native Window');
  const store = new KnowledgeStore(join(directory, 'library'));
  await until(() => store.list().every((item) => item.state === 'ready'));
  // Index availability precedes the screenshot receipt's final promise handler.
  // Wait for that public completion artifact before the fixture removes its files.
  await until(() =>
    receiptPaths.slice(1).every((path) => {
      const result = path.replace(/\.png$/i, '.agent.json');
      return existsSync(result) && JSON.parse(readFileSync(result, 'utf8')).status === 'completed';
    }),
  );
  const requests = readFileSync(join(directory, 'trace'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(requests.filter((record) => record.method === 'turn/start').length, 2);
  assert.equal(requests.find((record) => record.method === 'turn/start').params.effort, 'low');
  assert.equal(
    requests.find((record) => record.method === 'thread/start').params.model,
    'gpt-6-luna',
  );
  await service.close();
  assert.equal(closed, true);
});

function linuxHelper(directory: string) {
  writeFileSync(join(directory, 'window'), '11');
  return executable(
    directory,
    'platform',
    `
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url)), args = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify(args) + '\\n');
if (args[0] === 'status') {
  const wayland = fs.existsSync(path.join(root, 'wayland'));
  const gnome = fs.existsSync(path.join(root, 'gnome'));
  console.log(JSON.stringify({ captureSupported: true, captureBackend: wayland ? (gnome ? 'gnome' : 'portal') : 'x11', captureMode: wayland && !gnome && !fs.existsSync(path.join(root, 'active-window')) ? 'interactive' : 'focusedWindow', permissionMode: wayland && !gnome ? 'onCapture' : 'none' }));
}
else if (args[0] === 'focus') console.log(JSON.stringify({ window: fs.readFileSync(path.join(root, 'window'), 'utf8'), appName: 'Editor' }));
else if (args[0] === 'capture') {
  if (fs.existsSync(path.join(root, 'hold'))) { fs.writeFileSync(path.join(root, 'pid'), String(process.pid)); setInterval(() => {}, 1000); }
  else console.log(JSON.stringify({ png: '${png.toString('base64')}', ...(fs.existsSync(path.join(root, 'gnome')) ? { appName: 'GNOME Editor' } : {}) }));
} else if (args[0] === 'watch-shortcut') { console.log(JSON.stringify({ event: 'ready', label: 'Custom shortcut' })); console.log(JSON.stringify({ event: 'shortcut' })); setInterval(() => {}, 1000); }
`,
  );
}

test('Linux captures the synchronously pinned X11 window without Swift and cancels native operations on close', async (t) => {
  const directory = fixture(t),
    platform = new LinuxPlatform(directory, linuxHelper(directory));
  t.after(() => platform.close());
  await platform.initialize(false);
  const capture = platform.capture();
  writeFileSync(join(directory, 'window'), '22');
  await assert.rejects(platform.capture(), /正在截图/);
  const receipt = await capture;
  assert.deepEqual(readFileSync(fileURLToPath(receipt.fileURL)), png);
  const calls = readFileSync(join(directory, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(calls.some((args) => JSON.stringify(args) === '["capture","--window","11"]'));
  writeFileSync(join(directory, 'hold'), '');
  const held = platform.capture();
  void held.catch(() => {});
  await until(() => existsSync(join(directory, 'pid')));
  const pid = Number(readFileSync(join(directory, 'pid'), 'utf8'));
  await platform.close();
  await assert.rejects(held);
  assert.throws(() => process.kill(pid, 0));
});

test('Wayland never queries XWayland focus and shortcut events reflect actual registration', async (t) => {
  const directory = fixture(t),
    platform = new LinuxPlatform(directory, linuxHelper(directory));
  t.after(() => platform.close());
  writeFileSync(join(directory, 'wayland'), '');
  let activations = 0;
  platform.onShortcut = () => {
    activations++;
  };
  await platform.initialize(true);
  await until(() => activations === 1);
  assert.equal((await platform.status()).shortcutLabel, 'Custom shortcut');
  await platform.capture();
  assert.ok(!readFileSync(join(directory, 'calls'), 'utf8').includes('"focus"'));
  await platform.close();
  assert.equal((await platform.status()).shortcutRegistered, false);
});

test('Wayland captures the active window through the portal without querying X11 focus', async (t) => {
  const directory = fixture(t),
    platform = new LinuxPlatform(directory, linuxHelper(directory));
  t.after(() => platform.close());
  writeFileSync(join(directory, 'wayland'), '');
  writeFileSync(join(directory, 'active-window'), '');
  await platform.initialize(false);
  assert.equal((await platform.status()).captureMode, 'focusedWindow');
  const receipt = await platform.capture();
  assert.equal(receipt.appName, '活动窗口');
  assert.deepEqual(readFileSync(fileURLToPath(receipt.fileURL)), png);
  const calls = readFileSync(join(directory, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(calls, [['status'], ['status'], ['capture', '--desktop']]);
});

test('GNOME plugin changes refresh capabilities and preserve the native application name', async (t) => {
  const directory = fixture(t),
    platform = new LinuxPlatform(directory, linuxHelper(directory));
  t.after(() => platform.close());
  writeFileSync(join(directory, 'wayland'), '');
  await platform.initialize(false);
  assert.equal((await platform.status()).captureMode, 'interactive');
  writeFileSync(join(directory, 'gnome'), '');
  assert.equal((await platform.status()).captureMode, 'focusedWindow');
  const receipt = await platform.capture();
  assert.equal(receipt.appName, 'GNOME Editor');
  assert.deepEqual(readFileSync(fileURLToPath(receipt.fileURL)), png);
  rmSync(join(directory, 'gnome'));
  assert.equal((await platform.status()).captureMode, 'interactive');
  const calls = readFileSync(join(directory, 'calls'), 'utf8');
  assert.ok(calls.includes('["capture","--desktop"]'));
  assert.ok(!calls.includes('"focus"'));
});

function agentHelper(directory: string) {
  return executable(
    directory,
    'agent',
    `
import readline from 'node:readline'; import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url)); const provider = process.argv[2];
const emit = value => console.log(JSON.stringify(value)); const reply = (record, result) => emit({ jsonrpc: '2.0', id: record.id, result });
function finish(text) { emit({ method: 'item/completed', params: { threadId: 'thread', item: { type: 'agentMessage', text: 'commentary' } } }); emit({ method: 'item/completed', params: { threadId: 'thread', item: { type: 'agentMessage', text } } }); emit({ method: 'turn/completed', params: { threadId: 'thread', turn: { status: 'completed' } } }); }
for await (const line of readline.createInterface({ input: process.stdin })) {
  const record = JSON.parse(line); fs.appendFileSync(path.join(root, 'trace'), JSON.stringify(record) + '\\n');
  if (record.method === 'initialize') reply(record, { agentCapabilities: { promptCapabilities: { image: !process.argv.includes('text-only') } } });
  else if (record.method === 'thread/start') reply(record, { thread: { id: 'thread', ephemeral: !process.argv.includes('persistent') } });
  else if (record.method === 'session/new') reply(record, { sessionId: 'session' });
  else if (record.method === 'turn/start') { reply(record, {}); if (record.params.input[0].text.includes('approval')) emit({ id: 'approval-id', method: 'item/commandExecution/requestApproval', params: { threadId: 'thread', itemId: 'operation' } }); else finish('ANSWER'); }
  else if (record.id === 'approval-id') finish('decision:' + record.result.decision);
  else if (record.method === 'session/prompt') { emit({ method: 'session/update', params: { sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ANSWER' } } } }); reply(record, { stopReason: 'end_turn' }); }
}
`,
  );
}

test('Codex sessions require ephemeral confirmation, apply base prompt once and scope reasoning effort', async (t) => {
  const directory = fixture(t),
    helper = agentHelper(directory);
  const session = new AgentSession(
    {
      ...defaultReaderConfiguration(),
      provider: 'codex',
      executable: helper,
      arguments: ['codex'],
      basePrompt: 'BASE',
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
    },
    directory,
  );
  t.after(() => session.close());
  await session.start();
  assert.equal(await session.respond({ text: 'first' }), 'ANSWER');
  assert.equal(await session.respond({ text: 'second' }), 'ANSWER');
  const trace = readFileSync(join(directory, 'trace'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(trace.find((record) => record.method === 'thread/start').params.ephemeral, true);
  assert.equal(trace.find((record) => record.method === 'thread/start').params.model, 'gpt-6-luna');
  const turns = trace.filter((record) => record.method === 'turn/start');
  assert.equal(turns[0].params.input[0].text, 'BASE\n\nfirst');
  assert.equal(turns[1].params.input[0].text, 'second');
  assert.equal(turns[0].params.effort, 'high');
  assert.equal(turns[0].params.model, 'gpt-6-luna');
  const persistent = new AgentSession(
    { provider: 'codex', executable: helper, arguments: ['codex', 'persistent'], basePrompt: '' },
    directory,
  );
  t.after(() => persistent.close());
  await assert.rejects(persistent.start(), /临时会话/);
});

test('Codex approval waits for the exact user choice and text-only dsh rejects images', async (t) => {
  const directory = fixture(t),
    helper = agentHelper(directory);
  const codex = new AgentSession(
    { provider: 'codex', executable: helper, arguments: ['codex'], basePrompt: '' },
    directory,
  );
  t.after(() => codex.close());
  let answer: ((value: { kind: 'choice'; value: string }) => void) | undefined;
  codex.onInteraction = (request, respond) => {
    assert.deepEqual(
      request.choices.map((choice) => choice.id),
      ['accept', 'decline'],
    );
    answer = respond;
  };
  await codex.start();
  let complete = false;
  const result = codex.respond({ text: 'approval' }).then((value) => {
    complete = true;
    return value;
  });
  await until(() => !!answer);
  assert.equal(complete, false);
  answer!({ kind: 'choice', value: 'decline' });
  assert.equal(await result, 'decision:decline');
  const dsh = new AgentSession(
    { provider: 'dsh', executable: helper, arguments: ['dsh', 'text-only'], basePrompt: '' },
    directory,
  );
  t.after(() => dsh.close());
  await dsh.start();
  assert.equal(await dsh.respond({ text: 'hello' }), 'ANSWER');
  await assert.rejects(
    dsh.respond({ text: 'image', images: [{ path: '/missing.png', mimeType: 'image/png' }] }),
    /不支持图片/,
  );
});

test('macOS platform bridge uses only native RPC and forwards shortcut requests', async (t) => {
  const directory = fixture(t);
  const helper = executable(
    directory,
    'mac-native',
    `
import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
 const r = JSON.parse(line);
 const result = r.method === 'permissions/status' ? { platform: 'macOS', captureSupported: true } : {};
 console.log(JSON.stringify({ id: r.id, result }));
 if (r.method === 'initialize') console.log(JSON.stringify({ event: 'captureRequested', data: {} }));
}
`,
  );
  const platform = new MacOSPlatform(directory, helper);
  t.after(() => platform.close());
  let shortcuts = 0;
  platform.onShortcut = () => {
    shortcuts++;
  };
  await platform.initialize(true);
  await until(() => shortcuts === 1);
  assert.equal((await platform.status()).platform, 'macOS');
});

test('platform selection refuses native capabilities without launching a Linux helper', async (t) => {
  const directory = fixture(t);
  const paths = { linuxHelper: join(directory, 'linux'), nativeHelper: join(directory, 'native') };
  assert.ok(capturePlatform('linux', directory, paths) instanceof LinuxPlatform);
  assert.ok(capturePlatform('darwin', directory, paths) instanceof MacOSPlatform);
  const fallback = capturePlatform('win32', directory, paths);
  await fallback.initialize(true);
  const result = await fallback.status();
  assert.equal(result.platform, 'Windows');
  assert.equal(result.captureSupported, false);
  assert.equal(result.shortcutRegistered, false);
  assert.equal(fallback.openScreen, undefined);
  await assert.rejects(fallback.capture(), /Windows.*未提供/);
});

test('macOS screen helper stops an in-flight native frame without closing shortcut RPC', async (t) => {
  const directory = fixture(t);
  const helper = executable(
    directory,
    'native-screen',
    `
import fs from 'node:fs';
import readline from 'node:readline';
const mode = process.argv.includes('--no-hotkey') ? 'screen' : 'primary';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const r = JSON.parse(line);
  const send = (value) => console.log(JSON.stringify({ id: r.id, ...value }));
  if (r.method === 'screen/frame') {
    fs.appendFileSync('trace', 'frame\\n');
    if (fs.existsSync('blocked')) {
      await new Promise((resolve) => setTimeout(resolve, 30000));
      send({ result: { png: '${png.toString('base64')}' } });
    } else if (fs.existsSync('revoked')) send({ error: { message: '权限被撤回' } });
    else send({ result: { png: '${png.toString('base64')}' } });
  } else if (r.method === 'permissions/status') {
    if (mode === 'screen' && fs.existsSync('probe-failed')) {
      send({ error: { message: '权限查询失败' } });
      continue;
    }
    send({ result: { platform: 'macOS', screenCapture: !fs.existsSync('revoked') } });
  } else if (r.method === 'initialize' && mode === 'screen' && fs.existsSync('broken')) {
    send({ error: { message: '初始化失败' } });
  } else send({ result: {} });
}
`,
  );
  const platform = new MacOSPlatform(directory, helper);
  t.after(() => platform.close());
  await platform.initialize(true);
  writeFileSync(join(directory, 'blocked'), '');
  const screen = platform.openScreen();
  const pending = assert.rejects(screen.capture(new AbortController().signal), /停止/);
  await until(() => existsSync(join(directory, 'trace')));
  const stopping = performance.now();
  await screen.close();
  await pending;
  assert.ok(performance.now() - stopping < 2000);
  assert.equal((await platform.status()).platform, 'macOS');
  rmSync(join(directory, 'blocked'));
  const restarted = platform.openScreen();
  assert.deepEqual(await restarted.capture(new AbortController().signal), { png });
  writeFileSync(join(directory, 'revoked'), '');
  await assert.rejects(restarted.capture(new AbortController().signal), ScreenCaptureEnded);
  writeFileSync(join(directory, 'probe-failed'), '');
  await assert.rejects(restarted.capture(new AbortController().signal), /权限被撤回/);
  await restarted.close();
  writeFileSync(join(directory, 'broken'), '');
  const broken = platform.openScreen();
  await assert.rejects(broken.capture(new AbortController().signal), /初始化失败/);
  await assert.rejects(broken.capture(new AbortController().signal), /初始化失败/);
  await broken.close();
  assert.equal((await platform.status()).platform, 'macOS');
});

test('a stop issued while platform initialization is pending cancels screen startup', async (t) => {
  const directory = fixture(t);
  const ready = Promise.withResolvers<void>();
  let opens = 0;
  const platform: CapturePlatform = {
    onShortcut() {},
    onStatusChanged() {},
    onWarning() {},
    initialize: () => ready.promise,
    async status() {
      assert.fail('fixture does not request status');
    },
    async requestPermission() {
      assert.fail('fixture does not request permissions');
    },
    async capture() {
      assert.fail('fixture does not request capture');
    },
    openScreen() {
      opens++;
      throw new Error('failed open');
    },
    async close() {},
  };
  const service = new CaptureService(directory, platform, () => {}, false);
  try {
    const start = service.dispatch('screen/start', { context: 'direct' });
    const cancelled = assert.rejects(start, /已停止/);
    await service.dispatch('screen/stop');
    await cancelled;
    assert.equal(opens, 0);
    const retry = service.dispatch('screen/start', { context: 'direct' });
    assert.equal(opens, 0);
    ready.resolve();
    await assert.rejects(retry, /failed open/);
    assert.equal(opens, 1);
  } finally {
    ready.resolve();
    await service.close();
  }
});
