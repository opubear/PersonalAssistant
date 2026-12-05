import {
  type VoiceLive,
  type VoiceLiveEvents,
  type VoiceStrategy,
  type VoiceTranscript,
} from '../../ai/src/voice-live.js';
import { VoiceTransportInterrupted } from '../../ai/src/voice-websocket.js';
import { AudioDeviceInterrupted, type AudioPlatform, type AudioStream } from './audio-platform.js';
import { RealtimeAudioBuffer } from './realtime-audio-buffer.js';
import {
  audioFrameMs,
  createSpeechDetector,
  SpeechGate,
  type SpeechDetector,
} from './speech-detector.js';

import { defaultVoiceSettings, type VoiceSettings } from './voice-settings.js';
import { type VoiceDiagnostic } from './voice-log.js';

const audioStallTimeoutMs = 5000;
const recoveryWindowMs = 30_000;
const replyAudioStatusMs = 200;
const progressOrder = {
  waitingForSpeech: 0,
  audioSubmitted: 1,
  inputRecognized: 2,
  replyTranscribed: 3,
  replyAudioReceived: 4,
} as const;
type VoiceProgress = keyof typeof progressOrder;
type PendingReply = 'audioSubmitted' | 'inputRecognized' | 'replyTranscribed';

interface VoiceOptions {
  backgroundFacts?: () => string;
  detector?: (sampleRate: number) => Promise<SpeechDetector>;
  loadSettings?: () => VoiceSettings;
  diagnostic?: VoiceDiagnostic;
}

interface LiveConnection {
  index: number;
  live: VoiceLive;
  connected: boolean;
  progress: VoiceProgress;
  turn: number;
  pendingReply?: PendingReply;
  unrecognizedSince?: number;
  continuousInput?: boolean;
  replyAudio?: { samples: number; peak: number };
  outputSilenced?: boolean;
  replyAudioStatus?: NodeJS.Timeout;
  clock?: NodeJS.Timeout;
  closing?: Promise<void>;
  lastActivity: number;
  playbackUntil: number;
  audioBlockedSince?: number;
  delegates: number;
  responding: boolean;
  lastReplyActivity?: number;
}

interface VoiceRun {
  screen?: ScreenVoiceTarget;
  instructions?: string;
  diagnostic?: VoiceDiagnostic;
  connections: number;
  lifetime: AbortController;
  idleMs: number;
  responseWaitMs: number;
  strategy: VoiceStrategy;
  prepared?: VoiceLive;
  rate: number;
  silence: Buffer;
  input: RealtimeAudioBuffer;
  history: VoiceTranscript[];
  gate?: SpeechGate;
  opening?: Promise<AudioStream>;
  stream?: AudioStream;
  lastAudioRecovery?: number;
  lastCloudRecovery?: number;
  recoveringAudio: boolean;
  cloud?: LiveConnection;
  stop?: Promise<void>;
}

interface ScreenVoiceTarget {
  id: string;
  signal: AbortSignal;
  delegate: NonNullable<VoiceLiveEvents['delegate']>;
}

type VoiceState = 'stopped' | 'starting' | 'waiting' | 'connecting' | 'listening' | 'stopping';

function observePlaybackEnd(cloud: LiveConnection, stream: AudioStream | undefined, now: number) {
  const writtenUntil = stream?.writtenPlaybackUntil ?? 0;
  const queuedMs = stream?.pendingPlaybackMs ?? 0;
  // Pending PCM follows audio already in the pipe. Keep the observed end for the idle window.
  const pipeEnd = queuedMs > 0 ? Math.max(now, writtenUntil) + queuedMs : writtenUntil;
  cloud.playbackUntil = Math.max(cloud.playbackUntil, pipeEnd);
  return cloud.playbackUntil;
}

function replyAudioSummary(audio: LiveConnection['replyAudio'], rate: number) {
  if (!audio) return undefined;
  return {
    durationMs: Math.round((audio.samples * 1000) / rate),
    peakDbfs: Math.round(20 * Math.log10(audio.peak / 32768)),
  };
}

export class VoiceSession {
  private run?: VoiceRun;
  private state: VoiceState = 'stopped';

  constructor(
    private readonly audio: AudioPlatform,
    private readonly createLive: (strategy: VoiceStrategy) => VoiceLive,
    private readonly emit: (event: string, data: Record<string, unknown>) => void,
    private readonly delegate: NonNullable<VoiceLiveEvents['delegate']>,
    private readonly options: VoiceOptions = {},
  ) {}

  status() {
    const cloud = this.run?.cloud;
    const replyAudio =
      cloud?.connected && this.run ? replyAudioSummary(cloud.replyAudio, this.run.rate) : undefined;
    return {
      supported: this.audio.supported,
      state: this.state,
      cloudState: cloud?.connected ? 'active' : 'disconnect',
      ...(cloud?.connected ? { progress: cloud.progress } : {}),
      ...(cloud?.connected && cloud.continuousInput ? { continuousInput: true } : {}),
      ...(replyAudio ? { replyAudio } : {}),
      ...(cloud?.connected && cloud.outputSilenced ? { outputSilenced: true } : {}),
      ...(this.run ? { strategy: this.run.strategy } : {}),
      ...(this.run?.screen ? { screenSessionId: this.run.screen.id } : {}),
    };
  }

  async start(screen?: ScreenVoiceTarget) {
    screen?.signal.throwIfAborted();
    if (!this.audio.supported) throw new Error('当前平台未提供语音采集。');
    if (this.run) throw new Error('已有语音会话正在运行或停止。');
    const { strategy, activeIdleSeconds, responseWaitSeconds, minInputDbfs, instructions } =
      this.options.loadSettings?.() ?? defaultVoiceSettings;
    // Constructing the adapter validates configuration without connecting.
    const prepared = this.createLive(strategy);
    const rate = prepared.sampleRate;
    const diagnostic = this.options.diagnostic;
    const runId = randomUUID();
    const run: VoiceRun = {
      screen,
      instructions,
      diagnostic: diagnostic
        ? (event, fields) => diagnostic(event, { ...fields, runId })
        : undefined,
      connections: 0,
      lifetime: new AbortController(),
      idleMs: activeIdleSeconds * 1000,
      responseWaitMs: responseWaitSeconds * 1000,
      strategy,
      prepared,
      rate,
      silence: Buffer.alloc(rate / 25),
      input: new RealtimeAudioBuffer(),
      history: [],
      recoveringAudio: false,
    };
    const { signal } = run.lifetime;
    this.run = run;
    screen?.signal.addEventListener('abort', () => void this.end(run), { once: true, signal });
    run.diagnostic?.('voice.start', {
      strategy,
      rate,
      activeIdleSeconds,
      responseWaitSeconds,
      minInputDbfs,
    });
    this.setState('starting');
    try {
      const detector = await (this.options.detector ?? createSpeechDetector)(rate);
      run.gate = new SpeechGate(detector, run.silence, minInputDbfs);
      if (signal.aborted) {
        run.gate.close();
        signal.throwIfAborted();
      }
      await this.openAudio(run);
      signal.throwIfAborted();
      this.setState('waiting');
      this.connectIfNeeded(run);
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      if (!signal.aborted) run.diagnostic?.('voice.start_failed');
      await this.end(run);
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) throw cause;
    }
    return this.status();
  }

  async stop() {
    if (this.run) await this.end(this.run);
    return this.status();
  }

  private async openAudio(run: VoiceRun) {
    let opened = false;
    let openingError: Error | undefined;
    const opening = this.audio.open(
      run.rate,
      (pcm) => this.receiveAudio(run, pcm),
      (error) => {
        if (opened) this.onAudioFailure(run, error);
        else openingError ??= error;
      },
      run.lifetime.signal,
      run.diagnostic,
      (silenced) => {
        const cloud = run.cloud;
        if (!cloud?.connected || !this.active(run, cloud) || !!cloud.outputSilenced === silenced)
          return;
        cloud.outputSilenced = silenced;
        this.emit('voiceState', this.status());
      },
    );
    run.opening = opening;
    run.stream = await opening;
    if (openingError) throw openingError;
    opened = true;
  }

  private onAudioFailure(run: VoiceRun, error: Error) {
    if (run.lifetime.signal.aborted) return;
    const now = performance.now();
    if (
      !run.stream ||
      run.recoveringAudio ||
      !(error instanceof AudioDeviceInterrupted) ||
      now - (run.lastAudioRecovery ?? -Infinity) < recoveryWindowMs
    ) {
      this.fail(run, error, 'audio-device');
      return;
    }
    run.lastAudioRecovery = now;
    run.recoveringAudio = true;
    run.diagnostic?.('voice.audio_recovering');
    this.emit('warning', { message: '音频设备已断开，正在重新打开默认麦克风和扬声器。' });
    void this.recoverAudio(run).catch((cause: unknown) => {
      this.fail(
        run,
        new Error('无法恢复音频。请检查默认麦克风和扬声器后重新开启语音。', { cause }),
        'audio-recovery',
      );
    });
  }

  private async recoverAudio(run: VoiceRun) {
    const closingAudio = run.stream?.close();
    run.stream = undefined;
    run.input.clear();
    run.gate?.reset();
    this.setState('connecting');
    await Promise.all([closingAudio, run.cloud && this.closeCloud(run, run.cloud, 'device-lost')]);
    run.lifetime.signal.throwIfAborted();
    await this.openAudio(run);
    run.lifetime.signal.throwIfAborted();
    run.recoveringAudio = false;
    run.diagnostic?.('voice.audio_recovered');
    this.setState('waiting');
    this.connectIfNeeded(run);
  }

  private receiveAudio(run: VoiceRun, pcm: Buffer) {
    if (run.lifetime.signal.aborted) return;
    const gate = run.gate!;
    const wasSpeaking = gate.speaking;
    const audio = gate.push(pcm);
    const cloud = run.cloud;
    if (gate.speaking && (!cloud?.connected || cloud.closing)) run.input.retainForConnection();
    run.input.push(audio, performance.now());
    if (wasSpeaking !== gate.speaking && cloud && this.active(run, cloud)) {
      if (!gate.speaking && cloud.continuousInput) {
        cloud.continuousInput = false;
        this.emit('voiceState', this.status());
      }
      if (gate.speaking && (run.strategy !== 'gpt-live' || cloud.progress === 'waitingForSpeech')) {
        this.beginTurn(cloud);
      } else if (gate.speaking && cloud.lastReplyActivity !== undefined) {
        cloud.live.inputResumedDuringReply?.();
      }
    }
    this.connectIfNeeded(run);
  }

  private beginTurn(cloud: LiveConnection) {
    cloud.turn++;
    cloud.pendingReply = undefined;
    cloud.unrecognizedSince = undefined;
    cloud.continuousInput = false;
    cloud.progress = 'waitingForSpeech';
    cloud.replyAudio = undefined;
    cloud.lastReplyActivity = undefined;
    clearTimeout(cloud.replyAudioStatus);
    cloud.replyAudioStatus = undefined;
    if (cloud.connected) this.emit('voiceState', this.status());
  }

  private connectIfNeeded(run: VoiceRun) {
    if (
      !run.stream ||
      run.recoveringAudio ||
      run.cloud ||
      run.lifetime.signal.aborted ||
      !run.input.hasAudio(performance.now())
    )
      return;
    try {
      const live = run.prepared ?? this.createLive(run.strategy);
      run.prepared = undefined;
      if (live.sampleRate !== run.rate) throw new Error('语音采样率在重连时发生变化。');
      const startedAt = performance.now();
      const cloud: LiveConnection = {
        index: ++run.connections,
        live,
        connected: false,
        progress: 'waitingForSpeech',
        turn: run.gate?.speaking ? 1 : 0,
        lastActivity: performance.now(),
        playbackUntil: 0,
        delegates: 0,
        responding: false,
      };
      run.cloud = cloud;
      run.diagnostic?.('cloud.connecting', { connection: cloud.index });
      this.setState('connecting');
      const prior = run.history.map((item) => ({ ...item }));
      const background = {
        instructions: run.instructions,
        ...(run.screen ? { screen: true } : { facts: this.options.backgroundFacts?.() }),
      };
      void live.start(this.liveEvents(run, cloud, prior), prior, background).then(
        () => {
          if (!this.active(run, cloud)) return;
          const now = performance.now();
          run.input.prepareUpload(now);
          cloud.connected = true;
          cloud.lastActivity = now;
          run.diagnostic?.('cloud.ready', {
            connection: cloud.index,
            handshakeMs: Math.round(now - startedAt),
          });
          this.setState('listening');
          cloud.clock = setInterval(() => this.tick(run, cloud), audioFrameMs);
        },
        (error: unknown) => {
          if (this.active(run, cloud))
            this.fail(
              run,
              error instanceof Error ? error : new Error(String(error)),
              'cloud-start',
            );
        },
      );
    } catch (error) {
      this.fail(run, error instanceof Error ? error : new Error(String(error)), 'cloud-start');
    }
  }

  private liveEvents(
    run: VoiceRun,
    cloud: LiveConnection,
    prior: VoiceTranscript[],
  ): VoiceLiveEvents {
    let last: VoiceTranscript | undefined;
    let transcriptTurn = cloud.turn;
    return {
      audio: (pcm, onQueued) => {
        if (!this.active(run, cloud)) return;
        // GPT-Live can emit idle silence. Realtime chunks identify a particular
        // response item, so keep its silence to preserve truncation timing.
        let peak = 0;
        for (let offset = 0; offset + 1 < pcm.length; offset += 2)
          peak = Math.max(peak, Math.abs(pcm.readInt16LE(offset)));
        if (run.strategy === 'gpt-live' && !peak) return;
        if (peak) {
          if (!cloud.replyAudio) {
            run.diagnostic?.('cloud.first_reply_audio', {
              connection: cloud.index,
              ...replyAudioSummary({ samples: pcm.length / 2, peak }, run.rate),
            });
          }
          cloud.pendingReply = undefined;
        }
        const now = performance.now();
        cloud.lastActivity = now;
        const playback = run.stream?.play(pcm);
        onQueued?.(playback?.prerollMs ?? 0);
        cloud.playbackUntil =
          Math.max(cloud.playbackUntil, now) +
          (pcm.length * 500) / run.rate +
          (playback?.prerollMs ?? 0);
        if (peak && this.active(run, cloud))
          this.reportReplyAudio(run, cloud, pcm.length / 2, peak);
      },
      interruptAudio: () => {
        if (!this.active(run, cloud)) return 0;
        const now = performance.now();
        const remaining = Math.max(0, observePlaybackEnd(cloud, run.stream, now) - now);
        if (remaining > 0) run.stream?.discardPlayback?.();
        cloud.playbackUntil = 0;
        if (run.strategy === 'gpt-live') this.beginTurn(cloud);
        return remaining;
      },
      busy: (responding) => {
        if (!this.active(run, cloud)) return;
        cloud.responding = responding;
        cloud.lastActivity = performance.now();
      },
      replyActivity: () => {
        if (this.active(run, cloud)) cloud.lastReplyActivity = performance.now();
      },
      transcript: ({ role, text }) => {
        if (!this.active(run, cloud) || !text) return;
        cloud.lastActivity = performance.now();
        if (transcriptTurn !== cloud.turn) {
          transcriptTurn = cloud.turn;
          last = undefined;
        }
        if (last?.role === role) last.text = (last.text + text).slice(-1000);
        else {
          last = { role, text: text.slice(-1000) };
          run.history.push(last);
        }
        if (run.history.length > 8) run.history.shift();
        if (text.trim()) {
          const progress = role === 'user' ? 'inputRecognized' : 'replyTranscribed';
          if (
            (cloud.pendingReply && progressOrder[progress] > progressOrder[cloud.pendingReply]) ||
            (!cloud.pendingReply && role === 'user' && cloud.progress !== 'replyAudioReceived')
          )
            cloud.pendingReply = progress;
          this.reportProgress(cloud, progress);
        }
      },
      delegate: async (history, delegated) => {
        const signal = AbortSignal.any([run.lifetime.signal, delegated]);
        signal.throwIfAborted();
        if (!this.active(run, cloud)) throw new Error('本次语音连接已结束。');
        cloud.delegates++;
        run.diagnostic?.('cloud.delegation_started', { connection: cloud.index });
        try {
          const answer = run.screen
            ? await run.screen.delegate(history, signal)
            : await this.delegate([...prior, ...history], signal);
          run.diagnostic?.('cloud.delegation_completed', { connection: cloud.index });
          return answer;
        } catch (error) {
          run.diagnostic?.('cloud.delegation_failed', {
            connection: cloud.index,
            cancelled: signal.aborted,
          });
          throw error;
        } finally {
          cloud.delegates--;
          cloud.lastActivity = performance.now();
        }
      },
      protocolError: (kind) => {
        if (this.active(run, cloud))
          run.diagnostic?.('cloud.protocol_error', { connection: cloud.index, kind });
      },
      providerError: (category, code) => {
        if (this.active(run, cloud))
          run.diagnostic?.('cloud.provider_error', { connection: cloud.index, category, code });
      },
      warning: (error) => {
        if (!this.active(run, cloud)) return;
        run.diagnostic?.('cloud.warning', { connection: cloud.index });
        this.emit('warning', { message: error.message });
      },
      disconnected: (error) => {
        if (!this.active(run, cloud)) return;
        const now = performance.now();
        cloud.connected = false;
        if (
          error instanceof VoiceTransportInterrupted &&
          now - (run.lastCloudRecovery ?? -Infinity) >= recoveryWindowMs
        ) {
          run.lastCloudRecovery = now;
          run.stream?.discardPlayback?.();
          run.input.clear();
          run.gate?.reset();
          run.diagnostic?.('voice.cloud_recovering', { connection: cloud.index });
          void this.closeCloud(run, cloud, 'transport-lost');
          this.emit('warning', {
            message: '语音连接已中断。请继续说话或重说上一个问题，语音将重新连接。',
          });
        } else {
          this.fail(run, error, 'cloud-disconnected');
        }
      },
    };
  }

  private hasRecentReply(run: VoiceRun, cloud: LiveConnection, now: number) {
    return (
      (cloud.pendingReply !== undefined || cloud.progress !== 'replyAudioReceived') &&
      cloud.lastReplyActivity !== undefined && now - cloud.lastReplyActivity < run.responseWaitMs
    );
  }

  private tick(run: VoiceRun, cloud: LiveConnection) {
    if (!this.active(run, cloud)) return;
    const now = performance.now();
    const pending = cloud.pendingReply;
    const playbackEnd = observePlaybackEnd(cloud, run.stream, now);
    // GPT-Live streams untagged audio without a reply-complete event.
    const activeReply = this.hasRecentReply(run, cloud, now);
    if (
      !cloud.responding &&
      !activeReply &&
      !cloud.delegates &&
      now - Math.max(cloud.lastActivity, playbackEnd) >=
        (pending ? run.responseWaitMs : run.idleMs) &&
      !run.input.hasAudio(now)
    ) {
      run.gate?.endUtterance();
      void this.closeCloud(run, cloud, pending ? 'reply-timeout' : 'idle');
      if (pending) {
        const stage =
          pending === 'replyTranscribed'
            ? '已收到回复转写'
            : pending === 'inputRecognized'
              ? '已收到你的语音转写'
              : '已提交语音，尚未收到你的语音转写';
        this.emit('warning', {
          message: `等待云端语音回复超时（${run.responseWaitMs / 1000} 秒）。${stage}，未收到回复音频。可以再说一次。`,
        });
      }
      return;
    }
    try {
      run.input.sendDue(now, run.silence, (pcm) => this.sendFrame(run, cloud, pcm, now));
    } catch (error) {
      this.fail(run, new Error('无法发送语音。', { cause: error }), 'upload-error');
    }
  }

  private sendFrame(run: VoiceRun, cloud: LiveConnection, pcm: Buffer, now: number) {
    if (!cloud.live.sendAudio(pcm)) {
      if (!this.active(run, cloud)) return false;
      if (cloud.audioBlockedSince === undefined)
        run.diagnostic?.('cloud.send_blocked', { connection: cloud.index });
      cloud.audioBlockedSince ??= now;
      if (now - cloud.audioBlockedSince >= audioStallTimeoutMs)
        this.fail(run, new Error('语音上传持续阻塞，请检查网络后重新连接。'), 'upload-stall');
      return false;
    }
    if (cloud.audioBlockedSince !== undefined)
      run.diagnostic?.('cloud.send_resumed', { connection: cloud.index });
    cloud.audioBlockedSince = undefined;
    if (pcm !== run.silence && pcm.some((byte) => byte !== 0)) {
      cloud.lastActivity = now;
      cloud.pendingReply ??= 'audioSubmitted';
      this.reportProgress(cloud, 'audioSubmitted');
      if (
        cloud.unrecognizedSince !== undefined &&
        now - cloud.unrecognizedSince >= run.responseWaitMs &&
        run.gate?.speaking &&
        !cloud.responding &&
        !cloud.delegates
      ) {
        cloud.unrecognizedSince = undefined;
        cloud.continuousInput = true;
        run.diagnostic?.('voice.continuous_input', { connection: cloud.index });
        this.emit('voiceState', this.status());
      }
    }
    return true;
  }

  private active(run: VoiceRun, cloud: LiveConnection) {
    return !run.lifetime.signal.aborted && run.cloud === cloud && !cloud.closing;
  }

  private reportProgress(cloud: LiveConnection, progress: VoiceProgress) {
    if (progressOrder[progress] <= progressOrder[cloud.progress]) return;
    cloud.progress = progress;
    cloud.unrecognizedSince = progress === 'audioSubmitted' ? performance.now() : undefined;
    cloud.continuousInput = false;
    this.run?.diagnostic?.('cloud.progress', {
      connection: cloud.index,
      turn: cloud.turn,
      progress,
    });
    if (cloud.connected) this.emit('voiceState', this.status());
  }

  private reportReplyAudio(run: VoiceRun, cloud: LiveConnection, samples: number, peak: number) {
    const audio = (cloud.replyAudio ??= { samples: 0, peak: 0 });
    audio.samples += samples;
    audio.peak = Math.max(audio.peak, peak);
    if (cloud.progress !== 'replyAudioReceived') {
      this.reportProgress(cloud, 'replyAudioReceived');
      return;
    }
    cloud.replyAudioStatus ??= setTimeout(() => {
      cloud.replyAudioStatus = undefined;
      if (cloud.connected && this.active(run, cloud)) this.emit('voiceState', this.status());
    }, replyAudioStatusMs);
  }

  private closeCloud(
    run: VoiceRun,
    cloud: LiveConnection,
    reason: 'idle' | 'reply-timeout' | 'transport-lost' | 'device-lost' | 'stopping',
  ) {
    if (cloud.closing) return cloud.closing;
    clearInterval(cloud.clock);
    clearTimeout(cloud.replyAudioStatus);
    run.diagnostic?.('cloud.closing', {
      connection: cloud.index,
      reason,
      progress: cloud.progress,
      pendingReply: cloud.pendingReply ?? null,
      ...replyAudioSummary(cloud.replyAudio, run.rate),
    });
    cloud.closing = Promise.resolve()
      .then(() => cloud.live.close(reason === 'device-lost'))
      .catch(() => {})
      .then(() => {
        run.diagnostic?.('cloud.closed', { connection: cloud.index });
        run.cloud = undefined;
        if (run.lifetime.signal.aborted) {
          if (cloud.connected) this.emit('voiceState', this.status());
          return;
        }
        if (!run.recoveringAudio) {
          this.setState('waiting');
          this.connectIfNeeded(run);
        }
      });
    return cloud.closing;
  }

  private fail(run: VoiceRun, error: Error, reason: string) {
    if (run.lifetime.signal.aborted) return;
    run.diagnostic?.('voice.failure', { reason });
    const report = this.state !== 'starting';
    void this.end(run, error);
    if (report) this.emit('warning', { message: error.message });
  }

  private end(run: VoiceRun, error?: Error) {
    if (run.stop) return run.stop;
    run.lifetime.abort(error);
    run.gate?.close();
    run.input.clear();
    run.history = [];
    this.setState('stopping');
    run.stop = (async () => {
      const audio = run.stream?.close() ?? run.opening?.then((stream) => stream.close());
      const cloud = run.cloud ? this.closeCloud(run, run.cloud, 'stopping') : run.prepared?.close();
      await Promise.allSettled([audio, cloud]);
      if (this.run === run) {
        run.diagnostic?.('voice.state', { state: 'stopped' });
        this.run = undefined;
        this.setState('stopped');
      }
    })();
    return run.stop;
  }

  private setState(state: VoiceState) {
    if (this.state === state) return;
    this.run?.diagnostic?.('voice.state', { state });
    this.state = state;
    this.emit('voiceState', this.status());
  }
}
import { randomUUID } from 'node:crypto';
