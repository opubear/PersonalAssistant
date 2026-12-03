import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ApiConversation } from '../apps/ai/src/api-conversation.js';
import { ScreenMcpScope } from '../apps/capture/src/screen-mcp.js';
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
  });
  assert.throws(() => screenOptions.parse({ intervalMs: 0 }));
  assert.throws(() => screenOptions.parse({ comparison: 'unknown' }));
});

test('sampling compares consecutive captures, never overlaps, and continues during a pinned model turn', async (t) => {
  const originals = [0, 0, 15, 30, 249, 1, 249, 1, 249].map((color) => png(16, 16, 0, color));
  const ids: number[] = [];
  let captures = 0,
    active = 0;
  const submitted = Promise.withResolvers<AgentPrompt>();
  const release = Promise.withResolvers<string>();
  const session = new ScreenSession(
    'one',
    { ...screenOptions.parse({ context: 'direct' }), intervalMs: 15 },
    {
      async capture() {
        assert.equal(++active, 1);
        await delay(2);
        active--;
        return originals[Math.min(captures++, originals.length - 1)]!;
      },
      async close() {},
    },
    agent(async (prompt) => {
      submitted.resolve(prompt);
      return release.promise;
    }),
    directScreenContext,
    (name, data) => {
      if (name === 'screenFrame') ids.push(Number(data.id));
    },
  );
  t.after(() => {
    release.resolve('done');
    return session.stop();
  });
  await session.start();
  assert.deepEqual(ids, [1]);
  const answer = session.ask('what is on the initial screen?');
  assert.throws(() => session.ask('another turn'), /上一条/);
  const deadline = AbortSignal.timeout(5000);
  while (captures < 9) await delay(5, undefined, { signal: deadline });
  assert.deepEqual(ids, [1, 2, 3, 4, 5, 6]);
  const prompt = await submitted.promise;
  assert.equal(prompt.images?.length, 1);
  const path = prompt.images![0]!.path;
  assert.deepEqual(readFileSync(path), originals[0]);
  release.resolve('done');
  assert.deepEqual(await answer, { response: 'done', frameIds: [1] });
  assert.ok(!existsSync(path));
  await session.stop();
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
        return late.promise;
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
  const harness = new ScreenConversationHarness(
    api,
    new SummaryScreenContext(() => agent(async () => 'screen summary')),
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
});
