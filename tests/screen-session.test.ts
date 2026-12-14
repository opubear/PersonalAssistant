import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ApiConversation } from '../apps/ai/src/api-conversation.js';
import { ScreenMcpScope } from '../apps/capture/src/screen-mcp.js';
import { ScreenInputGallery } from '../apps/capture/src/screen-inputs.js';
import { PNG } from 'pngjs';
import type { AgentPrompt, ManagedConversation } from '../apps/ai/src/conversation.js';
import { frameComparisons, sampleScreen } from '../apps/capture/src/screen-comparison.js';
import {
  directScreenContext,
  ScreenConversationHarness,
  ScreenTurn,
  SummaryScreenContext,
} from '../apps/capture/src/screen-conversation.js';
import { screenOptions, ScreenSession } from '../apps/capture/src/screen-session.js';

function png(width = 64, height = 48, patch = 0, color = 0) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = x < patch && y < patch ? 255 : color;
      data[offset + 3] = 255;
    }
  return PNG.sync.write({ width, height, data });
}

function agent(
  respond: (prompt: AgentPrompt) => Promise<string>,
  supportsImages = true,
): ManagedConversation {
  return {
    provider: 'test',
    supportsImages,
    async start() {},
    respond,
    stop() {},
    async close() {},
  };
}

test('screen comparison filters noise, distinguishes localized changes, and accepts resized screens', () => {
  const baseline = sampleScreen(png());
  const corner = sampleScreen(png(64, 48, 7));
  assert.equal(frameComparisons.balanced(baseline, corner), false);
  assert.equal(frameComparisons.sensitive(baseline, corner), true);
  assert.equal(frameComparisons.balanced(baseline, sampleScreen(png(64, 48, 0, 23))), false);
  assert.equal(frameComparisons.balanced(baseline, sampleScreen(png(64, 48, 15))), true);
  assert.equal(frameComparisons.balanced(baseline, sampleScreen(png(48, 64))), true);
  assert.throws(() => sampleScreen(Buffer.from('invalid')));
  assert.deepEqual(screenOptions.parse({}), {
    intervalMs: 1000,
    comparison: 'balanced',
    context: 'summary',
    fullFrameInterval: 5,
  });
  assert.throws(() => screenOptions.parse({ intervalMs: 0 }));
  assert.throws(() => screenOptions.parse({ comparison: 'unknown' }));
  for (const fullFrameInterval of [0, 1.5, 101])
    assert.throws(() => screenOptions.parse({ context: 'incremental', fullFrameInterval }));
});

test('sampling compares accepted frames, never overlaps, and continues during a pinned model turn', async (t) => {
  const originals = [0, 0, 15, 30, 249, 1, 249, 1, 249].map((color) => png(16, 16, 0, color));
  const ids: number[] = [];
  const timings: Record<string, unknown>[] = [];
  let captures = 0,
    active = 0;
  t.mock.method(performance, 'now', () => captures * 1000);
  const submitted = Promise.withResolvers<AgentPrompt>();
  const release = Promise.withResolvers<string>();
  const uploads: { event: string; data: Record<string, unknown> }[] = [];
  const gallery = new ScreenInputGallery(
    (event, data) => uploads.push({ event, data }),
    (error) => assert.fail(String(error)),
  );
  const session = new ScreenSession(
    'one',
    { ...screenOptions.parse({ context: 'direct' }), intervalMs: 15 },
    {
      async capture() {
        assert.equal(++active, 1);
        await delay(2);
        active--;
        const index = captures++;
        if (index === 1) return { comparisonMs: 2.5 }; // Native duplicate, no PNG.
        return {
          png: originals[Math.min(index, originals.length - 1)]!,
          comparisonMs: index === 0 ? undefined : 0.5,
        };
      },
      async close() {},
    },
    agent(async (prompt) => {
      prompt.onImageInput?.({ type: 'attachments', count: 1 });
      submitted.resolve(prompt);
      return release.promise;
    }),
    directScreenContext,
    (name, data) => {
      if (name === 'screenFrame') ids.push(Number(data.id));
      if (name === 'screenTiming') timings.push(data);
    },
    gallery,
  );
  t.after(() => {
    release.resolve('done');
    return session.stop();
  });
  await session.start();
  assert.deepEqual(ids, [1]);
  assert.equal(uploads.length, 0);
  const answer = session.ask('what is on the initial screen?');
  assert.throws(() => session.ask('another turn'), /上一条/);
  const deadline = AbortSignal.timeout(5000);
  while (captures < 9 || ids.length < 7) await delay(5, undefined, { signal: deadline });
  assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(
    timings.slice(0, 4).map((entry) => entry.frameId),
    [1, undefined, undefined, 2],
  );
  assert.deepEqual(
    timings.slice(0, 5).map((entry) => entry.intervalMs),
    [undefined, undefined, undefined, 3000, 1000],
  );
  assert.equal(timings[0]!.comparisonMs, undefined);
  assert.equal(timings[1]!.comparisonMs, 2.5);
  assert.ok(Number(timings[2]!.comparisonMs) > 0.5);
  assert.ok(timings.every((entry) => entry.sessionId === 'one' && entry.kind === 'sample'));
  const prompt = await submitted.promise;
  assert.equal(prompt.images?.length, 1);
  const path = prompt.images![0]!.path;
  assert.deepEqual(readFileSync(path), originals[0]);
  assert.deepEqual(
    uploads.map(({ event }) => event),
    ['screenInput'],
  );
  const preview = uploads[0]!.data;
  assert.equal(preview.source, 'direct');
  assert.equal(preview.question, 'what is on the initial screen?');
  const [shown] = preview.images as [{ frameId: number; path: string }];
  assert.equal(shown.frameId, 1);
  assert.deepEqual(readFileSync(shown.path), originals[0]);
  release.resolve('done');
  assert.deepEqual(await answer, { response: 'done', frameIds: [1] });
  assert.ok(!existsSync(path));
  assert.deepEqual(uploads[1], {
    event: 'screenInputResult',
    data: { inputId: preview.inputId, description: 'done' },
  });
  assert.ok(existsSync(shown.path));
  await session.stop();
  assert.ok(!existsSync(shown.path));
  const stopped = captures;
  await delay(40);
  assert.equal(captures, stopped);
});

test('stopping during the first capture discards even a late platform result', async () => {
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Buffer>();
  let published = 0;
  const session = new ScreenSession(
    'cancelled',
    screenOptions.parse({}),
    {
      async capture() {
        entered.resolve();
        return { png: await late.promise };
      },
      async close() {},
    },
    agent(async () => ''),
    directScreenContext,
    (name) => {
      if (name === 'screenFrame') published++;
    },
  );
  const start = session.start();
  await entered.promise;
  await session.stop();
  late.resolve(png());
  await assert.rejects(start, /停止/);
  assert.equal(published, 0);
  assert.equal(session.status().state, 'stopped');
});

test('a slow reader prefetches changed frames, drops evicted work and shares an in-flight summary with a question', async () => {
  const frames = Array.from({ length: 7 }, (_, i) => ({
    id: i + 1,
    capturedAt: 'now',
    png: png(16, 16, i),
  }));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reads: number[] = [];
  const paths: string[] = [];
  const context = new SummaryScreenContext(() =>
    agent(async (request) => {
      const path = request.images![0]!.path;
      paths.push(path);
      const id = Number(/frame-(\d+)\.png$/.exec(path)![1]);
      reads.push(id);
      if (id === 1) {
        started.resolve();
        await release.promise;
      }
      return 'screen-' + id;
    }),
  );
  const signal = new AbortController().signal;
  const background = context.observe(frames.slice(0, 1), signal);
  await started.promise;
  for (let end = 2; end <= 7; end++)
    void context.observe(frames.slice(Math.max(0, end - 4), end), signal);
  const chat = agent(async () => '', false);
  const question = context.prepare(new ScreenTurn('first?', [frames[0]!], '', signal), chat);
  release.resolve();
  const { text, images } = await question;
  await background;
  assert.match(text, /screen-1/);
  assert.doesNotMatch(text, /MCP/);
  assert.deepEqual(images, []);
  assert.deepEqual(reads, [1, 7, 6, 5, 4]);
  assert.ok(paths.every((path) => !existsSync(path)));
});

test('a summary-only turn uses the main model once and exposes pinned originals through standard MCP only during the turn', async (t) => {
  const mcp = new ScreenMcpScope();
  t.after(() => mcp.close());
  const directory = await mkdtemp(join(mcp.directory, 'turn-'));
  const frames = [1, 2].map((id) => ({ id, capturedAt: String(id), png: png(16, 16, id) }));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport(mcp.server));
  t.after(() => client.close());
  const inventory = await client.listTools();
  assert.deepEqual(
    inventory.tools.map((tool) => tool.name),
    ['read_screen_frame'],
  );
  const read = (id: number) => client.callTool({ name: 'read_screen_frame', arguments: { id } });
  assert.equal((await read(1)).isError, true);
  let reads = 0,
    answers = 0;
  const context = new SummaryScreenContext(() =>
    agent(async (prompt) => {
      assert.equal(prompt.images?.length, 1);
      return 'summary-' + ++reads;
    }),
  );
  const controller = new AbortController();
  const turn = new ScreenTurn('question', frames, directory, controller.signal);
  const chat = agent(async (prompt) => {
    assert.match(prompt.text, /summary-1/);
    assert.equal(prompt.responseFormat, undefined);
    assert.deepEqual(prompt.images, []);
    assert.deepEqual(await readdir(directory), []);
    answers++;
    if (answers === 2) {
      const result = await read(2);
      assert.deepEqual(result.content, [
        { type: 'image', mimeType: 'image/png', data: frames[1]!.png.toString('base64') },
      ]);
      assert.equal((await read(999)).isError, true);
      controller.abort();
      assert.equal((await read(1)).isError, true);
    }
    return 'answer';
  });
  const harness = new ScreenConversationHarness(chat, context);
  assert.equal(await harness.answer(turn, mcp), 'answer');
  assert.equal((await read(1)).isError, true);
  await assert.rejects(harness.answer(turn, mcp), { name: 'AbortError' });
  assert.equal(reads, 2);
  assert.equal(answers, 2);
});

test('API main chat can answer summaries directly or request a specific image via MCP function calling', async (t) => {
  const scope = new ScreenMcpScope();
  t.after(() => scope.close());
  let round = 0;
  const original = png(32, 24);
  const api = new ApiConversation(
    'openai',
    'base',
    'test',
    { OPENAI_API_KEY: 'fixture' },
    async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.tools[0].function.name, 'read_screen_frame');
      assert.equal(request.messages[0].role, 'system');
      round++;
      if (round <= 2) {
        assert.match(request.messages.at(-1).content, /screen summary/);
        assert.doesNotMatch(JSON.stringify(request), /data:image|frame-1.png/);
      }
      if (round === 2)
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                tool_calls: [
                  {
                    id: 'call-one',
                    type: 'function',
                    function: { name: 'read_screen_frame', arguments: '{"id":1}' },
                  },
                ],
              },
            },
          ],
        });
      if (round === 3) {
        assert.equal(request.messages.at(-2).tool_call_id, 'call-one');
        const attachment = request.messages
          .at(-1)
          .content.find((part: { type: string }) => part.type === 'image_url');
        assert.equal(
          attachment.image_url.url,
          'data:image/png;base64,' + original.toString('base64'),
        );
      }
      if (round === 4)
        assert.doesNotMatch(JSON.stringify(request.messages), /data:image|tool_call_id/);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] });
    },
  );
  t.after(() => api.close());
  await api.start(scope.server);
  const uploads: { name: string; data: Record<string, unknown> }[] = [];
  const gallery = new ScreenInputGallery(
    (name, data) => uploads.push({ name, data }),
    (error) => assert.fail(String(error)),
  );
  t.after(() => gallery.close());
  const harness = new ScreenConversationHarness(
    api,
    new SummaryScreenContext(
      () => agent(async () => 'screen summary'),
      undefined,
      undefined,
      gallery,
    ),
    gallery,
  );
  const directory = await mkdtemp(join(scope.directory, 'turn-'));
  const turn = new ScreenTurn(
    'question',
    [{ id: 1, capturedAt: 'now', png: original }],
    directory,
    new AbortController().signal,
  );
  for (let i = 0; i < 3; i++) assert.equal(await harness.answer(turn, scope), 'done');
  assert.equal(round, 4);
  assert.deepEqual(
    uploads.map(({ name, data }) => [name, data.source ?? data.description]),
    [
      ['screenInput', 'reader'],
      ['screenInputResult', 'screen summary'],
      ['screenInput', 'tool'],
      ['screenInputResult', 'done'],
    ],
  );
  const tool = uploads[2]!.data;
  const [image] = tool.images as [{ frameId: number; path: string }];
  assert.equal(tool.question, 'question');
  assert.equal(image.frameId, 1);
  assert.deepEqual(readFileSync(image.path), original);
});

test('prefetch replaces a foreground reader cancelled during startup', async () => {
  const frame = { id: 1, capturedAt: 'now', png: png() };
  const starting = Promise.withResolvers<void>();
  const startup = Promise.withResolvers<void>();
  let count = 0;
  const context = new SummaryScreenContext(() => {
    const reader = agent(async () => 'recovered');
    if (++count === 1) {
      reader.start = async () => {
        starting.resolve();
        await startup.promise;
      };
      reader.stop = () => startup.reject(new Error('stopped during startup'));
    }
    return reader;
  });
  const foreground = new AbortController();
  const background = new AbortController();
  const question = context.prepare(
    new ScreenTurn('question', [frame], '', foreground.signal),
    agent(async () => ''),
  );
  await starting.promise;
  const prefetch = context.observe([frame], background.signal);
  foreground.abort();
  await assert.rejects(question, { name: 'AbortError' });
  await prefetch;
  assert.equal(count, 2);
  assert.equal((frame as { summary?: string }).summary, 'recovered');
});

test('missing summaries use two readers and retain capture order', async () => {
  const frames = Array.from({ length: 4 }, (_, i) => ({
    id: i + 1,
    capturedAt: 'now',
    png: png(),
  }));
  let active = 0;
  let peak = 0;
  let reads = 0;
  const reports: { id: number; readMs: number }[] = [];
  const context = new SummaryScreenContext(
    () =>
      agent(async ({ images }) => {
        reads++;
        peak = Math.max(peak, ++active);
        await delay(20);
        active--;
        return images![0]!.path.match(/frame-\d/)![0];
      }),
    undefined,
    (id, readMs) => reports.push({ id, readMs }),
  );
  const chat = agent(async () => '');
  const turn = new ScreenTurn('question', frames, '', new AbortController().signal);
  const coldStart = performance.now();
  const { text } = await context.prepare(turn, chat);
  const coldMs = performance.now() - coldStart;
  const warmStart = performance.now();
  await context.prepare(turn, chat);
  console.log('screen reader timing', { coldMs, warmMs: performance.now() - warmStart });
  assert.match(text, /frame-1.*frame-2.*frame-3.*frame-4/);
  assert.equal(peak, 2);
  assert.equal(reads, 4);
  assert.deepEqual(reports.map(({ id }) => id).sort(), [1, 2, 3, 4]);
  assert.ok(reports.every(({ readMs }) => readMs >= 10));
});

test('slow cumulative changes publish every fourth one-percent step and retain four accepted frames', async (t) => {
  const originals = Array.from({ length: 21 }, (_, changed) => {
    const data = Buffer.alloc(100 * 20 * 4, 255);
    for (let y = 0; y < 20; y++) data.fill(0, y * 400, y * 400 + 4 * changed);
    return PNG.sync.write({ width: 100, height: 20, data });
  });
  let sampled = 0;
  const accepted: number[] = [];
  const session = new ScreenSession(
    'cumulative',
    { ...screenOptions.parse({ context: 'direct' }), intervalMs: 5 },
    {
      async capture() {
        return { png: originals[Math.min(sampled++, originals.length - 1)]! };
      },
      async close() {},
    },
    agent(async (prompt) => {
      assert.equal(prompt.images?.length, 4);
      const bytes = prompt.images!.map(({ path }) => readFileSync(path));
      assert.deepEqual(bytes, [originals[20], originals[16], originals[12], originals[8]]);
      return 'done';
    }),
    directScreenContext,
    (name) => {
      if (name === 'screenFrame') accepted.push(sampled - 1);
    },
  );
  t.after(() => session.stop());
  await session.start();
  const watchdog = AbortSignal.timeout(5000);
  while (sampled < 25) await delay(5, undefined, { signal: watchdog });
  assert.deepEqual(accepted, [0, 4, 8, 12, 16, 20]);
  assert.deepEqual(await session.ask('details'), { response: 'done', frameIds: [3, 4, 5, 6] });
  await session.stop();
  assert.throws(() => session.ask('ended'), /请先开始/);
});

test('a bad frame can recover, overruns yield between captures and persistent failure stops', async (t) => {
  const times: number[] = [];
  const frames: number[] = [];
  const stopped = Promise.withResolvers<string>();
  let closed = 0;
  const session = new ScreenSession(
    'recover',
    { ...screenOptions.parse({ context: 'direct' }), intervalMs: 25 },
    {
      async capture(signal) {
        times.push(performance.now());
        if (times.length === 2) return { png: Buffer.from('bad PNG') };
        if (times.length >= 5) throw new Error('unavailable');
        await delay(40, undefined, { signal });
        return { png: png(16, 16, 0, times.length * 30) };
      },
      async close() {
        closed++;
      },
    },
    agent(async () => ''),
    directScreenContext,
    (name, data) => {
      if (name === 'screenFrame') frames.push(Number(data.id));
      if (name === 'screenState' && data.state === 'stopped') stopped.resolve(String(data.reason));
    },
  );
  t.after(() => session.stop());
  await session.start();
  assert.equal(await stopped.promise, 'unavailable');
  assert.deepEqual(frames, [1, 2, 3]);
  assert.equal(times.length, 7);
  assert.ok(times[2]! - times[1]! >= 90);
  assert.ok(times[3]! - times[2]! >= 60);
  assert.ok(times[6]! - times[5]! >= 180);
  assert.equal(closed, 1);
});

test('the next process reclaims private screenshot files after an abrupt exit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-screenshot-reclamation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const module = new URL('../apps/capture/src/screen-temporary.ts', import.meta.url).href;
  const invoke = (code: string) =>
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: root },
    }).trim();
  const script = `import { screenTemporaryDirectory } from ${JSON.stringify(module)};
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const directory = screenTemporaryDirectory();
    writeFileSync(join(directory, 'frame-1.png'), 'synthetic');
    console.log(directory);`;
  const orphan = invoke(script + 'process.exit(0);');
  assert.ok(existsSync(join(orphan, 'frame-1.png')));
  const next = invoke(script);
  assert.ok(!existsSync(orphan));
  assert.ok(existsSync(join(next, 'frame-1.png')));
});

test('parallel screen scopes deliver only their own pinned image and survive peer cleanup', async (t) => {
  const first = new ScreenMcpScope();
  const second = new ScreenMcpScope();
  t.after(() => {
    first.close();
    second.close();
  });
  const one = new Client({ name: 'one', version: '1' });
  const two = new Client({ name: 'two', version: '1' });
  t.after(async () => {
    await Promise.all([one.close(), two.close()]);
  });
  await Promise.all([
    one.connect(new StdioClientTransport(first.server)),
    two.connect(new StdioClientTransport(second.server)),
  ]);
  const read = (client: Client) =>
    client.callTool({ name: 'read_screen_frame', arguments: { id: 1 } });
  const frame = (color: number) => ({ id: 1, capturedAt: 'now', png: png(16, 16, 0, color) });
  const a = frame(50);
  const b = frame(200);
  const ending = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const firstTurn = new ScreenTurn('a', [a], first.directory, new AbortController().signal);
  const secondTurn = new ScreenTurn('b', [b], second.directory, new AbortController().signal);
  const firstAnswer = first.withFrames(firstTurn, async () => {
    await ending.promise;
    const response = await read(one);
    assert.deepEqual(response.content, [
      { type: 'image', mimeType: 'image/png', data: a.png.toString('base64') },
    ]);
    return 'a';
  });
  void firstAnswer.then(() => {
    first.close();
    stopped.resolve();
  }, stopped.reject);
  const secondAnswer = second.withFrames(secondTurn, async () => {
    ending.resolve();
    await stopped.promise;
    const response = await read(two);
    assert.deepEqual(response.content, [
      { type: 'image', mimeType: 'image/png', data: b.png.toString('base64') },
    ]);
    return 'b';
  });
  assert.deepEqual(await Promise.all([firstAnswer, secondAnswer]), ['a', 'b']);
});
