import type { Writable } from 'node:stream';
import { AudioDeviceInterrupted } from './audio-device-interrupted.js';
import type { VoiceDiagnostic } from './voice-log.js';

const prerollMs = 120;
const resumeGapMs = 250;
const stallTimeoutMs = 5000;

/** One queue per pw-play process. Only one bounded write can be in flight. */
export class PipeWirePlaybackQueue {
  private readonly buffer: Buffer;
  private readonly preroll: Buffer;
  private readonly maxWriteBytes: number;
  private queuedBytes = 0;
  private receivedBytes = 0;
  private prerollBytes = 0;
  private writtenBytes = 0;
  private peakQueuedBytes = 0;
  private writtenUntil = -Infinity;
  private firstWriteEnd?: number;
  private deadline?: NodeJS.Timeout;
  private backpressured = false;
  private stopped = false;

  constructor(
    private readonly rate: number,
    private readonly output: Writable,
    private readonly onFailure: (error: Error) => void,
    private readonly diagnostic?: VoiceDiagnostic,
  ) {
    // A 20 s reply arriving at 3x builds up about 13.4 s of unplayed PCM.
    this.buffer = Buffer.allocUnsafe(rate * 2 * 16);
    this.preroll = Buffer.alloc(Math.ceil((rate * prerollMs) / 1000) * 2);
    this.maxWriteBytes = Math.ceil(rate / 10) * 2; // 100 ms of mono PCM16
    this.output.on('error', (error) => this.writeFailed(error));
  }

  /** Estimated end of the PCM already accepted by the pipe, on the performance clock. */
  get writtenPlaybackUntil() {
    return this.writtenUntil;
  }

  get pendingMs() {
    return (this.queuedBytes * 500) / this.rate;
  }

  play(pcm: Buffer) {
    if (this.stopped || !pcm.length) return;
    const now = performance.now();
    const idle = this.queuedBytes === 0;
    const prime = idle && now - this.writtenUntil >= resumeGapMs;
    const payloadBytes = pcm.length + (prime ? this.preroll.length : 0);
    this.receivedBytes += pcm.length;
    if (payloadBytes > this.buffer.length - this.queuedBytes) {
      this.fail(
        'pipewire.playback_overflow',
        new Error('待播语音超过 16 秒缓冲上限，已停止语音会话。'),
      );
      return;
    }

    if (prime) {
      this.append(this.preroll);
      this.prerollBytes += this.preroll.length;
      this.firstWriteEnd = this.writtenBytes + payloadBytes;
    }
    this.append(pcm);
    this.peakQueuedBytes = Math.max(this.peakQueuedBytes, this.queuedBytes);
    if (prime)
      this.diagnostic?.('pipewire.playback_write', {
        audioBytes: pcm.length,
        payloadBytes,
        prerollMs,
      });
    if (!this.backpressured && this.pendingMs >= 500) {
      this.backpressured = true;
      this.diagnostic?.('pipewire.playback_backpressure', this.stats());
    }
    if (idle) this.writeNext();
    return { prerollMs: prime ? prerollMs : 0 };
  }

  private append(data: Buffer) {
    const offset = (this.writtenBytes + this.queuedBytes) % this.buffer.length;
    const copied = data.copy(this.buffer, offset);
    if (copied < data.length) data.copy(this.buffer, 0, copied);
    this.queuedBytes += data.length;
  }

  private writeNext() {
    const offset = this.writtenBytes % this.buffer.length;
    const count = Math.min(this.maxWriteBytes, this.queuedBytes, this.buffer.length - offset);
    this.deadline = setTimeout(() => {
      this.fail(
        'pipewire.playback_stalled',
        new Error('播放管道已连续 5 秒无法写入，请检查默认扬声器。'),
      );
    }, stallTimeoutMs);
    this.output.write(this.buffer.subarray(offset, offset + count), (error) => {
      if (this.stopped) return;
      clearTimeout(this.deadline);
      if (error) {
        this.writeFailed(error);
        return;
      }
      this.writtenBytes += count;
      this.queuedBytes -= count;
      this.writtenUntil =
        Math.max(this.writtenUntil, performance.now()) + (count * 500) / this.rate;
      if (this.firstWriteEnd !== undefined && this.writtenBytes >= this.firstWriteEnd) {
        this.firstWriteEnd = undefined;
        this.diagnostic?.('pipewire.playback_write_complete', { ok: true, ...this.stats() });
      }
      if (this.queuedBytes) this.writeNext();
      else if (this.backpressured) {
        this.backpressured = false;
        this.diagnostic?.('pipewire.playback_drained', this.stats());
      }
    });
  }

  private stats() {
    return {
      receivedBytes: this.receivedBytes,
      prerollBytes: this.prerollBytes,
      writtenBytes: this.writtenBytes,
      queuedBytes: this.queuedBytes,
      discardedBytes: this.receivedBytes + this.prerollBytes - this.writtenBytes - this.queuedBytes,
      peakQueuedBytes: this.peakQueuedBytes,
      limitBytes: this.buffer.length,
    };
  }

  private writeFailed(cause: NodeJS.ErrnoException) {
    const disconnected =
      cause.code === 'EPIPE' ||
      cause.code === 'ECONNRESET' ||
      cause.code === 'ERR_STREAM_DESTROYED';
    const message = 'pw-play 音频管道已断开。';
    const error = disconnected
      ? new AudioDeviceInterrupted(message, { cause })
      : new Error(message, { cause });
    this.fail('pipewire.playback_write_failed', error);
  }

  private fail(event: string, error: Error) {
    if (this.stopped) return;
    this.stop(event);
    this.onFailure(error);
  }

  stop(event: string) {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.deadline);
    this.queuedBytes = 0;
    this.diagnostic?.(event, this.stats());
  }
}
