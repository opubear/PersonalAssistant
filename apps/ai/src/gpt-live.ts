import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { GptLiveTranscript } from './gpt-live-transcript.js';
import {
  rememberVoiceId,
  voiceInput,
  voiceInstructions,
  type VoiceBackground,
  type VoiceLive,
  type VoiceLiveEvents,
  type VoiceTranscript,
} from './voice-live.js';
import {
  connectVoiceSocket,
  voiceAudioBackpressureBytes,
  voiceApiKey,
  voiceSocketClosing,
  VoiceTransportInterrupted,
  voiceTransportClosed,
  type ConnectVoiceSocket,
  type VoiceSocket,
} from './voice-websocket.js';

const endpoint = 'wss://api.openai.com/v1/live/sessions';
const recordSchema = z.object({ type: z.string() }).passthrough();
const delegationSchema = z.object({
  offset_ms: z.number(),
  delegation: z.object({ id: z.string().min(1), target: z.string() }),
});
const transcriptSchema = z.object({ delta: z.string(), start_ms: z.number(), end_ms: z.number() });
const liveErrorSchema = z.object({
  type: z.string().optional().nullable(),
  code: z.string().optional().nullable(),
  client_event_id: z.string().optional().nullable(),
});
const pendingDelegationLimit = 4;
// Primary WebSocket PCM has no timestamps. Bound the tail we discard if the
// next assistant caption is late or absent, so an interruption cannot mute a call.
const interruptionTailMs = 350;

function spokenResult(result: string) {
  const text = result.trim() || '后台没有返回结果。';
  // Bound UTF-8 bytes conservatively for the API's 500-token limit.
  const budget = 480;
  const bytes = Buffer.from(text);
  if (bytes.length <= budget) return text;
  const hint = '… 详细结果见应用。';
  const prefix = new StringDecoder('utf8').write(
    bytes.subarray(0, budget - Buffer.byteLength(hint)),
  );
  return prefix.trimEnd() + hint;
}
const defaultInstructions =
  '涉及个人资料、截图、需要查证或详细推理的问题，发起客户端委派，等待后台 Agent 的结果再回答。';

export class GptLive implements VoiceLive {
  readonly sampleRate = 24_000;
  private socket?: VoiceSocket;
  private events?: VoiceLiveEvents;
  private state: 'idle' | 'connecting' | 'ready' | 'closing' | 'closed' = 'idle';
  private startup?: PromiseWithResolvers<void>;
  private readonly closed = Promise.withResolvers<void>();
  private timer?: NodeJS.Timeout;
  private readonly transcript = new GptLiveTranscript();
  private readonly delegationLifetime = new AbortController();
  private readonly delegationIds = new Set<string>();
  private readonly pendingDelegations = new Set<string>();
  private readonly commentaryEvents = new Set<string>();
  private replyCaptionStartMs?: number;
  private lastInterruptionMs = -Infinity;
  private lastAudioAt = -Infinity;
  private inputResumed = false;
  private discardAudioUntil = -Infinity;
  private lastInputRateWarning = -Infinity;

  constructor(
    private readonly config: { apiKey: string; model?: string; voice?: string },
    private readonly openSocket: ConnectVoiceSocket = connectVoiceSocket,
  ) {}

  static fromEnv(env = process.env) {
    return new GptLive({
      apiKey: voiceApiKey(env),
      model: env.QIYI_GPT_LIVE_MODEL?.trim() || undefined,
      voice: env.QIYI_GPT_LIVE_VOICE?.trim() || undefined,
    });
  }

  async start(
    events: VoiceLiveEvents,
    history: readonly VoiceTranscript[] = [],
    background?: VoiceBackground,
  ) {
    if (this.state !== 'idle') throw new Error('此语音会话已启动或关闭。');
    const prior = voiceInput(history, background);
    const socket = this.openSocket(endpoint, this.config.apiKey);
    this.socket = socket;
    this.events = events;
    this.state = 'connecting';
    const startup = Promise.withResolvers<void>();
    this.startup = startup;
    this.timer = setTimeout(() => this.finish(new Error('连接 GPT-Live 超时。')), 15_000);
    socket.addEventListener('open', () => {
      if (this.state !== 'connecting') return;
      this.send({
        type: 'session.start',
        session: {
          model: this.config.model ?? 'gpt-live-1.1',
          instructions: voiceInstructions(
            background?.screen ? '每次通过客户端委派提问，等待结果再播报。' : defaultInstructions,
            background,
          ),
          store: false,
          ...(prior.length
            ? {
                input: prior.map(({ role, text }) => ({
                  type: 'message',
                  role,
                  content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
                })),
              }
            : {}),
          audio: {
            format: { type: 'audio/pcm', rate: this.sampleRate },
            output: { voice: this.config.voice ?? 'marin' },
          },
          delegation: { type: 'client' },
        },
      });
    });
    socket.addEventListener('message', (event) => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 2 * 1024 * 1024)
          throw new Error('GPT-Live 返回了无效事件。');
        this.receive(recordSchema.parse(JSON.parse(event.data)));
      } catch (error) {
        const kind =
          error instanceof SyntaxError ? 'json' : error instanceof z.ZodError ? 'schema' : 'event';
        this.events?.protocolError?.(kind);
        this.finish(new Error('处理 GPT-Live 事件失败。', { cause: error }));
      }
    });
    socket.addEventListener('error', () => {
      if (this.state === 'connecting')
        this.finish(new Error('GPT-Live 连接失败，请检查网络、API 密钥和模型权限。'));
    });
    socket.addEventListener('close', (event) =>
      this.finish(voiceTransportClosed(event, 'GPT-Live 连接已断开。')),
    );
    return startup.promise;
  }

  sendAudio(pcm: Buffer) {
    if (this.state !== 'ready' || !pcm.length) return false;
    if (pcm.length % 2 || pcm.length > this.sampleRate * 2)
      throw new Error('麦克风音频必须为完整的 PCM16 样本，单帧不超过一秒。');
    if (this.socket && this.socket.bufferedAmount >= voiceAudioBackpressureBytes) return false;
    return this.send({ type: 'session.input_audio.append', audio: pcm.toString('base64') });
  }

  inputResumedDuringReply() {
    this.inputResumed = true;
  }

  close(discard = false) {
    if (discard) {
      this.finish();
    } else if (this.state === 'ready') {
      this.state = 'closing';
      this.delegationLifetime.abort();
      this.timer = setTimeout(() => this.finish(), 3000);
      this.send({ type: 'session.close' });
    } else if (this.state !== 'closing') {
      this.finish();
    }
    return this.closed.promise;
  }

  private send(event: Record<string, unknown>) {
    const socket = this.socket;
    if (this.state === 'ready' && voiceSocketClosing(socket)) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      this.finish(new Error('GPT-Live 连接已断开。'));
      return false;
    }
    if (socket.bufferedAmount > 128 * 1024) {
      this.finish(new Error('语音上传积压，请检查网络后重新连接。'));
      return false;
    }
    try {
      socket.send(JSON.stringify(event));
      return true;
    } catch {
      this.finish(new Error('无法向 GPT-Live 发送数据。'));
      return false;
    }
  }

  private receive(event: z.infer<typeof recordSchema>) {
    if (this.state === 'closed') return;
    if (event.type === 'session.closed') {
      this.finish(new Error('GPT-Live 已结束本次语音会话。'));
      return;
    }
    if (event.type === 'error') {
      const parsed = liveErrorSchema.safeParse(event.error);
      const rawCode = parsed.success ? parsed.data.code : undefined;
      const rawType = parsed.success ? parsed.data.type : undefined;
      const code = rawCode && /^[a-z][a-z0-9_]{0,79}$/.test(rawCode) ? rawCode : null;
      const category = rawType && /^[a-z][a-z0-9_]{0,79}$/.test(rawType) ? rawType : 'unknown';
      if (code === 'input_audio_rate_limit_exceeded' && this.state === 'ready') {
        // The provider drops this append and keeps processing the session.
        const now = performance.now();
        if (now - this.lastInputRateWarning >= 5000) {
          this.lastInputRateWarning = now;
          this.events?.providerError?.(category, code);
          this.events?.warning?.(new Error('部分语音发送过快，服务端已跳过。请重说刚才那一句。'));
        }
        return;
      }
      this.events?.providerError?.(category, code);
      const correlation =
        event.client_event_id ?? (parsed.success ? parsed.data.client_event_id : undefined);
      const label = code ?? (category === 'unknown' ? null : category);
      const detail = label ? `（${label}）` : '';
      if (typeof correlation === 'string' && this.commentaryEvents.delete(correlation)) {
        this.events?.warning?.(new Error(`GPT-Live 未能播报本次问答结果${detail}，可在界面查看。`));
      } else if (
        category === 'server_error' &&
        (!code || code === 'server_error' || code === 'internal_error')
      ) {
        this.finish(
          new VoiceTransportInterrupted(`GPT-Live 服务暂时出错${detail}，请稍后重说这一句。`),
        );
      } else {
        this.finish(
          new Error(`GPT-Live 拒绝了请求${detail}。${!label ? '服务端未提供错误分类。' : ''}`),
        );
      }
      return;
    }
    if (event.type === 'session.started' && this.state === 'connecting') {
      this.state = 'ready';
      clearTimeout(this.timer);
      this.startup?.resolve();
      this.startup = undefined;
      return;
    }
    if (this.state !== 'ready') return;
    switch (event.type) {
      case 'session.output_audio.delta': {
        const data = Buffer.from(z.base64().parse(event.delta), 'base64');
        if (data.length % 2) throw new Error('无效的 GPT-Live 音频。');
        if (performance.now() < this.discardAudioUntil || !data.some((byte) => byte !== 0)) break;
        this.lastAudioAt = performance.now();
        this.events?.replyActivity?.();
        this.events?.audio(data);
        break;
      }
      case 'session.input_transcript.delta':
      case 'session.output_transcript.delta': {
        const fragment = transcriptSchema.parse(event);
        const role = event.type === 'session.input_transcript.delta' ? 'user' : 'assistant';
        this.transcript.append({
          role,
          start: fragment.start_ms,
          end: fragment.end_ms,
          text: fragment.delta,
        });
        if (fragment.delta.trim()) {
          if (role === 'assistant') {
            if (fragment.start_ms < this.lastInterruptionMs) break;
            this.replyCaptionStartMs ??= fragment.start_ms;
            this.discardAudioUntil = -Infinity;
            this.events?.replyActivity?.();
          } else if (
            this.inputResumed &&
            fragment.start_ms >= this.lastInterruptionMs &&
            (this.replyCaptionStartMs !== undefined
              ? fragment.start_ms >= this.replyCaptionStartMs
              : Number.isFinite(this.lastAudioAt))
          ) {
            // A newer caller caption confirms speech. Microphone activity alone
            // can be room noise or speaker bleed and must not cut the connection.
            this.lastInterruptionMs = fragment.end_ms;
            this.inputResumed = false;
            const queuedMs = this.events?.interruptAudio?.() ?? 0;
            const now = performance.now();
            if (queuedMs > 0 || now - this.lastAudioAt < interruptionTailMs)
              this.discardAudioUntil = now + interruptionTailMs;
            this.replyCaptionStartMs = undefined;
            this.lastAudioAt = -Infinity;
          }
        }
        this.events?.transcript?.({ role, text: fragment.delta.slice(-2048) });
        break;
      }
      case 'session.commentary.appended':
        if (typeof event.client_event_id === 'string')
          this.commentaryEvents.delete(event.client_event_id);
        break;
      case 'session.delegation.created': {
        const { delegation, offset_ms } = delegationSchema.parse(event);
        if (delegation.target === 'client' && rememberVoiceId(this.delegationIds, delegation.id)) {
          if (this.pendingDelegations.size >= pendingDelegationLimit) {
            // A rejected question still ends its turn. A later request needs new user input.
            this.transcript.markBoundary(offset_ms);
            this.reportDelegation(delegation.id, '后台仍在处理之前的问题，请稍后再说一遍问题。');
          } else {
            this.pendingDelegations.add(delegation.id);
            if (this.pendingDelegations.size === 1) this.events?.busy?.(true);
            void this.delegate(delegation.id, offset_ms).finally(() => {
              this.pendingDelegations.delete(delegation.id);
              if (this.state === 'ready' && this.pendingDelegations.size === 0)
                this.events?.busy?.(false);
            });
          }
        }
        break;
      }
    }
  }

  private async delegate(id: string, time: number) {
    const { signal } = this.delegationLifetime;
    let result = '后台暂时无法处理这个问题。';
    try {
      const history = await this.transcript.collect(time, signal);
      signal.throwIfAborted();
      if (history.length) {
        if (this.events?.delegate) result = await this.events.delegate(history, signal);
      } else {
        result = '没有收到本次请求的用户语音转写，请用户再说一遍问题。';
      }
    } catch {
      // Backend-specific error details belong in the local UI.
    }
    if (!signal.aborted) this.reportDelegation(id, result);
  }

  private reportDelegation(id: string, result: string) {
    if (this.state !== 'ready') return;
    const eventId = randomUUID();
    rememberVoiceId(this.commentaryEvents, eventId, 64);
    if (
      this.send({
        type: 'session.commentary.append',
        event_id: eventId,
        delegation_id: id,
        content: spokenResult(result),
      })
    )
      this.events?.replyActivity?.();
  }

  private finish(error?: Error) {
    if (this.state === 'closed') return;
    const report = this.state === 'ready' && error;
    this.state = 'closed';
    clearTimeout(this.timer);
    this.delegationLifetime.abort();
    this.transcript.clear();
    this.delegationIds.clear();
    this.pendingDelegations.clear();
    this.commentaryEvents.clear();
    this.startup?.reject(error ?? new Error('语音连接已取消。'));
    this.startup = undefined;
    this.socket?.close();
    this.closed.resolve();
    const events = this.events;
    this.events = undefined;
    if (report) events?.disconnected(report);
  }
}
