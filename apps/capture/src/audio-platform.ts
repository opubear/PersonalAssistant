import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { AudioDeviceInterrupted } from './audio-device-interrupted.js';
import { probePlaybackRoute } from './pipewire-diagnostics.js';
import { PipeWirePlaybackQueue } from './pipewire-playback-queue.js';
import { type VoiceDiagnostic } from './voice-log.js';

export interface AudioStream {
  /** Queue PCM and report any silence inserted before it when starting playback. */
  play(pcm: Buffer): { prerollMs: number } | void;
  /** Queued audio duration, including the write awaiting pipe acknowledgement. */
  readonly pendingPlaybackMs?: number;
  /** Estimated playout end of acknowledged writes, on the performance clock. */
  readonly writtenPlaybackUntil?: number;
  discardPlayback?(): void;
  close(): Promise<void>;
}

export { AudioDeviceInterrupted };

const routeProbeIntervalMs = 10_000;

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
  private player?: { child: ChildProcessWithoutNullStreams; queue: PipeWirePlaybackQueue };
  private readonly cancelled = new WeakSet<ChildProcessWithoutNullStreams>();
  private readonly args: string[];
  private routeProbe?: { abort: AbortController; done: Promise<void> };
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
    recorder.stdin.on('error', () =>
      this.fail(new AudioDeviceInterrupted('pw-record 音频管道已断开。')),
    );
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
        fail(new AudioDeviceInterrupted(`${command} 音频进程已退出，请检查默认音频设备。`));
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
    processHandle.stdout.on('error', () =>
      fail(new AudioDeviceInterrupted(`${command} 音频管道已断开。`)),
    );
    return processHandle;
  }

  private startPlayback() {
    const child = this.start('pw-play', this.args);
    child.stdout.resume();
    const log: VoiceDiagnostic | undefined = this.diagnostic
      ? (event, fields) => this.diagnostic?.(event, { childPid: child.pid ?? null, ...fields })
      : undefined;
    const queue = new PipeWirePlaybackQueue(
      this.rate,
      child.stdin,
      (error) => {
        if (this.player?.child === child) this.fail(error);
      },
      log,
    );
    return { child, queue };
  }

  get pendingPlaybackMs() {
    return this.player?.queue.pendingMs ?? 0;
  }

  get writtenPlaybackUntil() {
    return this.player?.queue.writtenPlaybackUntil;
  }

  discardPlayback() {
    const player = this.player;
    if (!player || this.closed) return;
    this.player = undefined;
    this.routeProbe?.abort.abort();
    this.nextRouteProbeAt = 0;
    this.cancelled.add(player.child);
    player.queue.stop('pipewire.playback_discarded');
    player.child.kill('SIGKILL');
    player.child.stdin.destroy();
  }

  play(pcm: Buffer) {
    if (this.closed || !pcm.length) return;
    const player = (this.player ??= this.startPlayback());
    const playback = player.queue.play(pcm);
    if (!playback) return;
    const now = performance.now();
    const log = this.diagnostic;
    const childPid = player.child.pid ?? null;
    if (
      (log || this.onOutputSilenced) &&
      childPid !== null &&
      !this.routeProbe &&
      now >= this.nextRouteProbeAt
    ) {
      this.nextRouteProbeAt = now + routeProbeIntervalMs;
      const abort = new AbortController();
      const done = probePlaybackRoute(childPid, this.environment, log, abort.signal)
        .then((silenced) => {
          if (silenced !== undefined && !this.closed && this.player === player)
            this.onOutputSilenced?.(silenced);
        })
        .finally(() => {
          this.routeProbe = undefined;
        });
      this.routeProbe = { abort, done };
    }
    return playback;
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
    this.routeProbe?.abort.abort();
    this.closed = Promise.all([...this.processes.values(), this.routeProbe?.done]).then(() => {});
    this.player?.queue.stop('pipewire.playback_closed');
    this.player = undefined;
    this.firstFrame.reject(new Error('音频采集已停止。'));
    for (const child of this.processes.keys()) {
      child.kill('SIGKILL');
      child.stdin.destroy();
    }
    return this.closed;
  }
}
