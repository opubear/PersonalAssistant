import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import test from 'node:test';
import { AudioDeviceInterrupted } from '../apps/capture/src/audio-platform.js';
import { PipeWirePlaybackQueue } from '../apps/capture/src/pipewire-playback-queue.js';
import type { VoiceDiagnostic } from '../apps/capture/src/voice-log.js';

const rate = 24_000;
const bytesPerSecond = rate * 2;
const preroll = Buffer.alloc(5760);
const limit = 16 * bytesPerSecond;

function playbackFixture() {
  const played: Buffer[] = [];
  const failures: Error[] = [];
  const events = new Map<string, NonNullable<Parameters<VoiceDiagnostic>[1]>>();
  let pending: { data: Buffer; done: (error?: Error) => void } | undefined;
  const sink = new Writable({
    highWaterMark: 1,
    write(data: Buffer, _encoding, done) {
      assert.equal(pending, undefined);
      assert.ok(data.length <= bytesPerSecond / 10);
      pending = { data, done };
    },
  });
  const queue = new PipeWirePlaybackQueue(
    rate,
    sink,
    (error) => failures.push(error),
    (event, fields) => events.set(event, fields ?? {}),
  );
  // The sink controls when each write finishes, including partial device reads.
  function consume(bytes: number) {
    while (pending && bytes > 0) {
      const count = Math.min(bytes, pending.data.length);
      played.push(Buffer.from(pending.data.subarray(0, count)));
      pending.data = pending.data.subarray(count);
      bytes -= count;
      if (!pending.data.length) {
        const { done } = pending;
        pending = undefined;
        done();
      }
    }
  }
  function rejectWrite(error: Error) {
    assert.ok(pending);
    const { done } = pending;
    pending = undefined;
    done(error);
  }
  return { queue, consume, rejectWrite, sink, played, events, failures };
}

for (const gap of [20, 249, 250, 251]) {
  test(`slow writes prime again only after a full idle gap (${gap} ms)`, (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const { queue, consume, played } = playbackFixture();
    t.after(() => queue.stop('pipewire.playback_closed'));
    const pcm = Buffer.alloc(4800, 42); // 100 ms plus 120 ms preroll
    assert.deepEqual(queue.play(pcm), { prerollMs: 120 });
    consume(9600);
    now = 600;
    consume(960); // Final 20 ms acknowledged after the original 220 ms estimate.
    now = 620 + gap;
    assert.deepEqual(queue.play(pcm), { prerollMs: gap >= 250 ? 120 : 0 });
    consume(limit);
    assert.deepEqual(
      Buffer.concat(played),
      Buffer.concat(gap >= 250 ? [preroll, pcm, preroll, pcm] : [preroll, pcm, pcm]),
    );
  });
}

for (const emitFirst of [false, true]) {
  test(`a broken pipe reports one write failure with error event first = ${emitFirst}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { queue, consume, rejectWrite, sink, events, failures } = playbackFixture();
    const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    const emitted = new Promise<void>((resolve) => sink.once('close', resolve));
    const write = t.mock.method(sink, 'write');
    queue.play(Buffer.alloc(9000));
    consume(4800);
    if (emitFirst) sink.emit('error', error);
    rejectWrite(error);
    await emitted;
    assert.equal(failures.length, 1);
    assert.ok(failures[0] instanceof AudioDeviceInterrupted);
    assert.match(failures[0].message, /pw-play 音频管道/);
    assert.equal(failures[0].cause, error);
    assert.equal(queue.pendingMs, 0);
    const stats = events.get('pipewire.playback_write_failed')!;
    assert.equal(stats.receivedBytes, 9000);
    assert.equal(stats.writtenBytes, 4800);
    assert.equal(stats.discardedBytes, 9000 + preroll.length - 4800);
    assert.equal(queue.play(Buffer.alloc(2000)), undefined);
    t.mock.timers.tick(5000);
    assert.equal(write.mock.callCount(), 2);
    assert.equal(failures.length, 1);
    assert.equal(events.has('pipewire.playback_stalled'), false);
  });
}

for (const [code, recoverable] of [
  ['ECONNRESET', true],
  ['ERR_STREAM_DESTROYED', true],
  ['EINVAL', false],
] as const) {
  test(`playback write error ${code} is recoverable = ${recoverable}`, () => {
    const { sink, failures } = playbackFixture();
    const cause = Object.assign(new Error('write failed'), { code });
    sink.emit('error', cause);
    assert.equal(failures.length, 1);
    assert.equal(failures[0] instanceof AudioDeviceInterrupted, recoverable);
    assert.equal(failures[0]!.cause, cause);
  });
}

test('one large arrival is reported at the local queue watermark even with a ready sink', () => {
  const { queue, consume, events, failures } = playbackFixture();
  queue.play(Buffer.alloc(bytesPerSecond / 2));
  assert.equal(
    events.get('pipewire.playback_backpressure')?.queuedBytes,
    bytesPerSecond / 2 + preroll.length,
  );
  consume(limit);
  assert.equal(events.get('pipewire.playback_drained')?.queuedBytes, 0);
  assert.deepEqual(failures, []);
});

for (const [seconds, speed] of [
  [15, 2],
  [20, 3],
] as const) {
  test(`plays ${seconds} seconds arriving at ${speed}x in order with bounded backpressure`, (t) => {
    const { queue, consume, played, events, failures } = playbackFixture();
    t.after(() => queue.stop('pipewire.playback_closed'));
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const pcm = Buffer.alloc(seconds * bytesPerSecond);
    for (let i = 0; i < pcm.length; i++) pcm[i] = i % 251;
    const stepBytes = bytesPerSecond / 10;
    for (let offset = 0; offset < pcm.length; offset += speed * stepBytes) {
      queue.play(pcm.subarray(offset, offset + speed * stepBytes));
      consume(stepBytes);
      now += 100;
    }
    consume(limit);
    assert.deepEqual(failures, []);
    assert.deepEqual(Buffer.concat(played), Buffer.concat([preroll, pcm]));
    const stats = events.get('pipewire.playback_drained')!;
    const peak = Number(stats.peakQueuedBytes);
    assert.ok(peak >= (speed === 3 ? 13 : 7) * bytesPerSecond && peak <= limit);
    assert.deepEqual(stats, {
      receivedBytes: pcm.length,
      prerollBytes: preroll.length,
      writtenBytes: pcm.length + preroll.length,
      queuedBytes: 0,
      discardedBytes: 0,
      peakQueuedBytes: peak,
      limitBytes: limit,
    });
    t.diagnostic(
      `peak queued: ${peak} bytes, played: ${pcm.length} PCM bytes + ${preroll.length} preroll`,
    );
  });
}

test('only a completed write renews the stall timeout, including after arrivals stop', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { queue, consume, played, events, failures } = playbackFixture();
  queue.play(Buffer.alloc(50_000));
  t.mock.timers.tick(4900);
  consume(4800);
  t.mock.timers.tick(4900);
  queue.play(Buffer.alloc(1000));
  t.mock.timers.tick(99);
  assert.equal(failures.length, 0);
  t.mock.timers.tick(1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0] instanceof AudioDeviceInterrupted, false);
  assert.match(failures[0]!.message, /播放管道.*5 秒/);
  assert.deepEqual(events.get('pipewire.playback_stalled'), {
    receivedBytes: 51_000,
    prerollBytes: preroll.length,
    writtenBytes: Buffer.concat(played).length,
    queuedBytes: 0,
    discardedBytes: 51_000 + preroll.length - 4800,
    peakQueuedBytes: 50_000 + preroll.length,
    limitBytes: limit,
  });
});

test('the byte cap includes the in-flight write and rejects an overflowing chunk in full', () => {
  const { queue, events, failures } = playbackFixture();
  queue.play(Buffer.alloc(limit - preroll.length));
  assert.equal(queue.pendingMs, 16_000);
  assert.equal(failures.length, 0);
  queue.play(Buffer.alloc(2));
  assert.equal(failures[0] instanceof AudioDeviceInterrupted, false);
  assert.match(failures[0]!.message, /16 秒缓冲上限/);
  assert.deepEqual(events.get('pipewire.playback_overflow'), {
    receivedBytes: limit - preroll.length + 2,
    prerollBytes: preroll.length,
    writtenBytes: 0,
    queuedBytes: 0,
    discardedBytes: limit + 2,
    peakQueuedBytes: limit,
    limitBytes: limit,
  });
});

test('an interrupt drops pending bytes and ignores the old write completion and deadline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { queue, consume, sink, events, failures, played } = playbackFixture();
  const write = t.mock.method(sink, 'write');
  queue.play(Buffer.alloc(96_000));
  consume(4800);
  t.mock.timers.tick(4900);
  queue.stop('pipewire.playback_discarded');
  assert.deepEqual(events.get('pipewire.playback_discarded'), {
    receivedBytes: 96_000,
    prerollBytes: preroll.length,
    writtenBytes: 4800,
    queuedBytes: 0,
    discardedBytes: 96_000 + preroll.length - 4800,
    peakQueuedBytes: 96_000 + preroll.length,
    limitBytes: limit,
  });
  // Deliver one late pipe acknowledgement after pw-play was cancelled.
  consume(limit);
  sink.emit('error', new Error('late EPIPE'));
  assert.equal(Buffer.concat(played).length, 9600);
  assert.equal(queue.play(Buffer.alloc(960)), undefined);
  assert.equal(write.mock.callCount(), 2);
  assert.equal(queue.pendingMs, 0);
  t.mock.timers.tick(5000);
  assert.deepEqual(failures, []);
  assert.equal(events.has('pipewire.playback_drained'), false);
});
