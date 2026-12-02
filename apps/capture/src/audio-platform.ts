import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { probePlaybackRoute } from './pipewire-diagnostics.js';
import { type VoiceDiagnostic } from './voice-log.js';

export interface AudioStream {
  /** Queue PCM and report any silence inserted before it when starting playback. */
  play(pcm: Buffer): { prerollMs: number } | void;
  discardPlayback?(): void;
  close(): Promise<void>;
}

const playbackPrerollMs = 120;
const playbackResumeGapMs = 250;
const routeProbeIntervalMs = 3000;

export interface AudioPlatform {
  readonly supported: boolean;
  /** Streams raw PCM16LE mono samples. Capture starts only when this is called. */
  open(
    sampleRate: number,
    onAudio: (pcm: Buffer) => void,
    onFailure: (error: Error) => void,
    signal: AbortSignal,
    diagnostic?: VoiceDiagnostic,
    onOutputSilenced?: (silenced: boolean) => void,
  ): Promise<AudioStream>;
}

export class PipeWireAudioPlatform implements AudioPlatform {
  readonly supported = process.platform === 'linux';

  async open(
    sampleRate: number,
    onAudio: (pcm: Buffer) => void,
    onFailure: (error: Error) => void,
    signal: AbortSignal,
    diagnostic?: VoiceDiagnostic,
    onOutputSilenced?: (silenced: boolean) => void,
  ): Promise<AudioStream> {
    if (!this.supported) throw new Error('当前平台未提供麦克风采集适配。');
    signal.throwIfAborted();
    const audio = new PipeWireStream(sampleRate, onAudio, onFailure, diagnostic, onOutputSilenced);
    const abort = () => {
      void audio.close();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      await audio.ready;
      signal.throwIfAborted();
      return audio;
    } catch (error) {
      await audio.close();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}

function audioChildEnvironment() {
  const {
    QIYI_OPENAI_API_KEY: _openAI,
    OPENAI_API_KEY: _openAIEnv,
    QIYI_DEEPSEEK_API_KEY: _deepSeek,
    DEEPSEEK_API_KEY: _deepSeekEnv,
    ...env
  } = process.env;
  return env;
}

class PipeWireStream implements AudioStream {
  readonly ready: Promise<void>;
  private closed?: Promise<void>;
  private readonly firstFrame = Promise.withResolvers<void>();
  private readonly environment = audioChildEnvironment();
  private readonly processes = new Map<ChildProcessWithoutNullStreams, Promise<void>>();
  private player?: ChildProcessWithoutNullStreams;
  private readonly cancelled = new WeakSet<ChildProcessWithoutNullStreams>();
  private readonly args: string[];
  private readonly playbackPreroll: Buffer;
  private playbackUntil = -Infinity;
  private routeProbe?: Promise<void>;
  private nextRouteProbeAt = 0;
  private readonly frameDeadline: NodeJS.Timeout;
  private pending = Buffer.alloc(0);

  constructor(
    private readonly rate: number,
    onAudio: (pcm: Buffer) => void,
    private readonly onFailure: (error: Error) => void,
    private readonly diagnostic?: VoiceDiagnostic,
    private readonly onOutputSilenced?: (silenced: boolean) => void,
  ) {
    this.playbackPreroll = Buffer.alloc(Math.ceil((rate * playbackPrerollMs) / 1000) * 2);
    this.args = [
      '--raw',
      '--format=s16',
      '--channels=1',
      `--rate=${rate}`,
      '--latency=20ms',
      '--media-role=Communication',
      '-',
    ];
    this.frameDeadline = setTimeout(
      () => this.fail(new Error('麦克风没有返回音频，请检查 PipeWire 和默认输入设备。')),
      5000,
    );
    this.ready = this.firstFrame.promise;
    this.player = this.startPlayback();
    const recorder = this.start('pw-record', this.args);
    recorder.stdin.end();
    recorder.stdout.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      const data = Buffer.concat([this.pending, chunk]);
      const frameSize = Math.floor(rate / 50) * 2;
      let offset = 0;
      try {
        for (; offset + frameSize <= data.length && !this.closed; offset += frameSize) {
          this.firstFrame.resolve();
          onAudio(data.subarray(offset, offset + frameSize));
        }
      } catch (error) {
        this.fail(new Error('麦克风音频处理失败。', { cause: error }));
      }
      if (offset > 0 && !this.closed) this.frameDeadline.refresh();
      this.pending = data.subarray(offset);
    });
  }

  private start(command: string, args: string[]) {
    const processHandle = spawn(command, args, {
      stdio: 'pipe',
      shell: false,
      env: this.environment,
    });
    let diagnostic = '';
    processHandle.stderr.on('data', (chunk: Buffer) => {
      diagnostic = (diagnostic + chunk.toString('utf8')).slice(-500);
    });
    const fail = (error: Error) => {
      if (!this.cancelled.has(processHandle)) this.fail(error);
    };
    const ended = new Promise<void>((resolve) => {
      processHandle.once('close', (code, signal) => {
        this.diagnostic?.('pipewire.process_exit', {
          command,
          childPid: processHandle.pid ?? null,
          code,
          signal,
          expected: !!this.closed || this.cancelled.has(processHandle),
          stderrPresent: !!diagnostic,
          targetMissing: /target not found/i.test(diagnostic),
        });
        this.processes.delete(processHandle);
        resolve();
        fail(new Error(`${command} 音频进程已退出。${diagnostic.trim()}`));
      });
    });
    this.processes.set(processHandle, ended);
    processHandle.once('spawn', () => {
      this.diagnostic?.('pipewire.process_start', {
        command,
        childPid: processHandle.pid ?? null,
        rate: this.rate,
      });
    });
    processHandle.on('error', (error: NodeJS.ErrnoException) =>
      fail(
        new Error(
          error.code === 'ENOENT'
            ? `找不到 ${command}，请安装提供该命令的 PipeWire 工具包。`
            : `${command} 启动失败。`,
        ),
      ),
    );
    processHandle.stdin.on('error', () => fail(new Error(`${command} 音频管道已断开。`)));
    processHandle.stdout.on('error', () => fail(new Error(`${command} 音频管道已断开。`)));
    return processHandle;
  }

  private startPlayback() {
    const player = this.start('pw-play', this.args);
    player.stdout.resume();
    return player;
  }

  discardPlayback() {
    const player = this.player;
    if (!player || this.closed) return;
    this.player = undefined;
    this.playbackUntil = -Infinity;
    this.nextRouteProbeAt = 0;
    this.cancelled.add(player);
    this.diagnostic?.('pipewire.playback_discarded', { childPid: player.pid ?? null });
    player.kill('SIGKILL');
    player.stdin.destroy();
  }

  play(pcm: Buffer) {
    if (this.closed || !pcm.length) return;
    const player = (this.player ??= this.startPlayback());
    const now = performance.now();
    // Prime the playback graph before speech reaches a route waking from idle.
    const needsPreroll = now - this.playbackUntil >= playbackResumeGapMs;
    const prerollMs = needsPreroll ? playbackPrerollMs : 0;
    const payload = needsPreroll ? Buffer.concat([this.playbackPreroll, pcm]) : pcm;
    const queuedBytes = player.stdin.writableLength;
    // Realtime can deliver speech faster than the speakers play it. Leave
    // space for short replies while still bounding a stalled player's queue.
    if (queuedBytes + payload.length > this.rate * 2 * 10) {
      this.diagnostic?.('pipewire.playback_overflow', {
        childPid: player.pid ?? null,
        queuedBytes,
      });
      this.fail(new Error('语音播放积压，请检查默认扬声器。'));
      return;
    }
    const log = this.diagnostic;
    const childPid = player.pid ?? null;
    const wasBlocked = player.stdin.writableNeedDrain;
    const accepted =
      log && needsPreroll
        ? player.stdin.write(payload, (error) =>
            log('pipewire.playback_write_complete', {
              childPid,
              ok: !error,
              queuedBytes: player.stdin.writableLength,
            }),
          )
        : player.stdin.write(payload);
    if (log && needsPreroll) {
      log('pipewire.playback_write', {
        childPid,
        audioBytes: pcm.length,
        payloadBytes: payload.length,
        queuedBytes,
        accepted,
        prerollMs,
      });
    }
    if (
      (log || this.onOutputSilenced) &&
      childPid !== null &&
      !this.routeProbe &&
      now >= this.nextRouteProbeAt
    ) {
      this.nextRouteProbeAt = now + routeProbeIntervalMs;
      this.routeProbe = probePlaybackRoute(childPid, this.environment, log)
        .then((silenced) => {
          if (silenced !== undefined && !this.closed && this.player === player)
            this.onOutputSilenced?.(silenced);
        })
        .finally(() => {
          this.routeProbe = undefined;
        });
    }
    if (log && !accepted && !wasBlocked) {
      log('pipewire.playback_backpressure', { childPid, queuedBytes: player.stdin.writableLength });
      player.stdin.once('drain', () => log('pipewire.playback_drained', { childPid }));
    }
    this.playbackUntil = Math.max(this.playbackUntil, now) + (payload.length * 500) / this.rate;
    return { prerollMs };
  }

  private fail(error: Error) {
    if (this.closed) return;
    this.firstFrame.reject(error);
    void this.close();
    this.onFailure(error);
  }

  close() {
    if (this.closed) return this.closed;
    clearTimeout(this.frameDeadline);
    this.closed = Promise.all([...this.processes.values(), this.routeProbe]).then(() => {});
    this.firstFrame.reject(new Error('音频采集已停止。'));
    for (const child of this.processes.keys()) {
      child.kill('SIGKILL');
      child.stdin.destroy();
    }
    return this.closed;
  }
}
