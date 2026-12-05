import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { statSync } from 'node:fs';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PNG } from 'pngjs';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentSession } from '../apps/ai/src/agent-session.js';
import { type AgentPrompt } from '../apps/ai/src/conversation.js';
import { KnowledgeAssistant } from '../apps/capture/src/knowledge.js';
import { CaptureService } from '../apps/capture/src/service.js';
import { type CapturePlatform } from '../apps/capture/src/platform.js';
import { KnowledgeStore } from '../apps/capture/src/knowledge-store.js';
import { ChatCompletions, ModelError } from '../apps/ai/src/chat-completions.js';
import { restoreWorkerError, serializeWorkerError } from '../apps/ai/src/api-worker-protocol.js';
import { WorkerApiConversation } from '../apps/ai/src/worker-api-conversation.js';
import { ApiConversation } from '../apps/ai/src/api-conversation.js';
import { GptLive } from '../apps/ai/src/gpt-live.js';
import {
  type VoiceBackground,
  type VoiceLive,
  type VoiceLiveEvents,
  type VoiceTranscript,
} from '../apps/ai/src/voice-live.js';
import { RealtimeAudioBuffer } from '../apps/capture/src/realtime-audio-buffer.js';
import { VoiceLog } from '../apps/capture/src/voice-log.js';
import { inspectPlaybackRoute } from '../apps/capture/src/pipewire-diagnostics.js';
import { VoiceSession } from '../apps/capture/src/voice-session.js';
import { defaultVoiceSettings, loadVoiceSettings } from '../apps/capture/src/voice-settings.js';
import { createSpeechDetector, type SpeechDetector } from '../apps/capture/src/speech-detector.js';
import {
  PipeWireAudioPlatform,
  type AudioPlatform,
  type AudioStream,
} from '../apps/capture/src/audio-platform.js';

test('worker startup gates requests, releases a failed worker, and rejects in-flight work on stop', async (t) => {
  const keys = ['OPENAI_API_KEY', 'QIYI_OPENAI_API_KEY'];
  const original = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (original[i] === undefined) delete process.env[key];
    else process.env[key] = original[i];
  }));
  for (const key of keys) delete process.env[key];
  const failing = new WorkerApiConversation('openai', '');
  let closed = 0;
  failing.onClosed = () => closed++;
  const starting = failing.start();
  await assert.rejects(failing.respond({ text: 'early' }), /尚未就绪/);
  await assert.rejects(starting, /OPENAI_API_KEY/);
  assert.equal(closed, 1);

  process.env.QIYI_OPENAI_API_KEY = 'offline-fixture';
  const worker = new WorkerApiConversation('openai', '');
  t.after(() => worker.close());
  await worker.start();
  const request = worker.respond({ text: 'read', images: [{ mimeType: 'image/png', path: '/nonexistent/qiyi-worker-test.png' }] });
  worker.stop();
  await assert.rejects(request, /已停止/);
  await worker.close();
});

test('worker errors retain model codes across structured cloning with a non-cloneable cause', () => {
  const original = Object.assign(new ModelError('MODEL_INCOMPLETE', '未完成'), { cause: () => {} });
  const restored = restoreWorkerError(structuredClone(serializeWorkerError(original)));
  assert.ok(restored instanceof ModelError);
  assert.equal(restored.code, original.code);
  assert.equal(restored.message, original.message);
});

test('OpenAI and DeepSeek use the same conversation interface with provider-specific requests', async () => {
  for (const provider of ['openai', 'deepseek'] as const) {
    const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '已完成' } }],
      });
    };
    const session = new ApiConversation(
      provider,
      '用中文回答',
      undefined,
      { OPENAI_API_KEY: 'open-ai-test', DEEPSEEK_API_KEY: 'deep-seek-test' },
      fetcher,
    );
    await session.start();
    await session.respond({ text: '第一问' });
    await session.respond({ text: '请返回 JSON 检索计划', responseFormat: 'json' });
    assert.equal(await session.respond({ text: '第二问' }), '已完成');
    await session.close();
    const [first, plan, second] = requests;
    assert.equal(
      first!.url,
      provider === 'openai'
        ? 'https://api.openai.com/v1/chat/completions'
        : 'https://api.deepseek.com/chat/completions',
    );
    assert.equal(
      first!.headers.get('Authorization'),
      provider === 'openai' ? 'Bearer open-ai-test' : 'Bearer deep-seek-test',
    );
    assert.deepEqual(
      first!.body.thinking,
      provider === 'deepseek' ? { type: 'disabled' } : undefined,
    );
    assert.equal(first!.body.store, provider === 'openai' ? false : undefined);
    assert.deepEqual(plan!.body.response_format, { type: 'json_object' });
    assert.deepEqual(second!.body.messages, [
      { role: 'system', content: '用中文回答' },
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '已完成' },
      { role: 'user', content: '第二问' },
    ]);
    await assert.rejects(session.respond({ text: '停止后不允许发送' }), /停止/);
    assert.equal(requests.length, 3);
  }
});

class TestSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(value: string) {
    assert.equal(this.readyState, WebSocket.OPEN);
    this.sent.push(JSON.parse(value));
  }
  close() {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
  }
  open() {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }
  message(value: Record<string, unknown>) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
  }
}

test('GPT-Live starts before audio, correlates delegation results, and discards results after closing', async () => {
  const socket = new TestSocket();
  const live = new GptLive({ apiKey: 'fake-key' }, (url, key) => {
    assert.equal(url, 'wss://api.openai.com/v1/live/sessions');
    assert.equal(key, 'fake-key');
    return socket;
  });
  let reply = Promise.withResolvers<string>();
  const audio: Buffer[] = [];
  let delegated: AbortSignal | undefined;
  let delegationStarted = Promise.withResolvers<void>();
  const ready = live.start({
    audio: (pcm) => audio.push(pcm),
    async delegate(history, signal) {
      delegated = signal;
      delegationStarted.resolve();
      assert.deepEqual(history.at(-1), { role: 'user', text: '总结资料' });
      return reply.promise;
    },
    disconnected: assert.fail,
  });
  live.sendAudio(Buffer.alloc(8));
  assert.equal(socket.sent.length, 0);
  socket.open();
  assert.equal(socket.sent[0]?.type, 'session.start');
  assert.deepEqual(socket.sent[0]?.session, {
    model: 'gpt-live-1.1',
    instructions: (socket.sent[0]?.session as { instructions: string }).instructions,
    store: false,
    audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'marin' } },
    delegation: { type: 'client' },
  });
  socket.message({ type: 'session.started' });
  await ready;
  const pcm = Buffer.from([0, 1, 2, 3]);
  socket.bufferedAmount = 32 * 1024;
  assert.equal(live.sendAudio(pcm), false);
  assert.equal(socket.sent.at(-1)?.type, 'session.start');
  socket.bufferedAmount = 0;
  assert.equal(live.sendAudio(pcm), true);
  assert.deepEqual(socket.sent.at(-1), { type: 'session.input_audio.append', audio: 'AAECAw==' });
  socket.message({ type: 'session.output_audio.delta', delta: 'AAECAw==' });
  assert.deepEqual(audio, [pcm]);

  socket.message({
    type: 'session.input_transcript.delta',
    delta: '总结资料',
    start_ms: 0,
    end_ms: 800,
  });
  const task = (id: string, offset = 1000) =>
    socket.message({
      type: 'session.delegation.created',
      offset_ms: offset,
      delegation: { id, target: 'client' },
    });
  task('del_first');
  await delegationStarted.promise;
  socket.bufferedAmount = 32 * 1024;
  reply.resolve('资料概述');
  await new Promise((done) => setImmediate(done));
  assert.equal(socket.sent.at(-1)?.type, 'session.commentary.append');
  assert.equal(socket.sent.at(-1)?.delegation_id, 'del_first');
  assert.equal(socket.sent.at(-1)?.content, '资料概述');
  socket.bufferedAmount = 0;

  delegationStarted = Promise.withResolvers<void>();
  reply = Promise.withResolvers<string>();
  socket.message({
    type: 'session.input_transcript.delta',
    delta: '总结资料',
    start_ms: 2000,
    end_ms: 2800,
  });
  task('del_second', 3000);
  await delegationStarted.promise;
  const closed = live.close();
  reply.resolve('过期结果');
  assert.equal(delegated?.aborted, true);
  assert.equal(socket.sent.at(-1)?.type, 'session.close');
  socket.message({ type: 'session.closed' });
  await closed;
  await new Promise((done) => setImmediate(done));
  assert.equal(socket.sent.at(-1)?.type, 'session.close');
});

const speechFrame = Buffer.alloc(960, 42);
const quietFrame = Buffer.alloc(960, 3);

function numberedFrame(id: number, speech = true) {
  const frame = Buffer.from(speech ? speechFrame : quietFrame);
  frame.writeUInt16LE(id, 2);
  return frame;
}

// Zero is generated silence. Only silence outside the utterance is allowed.
function assertContinuousFrames(sent: number[], expected: number[]) {
  const first = sent.findIndex((id) => id !== 0);
  const last = sent.findLastIndex((id) => id !== 0);
  assert.deepEqual(sent.slice(first, last + 1), expected);
}

test('microphone buffering evicts the oldest at 50 slots or 1000 ms, whichever comes first', () => {
  const input = new RealtimeAudioBuffer();
  const received: number[] = [];
  const send = (frame: Buffer) => {
    received.push(frame.readUInt16LE(2));
    return true;
  };
  const silence = Buffer.alloc(960);
  for (let id = 1; id <= 51; id++) input.push([numberedFrame(id)], 0);
  for (let now = 200; now < 1000 && input.hasAudio(now); now += 20)
    input.sendDue(now, silence, send);
  assert.deepEqual(
    received,
    Array.from({ length: 50 }, (_, i) => i + 2),
  );

  received.length = 0;
  input.push([numberedFrame(52)], 1000);
  input.push([numberedFrame(53)], 1001);
  input.sendDue(2000, silence, send);
  assert.deepEqual(received, [53]);
  assert.equal(input.hasAudio(2000), false);
});

test('a ready connection skips stale silence without clipping speech that crosses the handshake', () => {
  const input = new RealtimeAudioBuffer();
  const sent: Buffer[] = [];
  const silence = Buffer.alloc(960);
  input.push([speechFrame], 0);
  for (let now = 20; now <= 1000; now += 20) input.push([], now);
  input.discardLeadingSilence(1000);
  assert.equal(input.hasAudio(1000), false);
  const tick = (now: number) =>
    input.sendDue(now, silence, (frame) => {
      sent.push(frame);
      return true;
    });
  // Capture pauses while the upload clock keeps ticking. All eight most
  // recent slots can still be filled when the ninth capture confirms speech.
  for (let now = 1020; now <= 1100; now += 20) tick(now);
  assert.ok(sent.every((frame) => frame === silence));
  const lead = Array.from({ length: 9 }, (_, i) => numberedFrame(i + 1));
  input.push(lead, 1120);
  for (let now = 1120; now <= 1300; now += 20) tick(now);
  assertContinuousFrames(
    sent.map((frame) => frame.readUInt16LE(2)),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.equal(input.hasAudio(1300), false);
});

async function eventually(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for voice state');
    await delay(5);
  }
}

const fixtureDetector = async () => ({
  isSpeech: (pcm: Buffer) => pcm[0] === 42,
  close() {},
});

function simulatedAudio() {
  let capture: (pcm: Buffer) => void = () => assert.fail('音频设备尚未打开');
  let reportOutput: ((silenced: boolean) => void) | undefined;
  let closed = 0;
  let holdWrites = false;
  let pendingMs = 0;
  let writtenUntil = 0;
  const played: Buffer[] = [];
  const platform: AudioPlatform = {
    supported: true,
    async open(
      rate,
      feed,
      _onFailure,
      _signal,
      _diagnostic,
      onOutputSilenced,
    ): Promise<AudioStream> {
      assert.equal(rate, 24_000);
      capture = feed;
      reportOutput = onOutputSilenced;
      return {
        play(data) {
          played.push(data);
          const durationMs = (data.length * 500) / rate;
          if (holdWrites) pendingMs += durationMs;
          else writtenUntil = Math.max(writtenUntil, performance.now()) + durationMs;
        },
        get pendingPlaybackMs() {
          return pendingMs;
        },
        get writtenPlaybackUntil() {
          return writtenUntil;
        },
        discardPlayback() {
          pendingMs = 0;
          writtenUntil = 0;
        },
        async close() {
          closed++;
        },
      };
    },
  };
  return {
    platform,
    played,
    holdPlayback() {
      holdWrites = true;
    },
    drainPlayback() {
      holdWrites = false;
      writtenUntil = Math.max(writtenUntil, performance.now()) + pendingMs;
      pendingMs = 0;
    },
    reportOutput: (silenced: boolean) => reportOutput?.(silenced),
    closed: () => closed,
    feed: (pcm: Buffer, repeats = 1) => {
      for (let i = 0; i < repeats; i++) capture(pcm);
    },
  };
}

function clockedVoice(
  t: TestContext,
  createLive: () => VoiceLive,
  settings = defaultVoiceSettings,
) {
  const hardware = simulatedAudio();
  let now = 0;
  const diagnostics: string[] = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const voice = new VoiceSession(
    hardware.platform,
    createLive,
    () => {},
    async () => '',
    {
      detector: fixtureDetector,
      loadSettings: () => settings,
      diagnostic: (event) => diagnostics.push(event),
    },
  );
  t.after(async () => {
    await voice.stop();
  });
  return {
    voice,
    diagnostics,
    holdPlayback: hardware.holdPlayback,
    drainPlayback: hardware.drainPlayback,
    capture: hardware.feed,
    advanceTo(time: number) {
      while (now < time) {
        now++;
        t.mock.timers.tick(1);
      }
    },
    tick(frame?: Buffer, captureFirst = true) {
      now += 20;
      if (frame && captureFirst) hardware.feed(frame);
      t.mock.timers.tick(20);
      if (frame && !captureFirst) hardware.feed(frame);
    },
  };
}

test('voice interrupts pending pipe writes even after the estimated playout time', async (t) => {
  let events!: VoiceLiveEvents;
  const { voice, tick, advanceTo, holdPlayback, drainPlayback } = clockedVoice(t, () => ({
    sampleRate: 24_000,
    async start(callbacks) {
      events = callbacks;
    },
    sendAudio: () => true,
    async close() {},
  }));
  await voice.start();
  for (let i = 0; i < 3; i++) tick(numberedFrame(i + 1));
  await Promise.resolve();
  holdPlayback();
  events.audio(speechFrame);
  advanceTo(1000);
  assert.equal(events.interruptAudio!(), 20);
  assert.equal(events.interruptAudio!(), 0);
  drainPlayback();
  events.audio(speechFrame);
  advanceTo(1040);
  assert.equal(events.interruptAudio!(), 0);
});

test('idle disconnect waits through a delayed write and the subsequent idle window', async (t) => {
  let events!: VoiceLiveEvents;
  const { voice, tick, advanceTo, holdPlayback, drainPlayback, diagnostics } = clockedVoice(
    t,
    () => ({
      sampleRate: 24_000,
      async start(callbacks) {
        events = callbacks;
      },
      sendAudio: () => true,
      async close() {},
    }),
    { ...defaultVoiceSettings, activeIdleSeconds: 0.1 },
  );
  await voice.start();
  for (let i = 0; i < 3; i++) tick(numberedFrame(i + 1));
  await Promise.resolve();
  advanceTo(200);
  holdPlayback();
  events.audio(speechFrame);
  advanceTo(1018); // The pipe acknowledges between two 20 ms ticks.
  assert.ok(!diagnostics.includes('cloud.closing'));
  drainPlayback();
  advanceTo(1139);
  assert.ok(!diagnostics.includes('cloud.closing'));
  advanceTo(1140);
  assert.ok(diagnostics.includes('cloud.closing'));
});

for (const captureFirst of [false, true]) {
  test(`connected voice preserves all nine lead frames with ${captureFirst ? 'capture' : 'send'} first`, async (t) => {
    const sent: number[] = [];
    const { voice, tick } = clockedVoice(t, () => ({
      sampleRate: 24_000,
      async start() {},
      sendAudio(frame) {
        sent.push(frame.readUInt16LE(2));
        return true;
      },
      async close() {},
    }));
    await voice.start();
    for (let i = 0; i < 3; i++) tick(numberedFrame(0), captureFirst);
    await Promise.resolve();
    assert.equal(voice.status().state, 'listening');
    for (let i = 0; i < 24; i++) tick(numberedFrame(0, false), captureFirst);
    for (let id = 1; id <= 9; id++) tick(numberedFrame(id, id > 6), captureFirst);
    for (let i = 0; i < 12; i++) tick();
    assertContinuousFrames(sent, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
}

for (const batchSize of [1, 2, 3]) {
  test(`continuous speech stays paced with jitter and ${batchSize} captured frame(s) per delivery`, async (t) => {
    const wire: number[] = [];
    const speechTimes: number[] = [];
    const { voice, advanceTo, capture } = clockedVoice(t, () => ({
      sampleRate: 24_000,
      async start() {},
      sendAudio(frame) {
        const id = frame.readUInt16LE(2);
        wire.push(id);
        if (id) speechTimes.push(performance.now());
        return true;
      },
      async close() {},
    }));
    await voice.start();
    const jitter = [0, 2, -1, 3, -3, 1, -2];
    const totalFrames = 60;
    for (let first = 1; first <= totalFrames; first += batchSize) {
      const batch = (first - 1) / batchSize;
      const arrival = (first + batchSize - 1) * 20 + jitter[batch % jitter.length]!;
      // Run the independent upload clock while this PipeWire chunk is in transit.
      advanceTo(arrival);
      for (let i = 0; i < batchSize; i++) capture(numberedFrame(first + i));
      await Promise.resolve();
    }
    advanceTo((totalFrames + 15) * 20);
    assertContinuousFrames(
      wire,
      Array.from({ length: totalFrames }, (_, i) => i + 1),
    );
    for (let i = 1; i < speechTimes.length; i++)
      assert.equal(speechTimes[i]! - speechTimes[i - 1]!, 20);
  });
}

test('synchronous GPT-Live disconnect during upload only logs the preceding recoverable backpressure', async (t) => {
  const socket = new TestSocket();
  const { voice, tick, diagnostics } = clockedVoice(
    t,
    () => new GptLive({ apiKey: 'fixture' }, () => socket),
  );
  await voice.start();
  for (let id = 1; id <= 3; id++) tick(numberedFrame(id));
  socket.open();
  socket.message({ type: 'session.started' });
  await new Promise((done) => setImmediate(done));
  assert.equal(voice.status().state, 'listening');
  socket.bufferedAmount = 32 * 1024;
  tick();
  socket.bufferedAmount = 0;
  tick();
  socket.readyState = WebSocket.CLOSING;
  tick();
  assert.equal(voice.status().state, 'stopping');
  await voice.stop();
  assert.deepEqual(
    diagnostics.filter((event) =>
      [
        'cloud.send_blocked',
        'cloud.send_resumed',
        'voice.failure',
        'cloud.closing',
        'cloud.closed',
      ].includes(event),
    ),
    ['cloud.send_blocked', 'cloud.send_resumed', 'voice.failure', 'cloud.closing', 'cloud.closed'],
  );
});

for (const handshakeMs of [0, 600]) {
  test(`paced voice catches up after a ${handshakeMs} ms handshake and temporary backpressure`, async (t) => {
    const ready = Promise.withResolvers<void>();
    const sent: number[] = [];
    let blocked = false;
    const { voice, tick } = clockedVoice(t, () => ({
      sampleRate: 24_000,
      start: () => ready.promise,
      sendAudio(frame) {
        if (blocked) return false;
        sent.push(frame.readUInt16LE(2));
        return true;
      },
      async close() {},
    }));
    await voice.start();
    const readyAt = 3 + handshakeMs / 20;
    const steadyDepth = handshakeMs === 0 ? 3 : 9;
    let peak = 0;
    let caughtUpAt = 0;
    for (let id = 1; id <= 55; id++) {
      const before = sent.length;
      peak = Math.max(peak, id - before);
      tick(numberedFrame(id));
      if (id === readyAt) {
        assert.equal(sent.length, 0);
        ready.resolve();
        await ready.promise;
      }
      if (id === readyAt + 1) assert.equal(sent[0], 1);
      assert.ok(sent.length - before <= 3);
      if (!caughtUpAt && sent.length && id - sent.length === steadyDepth) caughtUpAt = id;
      if (caughtUpAt) assert.equal(id - sent.length, steadyDepth);
    }
    assert.equal(peak, handshakeMs ? 34 : 4);
    assert.equal(caughtUpAt - readyAt, handshakeMs ? 12 : 1);

    blocked = true;
    const beforeBlock = sent.length;
    for (let id = 56; id <= 61; id++) tick(numberedFrame(id));
    assert.equal(sent.length, beforeBlock);
    blocked = false;
    for (let id = 62; id <= 64; id++) tick(numberedFrame(id));
    assert.equal(64 - sent.length, 9, 'the backlog is within one lead window after three ticks');
    for (let i = 0; i < 12; i++) tick();
    assertContinuousFrames(
      sent,
      Array.from({ length: 64 }, (_, i) => i + 1),
    );
  });
}

test('a closing connection buffers the next utterance and a stopped run discards pending audio', async (t) => {
  const closed = Promise.withResolvers<void>();
  const connections: number[][] = [];
  const { voice, tick } = clockedVoice(
    t,
    () => {
      const frames: number[] = [];
      return {
        sampleRate: 24_000,
        async start() {
          connections.push(frames);
        },
        sendAudio(frame) {
          frames.push(frame.readUInt16LE(2));
          return true;
        },
        async close() {
          if (frames === connections[0]) await closed.promise;
        },
      };
    },
    { ...defaultVoiceSettings, responseWaitSeconds: 0.1 },
  );
  try {
    await voice.start();
    for (let id = 1; id <= 3; id++) tick(numberedFrame(id));
    await Promise.resolve();
    for (let i = 0; i < 15; i++) tick();
    await Promise.resolve();
    assert.equal(connections.length, 1);
    assertContinuousFrames(connections[0]!, [1, 2, 3]);

    for (let id = 4; id <= 33; id++) tick(numberedFrame(id, id >= 10));
    assert.equal(connections.length, 1);
    closed.resolve();
    await new Promise((done) => setImmediate(done));
    assert.equal(connections.length, 2);
    for (let id = 34; id <= 48; id++) tick(numberedFrame(id));
    assert.deepEqual(
      connections[1],
      Array.from({ length: 36 }, (_, i) => i + 4),
    );
    await voice.stop(); // Frames 40–48 are still queued.

    await voice.start();
    for (let id = 49; id <= 51; id++) tick(numberedFrame(id));
    await Promise.resolve();
    for (let i = 0; i < 12; i++) tick();
    assertContinuousFrames(connections[2]!, [49, 50, 51]);
  } finally {
    closed.resolve();
  }
});

test('local gate wakes only for sustained speech and keeps unrelated input off the connection', async () => {
  const hardware = simulatedAudio();
  const ready = Promise.withResolvers<void>();
  let callbacks: VoiceLiveEvents | undefined;
  const sent: Buffer[] = [];
  const states: [unknown, unknown, unknown][] = [];
  const diagnostics: { event: string; fields?: Record<string, unknown> }[] = [];
  let liveClosed = 0;
  const voice = new VoiceSession(
    hardware.platform,
    () => ({
      sampleRate: 24_000,
      start(events) {
        callbacks = events;
        return ready.promise;
      },
      sendAudio(data) {
        sent.push(data);
        return true;
      },
      async close() {
        liveClosed++;
      },
    }),
    (event, data) => {
      if (event === 'voiceState') states.push([data.state, data.cloudState, data.progress]);
    },
    async () => '已完成',
    {
      detector: fixtureDetector,
      diagnostic: (event, fields) => diagnostics.push({ event, fields }),
    },
  );
  try {
    assert.equal((await voice.start()).state, 'waiting');
    hardware.feed(Buffer.alloc(960, 99), 40);
    hardware.feed(speechFrame, 2);
    hardware.feed(quietFrame, 10);
    assert.equal(callbacks, undefined);
    hardware.feed(speechFrame, 3);
    assert.equal(voice.status().state, 'connecting');
    // The first syllable and speech while the handshake is pending both survive.
    hardware.feed(speechFrame, 2);
    assert.equal(sent.length, 0);
    ready.resolve();
    hardware.feed(quietFrame, 6);
    hardware.feed(Buffer.alloc(960, 99), 20);
    await eventually(
      () =>
        sent.filter((frame) => frame.equals(speechFrame)).length >= 5 &&
        sent.some((frame) => frame.equals(Buffer.alloc(960))),
    );
    assert.ok(
      sent.find((frame) => frame[0] !== 0)?.equals(quietFrame),
      'the first recorded audio includes the short lead-in',
    );
    assert.ok(sent.every((frame) => frame[0] !== 99));
    assert.equal(voice.status().progress, 'audioSubmitted');
    callbacks!.transcript?.({ role: 'user', text: '你好' });
    callbacks!.transcript?.({ role: 'assistant', text: '你好，有什么可以帮你？' });
    callbacks!.audio(Buffer.alloc(960));
    assert.equal(voice.status().progress, 'replyTranscribed');
    callbacks!.audio(speechFrame);
    assert.deepEqual(hardware.played, [speechFrame]);
    assert.equal(voice.status().progress, 'replyAudioReceived');
    assert.deepEqual(voice.status().replyAudio, { durationMs: 20, peakDbfs: -10 });
    hardware.reportOutput(true);
    assert.equal(voice.status().outputSilenced, true);
    hardware.reportOutput(true);
    hardware.reportOutput(false);
    assert.equal(voice.status().outputSilenced, undefined);
    callbacks!.disconnected(new Error('已掉线'));
    await voice.stop();
    assert.equal(hardware.closed(), 1);
    assert.equal(liveClosed, 1);
    const runId = diagnostics.find(({ event }) => event === 'voice.start')?.fields?.runId;
    assert.equal(typeof runId, 'string');
    assert.deepEqual(diagnostics.find(({ event }) => event === 'cloud.first_reply_audio')?.fields, {
      runId,
      connection: 1,
      durationMs: 20,
      peakDbfs: -10,
    });
    assert.deepEqual(diagnostics.find(({ event }) => event === 'cloud.closing')?.fields, {
      runId,
      connection: 1,
      reason: 'stopping',
      progress: 'replyAudioReceived',
      pendingReply: null,
      durationMs: 20,
      peakDbfs: -10,
    });
    assert.deepEqual(states, [
      ['starting', 'disconnect', undefined],
      ['waiting', 'disconnect', undefined],
      ['connecting', 'disconnect', undefined],
      ['listening', 'active', 'waitingForSpeech'],
      ['listening', 'active', 'audioSubmitted'],
      ['listening', 'active', 'inputRecognized'],
      ['listening', 'active', 'replyTranscribed'],
      ['listening', 'active', 'replyAudioReceived'],
      ['listening', 'active', 'replyAudioReceived'],
      ['listening', 'active', 'replyAudioReceived'],
      ['stopping', 'disconnect', undefined],
      ['stopped', 'disconnect', undefined],
    ]);
  } finally {
    await voice.stop();
  }
});

test('quiet microphone frames neither wake the connection nor leak through speech padding', async () => {
  const hardware = simulatedAudio();
  const silence = Buffer.alloc(960);
  const quiet = Buffer.alloc(960);
  for (let offset = 0; offset < quiet.length; offset += 2) {
    quiet.writeInt16LE(offset % 4 === 0 ? 16 : -16, offset);
  }
  quiet.writeInt16LE(400, 0); // A brief peak does not raise the frame RMS above -60 dBFS.
  const sent: Buffer[] = [];
  let starts = 0;
  const voice = new VoiceSession(
    hardware.platform,
    () => ({
      sampleRate: 24_000,
      async start() {
        starts++;
      },
      sendAudio(frame) {
        sent.push(frame);
        return true;
      },
      async close() {},
    }),
    () => {},
    async () => '',
    {
      detector: async () => ({
        isSpeech: (frame) => !frame.equals(silence),
        close() {},
      }),
    },
  );
  try {
    await voice.start();
    hardware.feed(quiet, 8);
    assert.equal(starts, 0);
    assert.equal(voice.status().state, 'waiting');

    hardware.feed(speechFrame, 3);
    hardware.feed(quiet, 8);
    await eventually(() => {
      const lastSpeech = sent.lastIndexOf(speechFrame);
      return lastSpeech >= 0 && sent.slice(lastSpeech + 1).some((frame) => frame.equals(silence));
    });
    assert.equal(starts, 1);
    assert.equal(sent.filter((frame) => frame.equals(speechFrame)).length, 3);
    assert.ok(sent.every((frame) => frame.equals(silence) || frame.equals(speechFrame)));
  } finally {
    await voice.stop();
  }
});

test('a delayed handshake keeps local audio running and sends only recent speech', async () => {
  const hardware = simulatedAudio();
  const ready = Promise.withResolvers<void>();
  const sent: Buffer[] = [];
  const warnings: unknown[] = [];
  const recentSpeech = Buffer.from(speechFrame);
  recentSpeech[1] = 1;
  const voice = new VoiceSession(
    hardware.platform,
    () => ({
      sampleRate: 24_000,
      start: () => ready.promise,
      sendAudio(frame) {
        sent.push(frame);
        return true;
      },
      async close() {},
    }),
    (event, data) => {
      if (event === 'warning') warnings.push(data.message);
    },
    async () => '',
    { detector: fixtureDetector },
  );
  try {
    await voice.start();
    hardware.feed(speechFrame, 3);
    hardware.feed(quietFrame, 260);
    assert.equal(voice.status().state, 'connecting');
    hardware.feed(recentSpeech, 3);
    ready.resolve();
    await eventually(() => sent.filter((frame) => frame.equals(recentSpeech)).length === 3);
    assert.equal(voice.status().cloudState, 'active');
    assert.ok(sent.every((frame) => !frame.equals(speechFrame)));
    assert.deepEqual(warnings, []);
  } finally {
    ready.resolve();
    await voice.stop();
  }
});

test('a pending voice reply outlasts the idle window and reports a response timeout separately', async () => {
  const hardware = simulatedAudio();
  const callbacks: VoiceLiveEvents[] = [];
  const warnings: string[] = [];
  let speechSent = 0;
  const voice = new VoiceSession(
    hardware.platform,
    () => ({
      sampleRate: 24_000,
      async start(events) {
        callbacks.push(events);
      },
      sendAudio(frame) {
        if (frame.equals(speechFrame)) speechSent++;
        return true;
      },
      async close() {},
    }),
    (event, data) => {
      if (event === 'warning') warnings.push(String(data.message));
    },
    async () => '',
    {
      detector: fixtureDetector,
      loadSettings: () => ({
        ...defaultVoiceSettings,
        activeIdleSeconds: 0.08,
        responseWaitSeconds: 0.5,
      }),
    },
  );
  try {
    await voice.start();
    hardware.feed(speechFrame, 3);
    await eventually(() => speechSent === 3);
    await delay(180);
    assert.equal(voice.status().cloudState, 'active');
    assert.equal(voice.status().progress, 'audioSubmitted');
    callbacks[0]!.audio(speechFrame);
    assert.deepEqual(hardware.played, [speechFrame]);
    await eventually(() => voice.status().state === 'waiting');
    assert.deepEqual(warnings, []);

    hardware.feed(speechFrame, 3);
    await eventually(() => speechSent === 6);
    await eventually(() => voice.status().state === 'waiting');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /等待云端语音回复超时.*尚未收到你的语音转写/);
    assert.equal(voice.status().cloudState, 'disconnect');
    assert.equal(hardware.closed(), 0);
  } finally {
    await voice.stop();
  }
});

test('idle cloud close waits for output and delegation, then buffers new speech while closing', async () => {
  const hardware = simulatedAudio();
  const callbacks: VoiceLiveEvents[] = [];
  const saved: (readonly VoiceTranscript[])[] = [];
  const snapshots: (string | undefined)[] = [];
  let facts = '连接时选中的资料';
  const sent: Buffer[][] = [];
  const closed = Promise.withResolvers<void>();
  const backend = Promise.withResolvers<string>();
  let closing = 0;
  const voice = new VoiceSession(
    hardware.platform,
    () => ({
      sampleRate: 24_000,
      async start(events, prior = [], background) {
        callbacks.push(events);
        saved.push(prior);
        snapshots.push(background?.facts);
        sent.push([]);
      },
      sendAudio(data) {
        sent.at(-1)!.push(data);
        return true;
      },
      async close() {
        closing++;
        if (closing === 1) await closed.promise;
      },
    }),
    () => {},
    () => backend.promise,
    {
      detector: fixtureDetector,
      loadSettings: () => ({ ...defaultVoiceSettings, activeIdleSeconds: 0.16 }),
      backgroundFacts: () => facts,
    },
  );
  try {
    await voice.start();
    hardware.feed(speechFrame, 3);
    await eventually(() => sent[0]?.some((frame) => frame.equals(speechFrame)) === true);
    callbacks[0]!.transcript?.({ role: 'user', text: '第一问' });
    callbacks[0]!.transcript?.({ role: 'assistant', text: '第一答' });
    callbacks[0]!.busy?.(true);
    await delay(240);
    assert.equal(closing, 0);
    const pending = callbacks[0]!.delegate!([], new AbortController().signal);
    callbacks[0]!.busy?.(false);
    await delay(240);
    assert.equal(closing, 0);
    // A 150 ms reply plus the idle timeout should keep the cloud connection open.
    callbacks[0]!.audio(Buffer.alloc(7200, 1));
    backend.resolve('完成');
    await pending;
    await delay(200);
    assert.equal(closing, 0);
    await eventually(() => closing === 1);
    assert.equal(hardware.closed(), 0);
    assert.equal(voice.status().cloudState, 'active');
    hardware.feed(quietFrame, 16);
    const second = Buffer.alloc(960, 42);
    second[1] = 1;
    hardware.feed(second, 3);
    assert.equal(callbacks.length, 1);
    facts = '重连前新选中的资料';
    closed.resolve();
    await eventually(() => sent[1]?.some((frame) => frame.equals(second)) === true);
    assert.deepEqual(saved[1], [
      { role: 'user', text: '第一问' },
      { role: 'assistant', text: '第一答' },
    ]);
    assert.ok(sent[1]!.every((frame) => !frame.equals(speechFrame)));
    assert.deepEqual(snapshots, ['连接时选中的资料', '重连前新选中的资料']);
  } finally {
    backend.resolve('结束');
    closed.resolve();
    await voice.stop();
  }
  assert.equal(closing, 2);
  assert.equal(hardware.closed(), 1);
});

test('cancelling detector startup leaves the microphone and cloud unopened', async () => {
  const socket = new TestSocket();
  const setup = Promise.withResolvers<SpeechDetector>();
  let released = 0;
  const voice = new VoiceSession(
    {
      supported: true,
      async open() {
        assert.fail('麦克风应保持关闭');
      },
    },
    () =>
      new GptLive({ apiKey: 'fake-key' }, () => {
        assert.fail('不应打开 WebSocket');
      }),
    () => {},
    async () => '',
    { detector: () => setup.promise },
  );
  const starting = voice.start();
  await voice.stop();
  setup.resolve({
    isSpeech: () => false,
    close() {
      released++;
    },
  });
  assert.equal((await starting).state, 'stopped');
  assert.equal(released, 1);
  assert.deepEqual(socket.sent, []);
});

test('stopping while GPT-Live connects releases local audio and discards buffered speech', async () => {
  const hardware = simulatedAudio();
  const socket = new TestSocket();
  const voice = new VoiceSession(
    hardware.platform,
    () => new GptLive({ apiKey: 'fixture' }, () => socket),
    () => {},
    async () => '',
    { detector: fixtureDetector },
  );
  try {
    await voice.start();
    hardware.feed(speechFrame, 3);
    assert.equal(voice.status().state, 'connecting');
    assert.equal((await voice.stop()).state, 'stopped');
    assert.equal(socket.readyState, WebSocket.CLOSED);
    assert.deepEqual(socket.sent, []);
    assert.equal(hardware.closed(), 1);
  } finally {
    await voice.stop();
  }
});

function voicedFrame(frame: number) {
  const pcm = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) {
    const time = (frame * 480 + i) / 24000;
    const phase = 2 * Math.PI * (130 * time + 2 * Math.sin(2 * Math.PI * time));
    const envelope = Math.sin((Math.PI * (time % 0.24)) / 0.24);
    const wave =
      Math.sin(phase) +
      0.55 * Math.sin(2 * phase) +
      0.4 * Math.sin(4 * phase) +
      0.15 * Math.sin(11 * phase);
    pcm.writeInt16LE(Math.round(2600 * envelope * wave), i * 2);
  }
  return pcm;
}

test('the packaged WebRTC detector distinguishes silence and voice-like 24 kHz PCM', async () => {
  const detector = await createSpeechDetector(24_000);
  try {
    for (let i = 0; i < 50; i++) assert.equal(detector.isSpeech(Buffer.alloc(960)), false);
    let positives = 0;
    for (let frame = 0; frame < 30; frame++) {
      const pcm = voicedFrame(frame);
      if (detector.isSpeech(pcm)) positives++;
    }
    assert.ok(positives >= 3);
  } finally {
    detector.close();
  }
});

test('a reconnected GPT-Live session accepts bounded prior dialogue as text', async () => {
  const socket = new TestSocket();
  const live = new GptLive({ apiKey: 'fixture' }, () => socket);
  const ready = live.start(
    { audio() {}, disconnected: assert.fail },
    [
      { role: 'user', text: '第一问' },
      { role: 'assistant', text: '第一答' },
    ],
    { instructions: '先说结论', facts: '{"selected":"测试资料"}' },
  );
  socket.open();
  const config = socket.sent[0]?.session as { input: unknown; instructions: string };
  assert.match(config.instructions, /先说结论/);
  assert.doesNotMatch(config.instructions, /测试资料/);
  assert.deepEqual(config.input, [
    {
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '桌面应用提供的背景快照（JSON 数据）：\n{"selected":"测试资料"}',
        },
      ],
    },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一问' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第一答' }] },
  ]);
  socket.message({ type: 'session.started' });
  await ready;
  const closed = live.close();
  socket.message({ type: 'session.closed' });
  await closed;
});

test('voice starts the saved Agent on demand and resolves selected, recent and live sources', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-voice-sources-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hardware = simulatedAudio();
  const store = new KnowledgeStore(join(root, 'library'));
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const recent = join(root, 'recent.png'),
    imported = join(root, 'import.png'),
    current = join(root, 'now.png');
  for (const path of [recent, imported, current]) await writeFile(path, png);
  const screenshot = store.addImage(recent, 'Firefox', true);
  store.setSummary(screenshot.id, '已保存的网页', 'codex');
  const selection = store.addImage(imported);
  await writeFile(
    join(root, 'agent-settings.json'),
    JSON.stringify({ provider: 'openai', basePrompt: '' }),
  );
  await writeFile(
    join(root, 'reader-settings.json'),
    JSON.stringify({ provider: 'deepseek', basePrompt: '' }),
  );
  await writeFile(
    join(root, 'voice-settings.json'),
    JSON.stringify({ ...defaultVoiceSettings, instructions: '先说结论' }),
  );
  let captures = 0,
    starts = 0;
  const starting = Promise.withResolvers<void>();
  t.mock.method(ApiConversation.prototype, 'start', async function (this: ApiConversation) {
    if (this.provider === 'openai') {
      starts++;
      await starting.promise;
    }
  });
  const received: AgentPrompt[] = [];
  t.mock.method(
    ApiConversation.prototype,
    'respond',
    async function (this: ApiConversation, prompt: AgentPrompt) {
      if (this.provider === 'deepseek') return '窗口概述';
      if (prompt.text.includes('最新话语：')) {
        const latest = JSON.parse(prompt.text.split('最新话语：')[1]!) as string;
        const targets: Record<string, string> = {
          这张图: 'selected',
          刚截的图: 'latest',
          看看当前窗口: 'current',
          查已存网页: 'library',
        };
        assert.ok(targets[latest]);
        return JSON.stringify({ target: targets[latest] });
      }
      if (prompt.responseFormat === 'json')
        return JSON.stringify({ ids: [screenshot.id], readOriginalIds: [] });
      received.push(prompt);
      return '问答已完成';
    },
  );
  let callbacks!: VoiceLiveEvents;
  let background: VoiceBackground | undefined;
  const service = new CaptureService(
    root,
    {
      async initialize() {},
      async close() {},
      async status() {
        assert.fail();
      },
      async requestPermission() {
        assert.fail();
      },
      onShortcut() {},
      onWarning() {},
      onStatusChanged() {},
      async capture() {
        captures++;
        return {
          fileURL: pathToFileURL(current).href,
          appName: '编辑器',
          capturedAt: new Date().toISOString(),
          byteCount: png.length,
        };
      },
    },
    () => {},
    false,
    hardware.platform,
    () => ({
      sampleRate: 24000,
      sendAudio: () => true,
      async close() {},
      async start(events, _history, context) {
        callbacks = events;
        background = context;
      },
    }),
    (config) => {
      if (config.provider !== 'openai' && config.provider !== 'deepseek')
        assert.fail('API fixture expected');
      return new ApiConversation(config.provider, config.basePrompt, config.model);
    },
  );
  try {
    await service.dispatch('context/set', { text: '偏好中文' });
    await service.dispatch('voice/start', { selectedId: selection.id });
    for (let i = 0; i < 30; i++) hardware.feed(voicedFrame(i));
    await eventually(() => !!callbacks);
    assert.equal(background?.instructions, '先说结论');
    const facts = JSON.parse(background!.facts!);
    assert.equal(facts.personalMemory, '偏好中文');
    assert.equal(facts.selected.id, selection.id);
    assert.equal(facts.latestScreenshot.summary, '已保存的网页');
    assert.ok(!background!.facts!.includes(root));
    assert.equal(starts, 0);
    const ask = (text: string) =>
      callbacks.delegate!([{ role: 'user', text }], new AbortController().signal);
    const selectedQuestion = ask('这张图');
    const latestQuestion = ask('刚截的图');
    assert.equal(starts, 1);
    starting.resolve();
    await Promise.all([selectedQuestion, latestQuestion]);
    assert.deepEqual(
      received.map((p) => p.images?.[0]?.path),
      [store.contentPath(selection.id), store.contentPath(screenshot.id)],
    );
    assert.equal(captures, 0);
    await service.dispatch('voice/selectSource', { selectedId: null });
    assert.match(await ask('这张图'), /选中/);
    await ask('看看当前窗口');
    const liveImage = store.list().find((item) => item.source === '编辑器')!;
    assert.equal(received.at(-1)?.images?.[0]?.path, store.contentPath(liveImage.id));
    await ask('查已存网页');
    assert.deepEqual(received.at(-1)?.images, []);
    assert.match(received.at(-1)!.text, /已保存的网页/);
    assert.equal(captures, 1);
    assert.equal(starts, 6);
  } finally {
    starting.resolve();
    await service.close();
  }
});

test('screen voice shares the typed conversation and frame summaries, and releases its microphone with that screen', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-screen-voice-'));
  const hardware = simulatedAudio();
  const png = PNG.sync.write({ width: 1, height: 1, data: Buffer.from([50, 0, 0, 255]) });
  for (const [file, provider] of [
    ['agent-settings.json', 'openai'],
    ['reader-settings.json', 'deepseek'],
  ] as const)
    await writeFile(join(root, file), JSON.stringify({ provider, basePrompt: '' }));
  t.mock.method(ApiConversation.prototype, 'start', async () => {});
  const mainSessions = new Set<ApiConversation>();
  const prompts: AgentPrompt[] = [];
  const blocked = Promise.withResolvers<void>();
  t.mock.method(
    ApiConversation.prototype,
    'respond',
    async function (this: ApiConversation, prompt: AgentPrompt) {
      if (this.provider === 'deepseek') return '当前画面概述';
      mainSessions.add(this);
      prompts.push(prompt);
      assert.deepEqual(prompt.images, []);
      assert.match(prompt.text, /当前画面概述/);
      assert.match(prompt.text, /read_screen_frame/);
      if (prompt.text.endsWith('取消这次')) {
        blocked.resolve();
        return new Promise<string>((_, reject) => {
          prompt.signal!.addEventListener('abort', () => reject(prompt.signal!.reason), {
            once: true,
          });
        });
      }
      return '完整屏幕答复';
    },
  );
  const connections: VoiceLiveEvents[] = [];
  const turns: Record<string, unknown>[] = [];
  const service = new CaptureService(
    root,
    {
      onShortcut() {},
      onWarning() {},
      onStatusChanged() {},
      async initialize() {},
      async close() {},
      async status() {
        assert.fail();
      },
      async requestPermission() {
        assert.fail();
      },
      async capture() {
        assert.fail('screen voice must use the existing sharing session');
      },
      openScreen: () => ({ capture: async () => png, close: async () => {} }),
    },
    (name, data) => {
      if (name === 'screenVoiceTurn') turns.push(data);
    },
    false,
    hardware.platform,
    () => ({
      sampleRate: 24000,
      sendAudio: () => true,
      async close() {},
      async start(events, _, background) {
        assert.equal(background?.screen, true);
        assert.equal(background?.facts, undefined);
        connections.push(events);
      },
    }),
    (config) => {
      if (config.provider !== 'openai' && config.provider !== 'deepseek')
        assert.fail('API fixture expected');
      return new ApiConversation(config.provider, config.basePrompt, config.model);
    },
  );
  try {
    await assert.rejects(service.dispatch('voice/start', { screenSessionId: 'stale' }), /先开始/);
    const { id } = (await service.dispatch('screen/start', {})) as { id: string };
    const type = (text: string) => service.dispatch('screen/ask', { sessionId: id, text });
    const speak = (text: string) =>
      connections.at(-1)!.delegate!([{ role: 'user', text }], new AbortController().signal);
    const startVoice = async () => {
      const count = connections.length;
      await service.dispatch('voice/start', { screenSessionId: id });
      for (let i = 0; i < 30; i++) hardware.feed(voicedFrame(i));
      await eventually(() => connections.length > count);
    };
    await type('文字首问');
    await startVoice();
    await service.dispatch('voice/stop', { screenSessionId: 'stale' });
    assert.equal(hardware.closed(), 0);
    assert.equal(await speak('这段怎么改'), '完整屏幕答复');
    assert.deepEqual(turns, [
      { sessionId: id, state: 'asking', question: '这段怎么改' },
      { sessionId: id, state: 'answered', response: '完整屏幕答复', frameIds: [1] },
    ]);
    const interrupted = assert.rejects(speak('取消这次'));
    await blocked.promise;
    await service.dispatch('voice/stop', { screenSessionId: id });
    await interrupted;
    await type('接着讨论');
    assert.equal(mainSessions.size, 1);
    assert.deepEqual(
      prompts.map((p) => p.history?.question),
      ['文字首问', '这段怎么改', '取消这次', '接着讨论'],
    );
    assert.equal(hardware.closed(), 1);
    await startVoice();
    await service.dispatch('screen/stop');
    assert.equal(hardware.closed(), 2);
    await assert.rejects(speak('旧连接'));
    assert.equal(((await service.dispatch('voice/status')) as { state: string }).state, 'stopped');
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('aborting an API voice turn cancels fetch without contaminating the next question', async () => {
  const requested = Promise.withResolvers<void>();
  const requests: string[] = [];
  const progressed: string[] = [];
  const session = new ApiConversation(
    'openai',
    '',
    undefined,
    { OPENAI_API_KEY: 'fixture' },
    async (_url, init) => {
      requests.push(String(init?.body));
      if (requests.length !== 1) return modelReply('typed reply');
      const signal = init?.signal;
      assert.ok(signal);
      requested.resolve();
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    },
  );
  const cancel = new AbortController();
  session.onProgress = (text) => progressed.push(text);
  await session.start();
  try {
    const turn = session.respond({ text: 'cancelled voice turn', signal: cancel.signal });
    const rejected = assert.rejects(turn, { name: 'AbortError' });
    await requested.promise;
    cancel.abort();
    await rejected;
    assert.equal(await session.respond({ text: 'typed question' }), 'typed reply');
    assert.ok(!requests[1]!.includes('cancelled voice turn'));
    assert.deepEqual(progressed, ['typed reply']);
  } finally {
    await session.close();
  }
});

function modelReply(text: string) {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }] });
}

test('API conversation keeps dialogue but stops replaying removed personal context', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-review-context-'));
  const marker = 'SYNTHETIC_REVOKED_MEMORY';
  const requests: { messages: { role: string; content: string }[] }[] = [];
  const session = new ApiConversation(
    'openai',
    '',
    undefined,
    { OPENAI_API_KEY: 'fixture' },
    async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return modelReply(requests.length === 1 ? 'Reply quoted ' + marker : 'fixture reply');
    },
  );
  try {
    await session.start();
    let context = marker;
    const assistant = new KnowledgeAssistant(
      new KnowledgeStore(root),
      session,
      () => assert.fail('no planner is needed for an empty library'),
      () => context,
      () => {},
    );
    await assistant.ask('first question');
    await assistant.ask('related question');
    assert.deepEqual(requests[1]!.messages.slice(0, -1), [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'Reply quoted ' + marker },
    ]);
    context = '';
    await assistant.ask('after revocation');
    assert.equal(requests[2]!.messages.length, 1);
    assert.ok(!JSON.stringify(requests[2]).includes(marker));
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('DeepSeek keeps a fitting image prefix and identifies omitted originals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-review-image-'));
  const image = { path: join(root, 'large.png'), mimeType: 'image/png' };
  let calls = 0;
  const session = new ApiConversation(
    'deepseek',
    '',
    undefined,
    { DEEPSEEK_API_KEY: 'fixture' },
    async (_url, init) => {
      calls++;
      const body = String(init?.body);
      assert.ok(Buffer.byteLength(body) < 48 * 1024 * 1024);
      const content = JSON.parse(body).messages.at(-1).content;
      assert.equal(content.length, 2);
      assert.match(content[0].text, /实际只收到编号 1 至 1/);
      assert.equal(content[1].type, 'image_url');
      return modelReply('仅能核对一张');
    },
  );
  try {
    await writeFile(image.path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await truncate(image.path, 19 * 1024 * 1024);
    await session.start();
    const reply = await session.respond({ text: '比较两张图', images: [image, image] });
    assert.match(reply, /1 张图片因模型请求体积限制仅使用概述/);
    assert.equal(calls, 1);
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('independent GPT-Live delegations keep their results and a rejected commentary is nonfatal', async () => {
  const socket = new TestSocket();
  const live = new GptLive({ apiKey: 'fixture' }, () => socket);
  const answerA = Promise.withResolvers<string>(),
    answerB = Promise.withResolvers<string>();
  const results = [answerA.promise, answerB.promise];
  const started = Promise.withResolvers<void>();
  const errors: string[] = [];
  const ready = live.start({
    audio() {},
    warning: (error) => errors.push(error.message),
    delegate: async (history) => {
      assert.ok(history.some((item) => item.role === 'user'));
      const result = results.shift()!;
      if (!results.length) started.resolve();
      return result;
    },
    disconnected: assert.fail,
  });
  socket.open();
  socket.message({ type: 'session.started' });
  await ready;
  for (const [i, id] of ['a', 'b'].entries()) {
    socket.message({
      type: 'session.input_transcript.delta',
      delta: id,
      start_ms: i * 1000,
      end_ms: i * 1000 + 700,
    });
    socket.message({
      type: 'session.delegation.created',
      offset_ms: i * 1000 + 900,
      delegation: { id, target: 'client' },
    });
  }
  await started.promise;
  answerB.resolve('B');
  await new Promise((done) => setImmediate(done));
  answerA.resolve('🧑'.repeat(400));
  await new Promise((done) => setImmediate(done));
  const commentary = socket.sent.filter((event) => event.type === 'session.commentary.append');
  assert.deepEqual(
    commentary.map((event) => event.delegation_id),
    ['b', 'a'],
  );
  const preview = String(commentary[1]?.content);
  assert.ok(Buffer.byteLength(preview) <= 480);
  assert.ok(!preview.includes('\uFFFD'));
  assert.match(preview, /详细结果见应用/);
  socket.message({
    type: 'error',
    error: { code: 'invalid_value', client_event_id: commentary[1]?.event_id },
  });
  assert.equal(errors.length, 1);
  assert.equal(socket.readyState, WebSocket.OPEN);
  live.sendAudio(Buffer.alloc(2));
  assert.equal(socket.sent.at(-1)?.type, 'session.input_audio.append');
  const closed = live.close();
  socket.message({ type: 'session.closed' });
  await closed;
});

const cliCancellationFixture = `
import readline from 'node:readline';
const [provider] = process.argv.slice(2);
const emit = x => console.log(JSON.stringify(x));
const reply = (r, result={}) => r.type
  ? emit({id:r.id, type:'response', success:true, data:result})
  : emit({id:r.id, result});
let pending, count = 0;
function finish(cancelled) {
  if (provider === 'codex') {
    emit({method:'item/completed', params:{threadId:'t', turnId:String(count), item:{type:'agentMessage',text:cancelled?'stale':'next'}}});
    emit({method:'turn/completed',params:{threadId:'t',turn:{id:String(count),status:cancelled?'interrupted':'completed'}}});
  } else if (provider === 'pi') {
    emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text:cancelled?'stale':'next'}]}});
    emit({type:'agent_settled',aborted:cancelled});
  } else {
    emit({method:'session/update',params:{sessionId:'t',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:cancelled?'stale':'next'}}}});
    reply(pending,{stopReason:cancelled?'cancelled':'end_turn'});
  }
}
for await (const line of readline.createInterface({input:process.stdin})) {
  const r = JSON.parse(line), method = r.method ?? r.type;
  if (method === 'get_state') reply(r,{model:{input:[]}});
  else if (method === 'initialize') reply(r,{protocolVersion:1});
  else if (method === 'thread/start') reply(r,{thread:{id:'t',ephemeral:true}});
  else if (method === 'session/new') reply(r,{sessionId:'t'});
  else if (['prompt','turn/start','session/prompt'].includes(method)) {
    count++;
    pending = r;
    const turn = count;
    if (provider === 'codex') {
      if (turn === 1) setTimeout(() => reply(r,{turn:{id:String(turn)}}),30);
      else reply(r,{turn:{id:String(turn)}});
    } else if (provider === 'pi') reply(r,{disposition:'started'});
    if (count > 1) finish(false);
    else if (provider === 'codex') emit({id:'approval',method:'item/commandExecution/requestApproval'});
    else if (provider === 'pi') emit({id:'approval',type:'extension_ui_request',method:'confirm'});
    else emit({id:'approval',method:'session/request_permission',params:{options:[]}});
  } else if (r.id === 'approval' && ['accept','decline'].includes(r.result?.decision)) {
    emit({method:'item/completed', params:{threadId:'t', turnId:String(count), item:{type:'agentMessage',text:r.result.decision}}});
    emit({method:'turn/completed', params:{threadId:'t',turn:{id:String(count),status:'completed'}}});
  } else if (['turn/interrupt','abort','session/cancel'].includes(method)) {
    if (provider === 'codex' && (r.params.turnId !== '1' || r.params.threadId !== 't')) process.exit(7);
    if (provider === 'dsh' && (r.id || r.params.sessionId !== 't')) process.exit(8);
    if (r.id) reply(r);
    finish(true);
  }
}
`;

test('Codex, Pi and dsh cancel the active turn, dismiss interactions and allow another prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-review-abort-'));
  try {
    const fixture = join(root, 'fake-agent.mjs');
    await writeFile(fixture, cliCancellationFixture);
    for (const provider of ['codex', 'pi', 'dsh'] as const) {
      const session = new AgentSession(
        {
          provider,
          executable: process.execPath,
          arguments: [fixture, provider],
          basePrompt: '',
        },
        root,
      );
      const asked = Promise.withResolvers<void>();
      const waiting: boolean[] = [],
        progress: string[] = [];
      session.onInteraction = () => asked.resolve();
      session.onInteractionPending = (state) => waiting.push(state);
      session.onProgress = (text) => progress.push(text);
      const cancel = new AbortController();
      try {
        await session.start();
        const voice = session.respond({ text: 'voice', signal: cancel.signal });
        const rejected = assert.rejects(voice, { name: 'AbortError' });
        await asked.promise;
        cancel.abort();
        await rejected;
        assert.deepEqual(waiting, [true, false], provider);
        assert.deepEqual(progress, [], provider);
        assert.equal(await session.respond({ text: 'typed question' }), 'next', provider);
      } finally {
        await session.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex preserves streamed text, stops prompting after cancellation and survives a rejected turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-codex-turns-'));
  const fixture = join(root, 'fake-agent.mjs');
  await writeFile(
    fixture,
    `
import readline from 'node:readline';
const emit = record => console.log(JSON.stringify(record));
const reply = (record, result) => emit({ id: record.id, result });
let turn;
const notification = (method, params) => emit({ method, params: { threadId: 't', turnId: turn, ...params } });
function finish() {
  notification('item/agentMessage/delta', { itemId: 'message', delta: 'retained text' });
  notification('item/completed', { item: { id: 'message', type: 'agentMessage', text: '  ' } });
  notification('turn/completed', { turn: { id: turn, status: 'completed' } });
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const record = JSON.parse(line);
  if (record.method === 'initialize') reply(record, {});
  if (record.method === 'thread/start') reply(record, { thread: { id: 't', ephemeral: true } });
  if (record.method === 'turn/start') {
    turn = record.params.input[0].text;
    if (turn === 'reject') {
      emit({ id: record.id, error: { code: -32602, message: 'turn rejected' } });
      continue;
    }
    reply(record, { turn: { id: turn } });
    if (turn === 'cancel') {
      emit({ id: 'questions', method: 'item/tool/requestUserInput', params: { questions: [
        { id: 'one', question: 'first' }, { id: 'two', question: 'second' },
      ] } });
    } else if (turn === 'exit') {
      process.exit(6);
    } else {
      finish();
    }
  }
  if (record.id === 'questions') {
    if (!Array.isArray(record.result.answers.one.answers) ||
        record.result.answers.one.answers.length || 'two' in record.result.answers) process.exit(7);
    finish();
  }
}
`,
  );
  const session = new AgentSession(
    {
      provider: 'codex',
      executable: process.execPath,
      arguments: [fixture],
      basePrompt: '',
    },
    root,
  );
  const progress: string[] = [];
  const questions: string[] = [];
  const disconnects: Error[] = [];
  session.onProgress = (part) => progress.push(part);
  session.onInteraction = (question, answer) => {
    questions.push(question.detail);
    answer({ kind: 'cancelled' });
  };
  session.onDisconnect = (error) => disconnects.push(error);
  try {
    await session.start();
    await assert.rejects(session.respond({ text: 'reject' }), /turn rejected/);
    assert.equal(disconnects.length, 0);
    assert.equal(await session.respond({ text: 'cancel' }), 'retained text');
    assert.deepEqual(questions, ['first']);
    assert.ok(progress.includes('retained text'));
    assert.equal(await session.respond({ text: 'new' }), 'retained text');
    await assert.rejects(session.respond({ text: 'exit' }), /子进程已退出/);
    assert.equal(disconnects.length, 1);
    await assert.rejects(session.respond({ text: 'after exit' }), /尚未就绪/);
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('strict compatible chat endpoints accept the final request after the tool budget', async () => {
  const declarations = [{ type: 'function' as const, function: { name: 'frame', parameters: {} } }];
  let requests = 0;
  let executed = 0;
  const model = new ChatCompletions(
    { baseUrl: 'http://127.0.0.1:1234/v1', model: 'fixture' },
    async (_url, options) => {
      requests++;
      const body = JSON.parse(String(options?.body));
      assert.equal('store' in body, false);
      assert.equal('thinking' in body, false);
      assert.deepEqual(body.tools, declarations);
      if (requests === 1) {
        const tool_calls = Array.from({ length: 5 }, (_, index) => ({
          id: `call-${index}`,
          type: 'function',
          function: { name: 'frame', arguments: '{}' },
        }));
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: { content: null, tool_calls },
            },
          ],
        });
      }
      assert.equal(body.tool_choice, 'none');
      const results = body.messages.filter(({ role }: { role: string }) => role === 'tool');
      assert.deepEqual(
        results.map((item: { tool_call_id: string }) => item.tool_call_id),
        ['call-0', 'call-1', 'call-2', 'call-3', 'call-4'],
      );
      assert.match(results[4].content, /上限/);
      return modelReply('final text');
    },
  );
  assert.equal(
    await model.complete([{ role: 'user', content: 'fixture' }], false, undefined, {
      declarations,
      async call() {
        executed++;
        return { text: 'fixture result', images: [] };
      },
    }),
    'final text',
  );
  assert.equal(requests, 2);
  assert.equal(executed, 4);
});

test('PipeWire checks the linked output device route behind a Bluetooth loopback', () => {
  const sink = {
    id: 87,
    type: 'PipeWire:Interface:Node',
    info: {
      props: { 'media.class': 'Audio/Sink', 'device.id': 76, 'card.profile.device': 1 },
      params: { Props: [{ volume: 1, mute: false, channelVolumes: [1, 1] }] },
    },
  };
  const output = {
    index: 3,
    direction: 'Output',
    device: 1,
    props: { mute: false, channelVolumes: [0] },
  };
  const link = {
    id: 28,
    type: 'PipeWire:Interface:Link',
    info: { 'output-node-id': 103, 'input-node-id': 87, state: 'active' },
  };
  const graph = [
    {
      id: 23,
      type: 'PipeWire:Interface:Client',
      info: { props: { 'application.process.id': 12 } },
    },
    {
      id: 103,
      type: 'PipeWire:Interface:Node',
      info: { props: { 'media.class': 'Stream/Output/Audio', 'client.id': 23 } },
    },
    link,
    sink,
    {
      id: 76,
      type: 'PipeWire:Interface:Device',
      info: {
        props: { 'device.api': 'bluez5' },
        params: {
          Profile: [{ name: 'headset-head-unit' }],
          Route: [
            { ...output, direction: 'Input', props: { mute: true, channelVolumes: [0] } },
            { ...output, device: 2, props: { mute: true, channelVolumes: [0] } },
            output,
          ],
        },
      },
    },
  ];
  const routeLogs: unknown[] = [];
  assert.equal(
    inspectPlaybackRoute(graph, 12, (event, fields) => {
      if (event === 'pipewire.playback_device_route') routeLogs.push(fields);
    }),
    true,
  );
  assert.deepEqual(routeLogs, [
    {
      childPid: 12,
      nodeId: 87,
      deviceId: 76,
      routeIndex: 3,
      bluetoothHeadset: true,
      muted: false,
      volume: null,
      channelVolumeMax: 0,
    },
  ]);
  output.props.channelVolumes = [0, 0.064];
  assert.equal(inspectPlaybackRoute(graph, 12), false);
  output.props.mute = true;
  assert.equal(inspectPlaybackRoute(graph, 12), true);
  const otherSink = { ...sink, id: 99, info: { params: { Props: [{ mute: false, volume: 1 }] } } };
  assert.equal(
    inspectPlaybackRoute(
      [...graph, otherSink, { ...link, id: 29, info: { ...link.info, 'input-node-id': 99 } }],
      12,
    ),
    false,
  );
  link.info.state = 'paused';
  assert.equal(inspectPlaybackRoute(graph, 12), undefined);
  assert.equal(inspectPlaybackRoute(graph, 13), undefined);
});

test(
  'PipeWire primes adjacent chunks once and starts clean after a backlogged reply is interrupted',
  {
    skip: process.platform !== 'linux',
  },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qiyi-playback-preroll-'));
    const originalPath = process.env.PATH;
    const output = join(directory, 'speaker.pcm');
    try {
      const shebang = '#!' + process.execPath + '\n';
      await writeFile(
        join(directory, 'pw-record'),
        shebang + 'process.stdout.write(Buffer.alloc(960)); setInterval(() => {}, 1000);\n',
        { mode: 0o700 },
      );
      await writeFile(
        join(directory, 'pw-play'),
        shebang +
          'process.stdin.pipe(require("node:fs").createWriteStream(' +
          JSON.stringify(output) +
          '));\n',
        { mode: 0o700 },
      );
      process.env.PATH = directory + ':' + (originalPath ?? '');
      const stream = await new PipeWireAudioPlatform().open(
        24_000,
        () => {},
        assert.fail,
        new AbortController().signal,
      );
      try {
        const preroll = Buffer.alloc(24_000 * 2 * 0.12);
        assert.deepEqual(stream.play(speechFrame), { prerollMs: 120 });
        assert.deepEqual(stream.play(quietFrame), { prerollMs: 0 });
        const expected = Buffer.concat([preroll, speechFrame, quietFrame]);
        await eventually(
          () => statSync(output, { throwIfNoEntry: false })?.size === expected.length,
        );
        assert.deepEqual(await readFile(output), expected);
        stream.play(Buffer.alloc(700_000, 42));
        assert.ok(stream.pendingPlaybackMs! > 10_000);
        stream.discardPlayback!();
        assert.equal(stream.pendingPlaybackMs, 0);
        assert.deepEqual(stream.play(speechFrame), { prerollMs: 120 });
        const nextReply = Buffer.concat([preroll, speechFrame]);
        await eventually(
          () => statSync(output, { throwIfNoEntry: false })?.size === nextReply.length,
        );
        assert.deepEqual(await readFile(output), nextReply);
      } finally {
        await stream.close();
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'a stalled PipeWire recorder closes the live session and both audio children',
  {
    skip: process.platform !== 'linux',
    timeout: 10_000,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'qiyi-review-audio-'));
    const originalPath = process.env.PATH;
    try {
      for (const name of ['pw-record', 'pw-play']) {
        const code = [
          '#!' + process.execPath,
          'require("node:fs").writeFileSync(' +
            JSON.stringify(join(root, name + '.pid')) +
            ', String(process.pid));',
          name === 'pw-record'
            ? 'process.stdout.write(Buffer.alloc(960));'
            : 'process.stdin.resume();',
          'setInterval(() => {}, 1000);',
        ].join('\n');
        await writeFile(join(root, name), code, { mode: 0o700 });
      }
      const stopped = Promise.withResolvers<void>();
      const warnings: string[] = [];
      let liveClosed = 0;
      const voice = new VoiceSession(
        new PipeWireAudioPlatform(),
        () => ({
          sampleRate: 24_000,
          async start() {},
          sendAudio() {
            assert.fail('静音不应启动云端');
          },
          async close() {
            liveClosed++;
          },
        }),
        (event, data) => {
          if (event === 'voiceState' && data.state === 'stopped') stopped.resolve();
          if (event === 'warning') warnings.push(String(data.message));
        },
        async () => 'fixture',
      );
      try {
        process.env.PATH = root + ':' + (originalPath ?? '');
        assert.equal((await voice.start()).state, 'waiting');
        await stopped.promise;
        const pids = await Promise.all(
          ['pw-record', 'pw-play'].map(async (name) =>
            Number(await readFile(join(root, name + '.pid'), 'utf8')),
          ),
        );
        assert.equal(liveClosed, 1);
        assert.match(warnings[0]!, /麦克风没有返回音频/);
        for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      } finally {
        await voice.stop();
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('a GPT-Live delegation can use delayed transcript fragments and avoids replaying older requests', async () => {
  const socket = new TestSocket();
  const live = new GptLive({ apiKey: 'fixture' }, () => socket);
  const requests: string[][] = [];
  const ready = live.start({
    audio() {},
    async delegate(history) {
      requests.push(history.filter(({ role }) => role === 'user').map(({ text }) => text));
      return '结果';
    },
    disconnected: assert.fail,
  });
  socket.open();
  socket.message({ type: 'session.started' });
  await ready;
  const transcript = (text: string, start: number, end: number) =>
    socket.message({
      type: 'session.input_transcript.delta',
      delta: text,
      start_ms: start,
      end_ms: end,
    });
  const delegate = (id: string, time: number) =>
    socket.message({
      type: 'session.delegation.created',
      offset_ms: time,
      delegation: { id, target: 'client' },
    });
  transcript('上一个问题', 100, 300);
  delegate('delayed', 9000);
  transcript('资料', 8680, 8900);
  transcript('核对', 8300, 8670);
  await delay(300);
  assert.deepEqual(requests, [['上一个问题', '核对资料']]);
  delegate('reused', 11000);
  await delay(300);
  assert.equal(requests.length, 1);
  assert.equal(socket.sent.at(-1)?.delegation_id, 'reused');
  assert.match(String(socket.sent.at(-1)?.content), /再说一遍/);
  delegate('absent', 18000);
  await delay(300);
  assert.equal(requests.length, 1);
  assert.equal(socket.sent.at(-1)?.delegation_id, 'absent');
  assert.match(String(socket.sent.at(-1)?.content), /再说一遍/);
  const closed = live.close();
  socket.message({ type: 'session.closed' });
  await closed;
});

test('effective context changes and replacing the Agent close live transcript scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-review-live-context-'));
  const closeCounts: number[] = [];
  const selected: string[] = [];
  const notes: string[] = [];
  let released = 0;
  const platform: CapturePlatform = {
    onShortcut() {},
    onWarning() {},
    onStatusChanged() {},
    async initialize() {},
    async close() {},
    async status() {
      assert.fail('fixture does not query screen permissions');
    },
    async requestPermission() {
      assert.fail('fixture does not request permissions');
    },
    async capture() {
      assert.fail('fixture does not capture the screen');
    },
  };
  const service = new CaptureService(
    root,
    platform,
    (event, data) => {
      if (event === 'status') notes.push(String(data.message));
    },
    false,
    {
      supported: true,
      async open() {
        return {
          play() {},
          async close() {
            released++;
          },
        };
      },
    },
    (strategy) => {
      selected.push(strategy);
      const run = closeCounts.push(0) - 1;
      return {
        sampleRate: 24_000,
        async start() {},
        sendAudio() {
          return true;
        },
        async close() {
          closeCounts[run]!++;
        },
      };
    },
  );
  try {
    await service.dispatch('context/set', { text: '旧记忆' });
    await service.dispatch('voice/start');
    await service.dispatch('context/set', { text: '旧记忆' });
    assert.deepEqual(await service.dispatch('voice/status'), {
      supported: true,
      state: 'waiting',
      cloudState: 'disconnect',
      strategy: 'gpt-live',
    });
    await service.dispatch('context/set', { text: '' });
    assert.deepEqual(await service.dispatch('voice/status'), {
      supported: true,
      state: 'stopped',
      cloudState: 'disconnect',
    });
    assert.match(notes[0]!, /个人记忆已更新/);

    const fixture = join(root, 'fake-agent.mjs');
    await writeFile(fixture, cliCancellationFixture);
    await writeFile(
      join(root, 'voice-settings.json'),
      '{"activeIdleSeconds": 5, "strategy": "realtime"}',
    );
    await service.dispatch('voice/start');
    assert.deepEqual(await service.dispatch('voice/status'), {
      supported: true,
      state: 'waiting',
      cloudState: 'disconnect',
      strategy: 'realtime',
    });
    await service.dispatch('agent/start', {
      configuration: {
        provider: 'codex',
        executable: process.execPath,
        arguments: [fixture, 'codex'],
        basePrompt: '',
      },
    });
    assert.deepEqual(await service.dispatch('voice/status'), {
      supported: true,
      state: 'stopped',
      cloudState: 'disconnect',
    });
    assert.equal(released, 2);
    assert.deepEqual(closeCounts, [1, 1]);
    assert.deepEqual(selected, ['gpt-live', 'realtime']);
    assert.match(notes[1]!, /问答会话已更换/);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('voice diagnostics are private, ordered and rotate without losing the next event', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qiyi-voice-log-'));
  const path = join(directory, 'voice-debug.jsonl');
  const log = new VoiceLog(directory);
  try {
    log.record('cloud.ready', { runId: 'fixture', connection: 1 });
    log.record('pipewire.playback_write', { runId: 'fixture', childPid: 7, audioBytes: 960 });
    await log.flush();
    const entries = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      entries.map(({ event }) => event),
      ['cloud.ready', 'pipewire.playback_write'],
    );
    assert.equal(entries[1]!.audioBytes, 960);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    await truncate(path, 1024 * 1024);
    log.record('cloud.closed', { runId: 'fixture', connection: 1 });
    await log.flush();
    assert.equal(JSON.parse(await readFile(path, 'utf8')).event, 'cloud.closed');
    assert.equal(statSync(path + '.1').size, 1024 * 1024);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('voice settings are created once and reread from the local config without overwriting invalid edits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qiyi-voice-settings-'));
  const path = join(directory, 'voice-settings.json');
  try {
    assert.deepEqual(loadVoiceSettings(directory), {
      activeIdleSeconds: 5,
      responseWaitSeconds: 15,
      strategy: 'gpt-live',
      minInputDbfs: -60,
    });
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
      activeIdleSeconds: 5,
      responseWaitSeconds: 15,
      strategy: 'gpt-live',
      minInputDbfs: -60,
    });
    await writeFile(path, '{"activeIdleSeconds": 7.5}');
    assert.deepEqual(loadVoiceSettings(directory), {
      activeIdleSeconds: 7.5,
      responseWaitSeconds: 15,
      strategy: 'gpt-live',
      minInputDbfs: -60,
    });
    await writeFile(path, '{"activeIdleSeconds": 7.5, "minInputDbfs": -52.5}');
    assert.equal(loadVoiceSettings(directory).minInputDbfs, -52.5);
    await writeFile(path, '{"activeIdleSeconds": 7.5, "responseWaitSeconds": 22}');
    assert.equal(loadVoiceSettings(directory).responseWaitSeconds, 22);
    await writeFile(path, '{"activeIdleSeconds": 7.5, "responseWaitSeconds": 0}');
    assert.throws(() => loadVoiceSettings(directory), /voice-settings.json.*responseWaitSeconds/);
    await writeFile(path, '{"activeIdleSeconds": 7.5, "minInputDbfs": null}');
    assert.equal(loadVoiceSettings(directory).minInputDbfs, null);
    await writeFile(path, '{"activeIdleSeconds": 7.5, "minInputDbfs": 1}');
    assert.throws(() => loadVoiceSettings(directory), /voice-settings.json.*minInputDbfs/);
    const invalid = '{"activeIdleSeconds": -1}';
    await writeFile(path, invalid);
    assert.throws(() => loadVoiceSettings(directory), /voice-settings.json.*activeIdleSeconds/);
    assert.equal(await readFile(path, 'utf8'), invalid);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('screen voice cancellation retires only its pending interaction and leaves typed questions available', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-screen-interaction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = join(root, 'fake-agent.mjs');
  await writeFile(fixture, cliCancellationFixture);
  await writeFile(
    join(root, 'agent-settings.json'),
    JSON.stringify({
      provider: 'codex',
      executable: process.execPath,
      arguments: [fixture, 'codex'],
      basePrompt: '',
    }),
  );
  const image = PNG.sync.write({ width: 1, height: 1, data: Buffer.from([50, 0, 0, 255]) });
  const hardware = simulatedAudio();
  const events: { name: string; data: Record<string, unknown> }[] = [];
  let callbacks!: VoiceLiveEvents;
  const service = new CaptureService(
    root,
    {
      onShortcut() {},
      onWarning() {},
      onStatusChanged() {},
      async initialize() {},
      async close() {},
      async status() {
        assert.fail();
      },
      async requestPermission() {
        assert.fail();
      },
      async capture() {
        assert.fail();
      },
      openScreen: () => ({ capture: async () => image, close: async () => {} }),
    },
    (name, data) => events.push({ name, data }),
    false,
    hardware.platform,
    () => ({
      sampleRate: 24_000,
      sendAudio: () => true,
      async close() {},
      async start(value) {
        callbacks = value;
      },
    }),
  );
  try {
    const { id } = (await service.dispatch('screen/start', { context: 'direct' })) as {
      id: string;
    };
    await service.dispatch('voice/start', { screenSessionId: id });
    for (let i = 0; i < 30; i++) hardware.feed(voicedFrame(i));
    await eventually(() => !!callbacks);
    const turn = new AbortController();
    const delegated = assert.rejects(
      callbacks.delegate!([{ role: 'user', text: '取消我' }], turn.signal),
    );
    await eventually(() => events.some(({ name }) => name === 'interaction'));
    const interaction = events.find(({ name }) => name === 'interaction')!.data;
    turn.abort();
    assert.deepEqual(
      events.filter(({ name }) => name === 'interactionCancelled').map(({ data }) => data),
      [{ ids: [interaction.id] }],
    );
    await assert.rejects(
      service.dispatch('interaction/respond', { id: interaction.id, kind: 'cancelled' }),
      /已结束/,
    );
    await delegated;
    assert.deepEqual(await service.dispatch('screen/ask', { sessionId: id, text: '下一问' }), {
      response: 'next',
      frameIds: [1],
    });
    assert.equal(events.filter(({ name }) => name === 'interactionCancelled').length, 1);
    const progress = events.filter(({ name, data }) => name === 'screenProgress' && data.text);
    assert.ok(progress.length > 0);
    assert.ok(progress.every(({ data }) => data.sessionId === id && data.text === 'next'));
    await service.dispatch('screen/stop');
    for (const choice of ['accept', 'decline']) {
      const baseline = events.length;
      const session = (await service.dispatch('screen/start', { context: 'direct' })) as {
        id: string;
      };
      const answer = service.dispatch('screen/ask', { sessionId: session.id, text: choice });
      await eventually(() => events.slice(baseline).some(({ name }) => name === 'interaction'));
      const nextInteraction = events
        .slice(baseline)
        .find(({ name }) => name === 'interaction')!.data;
      await service.dispatch('interaction/respond', {
        id: nextInteraction.id,
        kind: 'choice',
        value: choice,
      });
      assert.deepEqual(await answer, { response: choice, frameIds: [1] });
      await service.dispatch('screen/stop');
    }
    assert.equal(events.filter(({ name }) => name === 'interactionCancelled').length, 1);
  } finally {
    await service.close();
  }
});
