import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { ApiConversation } from '../apps/ai/src/api-conversation.js';
import type { AgentPrompt, ManagedConversation } from '../apps/ai/src/conversation.js';
import { ScreenTurn, type ScreenFrame } from '../apps/capture/src/screen-conversation.js';
import { IncrementalScreenContext } from '../apps/capture/src/screen-incremental.js';
import {
  hasLocalChange,
  screenUpload,
  type ScreenRect,
} from '../apps/capture/src/screen-regions.js';
import { CaptureService } from '../apps/capture/src/service.js';

const field = { x: 82, y: 63, width: 8, height: 5 };
function pixels(width = 320, height = 200) {
  return { width, height, data: Buffer.alloc(width * height * 4, 255) };
}
function paint(image: ReturnType<typeof pixels>, rect: ScreenRect, shade: number) {
  for (let y = rect.y; y < rect.y + rect.height; y++)
    for (let x = rect.x; x < rect.x + rect.width; x++)
      image.data[(y * image.width + x) * 4] = shade;
}
const corner = { x: 290, y: 176, width: 5, height: 4 };
function frame(id: number, multipleRegions = false): ScreenFrame {
  const image = pixels();
  paint(image, field, id % 2 ? 20 : 180);
  if (multipleRegions) paint(image, corner, id % 2 ? 70 : 210);
  return { id, capturedAt: 'now', png: PNG.sync.write(image) };
}
function agent(respond: (prompt: AgentPrompt) => Promise<string>): ManagedConversation {
  return {
    provider: 'test',
    supportsImages: true,
    async start() {},
    respond,
    stop() {},
    async close() {},
  };
}

test('separate native-resolution crops include all changes and map back onto edge pixels', () => {
  const before = pixels(),
    after = pixels();
  const edge = { x: 315, y: 196, width: 5, height: 4 };
  paint(after, field, 25);
  paint(after, edge, 180);
  const upload = screenUpload(after, before);
  assert.equal(upload.kind, 'regions');
  if (upload.kind !== 'regions') assert.fail();
  assert.deepEqual(
    upload.crops.map(({ change }) => change),
    [field, edge],
  );
  assert.deepEqual(upload.crops.at(-1)!.rect, { x: 303, y: 184, width: 17, height: 16 });
  for (const { rect, png } of upload.crops) {
    const image = PNG.sync.read(Buffer.from(png));
    assert.deepEqual([image.width, image.height], [rect.width, rect.height]);
    for (let y = 0; y < rect.height; y++) {
      const row = y * rect.width * 4;
      image.data.copy(
        before.data,
        ((rect.y + y) * before.width + rect.x) * 4,
        row,
        row + rect.width * 4,
      );
    }
  }
  assert.deepEqual(before.data, after.data);
  assert.equal(screenUpload(after, before).kind, 'unchanged');
  assert.equal(screenUpload(after, before, true).kind, 'unchanged');
  assert.equal(screenUpload(pixels(200, 320), before).kind, 'full');
  paint(after, { x: 0, y: 0, width: 320, height: 200 }, 0);
  assert.equal(screenUpload(after, before).kind, 'full');
  const tiny = pixels();
  paint(tiny, { x: 187, y: 103, width: 1, height: 1 }, 0);
  assert.equal(hasLocalChange(pixels(), tiny, false), false);
  assert.equal(hasLocalChange(pixels(), tiny, true), true);
});

test('screen RPC sends an initial full image, numbered crops and periodic full images in one reader', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'qiyi-incremental-'));
  const kinds: AgentPrompt['screenFrame'][] = [];
  const reports: Record<string, unknown>[] = [];
  const previews: {
    inputId: number;
    source: string;
    sessionId: string;
    images: { path: string; frameId: number; rect?: ScreenRect; change?: ScreenRect }[];
  }[] = [];
  const shown: Buffer[][] = [],
    submitted: Buffer[][] = [];
  const descriptions: Record<string, unknown>[] = [];
  const paths: string[] = [];
  let starts = 0,
    closes = 0,
    limit = 6,
    sent = 0;
  const service = new CaptureService(
    directory,
    {
      onShortcut() {},
      onStatusChanged() {},
      onWarning() {},
      async initialize() {},
      async close() {},
      async status() {
        return assert.fail();
      },
      async capture() {
        return assert.fail();
      },
      async requestPermission() {
        return assert.fail();
      },
      openScreen() {
        let id = 1,
          duplicate = true;
        return {
          async capture() {
            if (sent >= id && id < limit) {
              if (duplicate) duplicate = false;
              else id++;
            }
            return { png: frame(id, true).png };
          },
          async close() {},
        };
      },
    },
    (name, data) => {
      if (name === 'screenTiming' && data.kind === 'summary') reports.push(data);
      if (name === 'screenInput') {
        const preview = data as (typeof previews)[number];
        previews.push(preview);
        shown.push(preview.images.map((image) => readFileSync(image.path)));
      }
      if (name === 'screenInputResult') descriptions.push(data);
    },
    false,
    undefined,
    undefined,
    (config) => {
      if (!config.model)
        return agent(async (prompt) => {
          assert.deepEqual(prompt.images, []);
          assert.match(prompt.text, /read_screen_frame/);
          assert.match(prompt.text, /画面已读/);
          return 'screen answer';
        });
      const reader = agent(async (prompt) => {
        const id = ++sent;
        const path = prompt.images![0]!.path;
        paths.push(path);
        const attachment = readFileSync(path);
        submitted.push(prompt.images!.map((image) => readFileSync(image.path)));
        prompt.onImageInput?.({ type: 'attachments', count: prompt.images!.length });
        if (prompt.screenFrame === 'full') assert.deepEqual(attachment, frame(id, true).png);
        else {
          assert.match(prompt.text, /原屏尺寸 320 × 200/);
          assert.ok(prompt.text.includes(`上一张已上传画面 #${id - 1}`));
          assert.match(prompt.text, /变化范围 x=82, y=63, width=8, height=5/);
          assert.match(prompt.text, /裁图范围 x=70, y=51, width=32, height=29/);
          assert.equal(PNG.sync.read(attachment).width, 32);
        }
        kinds.push(prompt.screenFrame);
        return '画面已读 ' + id;
      });
      reader.start = async () => {
        starts++;
      };
      reader.close = async () => {
        closes++;
      };
      return reader;
    },
  );
  t.after(async () => {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  for (const [interval, expected] of [
    [undefined, ['full', 'regions', 'regions', 'regions', 'regions', 'full']],
    [2, ['full', 'regions', 'full']],
    [1, ['full', 'full']],
  ] as const) {
    sent = 0;
    kinds.length = reports.length = 0;
    previews.length = shown.length = submitted.length = descriptions.length = 0;
    limit = expected.length;
    const session = (await service.dispatch('screen/start', {
      context: 'incremental',
      intervalMs: 250,
      fullFrameInterval: interval,
    })) as { id: string; fullFrameInterval: number };
    assert.equal(session.fullFrameInterval, interval ?? 5);
    const deadline = AbortSignal.timeout(12_000);
    while (reports.length < limit) await delay(10, undefined, { signal: deadline });
    assert.deepEqual(kinds, expected);
    assert.deepEqual(
      reports.map(({ uploadKind }) => uploadKind),
      expected,
    );
    const answer = await service.dispatch('screen/ask', {
      sessionId: session.id,
      text: '当前画面是什么？',
    });
    assert.equal((answer as { response: string }).response, 'screen answer');
    assert.deepEqual(shown, submitted);
    assert.equal(previews.length, expected.length);
    assert.equal(descriptions.length, expected.length);
    for (const [i, preview] of previews.entries()) {
      assert.equal(preview.source, 'reader');
      assert.equal(preview.sessionId, session.id);
      assert.deepEqual(descriptions[i], {
        sessionId: session.id,
        inputId: preview.inputId,
        description: '画面已读 ' + (i + 1),
      });
      assert.deepEqual(
        preview.images.map(({ change }) => change),
        expected[i] === 'regions' ? [field, corner] : [undefined],
      );
      for (const [index, image] of preview.images.entries()) {
        assert.equal(image.frameId, i + 1);
        assert.equal(existsSync(image.path), i >= expected.length - 4);
        if (image.rect) {
          const { width, height } = PNG.sync.read(shown[i]![index]!);
          assert.deepEqual([width, height], [image.rect.width, image.rect.height]);
        }
      }
    }
    assert.equal(starts, closes + 1);
    await service.dispatch('screen/stop');
    assert.ok(previews.every((entry) => entry.images.every(({ path }) => !existsSync(path))));
    assert.equal(closes, starts);
  }
  assert.equal(starts, 3);
  assert.ok(paths.every((path) => !existsSync(path)));
});

test('a pinned question and prefetch share a serial upload chain across skipped and failed frames', async (t) => {
  const frames = Array.from({ length: 7 }, (_, i) => frame(i + 1));
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const reads: string[] = [];
  const signal = new AbortController().signal;
  let sessions = 0;
  const context = new IncrementalScreenContext(() => {
    const session = ++sessions;
    return agent(async (prompt) => {
      const id = Number(/画面 #(\d+)/.exec(prompt.text)![1]);
      reads.push(`${session}:${id}:${prompt.screenFrame}`);
      if (id === 1) {
        entered.resolve();
        await release.promise;
      }
      if (id === 4 && session === 1) {
        assert.match(prompt.text, /上一张已上传画面 #1/);
        throw new Error('reader disconnected');
      }
      if (id === 5) assert.match(prompt.text, /最近完整帧 #4，.*画面 #4/);
      return 'frame ' + id;
    });
  }, 5);
  t.after(() => context.close());
  const background = context.observe(frames.slice(0, 1), signal);
  await entered.promise;
  for (let i = 2; i <= 7; i++) void context.observe(frames.slice(Math.max(0, i - 4), i), signal);
  const question = context.prepare(
    new ScreenTurn('last?', frames.slice(-4), '', signal),
    agent(async () => ''),
  );
  release.resolve();
  const { text } = await question;
  await background;
  assert.match(text, /frame 4.*frame 5.*frame 6.*frame 7/);
  assert.deepEqual(reads, [
    '1:1:full',
    '1:4:regions',
    '2:4:full',
    '2:5:regions',
    '2:6:regions',
    '2:7:regions',
  ]);
});

test('cancelling a queued screen question leaves the shared reader and its baseline intact', async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const reads: AgentPrompt['screenFrame'][] = [];
  const context = new IncrementalScreenContext(
    () =>
      agent(async (prompt) => {
        reads.push(prompt.screenFrame);
        if (reads.length === 1) {
          entered.resolve();
          await release.promise;
        }
        return 'screen';
      }),
    5,
  );
  const first = frame(1),
    second = frame(2);
  const signal = new AbortController().signal;
  const cancel = new AbortController();
  const chat = agent(async () => '');
  const prefetch = context.observe([first], signal);
  try {
    await entered.promise;
    const waiting = context.prepare(
      new ScreenTurn('cancel', [first, second], '', cancel.signal),
      chat,
    );
    cancel.abort();
    await assert.rejects(Promise.race([waiting, delay(1000, 'late', { ref: false })]), {
      name: 'AbortError',
    });
    release.resolve();
    await prefetch;
    await context.prepare(new ScreenTurn('retry', [first, second], '', signal), chat);
    assert.deepEqual(reads, ['full', 'regions']);
  } finally {
    release.resolve();
    await context.close();
  }
});

test('API readers upload each image once and keep prior visual turns by file ID until the next full image', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'qiyi-screen-api-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const image = { path: join(directory, 'frame.png'), mimeType: 'image/png' };
  await writeFile(image.path, frame(1).png);
  const patch = { path: join(directory, 'patch.png'), mimeType: 'image/png' };
  const delta = screenUpload(PNG.sync.read(frame(2).png), PNG.sync.read(frame(1).png));
  if (delta.kind !== 'regions') assert.fail();
  await writeFile(patch.path, delta.crops[0]!.png);
  for (const provider of ['openai', 'deepseek'] as const) {
    let uploads = 0;
    const requests: string[] = [],
      deleted: string[] = [];
    const api = new ApiConversation(
      provider,
      '',
      undefined,
      { OPENAI_API_KEY: 'test', DEEPSEEK_API_KEY: 'test' },
      async (url, init) => {
        const target = new URL(String(url));
        if (init?.method === 'DELETE') {
          deleted.push(target.pathname.split('/').at(-1)!);
          return Response.json({});
        }
        if (target.pathname.endsWith('/files')) {
          const form = init?.body as FormData;
          assert.equal(form.get('purpose'), provider === 'openai' ? 'vision' : 'user_data');
          assert.equal(form.get('expires_after[seconds]'), '3600');
          const file = form.get('file');
          assert.ok(file instanceof Blob);
          const incoming = Buffer.from(await file.arrayBuffer());
          assert.deepEqual(incoming, readFileSync(uploads === 1 ? patch.path : image.path));
          return Response.json({ id: 'file-' + ++uploads });
        }
        assert.ok(target.pathname.endsWith('/responses'));
        requests.push(String(init?.body));
        return Response.json({
          status: 'completed',
          output: [
            { type: 'reasoning', content: null },
            { type: 'message', content: [{ type: 'output_text', text: 'seen' }] },
          ],
        });
      },
    );
    await api.start();
    try {
      for (const screenFrame of ['full', 'regions', 'full'] as const)
        assert.equal(
          await api.respond({
            screenFrame,
            text: 'where',
            images: [screenFrame === 'regions' ? patch : image],
          }),
          'seen',
        );
      assert.equal(uploads, 3);
      const history = JSON.parse(requests[1]!).input;
      assert.equal(history[0].content[1].file_id, 'file-1');
      assert.equal(history[1].content, 'seen');
      assert.equal(history[2].content[1].file_id, 'file-2');
      assert.doesNotMatch(requests.join(''), /base64/);
      assert.doesNotMatch(requests[2]!, /file-[12]/);
      assert.deepEqual(deleted.sort(), ['file-1', 'file-2']);
    } finally {
      await api.close();
    }
    assert.ok(deleted.includes('file-3'));
  }
});
